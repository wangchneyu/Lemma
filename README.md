<!-- BRAND_START -->
<div align="center">

<img src="docs/assets/logo.webp" alt="Lemma Logo" width="112" />

<h1>Lemma</h1>

<p><strong>把复杂目标，化为可验证的每一步。</strong></p>

<img src="docs/assets/bench-badges.svg" alt="Lemma 核心动态指标徽章" />

</div>
<!-- BRAND_END -->

**Lemma（引理）是一个延续 [Pi](https://earendil.com/posts/pi-1-0/) 与 [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) 工程哲学的本地优先多智能体研发工作台（Multi-Agent Coding Harness）。**

> **不做“角色扮演聊天群”，也不做泛化通用多 Agent 框架。**  
> 真实代码仓库里唯一能被机器客观验证的，是 Git 分支隔离、依赖拓扑、Diff 行数、自动化测试与可执行反例。Lemma 将 Claude / Codex / Gemini CLI 与任意兼容 API 组织成受物理契约约束的研发小队，把所有思考过程、失败恢复与花费状态持久化在 SQLite 中——**既可无头跑在终端里，也可通过独立可视化外壳 `/workspace` 直接发令、对比竞速并拍板合并。**

## 4 个核心原语（The 4 Primitives）

| 原语 | 解决的真实痛点 | Lemma 的确定性机制 |
|---|---|---|
| **1. Route**<br>V3 零 Token 拓扑路由 | 小改动也走完整编排，协调税比写代码还贵 | 零模型调用先跑 `1-hop Ego-Graph` + 只读 AST 控制流探针（`route_coding_task` + Git `HEAD` 内存缓存），按风险直通快路、挂载盲审或升级全量编排 |
| **2. Race & Isolate**<br>并行 Best-of-N Worktree 竞速 | 单模型遇到难 Bug 容易钻牛角尖或写出膨胀补丁 | `race_coding_task` 在 2~3 个物理隔离 Git Worktree 中并行探索，按**自动验收通过 > 最小 Diff > 更低花费**客观淘汰并清理落选分支 |
| **3. Adversarial Review**<br>黑盒盲审 + 可执行只读反例 | 执行者自述掩盖回归；同源模型互相礼貌放水 | 盲审剥离执行者自述、只审客观 `git diff`；自动识别同源模型家族并切入对抗模式，**可执行只读反例探针**失败时强制将 `accept` 翻转为 `rework` |
| **4. Human Gate & Portability**<br>联合集成 + 人类闸门 + 会话所有权 | 私自改乱主目录、多分支合冲突、被云端黑盒锁定 | 多分支经 `integrate_changes` 联合测试，主工作区仅在人工 `/apply` 或点击确认后合入；支持 `/export [md\|json]` 导出零锁定 `lemma.session.v1` 记录 |

<div align="center">
  <img src="docs/assets/workspace-preview.png" alt="Lemma Workspace 可视化研发外壳" width="920" />
  <p><sub>独立可视化研发外壳（<code>http://127.0.0.1:8787/workspace</code>）：4 步协作闭环条 · 人话版决策解读 · 并行竞速对比 · 行级彩色 Diff &amp; 人类合并闸门</sub></p>
</div>

### 架构边界：厚内核 × 薄外壳

- **执行内核（Core / CLI）**：Pi Durable 状态机、前缀缓存友好的极简系统提示（`Progressive Disclosure` + `get_workflow_guide`）、`beforeTool` 路径契约（`scope: { allow, forbid }`）、死循环熔断与预算硬上限。
- **双网页分工**：
  - **`/workspace`（研发操作外壳）**：面向日常开发的三栏工作区（智能路由 / 单跳快路 / 并行竞速 / 全量编排一键发令、实时决策卡片、任务分工板、5 项能力互动指南、彩色 Diff 审阅与 Commit/PR 草稿）。
  - **`/`（只读运营观测后台）**：本地统一模型代理网关观测（TTFT/TPS、Prompt Cache 命中率、429 冷却）、GitLens 提交图谱、DAG 拓扑与协作时间线。

> 完整消融对照与评测数据见下方**可视化分析**与 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)。

## 30 秒快速开始

- **环境要求**：Windows 10/11（应用安装器）或 Node.js ≥ 22.19（npm 渠道 / 无头模式）、Git（worktree 隔离需要）。
- **成员支持**：Claude / Codex / Gemini 本机 CLI（提前各自登录），以及任意 OpenAI / Anthropic 兼容 API（DeepSeek、GLM、Kimi、中转站，见 [成员使用说明](docs/custom-agents.md)）。

### 方式一：桌面应用（推荐）

