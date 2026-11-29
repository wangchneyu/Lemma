<!-- BRAND_START -->
<div align="center">

<img src="docs/assets/logo.webp" alt="Lemma Logo" width="112" />

<h1>Lemma</h1>

<p><strong>把复杂目标，化为可验证的每一步。</strong></p>

<img src="docs/assets/bench-badges.svg" alt="Lemma 核心动态指标徽章" />

</div>
<!-- BRAND_END -->

**Lemma（引理）是一个基于 [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable)、面向 coding 场景的多 Agent 协同系统。**
它将不同能力的模型与 CLI 组织成有明确职责、独立上下文、结构化交接与独立复核机制的工程团队，完成仓库分析、并行开发、盲审返工、多分支联合集成、自动验收与人工确认合并。

执行与会话状态由 Pi Durable + SQLite 持久化；终端负责下发任务与人工决策，本地后台网页（默认 `http://127.0.0.1:8787`）同步提供实时进度、图谱、代码改动与用量观测。

## 核心创新与差异化设计

不同于把多个 Agent 塞进同一个聊天室“靠 Prompt 自觉协作”的通用框架，Lemma 针对真实 **coding 工程闭环**的痛点（编排税、上下文污染、自我吹嘘幻觉、越界改测试、提前交白卷与多分支冲突）设计了一套可物理强制执行、可断点续跑的工程机制：

| 常见多 Agent 编码痛点 | Lemma 的工程解法 | 核心收益 |
|---|---|---|
| **小改也走完整编排，协调税比写代码还贵** | **自适应快慢双通路（Fast-Slow Path）**<br>总调度自带只读代码感知工具（零派工零 worktree）；简单单文件改走 `/fast` 单跳直出，预内联任务提及的目标文件并启用快路极简提示，干净 worktree 直接复用 `HEAD` | 消除简单任务的编排与上下文准备开销，请求轮次与耗时较全编排大幅下降 |
| **执行者"既当运动员又当裁判"，自述掩盖边界 bug** | **剥离自述的客观盲审（Blind Review）**<br>`reviewer: { member, blind: true }` 屏蔽执行者总结，由 [task-workflow.ts](src/task-workflow.ts) 预内联客观 `git_diff` 并 `readonly: true` 直接复用原 worktree（零新建审查副本），一次往返结构化裁决返工 | 消灭虚假通过，显著提升中大型算法/边界任务闭环通过率 |
| **靠 Prompt 约束“别改测试目录”形同虚设** | **工具层硬契约拦截（API Scope Guardrails）**<br>任务级 `scope: { allow, forbid }` 在工具执行前（`beforeTool`）物理拒绝越界 `write`/`edit`，叠加收尾硬校验与写后即时语法诊断 | 真实多模块压测连续拦截越界篡改并驱动模型自愈（`selfHealed`） |
| **模型推理中途偷懒提前结束、或死循环卡死** | **Pre-Flight Gate 门禁 + 心跳/死循环熔断（评测 Harness）**<br>交卷前强制校验所有子任务状态、非空 `git_diff`、联合集成落盘与本地语法检查；连续两次同参数报错立即熔断 `LOOP_DETECTED`，活跃流式推理期间心跳延展 | 杜绝提前交卷（`PREMATURE_STOP`）与工具死循环空转 |
| **并行改完代码手动合并冲突灾难** | **多 Worktree 三方联合集成（`wait: true`）**<br>并行任务在独立 Git worktree 推进，通过 `integrate_changes(..., wait: true)` 基于 Pi Durable `sleep`/`checkpoint` 原生阻塞完成三方合流、`autonomy.checks` 联合测试与 `repair_integration` | 将冲突检测与联合验证收束至独立可回退集成分支 |
| **跑一半崩溃丢状态、或 CLI / API 混用割裂** | **Durable 持久化 + 异构 CLI/API 混编 + 人工闸门**<br>全量状态与 `lemma.delivery.v1` 结构化交接（按需分页 `read_result`）存于 Pi Durable + SQLite；支持重推理总控 + 高吞吐 Flash + 本机 CLI 混编；合并与推送由终端人类拍板 | 进程中断后可通过 `/task inspect\|resume\|supply\|reassign` 无损续接 |

> 核心架构图示、消融对照见下方**可视化分析**，完整数据记录见 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)。

## 快速开始

- **环境要求**：Node.js ≥ 22.19、Git（worktree 隔离需要）；Windows 建议使用 Windows Terminal + PowerShell 7。
- **成员准备**：支持 Claude / Codex / Gemini 本机 CLI（需提前各自登录），也支持直接配置 OpenAI / Anthropic 兼容 API 成员（见 [成员使用说明](docs/custom-agents.md)）。

```bash
git clone https://github.com/wangchneyu/Lemma-pi-durable.git pi-agent
cd pi-agent
npm install
npm start
```

> `npm start` 默认使用真实模式并同时启动本地网页（`--no-web` 可关闭，`--plain` 切换纯文本，`npm start -- "任务"` 单次运行后退出）。直接由 Node TypeScript 原生运行，无需额外构建步骤。

首次使用在终端执行 `/setup` 配置总调度模型与凭据，用 `/agent add` 管理 API 成员；可用 `npm run check`（会产生真实调用）验证各成员连通性。API 密钥经隐藏输入存入本机 `~/.lemma/credentials.json`，配置文件与网页响应仅保留引用。

