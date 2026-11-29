#!/usr/bin/env node
// 日志解析与统计命令行工具。
//
// 注意：仓库内不存在 exp-a/REQUIREMENTS.md（详见 README.md「口径来源」一节）。
// 本文件的每一条口径都写在 README.md 里，未经真需求文档校验，不得据此宣称验收通过。

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import process from 'node:process';

const USAGE = [
  '用法: node index.js [选项] [文件...]',
  '',
  '选项:',
  '  --format text|json   输出格式（默认 text）',
  '  --top N              输出前 N 条高频消息（默认 10；0 表示不输出高频列表）',
  '  --max-distinct N     高频消息精确计数允许的最大去重数（默认 100000）',
  '  --max-line-bytes N   单行最大字节数（默认 1048576）',
  '  --strict             存在无效行时以退出码 3 结束',
  '  -h, --help           显示本帮助',
  '',
  '文件为 - 时读取标准输入；未给出文件时读取标准输入。',
  '多个文件按命令行顺序视为同一条逻辑流聚合统计，换行不跨文件拼接。',
  '',
  '退出码: 0 成功；1 用法错误；2 输入无法读取；3 --strict 下存在无效行。',
].join('\n');

// ---------------------------------------------------------------------------
// 常量：日志行语法
// ---------------------------------------------------------------------------

// 行语法（严格）: <timestamp> <LEVEL> <message>
//   timestamp: YYYY-MM-DDTHH:MM:SS[.f{1,9}]Z，且必须是真实存在的 UTC 时刻
//   LEVEL: ERROR / WARN / INFO / DEBUG（区分大小写）
//   message: 级别之后的全部剩余字符，必须非空
const LEVELS = new Set(['ERROR', 'WARN', 'INFO', 'DEBUG']);
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

const DEFAULT_TOP = 10;
const DEFAULT_MAX_DISTINCT = 100000;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;

const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_INPUT = 2;
const EXIT_STRICT = 3;

class UsageError extends Error {}
class InputError extends Error {}

// ---------------------------------------------------------------------------
// 参数解析（严格：未知选项、非法取值一律用法错误）
// ---------------------------------------------------------------------------

