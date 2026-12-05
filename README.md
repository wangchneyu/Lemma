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
| **小改也走完整编排，协调税比写代码还贵** | **V3 零 Token 路由 + 自适应快慢双通路**<br>内置零 Token 1-hop Ego-Graph + 只读 AST 控制流/定位探针路由器（`route_coding_task` 工具、Git `HEAD + 脏文件` 内存缓存）；`/fast --auto` 联动 `/profile` 档位自动分流，简单单文件预内联目标文件直出并复用 `HEAD` | 消除简单任务的编排开销，10 仓跨语言实证 AUDC 显著超越纯 Prompt 基线 |
| **执行者"既当运动员又当裁判"，自述掩盖边界 bug** | **剥离自述的客观盲审（Blind Review）**<br>`reviewer: { member, blind: true }` 屏蔽执行者总结，由 [task-workflow.ts](src/task-workflow.ts) 预内联客观 `git_diff` 并 `readonly: true` 直接复用原 worktree（零新建审查副本），一次往返结构化裁决返工 | 消灭虚假通过，显著提升中大型算法/边界任务闭环通过率 |
| **靠 Prompt 约束“别改测试目录”形同虚设** | **工具层硬契约拦截（API Scope Guardrails）**<br>任务级 `scope: { allow, forbid }` 在工具执行前（`beforeTool`）物理拒绝越界 `write`/`edit`，叠加收尾硬校验与写后即时语法诊断 | 真实多模块压测连续拦截越界篡改并驱动模型自愈（`selfHealed`） |
| **模型推理中途偷懒提前结束、或死循环卡死** | **Pre-Flight Gate 门禁 + 心跳/死循环熔断（评测 Harness）**<br>交卷前强制校验所有子任务状态、非空 `git_diff`、联合集成落盘与本地语法检查；连续两次同参数报错立即熔断 `LOOP_DETECTED`，活跃流式推理期间心跳延展 | 杜绝提前交卷（`PREMATURE_STOP`）与工具死循环空转 |
| **并行改完代码手动合并冲突灾难** | **多 Worktree 三方联合集成（`wait: true`）**<br>并行任务在独立 Git worktree 推进，通过 `integrate_changes(..., wait: true)` 基于 Pi Durable `sleep`/`checkpoint` 原生阻塞完成三方合流、`autonomy.checks` 联合测试与 `repair_integration` | 将冲突检测与联合验证收束至独立可回退集成分支 |
| **跑一半崩溃丢状态、或 CLI / API 混用割裂** | **Durable 持久化 + 异构 CLI/API 混编 + 人工闸门**<br>全量状态与 `lemma.delivery.v1` 结构化交接（按需分页 `read_result`）存于 Pi Durable + SQLite；支持重推理总控 + 高吞吐 Flash + 本机 CLI 混编；合并与推送由终端人类拍板 | 进程中断后可通过 `/task inspect\|resume\|supply\|reassign` 无损续接 |

### 生态位对比：为什么选 Lemma？

| 维度 | 单个编码 CLI | 桌面多开工作台（ADE） | **Lemma（引理）** |
|---|---|---|---|
| **协作方式** | 1 人 ↔ 1 个 Agent | 1 人同时盯 N 个独立窗口、手动拆单 | **1 人 → 总控 → DAG 团队协同**（拆单、并行、盲审、集成） |
| **可靠性与持久化** | 会话中断易丢上下文 | 依赖前端/PTY 存活 | **Pi Durable 状态机 + SQLite**（断点续跑 + 跨会话仓库记忆） |
| **代码合并** | 手动合并或直接改工作区 | 独立 worktree + 人工逐个合并 | **独立 worktree + 三方联合集成检查 + 人工拍板合并** |
| **模型与限流** | 绑定单一订阅或单一厂商 | 手动查看额度并切号 | **内置本地统一网关**（多 Key 粘性轮转、429 冷却降级、跨协议桥接、出站脱敏） |

> 核心架构图示、消融对照见下方**可视化分析**，完整数据记录见 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)。

## 60 秒快速开始

- **环境要求**：Node.js ≥ 22.19、Git（worktree 隔离需要）；Windows 建议使用 Windows Terminal + PowerShell 7。
- **成员支持**：Claude / Codex / Gemini 本机 CLI（提前各自登录），以及任意 OpenAI / Anthropic 兼容 API（DeepSeek、GLM、Kimi、中转站，见 [成员使用说明](docs/custom-agents.md)）。

