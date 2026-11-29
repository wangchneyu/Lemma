// 自测脚本：node --test exp-a/collab/test/run-tests.mjs
// 只使用 Node.js 标准库；用例数据在 test/.tmp 下临时生成，用后删除。

import { spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const indexPath = join(here, '..', 'index.js');
const tmpDir = join(here, '.tmp');

function runCli(args, { input, env } = {}) {
  const result = spawnSync(process.execPath, [indexPath, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...(env ?? {}) },
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseText(stdout) {
  const lines = stdout.split('\n');
  const fields = {};
  const levels = [];
  const topMessages = [];
  let section = null;
  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('levels: ')) {
      fields.levels_count = Number(line.slice('levels: '.length));
      section = 'levels';
      continue;
    }
    if (line.startsWith('top_messages: ')) {
      fields.top_messages_count = Number(line.slice('top_messages: '.length));
      section = 'top';
      continue;
    }
    const colon = line.indexOf(': ');
    if (section === null && colon !== -1) {
      fields[line.slice(0, colon)] = line.slice(colon + 2);
      continue;
    }
    if (section === 'levels') {
      const [level, count] = line.split('\t');
      levels.push({ level, count: Number(count) });
      continue;
    }
    if (section === 'top') {
      const [count, message] = line.split('\t');
      topMessages.push({ count: Number(count), message: JSON.parse(message) });
    }
  }
  return { fields, levels, topMessages };
}

function assertExit(result, expected) {
  assert.equal(
    result.status,
    expected,
    `退出码应为 ${expected}，实际 ${result.status}; stderr=${result.stderr}`,
  );
}

test('基础统计：有效行、无效行、空行、CRLF、BOM、末尾无换行', async () => {
  const file = join(tmpDir, 'basic.log');
  const content = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('2026-03-01T10:00:00Z INFO 启动完成\r\n'),
    Buffer.from('2026-03-01T10:00:01Z ERROR 磁盘已满\r\n'),
    Buffer.from('\r\n'),
    Buffer.from('   \n'),
    Buffer.from('2026-03-01T10:00:02Z WARN 内存偏高\n'),
    Buffer.from('2026-13-01T10:00:03Z INFO 月份非法\n'),
    Buffer.from('2026-02-30T10:00:03Z INFO 日期不存在\n'),
    Buffer.from('2026-03-01T24:00:03Z INFO 小时非法\n'),
    Buffer.from('2026-03-01T10:00:03Z info 级别小写\n'),
    Buffer.from('2026-03-01T10:00:03Z INFO\n'),
    Buffer.from('2026-03-01T10:00:03Z INFO \n'),
    Buffer.from('没有空格的一行\n'),
    Buffer.from('2026-03-01T10:00:04.123456Z DEBUG 最后一行没有换行'),
  ]);
  await writeFile(file, content);

  const result = runCli([file]);
  assertExit(result, 0);
  const { fields, levels, topMessages } = parseText(result.stdout);

  assert.equal(fields.total_lines, '13');
  assert.equal(fields.parsed_lines, '4');
  assert.equal(fields.invalid_lines, '7');
  assert.equal(fields.ignored_blank_lines, '2');
  assert.equal(fields.oversized_lines, '0');
  assert.equal(fields.encoding_errors, '0');
  assert.equal(fields.approximate, 'false');
  assert.equal(fields.first_timestamp, '2026-03-01T10:00:00Z');
  assert.equal(fields.last_timestamp, '2026-03-01T10:00:04.123456Z');
  assert.deepEqual(levels, [
    { level: 'DEBUG', count: 1 },
    { level: 'ERROR', count: 1 },
    { level: 'INFO', count: 1 },
    { level: 'WARN', count: 1 },
  ]);
  assert.deepEqual(topMessages, [
    { count: 1, message: '内存偏高' },
    { count: 1, message: '启动完成' },
    { count: 1, message: '最后一行没有换行' },
    { count: 1, message: '磁盘已满' },
  ]);
});

test('JSON 输出字段、顺序与排序规则', async () => {
  const file = join(tmpDir, 'sort.log');
  await writeFile(
    file,
    [
      '2026-03-01T10:00:00Z INFO b',
      '2026-03-01T10:00:01Z INFO a',
      '2026-03-01T10:00:02Z INFO b',
      '2026-03-01T10:00:03Z ERROR z',
      '2026-03-01T10:00:04Z ERROR y',
      '2026-03-01T10:00:05Z INFO a',
      '2026-03-01T10:00:06Z INFO b',
    ].join('\n') + '\n',
  );

  const result = runCli(['--format', 'json', file]);
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report), [
    'total_lines',
    'parsed_lines',
    'invalid_lines',
    'ignored_blank_lines',
    'oversized_lines',
    'encoding_errors',
    'approximate',
    'first_timestamp',
    'last_timestamp',
    'levels',
    'top_messages',
  ]);
  // 级别按数量降序，数量相同按名称升序。
  assert.deepEqual(report.levels, [
    { level: 'INFO', count: 5 },
    { level: 'ERROR', count: 2 },
  ]);
  // 消息按数量降序，数量相同按文本升序。
  assert.deepEqual(report.top_messages, [
    { message: 'b', count: 3 },
    { message: 'a', count: 2 },
    { message: 'y', count: 1 },
    { message: 'z', count: 1 },
  ]);
});

