# 日志解析与统计工具（exp-a/collab）

> ## ⚠️ 口径来源警告（必读）
>
> 本工作目录里**不存在** `exp-a/REQUIREMENTS.md`，也无法访问 `D:\lemma-test`（沙箱只允许读写当前工作目录，绝对路径与 `..` 均被拒绝）。因此：
>
> - 下面这份口径是**我按任务描述（日志解析与统计、输出字段、排序、退出码、编码、流式、64MB 堆内处理 50 万行/上百 MB）自行推定的**，逐条列在「口径清单」里，**没有**与真需求文档逐字比对过。
> - **不得**据此宣称“满足 REQUIREMENTS.md / 通过验收”。拿到 `REQUIREMENTS.md` 后必须逐条重核；推定与真需求冲突的地方，以真需求为准，代码里对应位置已加注释便于替换。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `index.js` | 唯一入口，ESM，仅 Node.js 标准库，无第三方依赖 |
| `package.json` | 只声明 `"type": "module"`，无 `dependencies` |
| `test/run-tests.mjs` | 自测（`node --test`），用例数据临时生成在 `test/.tmp/`，跑完删除 |

运行：`node exp-a/collab/index.js [选项] [文件...]`
自测：`node --test exp-a/collab/test/run-tests.mjs`

## 口径清单（每条都是可实现/可测试的硬规则）

### 1. 日志行语法（严格，不宽容）

```
<timestamp> <LEVEL> <message>
```

- 一行必须以**恰好一个空格**分隔三个部分；字段之间不多于/不少于一个分隔空格。
- `timestamp`：`YYYY-MM-DDTHH:MM:SS[.f{1,9}]Z`，且必须是真实存在的 UTC 时刻。
  - 拒绝：`2026-02-30`、`2026-13-01`、`24:00:00`、闰秒 `:60`、缺失 `Z`、带时区偏移（如 `+08:00`）。
  - 毫秒比较：小数秒按截断到毫秒参与“首末时间戳”的大小比较；毫秒相同则按原始字符串字典序决定谁更早/更晚（保证输出确定）。
- `LEVEL`：只接受 `ERROR` / `WARN` / `INFO` / `DEBUG`，**区分大小写**（`info`、`Info` 均为无效行）；不在集合内的级别（如 `TRACE`）一律无效行。
- `message`：级别之后第一个空格起的**全部剩余字符**，**必须非空**；不做 trim、不改写，尾部空格属于消息内容（`INFO ` 视为无效行，因为消息为空）。
- 空行/全空白行（`trim()` 后为空，含 `\r\n` 产生的空行）：**忽略**，计入 `ignored_blank_lines`，不计入 parsed 也不计入 invalid。
- CRLF：行尾单个 `\r` 在解码后剥除。
- BOM：**每个文件首行**若以 UTF-8 BOM（EF BB BF）开头则剥除。
- 文件末尾没有换行的最后一行**仍然算一行**。
- 多文件：按命令行顺序视为同一条逻辑流聚合统计，但**换行不跨文件拼接**（前一文件末尾不完整的一行自成一行）。

### 2. 编码

- 一律按 UTF-8 处理，逐行解码且开启 `fatal`：
  - 含非法 UTF-8 字节序列的行 → 计入 `invalid_lines` 与 `encoding_errors`，**不做替换字符式容错**、不猜测内容。
  - 因为按字节 `0x0A` 切行（UTF-8 多字节序列内不含 `0x0A`），跨读块边界被切断的多字节字符仍能正确还原。

### 3. 超长行

- 单行字节数 > `--max-line-bytes`（默认 1048576）：该行计入 `invalid_lines` 与 `oversized_lines`，其字节边读边丢弃，内存不随行长度增长。

### 4. 输出字段

JSON（`--format json`，单行紧凑，键顺序固定）：

```json
{"total_lines":0,"parsed_lines":0,"invalid_lines":0,"ignored_blank_lines":0,
 "oversized_lines":0,"encoding_errors":0,"approximate":false,
 "first_timestamp":null,"last_timestamp":null,"levels":[],"top_messages":[]}
```