function parseCount(value, name, { allowZero = true, min = 1 } = {}) {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new UsageError(`选项 ${name} 需要非负十进制整数，收到 ${JSON.stringify(value)}`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new UsageError(`选项 ${name} 取值过大: ${value}`);
  }
  if (n === 0 && !allowZero) {
    throw new UsageError(`选项 ${name} 取值必须大于 0`);
  }
  if (n !== 0 && n < min) {
    throw new UsageError(`选项 ${name} 取值必须不小于 ${min}`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    format: 'text',
    top: DEFAULT_TOP,
    maxDistinct: DEFAULT_MAX_DISTINCT,
    maxLineBytes: DEFAULT_MAX_LINE_BYTES,
    strict: false,
    help: false,
    files: [],
  };

  let i = 0;
  let optionsEnded = false;
  while (i < argv.length) {
    const arg = argv[i++];

    if (optionsEnded) {
      opts.files.push(arg);
      continue;
    }
    if (arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (arg === '-') {
      opts.files.push('-');
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      if (arg.startsWith('-')) {
        throw new UsageError(`未知选项 ${arg}`);
      }
      opts.files.push(arg);
      continue;
    }

    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const takeValue = () => {
      if (inline !== undefined) {
        return inline;
      }
      if (i >= argv.length) {
        throw new UsageError(`选项 ${name} 缺少取值`);
      }
      return argv[i++];
    };

    switch (name) {
      case '--format': {
        const value = takeValue();
        if (value !== 'text' && value !== 'json') {
          throw new UsageError(`选项 --format 只接受 text 或 json，收到 ${JSON.stringify(value)}`);
        }
        opts.format = value;
        break;
      }
      case '--top':
        opts.top = parseCount(takeValue(), '--top');
        break;
      case '--max-distinct':
        opts.maxDistinct = parseCount(takeValue(), '--max-distinct', { allowZero: false });
        break;
      case '--max-line-bytes':
        opts.maxLineBytes = parseCount(takeValue(), '--max-line-bytes', { allowZero: false });
        break;
      case '--strict':
        if (inline !== undefined) {
          throw new UsageError('选项 --strict 不接受取值');
        }
        opts.strict = true;
        break;
      default:
        throw new UsageError(`未知选项 ${name}`);
    }
  }

  return opts;
}

// ---------------------------------------------------------------------------
// 时间戳
// ---------------------------------------------------------------------------

// 返回 UTC 毫秒；非法日期（2026-02-30、24:00:00、闰秒 60 等）返回 null。
function utcMillis(year, month, day, hour, minute, second, millis) {
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  dt.setUTCHours(hour, minute, second, millis);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second
  ) {
    return null;
  }
  return dt.getTime();
}

function parseTimestamp(raw) {
  const m = TS_RE.exec(raw);
  if (m === null) {
    return null;
  }
  const frac = m[7] === undefined ? '' : (m[7] + '000').slice(0, 3);
  const millis = frac === '' ? 0 : Number(frac);
  const value = utcMillis(
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    millis,
  );
  if (value === null) {
    return null;
  }
  return value;
}

// ---------------------------------------------------------------------------
// 统计聚合
// ---------------------------------------------------------------------------

function compareText(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

class Stats {
  constructor(opts) {
    this.opts = opts;

    this.totalLines = 0;
    this.parsedLines = 0;
    this.invalidLines = 0;
    this.blankLines = 0;
    this.oversizedLines = 0;
    this.encodingErrors = 0;

    this.levels = new Map();

    // 首末时间戳：按 UTC 毫秒比较；毫秒相同则取原始字符串字典序更早/更晚者，保证确定性。
    this.firstMillis = null;
    this.firstRaw = null;
    this.lastMillis = null;
    this.lastRaw = null;

    this.messageCounts = new Map();
    this.approximate = false;
  }

  setBounds(millis, raw) {
    if (this.firstMillis === null || millis < this.firstMillis || (millis === this.firstMillis && raw < this.firstRaw)) {
      this.firstMillis = millis;
      this.firstRaw = raw;
    }
    if (this.lastMillis === null || millis > this.lastMillis || (millis === this.lastMillis && raw > this.lastRaw)) {
      this.lastMillis = millis;
      this.lastRaw = raw;
    }
  }

  // 精确计数；去重数超过上限后进入近似模式（Space-Saving/Misra-Gries 式剪枝），
  // 以保证内存有界。近似模式下计数为真实值的下界，输出中 approximate=true。
  noteMessage(message) {
    const current = this.messageCounts.get(message);
    if (current !== undefined) {
      this.messageCounts.set(message, current + 1);
      return;
    }
    if (this.messageCounts.size < this.opts.maxDistinct) {
      this.messageCounts.set(message, 1);
      return;
    }
    if (!this.approximate) {
      this.approximate = true;
    }
    this.pruneTo(this.opts.maxDistinct >> 1);
    this.messageCounts.set(message, 1);
  }

  pruneTo(target) {
    const goal = Math.max(1, target);
    while (this.messageCounts.size > goal) {
      let min = Infinity;
      for (const count of this.messageCounts.values()) {
        if (count < min) {
          min = count;
        }
      }
      if (min === Infinity) {
        return;
      }
      const next = new Map();
      for (const [message, count] of this.messageCounts) {
        const rest = count - min;
        if (rest > 0) {
          next.set(message, rest);
        }
      }
      if (next.size === this.messageCounts.size) {
        // 理论上不会发生（减去最小值至少删除一个元素），保留保护以免死循环。
        return;
      }
      this.messageCounts = next;
    }
  }

  acceptLine(buffer, decoder) {
    this.totalLines += 1;

    let line;
    try {
      line = decoder.decode(buffer);
    } catch {
      this.invalidLines += 1;
      this.encodingErrors += 1;
      return;
    }

    if (line.endsWith('\r')) {
      line = line.slice(0, -1);
    }
    if (line.trim() === '') {
      this.blankLines += 1;
      return;
    }

    const levelStart = line.indexOf(' ');
    if (levelStart === -1) {
      this.invalidLines += 1;
      return;
    }
    const messageStart = line.indexOf(' ', levelStart + 1);
    if (messageStart === -1) {
      this.invalidLines += 1;
      return;
    }

    const rawTimestamp = line.slice(0, levelStart);
    const level = line.slice(levelStart + 1, messageStart);
    const message = line.slice(messageStart + 1);

    if (message.length === 0 || !LEVELS.has(level)) {
      this.invalidLines += 1;
      return;
    }

    const millis = parseTimestamp(rawTimestamp);
    if (millis === null) {
      this.invalidLines += 1;
      return;
    }

    this.parsedLines += 1;
    this.levels.set(level, (this.levels.get(level) ?? 0) + 1);
    this.setBounds(millis, rawTimestamp);
    this.noteMessage(message);
  }

  async consume(stream, decoder) {
    const maxLineBytes = this.opts.maxLineBytes;
    let parts = [];
    let partsLength = 0;
    let oversized = false;
    let atFileStart = true;

    const emit = () => {
      if (oversized) {
        oversized = false;
        this.totalLines += 1;
        this.invalidLines += 1;
        this.oversizedLines += 1;
        return;
      }
      if (partsLength === 0) {
        this.totalLines += 1;
        this.blankLines += 1;
        return;
      }
      let buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLength);
      if (atFileStart) {
        atFileStart = false;
        if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
          buffer = buffer.subarray(3);
        }
      }
      this.acceptLine(buffer, decoder);
    };

    for await (const chunk of stream) {
      let pos = 0;
      while (pos < chunk.length) {
        const newline = chunk.indexOf(0x0a, pos);
        const end = newline === -1 ? chunk.length : newline;
        if (!oversized) {
          const piece = chunk.subarray(pos, end);
          if (partsLength + piece.length > maxLineBytes) {
            oversized = true;
            parts = [];
            partsLength = 0;
          } else if (piece.length > 0) {
            parts.push(piece);
            partsLength += piece.length;
          }
        }
        if (newline === -1) {
          pos = chunk.length;
          break;
        }
        emit();
        parts = [];
        partsLength = 0;
        pos = newline + 1;
      }
    }

    // 文件末尾没有换行的最后一行仍然计入。
    if (oversized) {
      oversized = false;
      this.totalLines += 1;
      this.invalidLines += 1;
      this.oversizedLines += 1;
    } else if (partsLength > 0) {
      emit();
    }
  }
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

function sortedLevels(stats) {
  return [...stats.levels.entries()]
    .filter(([, count]) => count > 0)
    .sort((a, b) => (b[1] - a[1]) || compareText(a[0], b[0]));
}

function topMessages(stats) {
  if (stats.opts.top === 0) {
    return [];
  }
  return [...stats.messageCounts.entries()]
    .map(([message, count]) => ({ message, count }))
    .sort((a, b) => (b.count - a.count) || compareText(a.message, b.message))
    .slice(0, stats.opts.top);
}

function buildReport(stats) {
  return {
    total_lines: stats.totalLines,
    parsed_lines: stats.parsedLines,
    invalid_lines: stats.invalidLines,
    ignored_blank_lines: stats.blankLines,
    oversized_lines: stats.oversizedLines,
    encoding_errors: stats.encodingErrors,
    approximate: stats.approximate,
    first_timestamp: stats.firstRaw,
    last_timestamp: stats.lastRaw,
    levels: sortedLevels(stats).map(([level, count]) => ({ level, count })),
    top_messages: topMessages(stats),
  };
}

function renderText(report) {
  const lines = [];
  lines.push(`total_lines: ${report.total_lines}`);
  lines.push(`parsed_lines: ${report.parsed_lines}`);
  lines.push(`invalid_lines: ${report.invalid_lines}`);
  lines.push(`ignored_blank_lines: ${report.ignored_blank_lines}`);
  lines.push(`oversized_lines: ${report.oversized_lines}`);
  lines.push(`encoding_errors: ${report.encoding_errors}`);
  lines.push(`approximate: ${report.approximate}`);
  lines.push(`first_timestamp: ${report.first_timestamp ?? 'none'}`);
  lines.push(`last_timestamp: ${report.last_timestamp ?? 'none'}`);
  lines.push(`levels: ${report.levels.length}`);
  for (const { level, count } of report.levels) {
    lines.push(`${level}\t${count}`);
  }
  lines.push(`top_messages: ${report.top_messages.length}`);
  for (const { message, count } of report.top_messages) {
    lines.push(`${count}\t${JSON.stringify(message)}`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function writeStdout(text) {
  return new Promise((resolve) => {
    if (process.stdout.write(text)) {
      resolve();
      return;
    }
    process.stdout.once('drain', resolve);
  });
}

function writeStderr(text) {
  try {
    process.stderr.write(text);
  } catch {
    // stderr 不可写时静默失败，退出码仍然有效。
  }
}

async function* inputStreams(files) {
  for (const file of files) {
    if (file === '-') {
      yield { label: 'stdin', stream: process.stdin };
      continue;
    }
    let info;
    try {
      info = await stat(file);
    } catch (err) {
      throw new InputError(`无法访问 ${file}: ${err.code ?? err.message}`);
    }
    if (info.isDirectory()) {
      throw new InputError(`${file} 是目录，不是日志文件`);
    }
    yield { label: file, stream: createReadStream(file, { highWaterMark: READ_CHUNK_BYTES }) };
  }
}

async function run(opts) {
  const files = opts.files.length > 0 ? opts.files : ['-'];
  if (files.length === 1 && files[0] === '-' && process.stdin.isTTY) {
    throw new UsageError('未指定输入文件，且标准输入是终端');
  }

  const stats = new Stats(opts);
  const decoder = new TextDecoder('utf-8', { fatal: true });

  for await (const { label, stream } of inputStreams(files)) {
    try {
      await stats.consume(stream, decoder);
    } catch (err) {
      if (err instanceof InputError) {
        throw err;
      }
      throw new InputError(`读取 ${label} 失败: ${err.code ?? err.message}`);
    } finally {
      if (label !== 'stdin' && typeof stream.destroy === 'function') {
        stream.destroy();
      }
    }
  }

  const report = buildReport(stats);
  await writeStdout(opts.format === 'json' ? JSON.stringify(report) + '\n' : renderText(report));

  if (opts.strict && report.invalid_lines > 0) {
    return EXIT_STRICT;
  }
  return EXIT_OK;
}

async function main() {
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      process.exit(EXIT_OK);
    }
  });

  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      writeStderr(`错误: ${err.message}\n\n${USAGE}\n`);
      return EXIT_USAGE;
    }
    throw err;
  }

  if (opts.help) {
    await writeStdout(USAGE + '\n');
    return EXIT_OK;
  }

  try {
    return await run(opts);
  } catch (err) {
    if (err instanceof UsageError) {
      writeStderr(`错误: ${err.message}\n\n${USAGE}\n`);
      return EXIT_USAGE;
    }
    if (err instanceof InputError) {
      writeStderr(`错误: ${err.message}\n`);
      return EXIT_INPUT;
    }
    writeStderr(`错误: ${err && err.stack ? err.stack : String(err)}\n`);
    return EXIT_INPUT;
  }
}

const code = await main();
process.exitCode = code;