test('--top 限制条数，--top 0 不输出高频列表', async () => {
  const file = join(tmpDir, 'top.log');
  const lines = [];
  for (let i = 0; i < 5; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      lines.push(`2026-03-01T10:00:00Z INFO m${i}`);
    }
  }
  await writeFile(file, lines.join('\n') + '\n');

  const top2 = runCli(['--top', '2', '--format', 'json', file]);
  assertExit(top2, 0);
  assert.deepEqual(JSON.parse(top2.stdout).top_messages, [
    { message: 'm4', count: 5 },
    { message: 'm3', count: 4 },
  ]);

  const top0 = runCli(['--top=0', '--format', 'json', file]);
  assertExit(top0, 0);
  assert.deepEqual(JSON.parse(top0.stdout).top_messages, []);

  const textTop0 = runCli(['--top', '0', file]);
  assertExit(textTop0, 0);
  assert.match(textTop0.stdout, /top_messages: 0/);
});

test('非法 UTF-8 计入无效行与 encoding_errors', async () => {
  const file = join(tmpDir, 'encoding.log');
  await writeFile(
    file,
    Buffer.concat([
      Buffer.from('2026-03-01T10:00:00Z INFO 正常\n'),
      Buffer.from('2026-03-01T10:00:01Z INFO '),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('\n'),
    ]),
  );

  const result = runCli(['--format', 'json', file]);
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.total_lines, 2);
  assert.equal(report.parsed_lines, 1);
  assert.equal(report.invalid_lines, 1);
  assert.equal(report.encoding_errors, 1);
});

test('超长行按无效行计数且不占用无界内存', async () => {
  const file = join(tmpDir, 'long.log');
  await writeFile(
    file,
    '2026-03-01T10:00:00Z INFO ' + 'x'.repeat(300) + '\n2026-03-01T10:00:01Z INFO ok\n',
  );

  const result = runCli(['--max-line-bytes', '64', '--format', 'json', file]);
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.total_lines, 2);
  assert.equal(report.oversized_lines, 1);
  assert.equal(report.invalid_lines, 1);
  assert.equal(report.parsed_lines, 1);
});

test('跨块的行（读块边界切断多字节字符）仍能正确解析', async () => {
  const file = join(tmpDir, 'chunk.log');
  const lines = [];
  for (let i = 0; i < 5000; i += 1) {
    lines.push(`2026-03-01T10:00:00Z INFO 第${i}条中文消息用于跨越读写缓冲边界`);
  }
  await writeFile(file, lines.join('\n') + '\n');

  const result = runCli(['--format', 'json', file]);
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.parsed_lines, 5000);
  assert.equal(report.invalid_lines, 0);
  assert.equal(report.top_messages.length, 10);
  assert.equal(report.top_messages[0].count, 1);
});

test('多文件聚合统计，换行不跨文件拼接', async () => {
  const a = join(tmpDir, 'a.log');
  const b = join(tmpDir, 'b.log');
  await writeFile(a, '2026-03-01T10:00:00Z INFO 第一条'); // 无结尾换行
  await writeFile(b, '2026-03-01T11:00:00Z ERROR 第二条\n');

  const result = runCli(['--format', 'json', a, b]);
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.total_lines, 2);
  assert.equal(report.parsed_lines, 2);
  assert.equal(report.invalid_lines, 0);
  assert.equal(report.first_timestamp, '2026-03-01T10:00:00Z');
  assert.equal(report.last_timestamp, '2026-03-01T11:00:00Z');
});

test('stdin 输入（文件参数为 -）', () => {
  const input = '2026-03-01T10:00:00Z WARN 来自标准输入\n';
  const result = runCli(['-', '--format', 'json'], { input });
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.parsed_lines, 1);
  assert.deepEqual(report.levels, [{ level: 'WARN', count: 1 }]);
});

test('空输入输出零值', () => {
  const result = runCli(['--format', 'json'], { input: '' });
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.total_lines, 0);
  assert.equal(report.parsed_lines, 0);
  assert.equal(report.first_timestamp, null);
  assert.equal(report.last_timestamp, null);
  assert.deepEqual(report.levels, []);
  assert.deepEqual(report.top_messages, []);

  const text = runCli([], { input: '' });
  assertExit(text, 0);
  assert.match(text.stdout, /first_timestamp: none/);
});

test('退出码：用法错误 1，输入错误 2，--strict 3', async () => {
  const ok = join(tmpDir, 'strict-ok.log');
  const bad = join(tmpDir, 'strict-bad.log');
  await writeFile(ok, '2026-03-01T10:00:00Z INFO ok\n');
  await writeFile(bad, '2026-03-01T10:00:00Z INFO ok\n坏行\n');

  assertExit(runCli(['--nope']), 1);
  assertExit(runCli(['--format', 'yaml', ok]), 1);
  assertExit(runCli(['--top', '-1', ok]), 1);
  assertExit(runCli(['--top', 'abc', ok]), 1);
  assertExit(runCli(['--top']), 1);
  assertExit(runCli(['--strict=1', ok]), 1);
  assertExit(runCli([join(tmpDir, 'missing.log')]), 2);
  assertExit(runCli([tmpDir]), 2);

  assertExit(runCli(['--strict', ok]), 0);
  assertExit(runCli(['--strict', bad]), 3);
  assertExit(runCli([bad]), 0);
});

