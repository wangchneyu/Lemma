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
# 方式一：通过 npm 全局安装（任意项目目录直接敲 lemma 启动）
npm install -g lemma-agent
cd your-project && lemma

# 若本机默认使用国内镜像且尚未同步新版本，可显式指定官方源安装
npm install -g lemma-agent --registry=https://registry.npmjs.org/

# 或免安装直接运行 / 查看与直达本机纳管项目
npx lemma-agent
lemma projects
lemma --project=<编号|名称|路径>

# 方式二：从源码克隆本地开发（Node 原生 TypeScript 直跑）
git clone https://github.com/wangchneyu/Lemma.git pi-agent
cd pi-agent
npm install
npm start
```

> 直接运行 `lemma` 或 `npm start` 均默认启动交互终端与本地后台网页（`--no-web` 关闭网页，`--plain` 切换纯文本，`lemma "任务"` 单次运行后退出，`lemma --help` / `lemma --version` 查看说明与版本）。

首次使用在终端执行 `/setup` 配置总调度模型与凭据，用 `/agent add` 管理 API 成员；可用 `npm run check`（会产生真实调用）验证各成员连通性。API 密钥经隐藏输入存入本机 `~/.lemma/credentials.json`，配置文件与网页响应仅保留引用。

## 终端速查

| 类别 | 常用命令与快捷键 |
|---|---|
| 任务与协作 | `/tasks` `/ready` `/jobs` `/jobs cancel <ID\|all>` `/workflow pause\|resume` `/task inspect\|resume\|supply\|reassign\|cancel` `/goal` |
| 项目管理与隔离 | `/projects` `/project use <编号\|名\|路径>` `/project init` `/project remove <名称>`（未配局部 `storage` 时运行库集中存 `~/.lemma/projects/`） |
| 代码隔离与集成 | `/changes` `/diff <ID>` `/apply [ID\|all]`（交互确认）/ `/drop <ID>` `/clean` `/integrate create\|list\|show\|rerun\|repair\|cancel` |
| 成员与规范 | `/setup` `/agents` `/agent add\|edit\|enable\|disable\|model\|key` `/tool` `/mcp` `/rules [init\|sync]` `/limits edit` |
| 会话与终端交互 | `/session new\|use\|rename` `/sessions` `/abort [all]` `/continue` `/compact` `/usage` `/web`<br>`Ctrl+K` 会话与只读子对话 · `Ctrl+L` (`/model`) 切换模型 · `Alt+C` (`/tree`) 关系树 · `Ctrl+T` (`/taskgraph`) 原生任务面板 · `Ctrl+N`/`Ctrl+O` 新建/切换会话 · `Ctrl+E` 展开输出 · `Alt+T` 思考块 |

## 本地后台网页

网页与终端共享同一套 Harness 状态（仅监听 `127.0.0.1` 并校验 Host/Origin，不可跨站控制或从网页直接派发新任务）：

- **工作台**：**总览**（桑基流向图、实时派工与执行中状态）、**项目**（四格控制台、自适应分工看板、目标与角色分工）、**任务图谱 (`#/dag`)**、**协作时间线 (`#/topology`)**、**运行记录**。
- **明细与版本管理**：**派工明细**（实时输出/详情抽屉）、**改动**（GitLens 风格多仓库提交图谱、差异审阅与受控推送管理）、**成员会话**、**用量**。
- **团队与设置**：**成员**（启停与模型切换）、**Agent 规范**（项目/用户级规则一致性扫描与只读查看）、**配置**（模型、预算与按仓库匹配的自动验收编辑器）。

## 本地统一模型代理网关（可选）

在 `pi-agent.config.json` 中启用 `proxy`（默认关闭，不干扰原生 CLI OAuth 登录态）后，Lemma 会在本机回环地址 `127.0.0.1:8787` 挂载统一模型代理路由（`--no-web` 或单轮命令模式下自动退回轻量独立回环监听）：

- **多协议网关入口**：暴露 `/proxy/anthropic/*`、`/proxy/openai/*`、`/proxy/gemini/*` 及 `/proxy/member/<kind>/*`，支持非流式 JSON 与 SSE 响应透传（保留 Host 防 DNS 重绑定与本地占位令牌校验）。
- **双路由模式（BYOK 粘性轮转 & Hosted Relay）**：
  - `byok`（本地多 Key 池）：在 `proxy.upstreams.<protocol>.apiKeys` 或成员 `api.credentials` 配置多个密钥后，按任务/会话做 Prompt Cache 粘性路由；遇到 `429`/额度错误时自动记录 `Retry-After` 冷却并无缝切换下一个健康密钥。
  - `relay`（托管中转）：配置 `proxy.relay.url` 与鉴权令牌后，自动附加 `x-lemma-task-id`、`x-lemma-session-id`、`x-lemma-member` 与 `Authorization` 请求头转发至远端中转池。
- **CLI 流量接管（`captureCli`）**：启动 `claude`、`codex`、`gemini` 子进程时临时注入 `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` / `GOOGLE_GEMINI_BASE_URL` 与本地占位令牌，不修改用户全局 `~/.claude` / `~/.codex` / `~/.gemini` 配置。
- **出站脱敏与实时预算熔断**：发送上游前使用 HMAC 确定性占位符（`{{LEMMA_SECRET_*}}`）脱敏 API Key、私钥、`.env` 凭据与连接串密码（保持 Prompt Cache 命中）；同时实时提取 SSE/JSON 用量写入 `CostLedger` / `RunBudget`，超出 `budget.perRunUsd` 直接在代理层返回 `429` 熔断。