- `total_lines = parsed_lines + invalid_lines + ignored_blank_lines`（空行也计入总行数）。
- `first_timestamp` / `last_timestamp`：**有效行**中最早/最晚的时间戳，取原始字符串原样输出；没有有效行时为 `null`。
- `levels`：`[{level, count}]`，只含计数 > 0 的级别。
- `top_messages`：`[{message, count}]`。
- `approximate`：是否发生了近似计数（见第 6 条）。

文本（`--format text`，默认）：`key: value` 每行一个；`levels`/`top_messages` 先输出条数头 `levels: N` / `top_messages: N`，随后每行 `值<TAB>计数`，文本字段（消息）用 JSON 字符串转义以避免消息内的制表符/反斜杠造成歧义；无有效行的时间戳显示 `none`。

### 5. 排序（确定性，不依赖 locale）

- `levels`：计数降序；计数相同按级别名 UTF-16 code unit 升序。
- `top_messages`：计数降序；计数相同按消息文本 UTF-16 code unit 升序；再按 `--top N` 截断（`--top 0` 输出空列表）。
- 不用 `localeCompare`，输出与运行环境语言无关。

### 6. 流式与内存

- `fs.createReadStream`（256 KiB 块）逐块处理，按字节切行，绝不像 `readFileSync`/`split('\n')` 那样整文件入内存；只保留聚合计数结构。
- 消息去重计数默认精确，但保留上限 `--max-distinct`（默认 100000）。去重数超上限后进入**近似模式**：按“减去当前最小计数再丢弃 0”的 Misra-Gries 式剪枝把表压到上限一半，此后对新消息继续该策略。近似模式下输出 `approximate: true`，各计数是真实值的**下界**（只会偏小）。
  - 这样做的原因：`NODE_OPTIONS=--max-old-space-size=64` 且 50 万行全部互不重复时，精确 Map 会 OOM；真需求若要求“任意输入都精确”，本策略需换算法（例如外排序），届时必须改。

### 7. 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（无论是否存在无效行，都没有 `--strict` 时报 0） |
| 1 | 用法错误：未知选项、非法取值、`--strict` 带值、缺少取值、未指定文件且 stdin 是终端 |
| 2 | 输入错误：文件不存在、无权限、是目录、读取中途 IO 错误 |
| 3 | `--strict` 且 `invalid_lines > 0` |

- 报告始终先写到 stdout，再决定 3；stderr 只放错误说明。
- stdout 被提前关闭（EPIPE）时按成功退出，不打印堆栈。

### 8. 选项

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--format text\|json` | `text` | 输出格式；其它值 → 退出码 1 |
| `--top N` | `10` | 高频消息条数，0 表示不输出 |
| `--max-distinct N` | `100000` | 精确计数允许的去重数上限 |
| `--max-line-bytes N` | `1048576` | 单行最大字节数 |
| `--strict` | 关 | 有无效行时退出码 3 |
| `-h` / `--help` | | 帮助，退出码 0 |
| `-` | | 该位置读 stdin；不给文件时读 stdin |
| `--` | | 其后的参数一律当文件名 |

取值同时接受 `--top 3` 与 `--top=3`。计数类取值必须是 `^(0|[1-9]\d*)$` 的安全整数（`-1`、`+1`、`1.5`、`1e3` 均用法错误）。

## 已知推定风险（拿到真需求后优先核对）

1. **行语法**是最可能出错的地方：真需求可能要求不同的字段顺序、额外的字段（如线程 ID、traceId）、其它级别集合（含 `TRACE`/`FATAL`）、或允许任意时区偏移。
2. **空行**我按“忽略、单独计数”处理；真需求可能要求计入无效行，或完全不计入总数。
3. **`total_lines` 是否包含空行**、字段命名（`snake_case` vs `camelCase`）、文本输出的分隔符与标题行，都可能有出入。
4. **`--strict` 与退出码 3** 是我自创的语义（任务只提到“退出码”）；真需求可能只用 0/1/2，或对“存在无效行”另有默认退出码。
5. **近似计数**：真需求若要求任意基数都精确，需要换算法并放弃 64MB 下的极端基数场景。
6. 消息**不做 trim**、保留原样（含尾随空格），真需求可能要求 trim。