test('去重数超过 --max-distinct 时进入近似模式并给出 approximate 标记', async () => {
  const file = join(tmpDir, 'approx.log');
  const lines = [];
  for (let i = 0; i < 500; i += 1) lines.push('2026-03-01T10:00:00Z ERROR 高频消息');
  for (let i = 0; i < 20; i += 1) lines.push(`2026-03-01T10:00:00Z INFO 长尾-${i}`);
  await writeFile(file, lines.join('\n') + '\n');

  const exact = runCli(['--format', 'json', '--top', '3', file]);
  assertExit(exact, 0);
  const exactReport = JSON.parse(exact.stdout);
  assert.equal(exactReport.approximate, false);
  assert.deepEqual(exactReport.top_messages[0], { message: '高频消息', count: 500 });

  const approx = runCli(['--format', 'json', '--top', '3', '--max-distinct', '4', file]);
  assertExit(approx, 0);
  const approxReport = JSON.parse(approx.stdout);
  assert.equal(approxReport.approximate, true);
  assert.equal(approxReport.parsed_lines, 520);
  assert.equal(approxReport.top_messages[0].message, '高频消息');
  assert.ok(
    approxReport.top_messages[0].count <= 500 && approxReport.top_messages[0].count > 0,
    '近似模式下计数应是真实值的下界',
  );
});

test('50 万行 / 约 100MB 文件在 --max-old-space-size=64 下流式处理', { timeout: 300000 }, async () => {
  const file = join(tmpDir, 'big.log');
  const messages = ['请求处理完成', '数据库连接超时', '缓存命中', '队列积压', '慢查询告警'];
  const blockLines = [];
  for (let i = 0; i < 200; i += 1) {
    const msg = messages[i % messages.length] + ' ' + 'x'.repeat(150);
    blockLines.push(`2026-03-01T10:${String(i % 60).padStart(2, '0')}:00.123Z INFO ${msg}`);
  }
  const block = Buffer.from(blockLines.join('\n') + '\n');

  const stream = createWriteStream(file);
  const totalLines = 500000;
  const blocks = totalLines / blockLines.length;
  for (let i = 0; i < blocks; i += 1) {
    if (!stream.write(block)) {
      await new Promise((resolve) => stream.once('drain', resolve));
    }
  }
  await new Promise((resolve, reject) => {
    stream.end(() => resolve());
    stream.on('error', reject);
  });

  const size = (await stat(file)).size;
  assert.ok(size > 90 * 1024 * 1024, `生成文件应超过 90MB，实际 ${size}`);

  const started = Date.now();
  const result = runCli(['--format', 'json', file], {
    env: { NODE_OPTIONS: '--max-old-space-size=64' },
  });
  const elapsed = Date.now() - started;

  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.total_lines, totalLines);
  assert.equal(report.parsed_lines, totalLines);
  assert.equal(report.invalid_lines, 0);
  assert.equal(report.approximate, false);
  assert.equal(report.top_messages.length, 5);
  assert.equal(report.top_messages.reduce((sum, item) => sum + item.count, 0), totalLines);
  assert.ok(elapsed < 120000, `耗时过长: ${elapsed}ms`);

  await rm(file);
});

test('20 万条全不重复消息（默认去重上限内触发剪枝）在 64MB 堆下不 OOM', { timeout: 120000 }, async () => {
  const file = join(tmpDir, 'cardinality.log');
  const stream = createWriteStream(file);
  const total = 200000;
  for (let i = 0; i < total; i += 1) {
    const line = `2026-03-01T10:00:00Z INFO 唯一消息-${i}-${'y'.repeat(20)}\n`;
    if (!stream.write(line)) {
      await new Promise((resolve) => stream.once('drain', resolve));
    }
  }
  await new Promise((resolve, reject) => {
    stream.end(() => resolve());
    stream.on('error', reject);
  });

  const result = runCli(['--format', 'json', '--top', '3', file], {
    env: { NODE_OPTIONS: '--max-old-space-size=64' },
  });
  assertExit(result, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.parsed_lines, total);
  assert.equal(report.approximate, true, '去重数超过上限后应标记为近似模式');
  assert.equal(report.top_messages.length, 3);

  await rm(file);
});

test('--help 输出用法且退出码 0', () => {
  const result = runCli(['--help']);
  assertExit(result, 0);
  assert.match(result.stdout, /用法: node index\.js/);
  assert.equal(result.stderr, '');
});

test.before(async () => {
  await rm(tmpDir, { recursive: true, force: true });
  await mkdir(tmpDir, { recursive: true });
});

test.after(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});