```bash
# 1. 全局安装（国内镜像若未同步可加 --registry=https://registry.npmjs.org/）
npm install -g lemma-agent

# 2. 进入任意项目目录启动（自动打开 ⊢ 终端与本地后台网页，零污染集中隔离数据至 ~/.lemma/）
cd your-project && lemma

# 3. 首次使用执行底栏向导 /onboarding，↑↓ 选择服务商或导入多把 Key 组成防 429 池即可开干！
```

<details>
<summary>其他启动方式与源码开发命令（npx / --project / --resume / npm start）</summary>

```bash
npx lemma-agent                    # 免安装直接运行
lemma doctor                       # 一键体检 Git / gh / Docker / 成员密钥 / Repo Map 与混编建议
lemma --profile=strict             # 切换场景档位：economy（省钱）/ strict（严审）/ overnight（无人值守）
lemma --issues=12,15 --draft-pr    # 夜间无人值守批量执行多个 Issue 并生成汇总晨间简报
lemma --resume <sessionId>         # 恢复指定历史会话（退出 TUI 后也会打印恢复命令）
lemma projects                     # 查看本机已纳管项目清单
lemma --project=<编号|名称|路径>    # 直达指定项目（--no-web 关网页 · --plain 纯文本）

# 源码开发模式（Node 原生 TypeScript 直跑）
git clone https://github.com/wangchneyu/Lemma.git pi-agent
cd pi-agent && npm install && npm start
```

</details>

> **零明文泄漏安全约定**：API Key 与 Relay Token 通过掩码输入加密/隔离保存在 `~/.lemma/credentials.json`，配置文件与后台接口仅保留引用。

## 终端速查

| 类别 | 常用命令与快捷键 |
|---|---|
| 引导与诊断 | `/onboarding`（多 Key 轮转池 / 云端托管 / 跨协议桥接） `/doctor` `/profile [economy\|strict\|overnight]` `/setup` `/model`（`Ctrl+L`） |
| 会话与记忆 | `/clear` `/resume`（`Ctrl+K`） `/new` `/sessions` `/session new\|use\|rename` `/memory [list\|add\|forget\|clear]` `/learn [promote [--sync]]` |
| 任务与协作 | `/fast [--auto] [--review] [成员ID\|readonly] <任务>` `/issue <ref> \| batch <refs...>` `/tasks` `/ready` `/jobs` `/task inspect\|resume\|supply\|reassign\|cancel` `/goal` |
| 改动与 PR | `/changes` `/diff <ID>` `/apply [ID\|all]` `/pr [<ID> \| sync <PR#>]` `/drop <ID>` `/clean` `/integrate create\|list\|show\|rerun\|repair\|cancel` |
| 成员与规范 | `/agents` `/agent add\|edit\|enable\|disable\|model\|key` `/tool` `/mcp` `/rules [init\|sync]` `/limits edit` |
| 快捷操作 | `Enter` 发送 · `Ctrl+J` 换行 · 滚轮/`PgUp`/`PgDn` 翻阅 · `Alt+End` 回最新 · `Ctrl+K` 会话 · `Ctrl+L` 模型 · `Alt+C` 关系树 · `Ctrl+T` 任务面板 · `Ctrl+E` 展开输出 · `Alt+T` 思考块 · `/exit` 干净退屏 |

## 本地后台网页

网页与终端共享同一套 Harness 状态（仅监听 `127.0.0.1` 并校验 Host/Origin，不可跨站控制）：

- **总览与项目**：总览页实时展示**本地代理网关观测**（TTFT/TPS 中位、缓存命中率、通道健康与 429 冷却倒计时、脱敏审计与本机发现账号）和 CLI 运行子状态（等待输入/需登录/触发限流）；项目页含四格控制台、自适应分工看板、目标与角色分工。
- **Git 工作台 (`#/changes`)**：GitLens 风格多仓库地铁提交图谱、Diff 代码行 `+` **行级批注一键打回修改**、**质量证据链徽章**（盲审通过/打回、对抗通过、Monitor 升档、集成状态）、**Draft PR / 同步 PR 反馈 / 沉淀经验到 RULES.md**、以及受控推送人工闸门。
- **可观测与设置**：任务图谱 (`#/dag`)、协作时间线 (`#/topology`)、运行记录、派工明细、成员会话、用量、成员、Agent 规范扫描，以及含首次引导弹窗的配置面板。
- **可选容器沙盒 & 大仓代码地图**：支持 `isolation.sandbox`（Docker 无特权断网容器执行测试）、跨语言依赖图 `repo_map` + TS/JS 词法去噪检索（`find_symbol`），以及 `pnpm/npm/Cargo/go.work` Monorepo 子包定向诊断（`check_diagnostics`）。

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