从 [GitHub Releases](https://github.com/wangchneyu/Lemma/releases) 下载 `Lemma Setup x.y.z.exe` 安装：

- 安装后双击图标即启动（**托盘常驻**：关闭窗口不退出任务，托盘菜单可恢复窗口 / 打开项目 / 暂停自动协作 / 彻底退出）；
- 首次启动直接进入 `/workspace` 网页引导（配置总调度模型、API Key / 多 Key 轮转池、本机 CLI 成员），**全程无需终端**；
- 安装器版支持自动更新（GitHub Releases）。未签名安装包首次运行会有 SmartScreen “未知发布者”提醒，点“更多信息 → 仍要运行”即可。

### 方式二：npm 全局安装

```bash
# 1. 全局安装（国内镜像若未同步可加 --registry=https://registry.npmjs.org/）
npm install -g lemma-agent

# 2. 进入任意项目目录
cd your-project && lemma
```

`lemma` 默认拉起桌面应用（托盘 + 本地服务 + `/workspace`）；环境里没有 Electron 时自动降级为“本地服务 + 默认浏览器打开 `/workspace`”。托盘菜单的“打开项目…”与工作区内的项目切换都能直接跳入项目。

<details>
<summary>无头 / CI 批处理与源码开发命令</summary>

```bash
# 无头批处理：检测到运行中的 Lemma 应用时直接投递到同一会话账本；否则本地直跑后退出
lemma --headless "任务"             # 单次任务（不带 --headless 的字符串参数同样走无头）
lemma --issue=#42                  # 无人值守导入 Issue 并闭环执行
lemma --issues=12,15 --draft-pr    # 夜间无人值守批量执行多个 Issue 并生成晨间简报
lemma --pr-sync=<PR#|URL> [--push-fix]  # 拉取 PR Review 意见与 CI 失败日志并处理
lemma doctor                       # 一键体检 Git / gh / Docker / 成员密钥 / Repo Map 与混编建议
lemma projects                     # 查看本机已纳管项目清单
lemma --project=<编号|名称|路径>    # 直达指定项目

# 源码开发模式（Node 原生 TypeScript 直跑）
git clone https://github.com/wangchneyu/Lemma.git pi-agent
cd pi-agent && npm install && npm start      # 等价于 node bin/lemma.mjs
npm run dist:app                              # 构建 Windows 安装器（release/）
```

</details>

> **零明文泄漏安全约定**：API Key 与 Relay Token 通过掩码输入加密/隔离保存在 `~/.lemma/credentials.json`，配置文件与后台接口仅保留引用。

## 工作区速查

应用内所有操作都通过 `/workspace` 完成（对话输入框旁的模式选择 + 决策卡片 + 任务分工板 + 审阅区）：

| 类别 | 入口 |
|---|---|
| 引导与诊断 | 首次启动引导页（总调度模型 / 多 Key 轮转池 / 跨协议桥接） · 设置面板里的档位（economy / strict / overnight）与成员管理 · 右下角“体检” |
| 会话与导出 | 左上角对话列表（新建 / 切换 / 重命名） · 顶部工具栏导出 `lemma.session.v1` · 能力指南里的记忆与仓库规范 |
| 任务与协作 | 输入框模式：智能路由 / 单跳快路 / 并行竞速 / 全量编排 · 任务分工板 · “就绪队列”与“暂停自动协作”（托盘菜单同项） |
| 改动与 PR | 顶部“审阅”栏：彩色 Diff / 并排视图 / 行批注 · 确认合并到主目录 · 丢弃 · Draft PR 草稿 · 联合集成 |
| 成员与规范 | 设置面板成员编辑 / 渠道与密钥 / MCP 工具 / 项目规则同步 |

<details>
<summary>旧版终端命令（兼容参考，已非默认入口）</summary>

底层 REPL/TUI 代码保留用于排障，但不再从 `lemma` 入口进入。以下命令可在 `/workspace` 找到对应操作，或通过 API 完成：

| 类别 | 命令 |
|---|---|
| 引导与诊断 | `/onboarding` `/doctor` `/profile [economy\|strict\|overnight]` `/setup` `/model` `/web` |
| 会话与导出 | `/clear` `/resume` `/export [md\|json]` `/memory` `/learn` |
| 任务与协作 | `/fast` `/issue` `/tasks` `/ready` `/jobs` `/task` `/goal` |
| 改动与 PR | `/changes` `/diff` `/apply` `/pr` `/drop` `/clean` `/integrate` |
| 成员与规范 | `/agents` `/agent` `/tool` `/mcp` `/rules` `/limits` |

</details>

## 本地统一模型代理网关（可选）

启用 `proxy`（可通过 `/onboarding` 一键开启）后，Lemma 在 `127.0.0.1:8787` 挂载统一模型代理网关（`--no-web` 或单轮命令模式下自动使用独立回环端口）：

- **多通道路由与跨协议故障切换（`proxy.groups`）**：支持 `rotate`（按会话 Prompt Cache 粘性轮转 + SHA-256 哈希落盘）与 `order`（主备容灾）；主上游遇 `429` 自动记录 `Retry-After` 冷却，支持同类多 Key 切换或**跨协议降级**（如 Anthropic 主通道 429 自动降级至 DeepSeek/OpenAI 兼容渠道）。
- **轻量协议桥接 & 模型映射（`anthropicBridge` / `modelMap` / `compactModel`）**：支持用 OpenAI 兼容 API（如 DeepSeek、GLM、Kimi）无缝驱动本机 Claude CLI，支持保留 `tool_use` SSE 流及压缩请求降级到轻量模型，并自动在 400 签名报错时剥离跨渠道思考签名重发。
- **本机账号发现 & 出站防泄密（`mask` / `warn` / `block`）**：自动识别 `~/.claude`、`~/.codex`、`~/.gemini`、`.env`（绝不暴露明文）；请求出站前通过 HMAC 占位符脱敏 API Key、私钥与连接串密码；超出 `budget.perRunUsd` 直接在代理层返回 `429` 熔断。
- **Hosted Relay & `/proxy/member/<kind>`**：支持接入云端托管平台，单一 Token 驱动全部 CLI/API 成员并按通道汇总花费。

```jsonc
{
  "proxy": {
    "enabled": true,
    "mode": "byok", // 或 "relay"
    "captureCli": { "claude": true, "codex": true, "gemini": true },
    "sticky": { "enabled": true, "ttlSeconds": 300, "cooldownSeconds": 60 },
    "redact": { "enabled": true, "action": "mask", "restoreInResponse": false, "allowlist": [] },
    "groups": {
      "anthropic": {
        "strategy": "order",
        "targets": [
          { "name": "claude-main", "protocol": "anthropic" },
          { "name": "deepseek-backup", "protocol": "openai", "baseUrl": "https://api.deepseek.com", "model": "deepseek-chat" }
        ]
      }
    }
  }
}
```

## 模型与成员选配建议

| 场景 | 推荐配比 | 预期表现与说明 |
|---|---|---|
| **日常敏捷开发 / 严格控预算（`/profile economy`）** | `deepseek-flash` / `deepseek-chat` | 单文件快路 **2 req / 4–5s**、P7 全集 **13/13 (100%，隐测 24/24)**、自建 OOD **3/3 (100%)**；大型跨包 Monorepo 建议按[能力边界规范](docs/benchmarks/capability-boundaries.md)升级强模型总控 |
| **核心架构 / 跨分支严审（`/profile strict`）** | `v4-pro` / `Claude` 主控与盲审 + `flash`/`chat` 编码 | Stage D（`v4-pro` 异构实测，5 题 9 隐测）：**5/5 (100%，路由 100%，Tier 3 集成 2/2)**；小范围 100 行内任务推荐走 `--profile=economy` 快路避免对简单题支付高模型编排税 |
| **夜间异步批量交付（`/profile overnight`）** | `--issues=12,15 --draft-pr` | 队列按序隔离执行多个 Issue、自动生成汇总 `MORNING-BRIEF.md` 与带盲审/对抗证据链的 Draft PR，支持 `/pr sync` 拉取 Review & 失败 CI 日志修复 |
| **已有 Claude / Codex / Gemini 订阅** | 本机 CLI 混编（支持 `lemma doctor` 自检） | 直接复用本地 CLI 工具链，受 `beforeTool` 路径锁、盲审、可选 Docker 断网沙盒与人类 `/apply` 审批同等保护 |

## 可视化分析

<!-- BENCH_START -->
以下 9 张可视化图表由 `npm run bench:chart`（[render-bench-charts.mjs](scripts/render-bench-charts.mjs)）扫描实测 JSON 自动生成，完整覆盖 **分层交付质量、Token/费用真相、单跳快路消融、外部 OOD 与公开 SWE-bench 盲测、四大机制独立消融、架构演进与全批次全景矩阵**；详细原始数值表见 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)（[六维评测规范](docs/benchmarks/evaluation-spec.md)）。