## 终端速查

| 类别 | 常用命令与快捷键 |
|---|---|
| 任务与协作 | `/tasks` `/ready` `/jobs` `/jobs cancel <ID\|all>` `/workflow pause\|resume` `/task inspect\|resume\|supply\|reassign\|cancel` `/goal` |
| 代码隔离与集成 | `/changes` `/diff <ID>` `/apply [ID\|all]`（交互确认）/ `/drop <ID>` `/clean` `/integrate create\|list\|show\|rerun\|repair\|cancel` |
| 成员与规范 | `/setup` `/agents` `/agent add\|edit\|enable\|disable\|model\|key` `/tool` `/mcp` `/rules [init\|sync]` `/limits edit` |
| 会话与终端交互 | `/session new\|use\|rename` `/sessions` `/abort [all]` `/continue` `/compact` `/usage` `/web`<br>`Ctrl+K` 会话与只读子对话 · `Ctrl+L` (`/model`) 切换模型 · `Alt+C` (`/tree`) 关系树 · `Ctrl+T` (`/taskgraph`) 原生任务面板 · `Ctrl+N`/`Ctrl+O` 新建/切换会话 · `Ctrl+E` 展开输出 · `Alt+T` 思考块 |

## 本地后台网页

网页与终端共享同一套 Harness 状态（仅监听 `127.0.0.1` 并校验 Host/Origin，不可跨站控制或从网页直接派发新任务）：

- **工作台**：**总览**（桑基流向图、实时派工与执行中状态）、**项目**（四格控制台、自适应分工看板、目标与角色分工）、**任务图谱 (`#/dag`)**、**协作时间线 (`#/topology`)**、**运行记录**。
- **明细与版本管理**：**派工明细**（实时输出/详情抽屉）、**改动**（GitLens 风格多仓库提交图谱、差异审阅与受控推送管理）、**成员会话**、**用量**。
- **团队与设置**：**成员**（启停与模型切换）、**Agent 规范**（项目/用户级规则一致性扫描与只读查看）、**配置**（模型、预算与按仓库匹配的自动验收编辑器）。

## 可视化分析

<!-- BENCH_START -->
以下全部可视化图表由 `npm run bench:chart`（[render-bench-charts.mjs](scripts/render-bench-charts.mjs)）扫描 `data/benchmarks/` 与上下文/协作实测 JSON 自动生成；完整分层表格、逐批次 Token/费用与失败七维归因已归档至 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)（[评测规范](docs/benchmarks/evaluation-spec.md)）。

### 1. Lemma 全栈整体效能与六维评测全景

![Lemma 六维评测全景总览](docs/assets/bench-system-overview.svg)

- **整体净增益**：Lemma 完整协同体系将 Core 9 题通过率从 Single 基线 **33% 提升至 89%**，全 13 题（含 Chaos 故障注入与 Tier-Edge 边缘防御）整体 **85%（隐测 88%）**；叠加轻量级交接上下文裁剪（Token **-44.3%**）、全链路契约阻断与持久化自愈，实现真正的系统级交付增益。

### 2. 自适应快慢路由与隔离架构

![Lemma Adaptive 自适应路由架构](docs/assets/bench-architecture-flow.svg)

- **架构分流**：简单单文件修改走直连快路，跳过编排税；跨模块任务切换为并行拆分、只读盲审返工、Pre-Flight Gate 强制预检与 Git Worktree 三方联合集成。

### 3. Single vs P1 vs 最新完整 Lemma（同分母分层演进）

![分层架构同口径闭环演进](docs/assets/bench-p1-optimization.svg)

- **分层跨越**：在严格对齐同分母的 Core 9 题上，Tier 3 多模块联合集成从 Single 与早期基线的 **0% 跃升至 100%**，Core 总体达到 **89%**（完整 13 题 **85%**）。

### 4. 完整系统配置与 Single 基线横向对比（无局部消融混排）

![完整系统配置与 Single 基线对比](docs/assets/bench-ablation-matrix.svg)

### 5. 核心机制独立消融专项（严格 1v1 同范围开关对照）

![核心机制独立消融对照](docs/assets/bench-mechanisms-ablation.svg)

- **严格控制变量消融**：每项消融均仅切换单一工程机制，在各自同模同题子集内对比开关收益（FastPath 请求 **-93%** / 耗时 **-97%**、BlindReview 根除虚假通过、Scope 拦截越界 **0% → 100%**、Bounded Handoff Token **-44.3%**）。详细逐批次数值表已同步归档至 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)。
<!-- BENCH_END -->

## 测试与评测

```bash
npm run typecheck          # TypeScript 类型检查
npm test                   # 全量离线集成测试（不消耗真实 API）
npm run bench:coding       # 分层编码基准与消融（加 -- --real 使用真实模型）
npm run bench:ood -- --manifest <swebench.jsonl> --count 30 --seed 42  # 外部仓库 OOD 分层抽样盲测
npm run bench:chart        # 扫描 data/benchmarks/ 刷新 SVG 图表与评测档案
```

详细数据与评测文档：[评测规范](docs/benchmarks/evaluation-spec.md) · [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md) · [上下文裁剪记录](docs/benchmarks/initial-context-ablation.md) · [自定义成员说明](docs/custom-agents.md)