```jsonc
{
  "proxy": {
    "enabled": true,
    "mode": "byok", // 或 "relay"
    "captureCli": { "claude": true, "codex": true, "gemini": true },
    "sticky": { "enabled": true, "ttlSeconds": 300, "cooldownSeconds": 60 },
    "redact": { "enabled": true, "restoreInResponse": false, "allowlist": [] },
    "upstreams": {
      "anthropic": { "baseUrl": "https://api.anthropic.com", "apiKeys": [] },
      "openai": { "baseUrl": "https://api.openai.com", "apiKeys": [] },
      "gemini": { "baseUrl": "https://generativelanguage.googleapis.com", "apiKeys": [] }
    }
  }
}
```

## 可视化分析

<!-- BENCH_START -->
以下 5 张可视化图表由 `npm run bench:chart`（[render-bench-charts.mjs](scripts/render-bench-charts.mjs)）扫描实测 JSON 自动生成。如果你刚接触 Lemma，看前 3 张即可了解它“**能干什么、省不省 Token、怎么工作**”；详细原始批次数值表见 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)（[六维评测规范](docs/benchmarks/evaluation-spec.md)）。

### 1. 场景能力与交付质量：比普通 AI 强在哪里？

![能力边界与交付质量对比](docs/assets/bench-capability-quality.svg)

### 2. Token 使用量、耗时与成本真相：多 Agent 会更贵吗？

![Token 使用量、耗时与成本真相](docs/assets/bench-token-economics.svg)

### 3. 自适应路由与工程防线流转机制

![Lemma Adaptive 自适应路由架构](docs/assets/bench-architecture-flow.svg)

### 4. 人机协同体验、异构生态与评测可信度边界

![人机协同体验、异构生态与评测可信度边界](docs/assets/bench-trust-ux-ecosystem.svg)

### 5. 不同场景怎么选配最划算？

| 你的场景 | 推荐配比 | 预期表现与参考花费 |
|---|---|---|
| **日常敏捷开发 / 严格控预算** | 全栈 `deepseek-flash` | 单文件约 **$0.0006**、复杂多模块约 **$0.041**；全压测 **69%** 过关、隐藏测试 **79%** |
| **核心架构 / 跨分支重型开发** | `v4-pro` 主控与盲审 + `flash` 编码 | 多模块并行集成 **100%** 全通、标准工程题 **89%**（完整全集 **85%**，单题均值 **$0.095**） |
| **已有 Claude / Codex / Gemini 订阅** | 本机 CLI 混编（角色可配回退链） | 直接复用本地 CLI 工具链，受 `beforeTool` 路径锁、盲审与人类 `/apply` 审批同等保护 |

### 6. 核心机制 1v1 独立消融证明（给技术评审的可控开关实验）

![核心机制独立消融对照](docs/assets/bench-mechanisms-ablation.svg)

> 更多技术细节（同分母 Core 演进对比、全系统配置矩阵、四大机制数值明细、上下文与六维工程回归）：[完整评测记录](docs/benchmarks/tiered-coding-evaluation.md)。
<!-- BENCH_END -->

## 测试与评测

```bash
npm run typecheck          # TypeScript 类型检查
npm run test:proxy         # 本地代理网关、多 Key 轮转、脱敏与预算熔断离线测试
npm test                   # 全量离线集成测试（不消耗真实 API）
npm run bench:coding       # 分层编码基准与消融（加 -- --real 使用真实模型）
npm run bench:ood -- --manifest <swebench.jsonl> --count 30 --seed 42  # 外部仓库 OOD 分层抽样盲测
npm run bench:chart        # 扫描 data/benchmarks/ 刷新 SVG 图表与评测档案
```

详细数据与评测文档：[评测规范](docs/benchmarks/evaluation-spec.md) · [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md) · [上下文裁剪记录](docs/benchmarks/initial-context-ablation.md) · [自定义成员说明](docs/custom-agents.md)

## 构建与发布（npm · [`lemma-agent`](https://www.npmjs.com/package/lemma-agent)）

- **打包结构**：[tsconfig.build.json](tsconfig.build.json) 启用 `rewriteRelativeImportExtensions` 将 `src/` 编译为 `dist/*.js`，由 [bin/lemma.mjs](bin/lemma.mjs) 对外暴露全局命令 `lemma`；`package.json` 的 `files` 仅包含 `bin/`、`dist/`、`web/`、`README.md` 与 `package.json`。
- **发包配置**：`publishConfig.registry` 已固定为 `https://registry.npmjs.org/`（避免误发至只读镜像），发包需账号已启用 2FA（或配置免 2FA 的 Granular Access Token）。

```bash
npm run build              # 清理并编译 src/ -> dist/
npm run prepack            # 依次执行 typecheck 与 build
npm pack --dry-run         # 预览待发布压缩包内容
npm login --registry=https://registry.npmjs.org/
npm publish                # 自动触发 prepack 并发布到 npmjs.org
```