### 1. 场景能力与交付质量：比普通 AI 强在哪里？

![能力边界与交付质量对比](docs/assets/bench-capability-quality.svg)

### 2. Token 使用量、耗时与成本真相：多 Agent 会更贵吗？

![Token 使用量、耗时与成本真相](docs/assets/bench-token-economics.svg)

### 3. Tier 1 单跳快路 1v1 消融实测

![Tier 1 单跳快路消融](docs/assets/bench-tier1-fastpath.svg)

### 4. 外部仓库 OOD、公开 SWE-bench_Multilingual 盲测与三区能力边界

![外部 OOD 与公开 SWE-bench 盲测及能力边界](docs/assets/bench-ood-swebench.svg)

### 5. 核心机制 1v1 独立消融证明（可控开关实验）

![核心机制独立消融对照](docs/assets/bench-mechanisms-ablation.svg)

### 6. 架构多轮迭代演进与完整批次实测矩阵

![P1 至最新批次优化演进](docs/assets/bench-p1-optimization.svg)

![完整实测批次全景对比矩阵](docs/assets/bench-ablation-matrix.svg)

### 7. 自适应路由架构与人机协同可信度边界

![Lemma Adaptive 自适应路由架构](docs/assets/bench-architecture-flow.svg)

![人机协同体验、异构生态与评测可信度边界](docs/assets/bench-trust-ux-ecosystem.svg)

