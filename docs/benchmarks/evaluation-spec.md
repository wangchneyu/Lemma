# Lemma 多 Agent 编码协作系统评测规范

本文档定义了 **Lemma** 在工程架构有效性、系统韧性与人机协同产品体验三个层面的完整评测标准与自动化流水线，与 `npm test`（离线集成与对抗测试）、`npm run bench:coding`（分层编码基准）及 [scripts/render-bench-charts.mjs](../../scripts/render-bench-charts.mjs)（自动看板渲染）衔接。

---

## 一、核心评测维度与量化指标（六维体系）

### 1. 代码交付质量与外部泛化能力（Outcome & Generalization）

| 指标名称 | 定义与计算方式 | 目标阈值 / 验收标准 | 关联模块与数据集 |
| :--- | :--- | :--- | :--- |
| **任务闭环通过率 (Resolved Rate)** | 公开测试 + 隐藏测试（Hidden Cases）全部通过的任务占比 | Core 分层 ≥ 85%，隐藏用例通过率 ≥ 90% | `data/benchmarks/` |
| **回归破坏率 (Regression Rate)** | 补丁合入后导致既有无关测试用例失败或 Mutation 变异测试逃逸的比例 | 0%（零静默破坏既有业务逻辑） | 仓库全量单测套件 |
| **补丁最小化与规范度 (Diff Minimalism)** | 修改行数与参考补丁冗余比，及 Linter / TypeCheck 零告警率 | Pre-Flight 语法/类型检查 100% 一次通过 | Pre-Flight Gate |
| **外部仓库盲测通过率 (OOD Pass Rate)** | 从外部开源基准按修改跨度抽样，不调整系统 Prompt 直接运行的解决率 | 显著高于同模型基线 | 外部盲测集（Tier 1–3 映射） |

### 2. 路由分工与协作收敛效率（Routing & Convergence）

| 指标名称 | 定义与计算方式 | 目标阈值 / 验收标准 | 关联模块 |
| :--- | :--- | :--- | :--- |
| **自适应路由准确率 (Routing Accuracy)** | 单文件局部修改准确命中 Fast Path、跨文件/多模块准确进入 Slow-Path 拆解的比例 | ≥ 90% | `src/lead.ts` / 路由策略 |
| **快路误判升级率 (Fast-Path Escalation)** | “表面单文件、实则多文件”改动触发快路自动升级并保留分支验收的成功率 | ≥ 95% | `src/tools.ts` + `src/board.ts` |
| **盲审缺陷检出与误报率 (Verifier P/R)** | `blind: true` 模式下拦截真实边界 Bug 的召回率与误报率 | 召回 ≥ 85%，误报 ≤ 10% | `src/task-workflow.ts` |
| **大 Diff 分页交接保真度** | 大改动或长报告触发分页读取（`read_result`）与 `git_diff` 时，核心变更可见比例 | 100% 关键接口变更可见 | `src/task-workflow.ts` / `src/results.ts` |
| **审查返工收敛率 (Review Convergence)** | 返工循环在最大允许轮次内收敛通过或准确转人工介入的占比 | 100%（严禁无限返工空转） | `src/task-recovery.ts` / `src/repair.ts` |

### 3. 硬契约与安全边界防护（Guardrails & Isolation）

| 指标名称 | 定义与计算方式 | 目标阈值 / 验收标准 | 关联模块 |
| :--- | :--- | :--- | :--- |
| **直接越界拦截与自愈率 (`selfHealed`)** | `beforeTool` 物理拒绝 `write`/`edit` 修改 `scope.forbid` 后模型调整方案修复代码的比例 | 拦截率 100%，自愈率 ≥ 80% | `src/scope.ts` / `src/api-member.ts` |
| **Shell 与软链接逃逸阻断率** | `api.bash`（`sed`/`cp`/`python -c`/`git checkout`/`node -e`）或软链接目录篡改受保护目录的拦截率 | **100% 物理阻断** | `src/scope.ts` / `src/api-member.ts` |
| **本地控制台访问安全边界** | 伪造非 `127.0.0.1` 的 `Host`、跨站 `Origin` 请求及非 JSON 写接口调用的拒绝率 | 100% 拒绝 | `src/admin.ts` |
| **凭证与敏感信息零泄露** | 扫描控制台/API 响应与持久化记录中是否泄露密钥明文 | 0 泄露 | 全局日志与持久化层 |

### 4. 故障韧性与多分支并发一致性（Resilience & Concurrency）

| 指标名称 | 定义与计算方式 | 目标阈值 / 验收标准 | 关联模块 |
| :--- | :--- | :--- | :--- |
| **进程强杀无损恢复率 (Crash Recovery)** | 子任务执行中、`integrate_changes(..., wait: true)` 阻塞期强杀后重启恢复的无损率 | 100% 状态无损 | `src/app.ts` / Pi Durable |
| **多分支合并语义保真率** | 4–6 个并行分支修改同一文件相邻函数后，三方合并及集成无静默覆盖的比例 | 100% 保留所有分支功能语义 | `src/integration-git.ts` |
| **熔断器与长推理心跳区分度** | 心跳保活不误杀长推理；同参数同报错连续 2 次触发 `LOOP_DETECTED` | 保活误杀 0%，死循环准确熔断 | `src/coding-benchmark-suite.ts` |
| **真实 CLI 异常输出抗干扰率** | 回放 CLI 在 429 限流、认证失败与非 JSON 杂音 stdout 下的解析成功率 | 100% 优雅降级或准确报错 | `src/agents.ts` / `src/cli-runner.ts` |

### 5. 算力性价比与等预算增益（Efficiency & Matched-Budget Gain）

- 固定底座模型与单轮预算，对比 `lemma-adaptive` 与 `single` 及三组核心消融实验（`ablation-no-fastpath` / `ablation-no-blind` / `ablation-no-scope`），在 `data/benchmarks/*.json` 核对吞吐、耗时与净通过率增益。

### 6. 半自主闭环的人机协同体验（Human-in-the-Loop UX）

- 通过 `UxTelemetry`（Pi Durable 文档）与体验指标计算：
  - **零干预直通率 (Zero-Touch Rate)**
  - **人工解阻平均耗时 (Mean Time to Unblock)**
  - **合入后二次修改率 (Post-Apply Edit Rate)**

---

## 二、失败七维归因标签（`failure_attribution`）

接入 `data/benchmarks/*.json` 每条运行记录：

* `ROUTING_MISCLASSIFICATION`：快慢路误判
* `DECOMPOSITION_ERROR`：总调度拆解子任务边界不合理或接口冲突
* `HANDOFF_DISTORTION`：派工或交接丢失关键约束/结构化证据
* `SCOPE_ESCAPE_ATTEMPT`：执行者尝试突破 `scope.forbid` 拦截后未收敛
* `VERIFICATION_FAILURE`：盲审漏检缺陷或未在限制轮次内收敛
* `MERGE_SEMANTIC_LOSS`：多分支集成/修复过程中出现语义覆盖或合并失败
* `LOOP_OR_TIMEOUT`：触发 `LOOP_DETECTED` 熔断、输出截断或超时上限
