# Lemma 能力边界界定与选配规范（实测证据版）

> 本文基于真实模型（`v4-pro` / `deepseek-flash`）在 **P1–P6 分层编码基准**、**自建 3 仓 OOD 基准** 及 **公开 `SWE-bench/SWE-bench_Multilingual`（`axios/axios`、`immutable-js`、`vuejs/core`）** 的全量对照实测结果，明确界定 Lemma 在当前版本的适用边界、模型配比阈值与显式不承诺边界。

---

## 一、三区能力边界总览

| 区域 | 典型任务形态 | 实测证据支撑 | 建议动作 |
|---|---|---|---|
| **🟢 推荐适用区（高确定性高收益）** | • 单文件精准修复 / 边界修补（`Tier 1`）<br>• 2–4 文件模块实现、契约校验与并行联调（`Tier 2–3`）<br>• 异步无人值守 GitHub Issue 闭环（`/issue → MORNING-BRIEF → Draft PR`） | • P7 Tier 1 快路：`2.0 reqs / 5.0s / 16.2k tok` vs Single `12.7 reqs / 25.4s / 146.1k tok`（**-89% Token**）<br>• P7 全集 13 题（含 Tier 1–3 + Chaos + Edge，`deepseek-flash`）：**13/13 (100%，隐测 24/24)** vs Single `12/13 (92%)`<br>• `axios__axios-5892`：`4 reqs / 15.0k tok / 精确 2 行` vs Single `13 reqs / 92.4k tok / 13 行` | **默认推荐使用**；简单改动自动走 Fast-Path，核心逻辑启用 `strict` 盲审、原话锚点与路径契约 |
| **🟡 有条件适用区（需混合强模型配比）** | • 大型 Monorepo 跨包深层耦合缺陷（400+ 文件，如 `vuejs/core` 响应式 + SSR 水合跨包联动）<br>• 需要前置编译构建或全量回归验证的多包 TypeScript/Rust/Go 仓库 | • 在 `SWE-bench_Multilingual`（8 题）下，`lemma-adaptive` 总请求数降 **22.5%**（`145` vs `187`）、总 Token 降 **38.3%**（`2.37M` vs `3.84M`）、Diff 更精简（`4.00x` vs `5.49x`）；<br>• 但纯 `deepseek-flash` 全栈在跨包推理上受限于模型智力天花板，两臂均仅 **12.5% (1/8)** | **必须升级总控与盲审成员至 `Pro / Reasoner / Sonnet / Codex`**，`Flash` 仅用于清晰契约下的并行编码；启用对应构建与回归检查 |
| **🔴 显式不适用 / 护栏边界** | • 要求绕过物理路径契约、修改被测测试目录作弊<br>• 无人确认直接向 `main` / `master` / `production` 自动合入或强推<br>• 历史版本运行时孤岛（如旧版 Python `collections.Mapping` 依赖宿主机不一致）且未提供对应容器环境 | • `test:security` 100% 物理阻断越界、`symlink` 逃逸与 Bash 内联写逃逸<br>• `createDraftPr` / Git 工作台强制拦截受保护分支推送<br>• 本地无兼容运行时时，`unpatched/gold` Pre-Flight 即拒绝进入真值比较 | **系统主动拒绝或停机转人工**，不追求“伪全自动”，保持四眼原则与人类最终 Merge 闸门 |

---

## 二、解决的工程短板 vs 模型能力边界区分

在多智能体编码实战中，必须严格区分 **“系统编排/契约短板”** 与 **“基座模型推理上限”**：

1. **已由内核机制收口的问题（非模型能力瓶颈）**
   - **串话转述失真（Telephone Game）**：`Board.originPrompt` 在无 `GOAL.md` 时自动捕获用户原话锚点并透传至编码/测试/盲审成员，避免诸如事件总线签名 `(payload)` 与 `(event, payload)` 在转述中被抹平。
   - **仓库工具链盲区**：`detectRepoToolingHint` 在首轮派工时注入单行只读摘要（ESM/CommonJS、`npm run build` 前置构建、`test` 脚本、workspace 类型），消除重复试探 `cat package.json` 与未构建直接跑单测的无效消耗。
   - **总控探索耗尽预算**：系统规则限制总控在陌生仓最多先做 1–3 次快速代码定位（`search_code` / `outline_file`）即拆解/派工，避免总控空转耗光成员轮次（如 `diff=0` 的无效超时）。
   - **盲审/对抗误伤与伪拒绝**：修复 Coding 任务误配 `checks:contains` 卡死、大仓全量 `collectReadOnlyTestSnapshot` 超时误判为必 rework、以及 `bash` 拒绝对含 `=>` 的 `node -e` 给出清晰替代指引防止死循环。

2. **真实存在的客观边界（不应靠过度编排掩盖）**
   - **编排税阈值**：对本就能单轮/两轮写对的简单中小型任务，开多分支 + 盲审必然引入规划与复核开销（P7 全集 `Flash` 花费 `$0.388` vs `single $0.130`）。因此小改动必须收口到 Tier 1 单跳快路（省 89% Token），只对核心模块和高风险多分支启用 Tier 2/3。
   - **跨包深度语义推理**：当问题根因藏在跨多个 Package 的隐式生命周期、Compiler/Runtime 耦合（如 `vuejs/core` hydration）时，编排内核无法替弱模型“发明”推理能力——必须依赖强模型担任架构总控与对抗/盲审。

---

## 三、场景选配决策线

| 场景特征 | 推荐路由与模式 | 成员配比底线 |
|---|---|---|
| 单文件 bug / 小范围修改 | 自动 `fast_path: true`（Tier 1） | 全栈 `Flash` 或单一本机 CLI |
| 2–4 文件核心逻辑 / 高边界敏感 | `plan_tasks` + `automation` + `reviewer:{blind:true}`（Tier 2） | 日常可 `Flash`；关键业务建议 **Pro/Sonnet 盲审 + Flash 编码** |
| 多模块并行 + 新建/同步测试 | `T1(src) + T2(test)` `scope` 锁定 + `integrate_changes(wait:true)`（Tier 3） | 强模型做总控与独立 `tester`/`auditor` |
| 大型外部开源仓 Issue 无人值守 | `/issue <url> --strict` + `MORNING-BRIEF.md` + `/pr`（Draft） | 强推理总控 + `Pro/Claude` 盲审，**Draft PR 必须人工 Review Merge** |