> 更多技术细节（同分母 Core 演进对比、全系统配置矩阵、四大机制数值明细、上下文与六维工程回归）：[完整评测记录](docs/benchmarks/tiered-coding-evaluation.md) · **能力适用区与模型边界规范**：[capability-boundaries.md](docs/benchmarks/capability-boundaries.md)。
<!-- BENCH_END -->

### 8. 零 Token 路由实证（公开 SWE-bench 10 仓双语言 `n=51` · `6.63×` 成本梯度）

在 `18` 道 JS/TS + `33` 道 Python 公开 SWE-bench 实例（`102` 条真实 `deepseek-chat` vs `deepseek-reasoner` 双臂轨迹）上，采用与 RouteLLM 对齐的全预算边际性价比分位数扫描，严格比较零 Token 代码图/AST 特征与纯 Prompt 特征的折外（10-Fold LORO）及跨语言 Zero-Shot 迁移效果：

![V3 零 Token AST 与 Ego-Graph 路由评测](docs/assets/bench-icml-step7-v3-ast-probe.png)

| 路由器 | 10-Fold LORO Strict AUDC ↑ | 95% Bootstrap CI | LORO Regret ↓ | 跨语言 Zero-Shot AUDC ↑ (`Py ↔ JS/TS`) |
|---|---:|:---:|---:|---:|
| **Oracle Upper Bound** | **46.50%** | `[32.95, 60.22]` | `0.00` | **46.50%** |
| **V3 Ego+AST-Only (13d)** | **34.38%** | `[23.40, 48.88]` | **12.12** | `23.10%` |
| **V3 Ego+AST+Prompt (19d)** | `33.02%` | `[21.59, 46.27]` | `13.48` | **28.00%** |
| **V2 Ego+Prompt (13d)** | `22.89%` | `[13.59, 36.09]` | `23.61` | `19.36%` |
| **Prompt-Only (RouteLLM, 6d)** | `20.70%` | `[12.46, 34.71]` | `25.80` | `16.83%` |

- **10-Fold 跨仓库泛化**：`V3 Ego+AST-Only` 比 `Prompt-Only` 提升 **`+13.68 AUDC pts`**（配对 Bootstrap 单侧 $p = 0.007$），Regret 减半；对比 `V2 Ego-Only`（`22.20%`）提升 **`+12.18 pts`**（$p < 0.0005$）。
- **跨语言 Zero-Shot 迁移**：`V3 Ego+AST+Prompt` 达到 `28.00%` vs `Prompt-Only` `16.83%`（**`+11.17 pts`**，$p = 0.0035$）。详情见 [V3 零 Token 路由实证](docs/benchmarks/icml-step7-v3-ast-probe-study.md) 与 [高成本梯度研究记录](docs/benchmarks/icml-step6-cost-contrast-study.md)。

## 测试与评测

```bash
npm run typecheck          # TypeScript 类型检查
npm run test:proxy         # 本地代理网关、多 Key 轮转、脱敏与预算熔断离线测试
npm test                   # 全量离线集成测试（不消耗真实 API）
npm run bench:coding       # 分层编码基准与消融（加 -- --real 使用真实模型）
npm run bench:ood -- --manifest <swebench.jsonl> --count 30 --seed 42  # 外部仓库 OOD 分层抽样盲测
npm run bench:chart        # 扫描 data/benchmarks/ 刷新 SVG 图表与评测档案
```

详细数据与评测文档：[能力边界规范](docs/benchmarks/capability-boundaries.md) · [评测规范](docs/benchmarks/evaluation-spec.md) · [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md) · [V3 零 Token 路由实证](docs/benchmarks/icml-step7-v3-ast-probe-study.md) · [上下文裁剪记录](docs/benchmarks/initial-context-ablation.md) · [自定义成员说明](docs/custom-agents.md)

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
