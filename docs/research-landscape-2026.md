# Lemma 相关研究方向扫描（2025–2026）

> 检索日期：2026-12-15  
> 来源：arXiv API（按相关度/时间过滤 2025-01-01 至 2026-12-31）、OpenAlex（2025 年起，含会议/期刊收录与引用数）。  
> 说明：本领域绝大多数新工作以预印本形式先在 arXiv 出现，文中标注 **[preprint]** 的工作未经同行评审；标注 **[venue]** 的为 OpenAlex 收录的会议/期刊版本。所有数字摘自论文摘要，未在本仓库独立复现。  
> 目的：为 Lemma（本地多 Agent 编码工作台）的产品定位、差异化与研究议程提供前沿参照。

---

## 0. 一页结论

2025–2026 年，多 Agent / Coding Agent 研究的关键词已经从“加更多 Agent、写更强角色 Prompt”转向五个更硬的方向：

1. **Harness / Scaffold Engineering**：同一个模型换外壳，Token 成本可差数倍到 40 倍，失败指纹是 harness 级的。
2. **Token 经济学与外部成本控制**：研究开始量化“每单位被验收工作的成本”，并探索不修改 Agent 内部的黑盒控制器、预算预测与级联路由。
3. **并发控制与可靠性**：多 Agent 失败被重新解释为共享状态并发问题（stale read、lost update、不一致）；故障归因成为独立任务。
4. **执行证据与验证**：LLM 评委/value 评审团并不可靠；功能测试通过也不够——还要看 review 约束、仓库政策、测试是否真有验证力。
5. **路由、上下文与治理**：路由变成 stateful、预算/缓存/不确定性驱动；上下文压缩会静默删除约束，治理约束需要“钉扎”在上下文之外。

对 Lemma 最直接的含义：

- **“多 Agent 天然更强”不是前沿共识**，反而被系统性质疑（MAST、Agentless、MapCoder-Lite、Are More LLM Calls All You Need）。
- **真正被前沿点名、且 Lemma 已有实现的方向**是：*coding agent 的隔离/并发控制语义*、*跨 harness 的成本归因与预算控制*、*执行门控的独立审查与反例*、*约束钉扎/证据保留*、*stateful 零 Token 路由*。
- 你的本地网关 + 本机 Agent 扫描 + worktree/盲审/人工闸门，可以统一成一个叙事：**在质量门禁下，每单位成本被验收的工作量（accepted work per unit cost under a non-inferiority quality gate）**。

---

## 1. 主题一：Harness / Scaffold Engineering 成为中心议题

### 核心论文与发现

- **Agentic Harness Engineering: Observability-Driven Automatic Evolution of Coding-Agent Harnesses**（Lin et al., 2026-04, [arXiv:2604.25850](https://arxiv.org/abs/2604.25850)，OpenAlex 236+ 引用）**[preprint]**  
  把 harness 组件变成可编辑文件（component observability）、把轨迹压成可下钻证据语料（experience observability）、每次编辑都附带可证伪预测并与下轮结果核对（decision observability）。10 轮迭代将 Terminal-Bench 2 pass@1 从 69.7% 提到 77.0%（超过人工设计的 Codex-CLI 71.9%）；冻结后的 harness 迁移到 SWE-bench Verified，达到同等通过率时少 12% Token；跨模型家族 +5.1~+10.1pp。消融显示增益主要来自**工具、中间件、长期记忆**，而非 system prompt。
- **MiniMax Code: Harness Engineering for Agent Efficiency**（MiniMax Code et al., 2026-12, [arXiv:2612.13801](https://arxiv.org/abs/2612.13801)）**[preprint]**  
  同一 M4 模型在 8 个主流 coding harness 上跑 230 道题：顶级通过率趋同，但**单任务 Token 成本相差近 3 倍**。提出 “whole-system efficiency = accepted work per unit scarce resource under a non-inferiority quality gate”，分 Token / Attention / Leverage 三层效率；与 Claude Code 同等质量下少用 57% Token。
- **The Scaffold Effect in Coding Agents: Harness Choice as a Hidden Variable in Coding-Agent Evaluation**（Vats & Golev, 2026-06, [arXiv:2607.22585](https://arxiv.org/abs/2607.22585)）**[preprint]**  
  Qwen 3.6 Plus / MiniMax M2.5 在 Goose、OpenCode、OpenHands-SDK 三个 harness 上跑 Terminal-Bench Pro 子集：同一模型 pass rate 差异仅 0–8pp，但**每个已解决任务的 Token 差最高 40 倍**；失败指纹（REASON / VERIFY / MAX_TURNS / idle-loop）是 harness 级的，与模型基本无关。
- **Don't Blame the Large Language Model: How Agent Harness Evolution Shapes Coding Agent Quality**（Ben Sghaier et al., 2026-07, [arXiv:2607.03691](https://arxiv.org/abs/2607.03691)）**[preprint]**  
  研究 harness 快速演化如何改变 coding agent 质量。
- **Code as Agent Harness**（Ning et al., 2026-05, [arXiv:2605.18747](https://arxiv.org/abs/2605.18747)）**[preprint]**  
  综述把代码视为 Agent 的运营基质，并列出开放挑战：*evaluation beyond final success、verification under incomplete feedback、regression-free harness improvement、consistent shared state across multiple agents、human oversight*。
- **Building Effective AI Coding Agents for the Terminal: Scaffolding, Harness, Context Engineering, and Lessons Learned (OPENDEV)**（Bui, 2026-03, [arXiv:2603.05344](https://arxiv.org/abs/2603.05344)）**[preprint]**
- **What makes a harness a harness: necessary and sufficient conditions for an agent harness**（de Macedo, 2026-06, [arXiv:2606.10106](https://arxiv.org/abs/2606.10106)）**[preprint]**  
  给出 harness 的构成性定义，并与 framework、SDK、IDE plugin、eval harness、orchestrator 划界。
- **Complex Agents, Shallow Tests: Demystifying and Enhancing Test Adequacy of Agent Harness in the Wild**（Xiong et al., 2026-10, [arXiv:2610.04921](https://arxiv.org/abs/2610.04921)）**[preprint]**  
  harness 实现 bug 与测试充分性问题。
- **Self-Harness: Harnesses That Improve Themselves**（Zhang et al., 2026-06, [arXiv:2606.09498](https://arxiv.org/abs/2606.09498)）**[preprint]**

### 与 Lemma 的关系

- Lemma 本身是一个 harness，而且比多数开源 harness 多在：Pi Durable 状态机、worktree 隔离、盲审/反例、联合集成、人工闸门、以及**跨 harness 的本地网关**。
- 研究前沿把 harness 当成产品/性能的决定变量，而不是“薄封装”。这直接支持把 Lemma 的机制和账本作为核心价值，而不是继续堆 Agent 角色。
- 值得借鉴的指标定义：*accepted work per unit scarce resource under a non-inferiority quality gate*，可直接用于 Lemma 的评测与 README。

---

## 2. 主题二：Token 成本与外部成本控制

### 核心论文与发现

- **How Do AI Agents Spend Your Money? Analyzing and Predicting Token Consumption in Agentic Coding Tasks**（Bai et al., 2026-04, [arXiv:2604.22750](https://arxiv.org/abs/2604.22750)）**[preprint]**  
  12 个前沿 LLM × 2 个 coding harness × 4 个环境，重复运行：
  - Agentic 任务极其昂贵，**输入 Token 而非输出占大头**；
  - 同一道题最贵一次约为最便宜一次的 **2 倍**，高消耗不保证高准确率；
  - 人类标注难度与真实花费弱相关；
  - 准确率相近的模型 Token 效率可差 **3 倍**；harness 可让消耗变化数倍甚至改变模型排序；
  - 先用仓库探索做执行前预算预测，可在执行前拦截超预算 run，避免约 **31%** 执行成本。
- **TokenEconomizer: Experience-Driven Black-Box Cost Control for Coding Agents**（Li et al., 2026-10, [arXiv:2610.22732](https://arxiv.org/abs/2610.22732)）**[preprint]**  
  外部控制器（不改 Agent 内部）在 Claude Code、Codex、GitHub Copilot CLI 上降低 Token 成本 **18.4–30.9%**，任务成功率相当；手段：注入操作微技能、裁掉持久无关工具、干预无效失败循环。在连续多任务、不同仓库上有效。
- **Reducing Cost of LLM Agents with Trajectory Reduction / AgentDiet**（Xiao et al., 2025-09, [arXiv:2509.23586](https://arxiv.org/abs/2509.23586)；PACMSE 2026，DOI [10.1145/3797084](https://doi.org/10.1145/3797084)）**[venue]**  
  移除轨迹中无用、冗余、过期信息，显著降低输入 Token 而不损性能。
- **What Should a Software Team Spend on Agents? Simulation-Based Cost Optimization of Mixed AI-Human Teams**（Herbold, 2026-10, [arXiv:2610.20394](https://arxiv.org/abs/2610.20394)）**[preprint]**  
  432 个场景的蒙特卡洛模拟：逃逸 Bug 是最大成本项，约 **61%** 的 Agent 预算用于找 Bug；**Agent 能力比 Token 单价更重要**；低能力 Agent 没有稳定成本优势。
- **MapCoder-Lite: Distilling Multi-Agent Coding into a Single Small LLM**（Lee, Cho & Choi, 2025-09, [arXiv:2509.17489](https://arxiv.org/abs/2509.17489)）**[preprint]**  
  把多 Agent 编程推理蒸馏进单一 7B 模型，xCodeEval 从 13.2% 提到 28.3%，相对 32B 模型减少约 4× 显存与 Token 生成时间。反向说明：多 Agent 的很多收益可被压缩进单模型，这给“多 Agent 为什么值得”提出更强质询。

### 与 Lemma 的关系

- 你的本地网关正好是**跨 CLI/API 成员的外部黑盒控制器**，比 TokenEconomizer 的单一 harness 范围更宽：可以做任务/成员级费用归因、预算预测、硬闸、按阶段模型映射、缓存感知切换。
- “输入 Token 占大头 + 同题 2× 方差”说明**轨迹/上下文治理与预算上限**比换模型更直接；“harness 改消耗数倍”说明默认模式和网关策略是产品级杠杆。
- 评测口径应采用 correctness-gated efficiency：**cost per accepted task**，而不是单独比较 Token。

---

## 3. 主题三：多 Agent 失败、并发控制与隔离

### 核心论文与发现

- **Why Do Multi-Agent LLM Systems Fail? (MAST)**（Cemri et al., 2025-03, [arXiv:2503.13657](https://arxiv.org/abs/2503.13657)；OpenAlex 收录于 NeurIPS 2025，1350+ 引用）**[venue]**  
  1600+ 条轨迹，7 个 MAS 框架，经人工标注得到 14 种失败模式（覆盖规格与系统设计、Agent 间协作失调、验证与终止）。核心结论：多 Agent 在主流基准上的性能增益常常很小；需要系统性理解失败模式。
- **Position: Multi-Agent Systems Should Prioritize Concurrency Control**（Yang et al., 2026-06, [arXiv:2608.18092](https://arxiv.org/abs/2608.18092)；ICML 2026 per OpenAlex）**[venue]**  
  许多多 Agent 失败本质是并发控制问题：多个 Agent 并发读写共享状态，长 LLM 推理窗口放大 stale read、lost update、不一致结果；应把冲突检测、隔离保证、结构化共享资源访问作为一等设计。
- **CoAgent: Concurrency Control for Multi-Agent Systems**（Lyu et al., 2026-06, [arXiv:2606.15376](https://arxiv.org/abs/2606.15376)）**[preprint]**  
  多个 coding Agent 同时改同一 git tree：每个 Agent 能在冲突写发生时判断自己计划是否失效并只修依赖操作。MTPO 协议固定串行顺序、按序过滤读取、推测写、saga 逆操作回滚重排；10 个争用负载下保持序列正确性 5% 以内、1.4× 加速；bash 场景通过率 45/71→63/71，成本 0.86×。
- **Unlocking Model Potentials Through Adaptive Multi-Agent Scaffolding for Efficient Issue Resolution (icat-agent)**（Chen et al., 2026-06, [arXiv:2606.25514](https://arxiv.org/abs/2606.25514)）**[preprint]**  
  去中心化多 Agent、同步事件消息传递替代共享上下文、按 issue 质量在并行 patch 与先探索间切换；同模型下 SWE-bench Verified +3.6–8.4%、Pro +6.3–18.5%，相对多 Agent Claude Code 基线每例省 $1.18。
- **Compose: Orchestrating Coding Agents for Large-Scale Multi-Repository Code Migrations**（Deligiannis et al., 2026-12, [arXiv:2612.06202](https://arxiv.org/abs/2612.06202)）**[preprint]**  
  用户指令生成契约，各仓库 Agent 修改，收集验证证据并按 edit group 聚类供跨仓 review；Microsoft 350 仓 parser SDK 迁移，285 仓第一轮通过 build 与语料回归检查，4036 个 edit 归为 11 组。
- 失败归因与容错：
  - **AgenTracer: Who Is Inducing Failure in the LLM Agentic Systems?**（Zhang et al., 2025-09, [arXiv:2509.03312](https://arxiv.org/abs/2509.03312)；ICLR 2026 per OpenAlex）**[venue]**
  - **VerifyMAS**（Qiao et al., 2026-05, [arXiv:2605.17467](https://arxiv.org/abs/2605.17467)）**[preprint]**
  - **MAS-FIRE: Fault Injection and Reliability Evaluation for LLM-Based Multi-Agent Systems**（Jia et al., 2026-02, [arXiv:2602.19843](https://arxiv.org/abs/2602.19843)）；15 种故障类型、4 层容错行为；更强的基座模型并不均匀提升鲁棒性，迭代闭环拓扑可中和 >40% 致命故障 **[preprint]**
  - **Demystifying the Lifecycle of Failures in Platform-Orchestrated Agentic Workflows**（Ma et al., 2025-09, [arXiv:2509.23735](https://arxiv.org/abs/2509.23735)）**[preprint]**
- **Demystifying LLM-Based Software Engineering Agents / Agentless**（Xia et al., 2024/2025, [arXiv:2407.01489](https://arxiv.org/abs/2407.01489)；PACMSE 2025，DOI [10.1145/3715754](https://doi.org/10.1145/3715754)，1100+ 引用）**[venue]**  
  三阶段（定位→修复→补丁验证）的简单流程在 SWE-bench Lite 上达到甚至超过复杂 Agent 系统，成本更低，质疑“复杂自主 Agent 是否必要”。
- **Are More LLM Calls All You Need? Towards Scaling Laws of Compound Inference Systems**（Chen et al., 2024-03, [arXiv:2403.02419](https://arxiv.org/abs/2403.02419)）**[preprint]**  
  Vote / Filter-Vote 的性能随调用数先升后降，多调用不是单调增益。

### 与 Lemma 的关系

- **Worktree 隔离 + 分支合并 + 联合集成 + 冲突修复，本质上就是 coding agent 的并发控制机制**。前沿点名了这一方向（Position/CoAgent），但面向 git worktree/分支隔离语义的系统实证仍很少，是你最像论文、也最难被把玩的功能点。
- Lemma 已有的 `/integrate` 修复、冲突处理、路径契约、Durable 恢复，可以按并发异常（stale read / lost update / merge semantic loss）来定义指标和测试，而不是只按任务通过率。
- 同时要接受 MAST/Agentless/icat-agent 的教训：**只有当脚手架设计正确时多 Agent 才可能赢**；失败归因、预算与共享状态治理是核心，不是附加项。

---

## 4. 主题四：验证、代码审查与执行证据

### 核心论文与发现

- **Auditing the Winner: An Upper Bound on What Critic Disagreement Adds Beyond the Selector on SWE-Agent Trajectories**（Morante, 2026-12, [arXiv:2612.22849](https://arxiv.org/abs/2612.22849)）**[preprint]**  
  用项目真实测试套件核对提交轨迹：两个 SWE 基准中 **35% / 45% 的已提交轨迹是 silent failure**（Agent 声称完成、评分器同意、测试失败）；四个 reward model 的分歧度排序失败接近抛硬币（0.508 / 0.565）；把分歧加到 scorer 上对检测无显著增益；事后加入**单个强 judge 的评分**可提升 +0.17 AUROC。  
  —— **关键提醒：审查的价值在证据与强判断，不在多 Agent 投票/分歧。**
- **Beyond the Verdict: Strengthening LLM Code Judges with Specification-Driven Evidence**（Aly, Assaf & Kobt, 2026-12, [arXiv:2612.21269](https://arxiv.org/abs/2612.21269)）**[preprint]**  
  TDM：规格预测 Agent 与代码追踪 Agent 分别推断输入输出，差异触发双向反馈；HumanEvalPack/MBPP+ 上 Kendall τ 提升 12–19% / 10–23%，约用 MCTS-Judge 1/6 的生成 Token。
- **CR-Bench: Evaluating the Real-World Utility of AI Code Review Agents**（Pereira et al., 2026-03, [arXiv:2603.11078](https://arxiv.org/abs/2603.11078)）**[preprint]**  
  审查 Agent 信号噪声比低；issue resolution 与 spurious findings 之间存在权衡。
- **SWE-Gate: Passing Functional Tests Is Not Enough for Software Engineering Agents**（He et al., 2026-09, [arXiv:2609.04167](https://arxiv.org/abs/2609.04167)）**[preprint]**  
  从真实 PR review 评论提取约束构建 303 个任务；644 个通过功能测试的修复中，**221 个（34%）不满足 review 约束**。
- **Correct Code, Broken Contributions? SWE-CC**（Truong et al., 2026-10, [arXiv:2610.06193](https://arxiv.org/abs/2610.06193)）**[preprint]**  
  12 个开源仓 823 条可机检政策；Agent 违反 **43.1%** 适用政策，近一半违规发生在**中间执行步骤**。功能正确不等于可合入。
- **Do AI-Generated Tests Verify Anything?**（Pinto, 2026-12, [arXiv:2612.22284](https://arxiv.org/abs/2612.22284)）**[preprint]**  
  最多 30% 的断言只检查值存在；有项目全行覆盖但变异杀死数为 0。覆盖率只证明执行、不证明验证。
- **GoodCodeBench**（Liu et al., 2026-12, [arXiv:2612.07307](https://arxiv.org/abs/2612.07307)）**[preprint]**  
  91.4% 的补丁能编译并通过既有测试，但 **46.5%** 仍未通过维护性 review；仅 48.9% 获得三位异源 judge 一致认可。
- **How Much Do Coding Agents Over-Edit, and Why?**（Goel et al., 2026-11, [arXiv:2611.34875](https://arxiv.org/abs/2611.34875)）**[preprint]**  
  DRA 回溯补丁每一步：平均 11% 的代码单元不必要；用可见测试剪枝召回 67%/精度 46%，89% 剪枝后仍通过任务；让 Agent 自查 diff 精度 66% 但召回仅 36%。Agent 额外改动很多是测试（61%）与文档（13%）。
- **Agent-as-a-Judge**（You et al., 2026-01, [arXiv:2601.05111](https://arxiv.org/abs/2601.05111)）综述 **[preprint]**；**LLM-as-a-Judge for Software Engineering**（[arXiv:2510.24367](https://arxiv.org/abs/2510.24367)）。

### 与 Lemma 的关系

- 你的“盲审 + 可执行只读反例”方向与前沿一致，但**不能把盲审设计成多模型投票**：前沿证据表明 critic 分歧/共识本身弱。应该强化**执行门控**：真实测试、变异测试/断言强度、review 约束、仓库政策、规格差异证据。
- `acceptance` 与 `checks` 可以增加约束类型（机器检查的 review 约束、禁止模式、变异测试入口），并把 “false accept / rework / 人工复核” 作为产品指标。
- race 模式的排序指标（验收通过 > 最小 Diff > 花费）与 DRA 的发现部分吻合：最小 Diff 不等于不必要改动少；若要研究，可引入“回滚后仍通过测试的单元比例”。

---

## 5. 主题五：路由——stateful、预算、缓存与不确定性驱动

- 早期代表：**FrugalGPT**（Chen, Zaharia & Zou, 2023-05, [arXiv:2305.05176](https://arxiv.org/abs/2305.05176)）、**RouteLLM**（Ong et al., 2024-06, [arXiv:2406.18665](https://arxiv.org/abs/2406.18665)）、**OmniRouter**（Mei et al., 2025-02, [arXiv:2502.20576](https://arxiv.org/abs/2502.20576)；KDD Explorations 2025）。
- **Three Types of Cost-Aware LLM Routing**（Lai et al., 2026-12, [arXiv:2612.07500](https://arxiv.org/abs/2612.07500)）**[preprint]**  
  把成本路由分成边际成本（MCR）、个体预算（ICR）、总预算（ACR）三类并统一评测；相似的质量-成本前沿不代表满足同一经济目标。
- **Adaptive LLM Routing under Budget Constraints**（Panda et al., 2025-08, [arXiv:2508.21141](https://arxiv.org/abs/2508.21141)；Findings of EMNLP 2025）**[venue]**
- **Whose turn is it? Context-guided model routing for stateful agents**（Parashar et al., 2026-10, [arXiv:2610.19292](https://arxiv.org/abs/2610.19292)）**[preprint]**  
  Agent 路由是序列决策：需要会话历史；prompt cache 使切换成本不对称——**降级（贵→便宜）两次调用内回本，升级在当前条件下不回本**；长会话中便宜模型的成本优势从 6.8× 收窄到 3.2×。
- **When Is It Worth Asking the Large Model? Value-of-Information Routing for LLM Cascades**（Subramanian et al., 2026-12, [arXiv:2612.21516](https://arxiv.org/abs/2612.21516)）**[preprint]**  
  Glance：在小模型回答后，可选择保留 / 升级 / 先低成本探测大模型再决定；在约一半于总是升级的成本下，四任务综合 77.3 vs 增益路由 75.9，只探测 21.4% 请求。
- **Who Gets the Better Model? Opportunity-Aware LLM Routing Under a Shared Premium Budget**（Zhou, Lv & Liu, 2026-12, [arXiv:2612.18560](https://arxiv.org/abs/2612.18560)）**[preprint]**
- **Structure-Aware Uncertainty in LLM Code Generation: From Error Prediction to Agentic Routing**（Jia, Noei & Zou, 2026-12, [arXiv:2612.22031](https://arxiv.org/abs/2612.22031)）**[preprint]**  
  用 AST 维度（语句类型、嵌套深度、反深度）的 token 熵汇总特征（29 维）预测代码失败；在 SWE-bench Verified 上把风险最高的 10–25% 编辑路由到云强模型，精度最高 93.8%（不同模型 77.8%）；长任务中仅用 11.5–13.15% 的云调用回收 53–57% 通过率差距。  
  —— **与 Lemma 的 V3 零 Token AST/Ego-Graph 路由最接近的 2026 新作。**
- **Short Branching: Revealing Early Resolvability in Software Engineering Agents**（Gwon et al., 2026-12, [arXiv:2612.08921](https://arxiv.org/abs/2612.08921)）**[preprint]**  
  444 条 rollout/111 个 SWE-rebench issue：54.6% 的已解决 rollout 存在更短的 resolving path；13 个未解决 rollout 曾有可解 patch；短分支额外找到 19 个可解 rollout。说明**何时停止探索/何时分支**与模型选择同样重要。

### 与 Lemma 的关系

- 你的零 Token 路由（Ego-Graph + AST probe）不必推倒重来，而是接入新前沿：**session/cache 感知、预算约束、AST 不确定性、分支/升级时机**。
- 本地网关提供 per-session/task/call 的 usage 与 cache 数据，是在网关层做 stateful routing 的天然数据源；多数论文仍在单应用内做，跨 CLI/成员/账号的路由仍是空白。
- 需要实测“降级收益 vs 缓存受损”，否则容易在会话中途切换模型反而更贵。

---

## 6. 主题六：上下文、压缩与约束丢失

- **Agentic Context Engineering (ACE)**（Zhang et al., 2025-10, [arXiv:2510.04618](https://arxiv.org/abs/2510.04618)；ICLR 2026 per OpenAlex，OpenAlex 755 引用）**[venue]**  
  把上下文当可演化 playbook，通过生成-反思-整理增量更新，避免 brevity bias 与 context collapse；agent 任务 +10.6%。
- **Agentic Context Management**（Dadhich, 2026-07, [arXiv:2607.21503](https://arxiv.org/abs/2607.21503)）**[preprint]**  
  naive 上下文累积使 Token 成本随对话长度二次增长；只有 validated compaction 才能保持线性成本与保真。
- **Context Compaction Theory**（Tirmazi et al., 2026-08, [arXiv:2608.01326](https://arxiv.org/abs/2608.01326)）**[preprint]**  
  首次形式化上下文压缩：选择游戏/生成游戏，与单向通信复杂度等价。
- **Governance Decay: How Context Compaction Silently Erases Safety Constraints in Long-Horizon LLM Agents**（Chen, 2026-06, [arXiv:2606.22528](https://arxiv.org/abs/2606.22528)）**[preprint]**  
  策略在上下文中完整可见时违规率 0%；压缩后升至 30%，部分模型 59%；约束被摘要丢掉时 38%；提出 **Constraint Pinning**（把治理约束隔离于有损压缩），违规率回到 0%。  
  —— 直接支持“约束应在上下文之外、在执行/工具层强制”。
- **Git Context Controller: Manage the Context of LLM-based Agents like Git**（Wu et al., 2025-07, [arXiv:2508.00031](https://arxiv.org/abs/2508.00031)）**[preprint]**  
  COMMIT/BRANCH/MERGE/CONTEXT 风格上下文版本化；SWE-Bench Verified 相对长上下文基线 +13%。与 Lemma 的 fork/rewind、worktree 思路相邻。
- **Endless-Harness: Parallel Context Management and On-Demand Skill Routing for Long-Horizon Agents**（Wang et al., 2026-12, [arXiv:2612.22220](https://arxiv.org/abs/2612.22220)）**[preprint]**  
  Context Manager 子 Agent + Skill Router；长任务平均相对增益 11.6% / 8.9% / 11.8%。
- **Testing Context Compression for Long AI Agent Runs: An Evidence-Retention Benchmark**（Sokolov, 2026-12, [arXiv:2612.22551](https://arxiv.org/abs/2612.22551)）**[preprint]**
- **RACE: Rule-evolving Agentic Context Engineering**（Chen, Zhao & Zhao, 2026-12, [arXiv:2612.03366](https://arxiv.org/abs/2612.03366)）**[preprint]**

### 与 Lemma 的关系

- `scope`、验收锁定、任务归属、Pi Durable 状态机、bounded handoff（上下文裁剪）本质上就是“在上下文之外强制约束、保留证据”。可把 **Constraint Pinning / 证据保留**做成显式产品能力，尤其是跨 CLI 内部压缩时。
- 上下文压缩理论/Governance Decay 也为“为什么不能只靠长上下文和 prompt”提供论据。

---

## 7. 主题七：协议、授权与本地网关的可信边界

- **Authorization Architectures for Tool-Using AI Agents**（Surapani et al., 2026-09, [arXiv:2609.15906](https://arxiv.org/abs/2609.15906)）**[preprint]**  
  综述 89 篇文献，提出从 human → operator/deployer → orchestrator → sub-agent → tool endpoint 的主体层级，五层：身份与凭据生命周期、委托与作用域传播、运行时执行与即时授权（PEP）、提示注入作为授权绕过、可审计性与不可否认性；**运行时执行与聚合界限是主要未解缺口**。
- **Reliability Must Be A Protocol-Level Requirement of the Agentic Web**（Narayan, Wajid & Agrawala, 2026-12, [arXiv:2612.16953](https://arxiv.org/abs/2612.16953)）**[preprint]**  
  在工具输出加入语义噪声时，MCP 的 false commitment rate 为 0.27–1.00；其 ACP 原型加入 persistent context handles、结构化错误信号、deterministic task bounds 后 FCR 0.000。样本规模有限，但“可靠性应由协议层而非仅靠模型智能保证”的方向值得注意。
- **From TCP/IP to MCP: Security and Governance Lessons from Internet Protocols for Agentic AI**（Bucknall, Byrley & Hammond, 2026-10, [arXiv:2610.26624](https://arxiv.org/abs/2610.26624)）**[preprint]**  
  警告协议早期不重视安全会积累“安全赤字”，且当前协议治理高度中心化。
- **MCP Security Bench (MSB): Benchmarking Attacks Against Model Context Protocol in LLM Agents**（Zhang et al., 2025-10, [arXiv:2510.15994](https://arxiv.org/abs/2510.15994)；ICLR 2026 per OpenAlex）**[venue]**
- **Privacy-Preserving LLMs Routing**（Wu et al., 2026-04, [arXiv:2604.15728](https://arxiv.org/abs/2604.15728)）**[preprint]**
- **When Agentic Executions Fail: Detecting and Localizing Runtime Faults from Telemetry**（Zhang et al., 2026-08, [arXiv:2608.14680](https://arxiv.org/abs/2608.14680)）**[preprint]**
- **Externalization in LLM Agents: A Unified Review of Memory, Skills, Protocols and Harness Engineering**（Zhou et al., 2026-04, [arXiv:2604.08224](https://arxiv.org/abs/2604.08224)）**[preprint]**

### 与 Lemma 的关系

- “本地网关 + 本机账号扫描”在学术上尚未形成独立赛道，但可映射到 **Policy Enforcement Point / 凭据生命周期 / 作用域传播 / 审计** 的缺口。
- 你的**会话级/任务级签发本地 token、出站脱敏、预算硬熔断、按调用归属**正好可作为“本地可信边界”的实现基础；写系统/安全论文或技术报告时，这比“又一个网关”更有话可说。
- 注意预印本结论尚未经同行评审，定位时应表述为“探索性证据”。

---

## 8. 主题八：评测本身成为前沿

- **The SWE-Bench Illusion**（Liang et al., 2025-06, [arXiv:2506.12286](https://arxiv.org/abs/2506.12286)）**[preprint]**：仅凭 issue 描述猜 bug 文件路径，在 SWE-Bench-Verified 上最高 76%，外部仓库仅 53%；函数复现连续 5-gram 命中 35% vs 外部 18%。提示数据污染/记忆问题。
- **SWE-Bench Pro Verified**（Zheng et al., 2026-09, [arXiv:2609.08149](https://arxiv.org/abs/2609.08149)）**[preprint]**：分析 reward hacking（gold/隐藏评测信息泄露）与题质问题。
- **SWE-bench Goes Live!**（[arXiv:2505.23419](https://arxiv.org/abs/2505.23419)）；**Saving SWE-Bench: A Benchmark Mutation Approach**（[arXiv:2510.08996](https://arxiv.org/abs/2510.08996)）。
- **Reproducible, Explainable, and Effective Evaluations of Agentic AI for Software Engineering**（Li & Storhaug, 2026-04, [arXiv:2604.01437](https://arxiv.org/abs/2604.01437)）**[preprint]**。
- **AIDev: Studying AI Coding Agents on GitHub**（Li, Zhang & Hassan, 2026-02, [arXiv:2602.09185](https://arxiv.org/abs/2602.09185)）**[preprint]**：真实仓库中 Agent 提交 PR 的大规模数据集。
- 新评测维度：SWE-Gate（review constraints）、SWE-CC（仓库政策）、GoodCodeBench（可维护性）、DRA（过编辑必要性）、Measuring the Wrong Number（成本-正确性联合门禁）。

### 与 Lemma 的关系

- 自建 P1–P7 基准可作为内部迭代工具，但对外宣传时应弱化“自报通过率”，强化可复现数据与失败分析；公开评测优先选用 contamination-resistant 版本与多维度门禁。
- 如果需要可发表的研究结果，基准设计应采用预注册协议、多次重复、公开日志、独立评分。

---

## 9. 与 Lemma 最相关的五个空白 / 机会

1. **Coding Agent 的隔离与并发控制语义（最像论文、最难被迅速复制）**  
   前沿有 Position 论文与 CoAgent（工具调用/共享状态层），但缺乏面向**git worktree/分支隔离、合并冲突、stale/lost update、语义丢失**的系统评估。Lemma 已有 worktree、集成、修复、恢复的完整实现，可定义并发异常指标并做对照实验。  
   对应代码：`src/git-workbench.ts`、`src/change-ops.ts`、`src/integration-git.ts`、`src/task-workflow.ts`、`src/task-recovery.ts`、`test/isolation.ts`。
2. **本地网关作为跨 harness 的成本控制器与可信边界（最贴近现有强项）**  
   现有研究（TokenEconomizer、预算预测、Tokens 消耗分析）都在单一 harness/框架内；你的网关在多个 CLI/API 成员之上，可做任务/成员级费用归因、执行前预算预测、按阶段模型映射、缓存感知降级、硬预算熔断、凭据/脱敏/审计。产品上可先独立成立，研究上可写成系统/工具论文或技术报告。  
   对应代码：`src/proxy.ts`（`IssuedProxyToken`、`ProxyUsageEvent`、`resolveKeyPool`、预算检查、`anthropicBridge`/`modelMap`/`compactModel`）、`src/account-discovery.ts`。
3. **执行门控的独立审查：可执行反例 vs LLM 评审团**  
   前沿证据（Auditing the Winner、CR-Bench、SWE-Gate、Do AI-Generated Tests Verify Anything）都指向：judge/投票不可靠、测试通过也不够。可提出清晰可检验命题：*在相同 Token 预算下，强制可执行只读反例 + 约束检查，相比多模型盲审投票，能否显著降低 false-accept 而不增加代价？*  
   对应代码：`src/task-workflow.ts`、`src/task-review.ts`、`src/acceptance.ts`、`src/scope.ts`。
4. **Stateful、零/低 Token 的跨 Agent 路由**  
   将 V3 Ego+AST 特征与 AST 不确定性、会话历史、prompt cache 成本不对称、预算约束结合；从 per-request model routing 扩展到 per-task/per-session/harness-aware routing。  
   对应代码：`src/complexity-router.ts`、`src/lagrangian-router.ts`、`src/repo-map.ts`、`src/ts-ast.ts`、`src/proxy.ts`。
5. **约束钉扎与证据保留（Constraint Pinning）**  
   Governance Decay 证明压缩会静默删除约束；Lemma 的 scope 契约、验收锁定、任务归属、Durable 恢复与 bounded handoff 已把约束放在上下文之外。可产品化为显式能力并度量：跨 CLI 压缩、换人、重启后，约束与验收证据是否仍被强制且可追溯。  
   对应代码：`src/scope.ts`、`src/task-readiness.ts`、`src/task-recovery.ts`、`src/context-lens.ts`（上下文视图）。

---

## 10. 两个可立即执行的小规模实验设计

> 原则：先验证假设，再改产品。冻结基线 commit，预注册指标与判定线，保留全部日志与花费。两个实验可先后做，均使用现有 economy 档模型控成本。

### 实验 A：Coding Agent 的 worktree 隔离、并发控制与独立审查

**研究问题**：在相同模型与预算下，隔离 worktree + 独立审查 + 联合集成，能否比单 Agent 或共享工作区多 Agent 降低并发异常与错误验收，并提高（或至少不降低）每个被验收任务的效率？

**假设**
- H1：在存在共享文件争用的任务上，worktree 隔离显著降低 lost update / stale read / 合并语义丢失。
- H2：独立盲审 + 可执行反例 + 集成门禁降低 false-accept 与人工返工。
- H3：`A3` 相对单 Agent 的收益存在任务分层阈值（T1 无收益，T2/T3 才有）。

**任务集（12 题，小型 TypeScript fixture 仓库，另加隐藏测试）**
- T1 单文件修复 ×2（对照，预计单 Agent 更优）。
- T2 可并行模块需求 ×4（2–4 文件、接口明确，可拆分给两个成员）。
- T3 共享文件/相邻函数争用 ×4（两个成员都必须修改同一文件或共享类型/契约，考验隔离与合并）。
- T4 审查约束类 ×2（从真实 review 规则衍生：风格/接口约束/不可破坏的既有行为，考验执行证据而非纯测试）。
- 评分：隐藏测试 + 预定义验收检查 + 约束检查；每题记录 diff、轨迹、工具调用、费用。

**实验臂**
- `A0-single`：单 Agent，同模型、同预算上限、足够轮次。
- `A1-shared`：两位成员在**同一工作副本**依次/交错修改（在一次性副本中运行，避免污染仓库），不隔离；仅联合测试。
- `A2-worktree`：成员各自 worktree 隔离并行；不需要盲审，只做自动联合集成与检查。
- `A3-full`：worktree 隔离 + 独立盲审/复核 + 可执行反例 + 联合集成门禁 + 人类/规则验收（Lemma 现行完整链路，检查项按实验统一配置）。
- 可选 `A4-ordered`：A3 + 预声明合并顺序/冲突修复协议（对照 CoAgent 的串行化思路）。

**指标（全部来自自动记录）**
- 验收通过率（隐藏测试 + 验收检查 + 约束检查）；**false-accept rate**：审查/规则通过但隐藏测试或约束失败的比例。
- 并发异常计数：lost update、stale read、重复/冲突写、合并语义丢失（集成或回归失败）；合并冲突率；集成修复轮数。
- **cost per accepted task** = 总模型费用（含返工/审查/集成）/ 被验收任务数；同时记录总 Token（输入/输出/cacheRead）、墙钟时间、token 未知的比例。
- 约束合规率（可借用 SWE-CC 式检查）、断言强度/变异测试通过率（若 T4 引入）、人工复核耗时。
- 证据完整性：每个被验收任务是否都有 diff、测试日志、审查结论、反例（若适用）、集成结果。

**仪器与复用**
- 复用 `test/coding-benchmark-suite.ts`、`src/coding-benchmark-fixtures.ts`、`test/isolation.ts`、worktree 与集成逻辑；新增一个小型独立 fixture 仓库和隐藏测试脚本。
- 所有模型调用经本地网关记录 `ProxyUsageEvent`（taskId/sessionId/agent/model/usage/cost）以便费用归因，避免依赖人工估算。
- 保存每条成员轨迹、文件版本与 Git 历史，用于事后统计并发异常。

**首轮规模（约 1 周）**
- 6 题（T1×2、T2×2、T3×2，可先不含 T4）× 4 臂 × 1 次重复；模型使用 economy 档（如 deepseek-flash）控制费用；先跑离线框架与固定响应测试验证统计脚本。
- 若结果有区分度，再扩展到 12 题、2–3 次重复并加入 T4 与 `A4-ordering`。

**判定线（预注册）**
- 若 T2/T3 上 `A3` 的验收通过率 ≥ `A0`，且 cost per accepted task 不明显更差（如 < 1.25×），且 false-accept / 并发异常低于 `A2`/`A1` → 支持“隔离 + 独立审查”的价值。
- 若 `A2 ≈ A3` 且 `A1` 没有更多并发异常，或 `A3` 在所有层都显著更贵且无质量收益 → 记录负结果，收窄工作台定位（例如只保留隔离/集成的特定高风险场景）。

**对应前沿**：Position: MAS Should Prioritize Concurrency Control、CoAgent、MAST、icat-agent、Compose、SWE-Gate、Auditing the Winner、Agentless。

---

### 实验 B：本地网关作为跨 harness 的成本控制器

**研究问题**：在不改 Agent 内部的前提下，本地网关能否通过预算、模型映射、缓存感知与失败干预，显著降低每个被验收任务的成本，同时保持质量不劣化？执行前费用预测能否有效拦截超预算 run？

**假设**
- H1：网关策略（`B3`）相比默认多 Agent 全量链路（`B2`）或单强 Agent（`B0`），在非劣质量下降低 **cost per accepted task ≥ 15%**。
- H2：基于仓库特征/历史调用的执行前预测，与真实花费存在可用于预算告警的相关性（报告 MAPE 与拦截收益，不预设具体阈值）。
- H3：对低风险请求走便宜模型/降级、对高风险（AST 不确定性、错误历史）才升级，可减少强模型调用而保持验收率。

**任务集**
- 同实验 A 的 12 题（或先取 9 题），记录每题的真实成本与验收结果；另外加入 1–2 个长会话/连续多任务场景以观察上下文成本与缓存效应。

**实验臂**
- `B0-single-strong`：单 Agent 使用强模型（同预算上限）；作为质量/成本上界基线之一。
- `B1-single-economy`：单 Agent 使用 economy 模型；作为低价基线。
- `B2-lemma-default`：Lemma 默认完整链路（当前默认 `orchestrate` + 盲审），不启用额外网关策略。
- `B3-gateway-managed`：在 B2 上启用网关策略：
  - 小任务/低风险自动走快路或单成员；高风险/多文件才升级；
  - 按角色/阶段模型映射（总控/规划强模型，编码 economy，审查按风险触发，压缩/摘要素用便宜/本地模型）；
  - 每任务预算硬上限 + 预留 + 超支熔断；按任务/成员分摊费用；
  - 缓存感知切换（同会话内不无故升/降模型；优先级/顺序可配置）；
  - 失败循环检测与干预（重复同错误/无效迭代时停止或换策略）；
  - 执行前开销预测与预算告警（基于 repo-map/AST 特征与历史调用，不额外调用 LLM）。
- 可选 `B4-risk-route`：在 B3 基础上加入基于结构不确定性/AST 特征的风险分级路由，对照朴素规则路由。

**指标**
- 验收通过率、false-accept；**cost per accepted task**（费用与 Token 双口径，标出未知费用占比）。
- Token 构成（input/output/cacheRead/cacheWrite）、缓存命中率、每任务 token 方差。
- 执行前预测误差（MAPE / 相关性）、超预算拦截与避免费用。
- 升级率（强模型调用占比）、失败循环干预次数与效果、审查触发率、人工干预时间、墙钟时间。
- 质量-成本前沿：不同预算下的通过率曲线（至少 baseline vs managed 两点）。

**仪器与复用**
- 复用 `src/proxy.ts` 的按请求 usage 记录、签发 token（`IssuedProxyToken`）、预算检查与成本计算；核对 `ProxyUsageEvent` 字段是否足够（agent/protocol/taskId/sessionId/model/usage/costUsd/status/retries/redactedCount），必要时增加 cache 细分与任务归属关联。
- 预测器优先使用零 Token 特征（仓库图/AST/历史调用），不调用模型；记录预测与结果的配对数据。
- 费用统计以网关记录为准，人工/未知项单列，避免把未知当零。

**首轮规模（约 1 周）**
- 9 题 × 4 臂 × 1 次 + 关键臂 2 次重复（观察方差）；先用 `deepseek-flash` 与一个强模型对比；总预算设硬上限，先验证记录与预测链路再跑真实模型。
- 用现有 `data/benchmarks` 习惯归档 JSON + 报告。

**判定线（预注册）**
- 若非劣质量（验收率差异下界在预先接受范围内）且 cost per accepted task 降 ≥15% → 采纳为默认策略并继续迭代。
- 若只在部分子策略有效（例如辅助/压缩调用降级或失败循环干预），拆出单独采用，不保留整体“策略”叙事。
- 若质量明显下降或成本不降 → 如实记录，转向“网关=可信边界/计费与护栏”而非“自动省钱”。

**对应前沿**：How Do AI Agents Spend Your Money?、TokenEconomizer、The Scaffold Effect、MiniMax Code、AgentDiet/Trajectory Reduction、OmniRouter、Three Types of Cost-Aware LLM Routing、Whose turn is it?、Value-of-Information Routing、Structure-Aware Uncertainty、Short Branching。

---

### 可选扩展 C：约束钉扎与证据保留

- 问题：当成员 CLI 内部触发上下文压缩/换人/重启时，显式约束（禁止路径、验收标准、仓库政策）是否仍被遵守并可追溯？
- 最小实验：在两个长任务中注入确定性约束；对比“仅 prompt 说明” vs “`scope` 执行层拦截 + 任务验收锁 + 交接重注入”；统计违规次数、约束被压缩丢失情况、恢复后行为一致性。参考 Governance Decay 与 `src/scope.ts`。
- 可与实验 A 的 T4 合并，不需要单独大样本。

---

## 11. 建议优先阅读（Top 12）

1. Why Do Multi-Agent LLM Systems Fail? — [arXiv:2503.13657](https://arxiv.org/abs/2503.13657)
2. Position: Multi-Agent Systems Should Prioritize Concurrency Control — [arXiv:2608.18092](https://arxiv.org/abs/2608.18092)
3. CoAgent: Concurrency Control for Multi-Agent Systems — [arXiv:2606.15376](https://arxiv.org/abs/2606.15376)
4. MiniMax Code: Harness Engineering for Agent Efficiency — [arXiv:2612.13801](https://arxiv.org/abs/2612.13801)
5. The Scaffold Effect in Coding Agents — [arXiv:2607.22585](https://arxiv.org/abs/2607.22585)
6. How Do AI Agents Spend Your Money? — [arXiv:2604.22750](https://arxiv.org/abs/2604.22750)
7. TokenEconomizer — [arXiv:2610.22732](https://arxiv.org/abs/2610.22732)
8. Auditing the Winner — [arXiv:2612.22849](https://arxiv.org/abs/2612.22849)
9. SWE-Gate — [arXiv:2609.04167](https://arxiv.org/abs/2609.04167)
10. Structure-Aware Uncertainty in LLM Code Generation — [arXiv:2612.22031](https://arxiv.org/abs/2612.22031)
11. Governance Decay — [arXiv:2606.22528](https://arxiv.org/abs/2606.22528)
12. Code as Agent Harness — [arXiv:2605.18747](https://arxiv.org/abs/2605.18747)

---

## 12. 完整参考文献

> 标注 **[venue]** 表示 OpenAlex 检索到会议/期刊收录版本（并给出 DOI 或 arXiv 链接）；其余为 arXiv 预印本 **[preprint]**。作者只列前 3–6 位，`et al.` 表示省略。

1. Cemri, M., Pan, M. Z., Yang, S., Agrawal, L. A., Chopra, B., Tiwari, R., et al. (2025). *Why Do Multi-Agent LLM Systems Fail?* arXiv:2503.13657. NeurIPS 2025 (per OpenAlex). https://arxiv.org/abs/2503.13657 **[venue]**
2. Xia, C. S., Deng, Y., Dunn, S., Zhang, L. (2024/2025). *Agentless: Demystifying LLM-based Software Engineering Agents.* arXiv:2407.01489; PACMSE 2025. https://doi.org/10.1145/3715754 **[venue]**
3. Chen, L., Zaharia, M., Zou, J. (2023). *FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance.* arXiv:2305.05176. **[preprint]**
4. Ong, I., Almahairi, A., Wu, V., Chiang, W.-L., Wu, T., Gonzalez, J. E., et al. (2024). *RouteLLM: Learning to Route LLMs with Preference Data.* arXiv:2406.18665. **[preprint]**
5. Chen, L., Davis, J. Q., Hanin, B., Bailis, P., Stoica, I., Zaharia, M. (2024). *Are More LLM Calls All You Need? Towards Scaling Laws of Compound Inference Systems.* arXiv:2403.02419. **[preprint]**
6. Mei, K., Xu, W., Guo, M., Lin, S., Zhang, Y. (2025). *OmniRouter: Budget and Performance Controllable Multi-LLM Routing.* arXiv:2502.20576; KDD Explorations 2025. https://doi.org/10.1145/3787470.3787480 **[venue]**
7. Panda, P., Magazine, R., Devaguptapu, C., Takemori, S. (2025). *Adaptive LLM Routing under Budget Constraints.* arXiv:2508.21141; Findings of EMNLP 2025. https://doi.org/10.18653/v1/2025.findings-emnlp.1301 **[venue]**
8. Lai, G., Bian, G., Jiang, J.-P., Ye, H.-J. (2026). *Three Types of Cost-Aware LLM Routing.* arXiv:2612.07500. **[preprint]**
9. Parashar, A., Dutta, A., Chauhan, V., Gulwani, S. (2026). *Whose turn is it? Context-guided model routing for stateful agents.* arXiv:2610.19292. **[preprint]**
10. Subramanian, K., Krishnan, D., Banerjee, D., Prakash, A. (2026). *When Is It Worth Asking the Large Model? Value-of-Information Routing for LLM Cascades.* arXiv:2612.21516. **[preprint]**
11. Zhou, T., Lv, H., Liu, L. (2026). *Who Gets the Better Model? Opportunity-Aware LLM Routing Under a Shared Premium Budget.* arXiv:2612.18560. **[preprint]**
12. Jia, Y., Noei, S., Zou, Y. (2026). *Structure-Aware Uncertainty in LLM Code Generation: From Error Prediction to Agentic Routing.* arXiv:2612.22031. **[preprint]**
13. Gwon, M., Kim, M., Kim, T., Park, S. (2026). *Short Branching: Revealing Early Resolvability in Software Engineering Agents.* arXiv:2612.08921. **[preprint]**
14. Lin, J., Liu, S., Pan, C., Lin, L., et al. (2026). *Agentic Harness Engineering: Observability-Driven Automatic Evolution of Coding-Agent Harnesses.* arXiv:2604.25850. **[preprint]**
15. MiniMax Code, Mao, B., Cai, C., et al. (2026). *MiniMax Code: Harness Engineering for Agent Efficiency.* arXiv:2612.13801. **[preprint]**
16. Vats, N., Golev, O. (2026). *The Scaffold Effect in Coding Agents: Harness Choice as a Hidden Variable in Coding-Agent Evaluation.* arXiv:2607.22585. **[preprint]**
17. Ben Sghaier, O., Li, H., Adams, B., Hassan, A. E. (2026). *Don't Blame the Large Language Model: How Agent Harness Evolution Shapes Coding Agent Quality.* arXiv:2607.03691. **[preprint]**
18. Ning, X., Tieu, K., Fu, D., Wei, T., et al. (2026). *Code as Agent Harness.* arXiv:2605.18747. **[preprint]**
19. Bui, N. D. Q. (2026). *Building Effective AI Coding Agents for the Terminal: Scaffolding, Harness, Context Engineering, and Lessons Learned.* arXiv:2603.05344. **[preprint]**
20. de Macedo, S. O. (2026). *What makes a harness a harness: necessary and sufficient conditions for an agent harness.* arXiv:2606.10106. **[preprint]**
21. Xiong, Y., Ge, J., Chen, Z., Lou, Y. (2026). *Complex Agents, Shallow Tests: Demystifying and Enhancing Test Adequacy of Agent Harness in the Wild.* arXiv:2610.04921. **[preprint]**
22. Bai, L., Huang, Z., Zeng, H., Wang, X., et al. (2026). *How Do AI Agents Spend Your Money? Analyzing and Predicting Token Consumption in Agentic Coding Tasks.* arXiv:2604.22750. **[preprint]**
23. Li, A. J., Xu, W., Singh, C., Chen, Z., et al. (2026). *TokenEconomizer: Experience-Driven Black-Box Cost Control for Coding Agents.* arXiv:2610.22732. **[preprint]**
24. Xiao, Y.-A., Gao, P., Peng, C., Xiong, Y. (2025). *Reducing Cost of LLM Agents with Trajectory Reduction.* arXiv:2509.23586; PACMSE 2026. https://doi.org/10.1145/3797084 **[venue]**
25. Herbold, S. (2026). *What Should a Software Team Spend on Agents? Simulation-Based Cost Optimization of Mixed AI-Human Teams.* arXiv:2610.20394. **[preprint]**
26. Lee, W., Cho, J., Choi, J. (2025). *MapCoder-Lite: Distilling Multi-Agent Coding into a Single Small LLM.* arXiv:2509.17489. **[preprint]**
27. Yang, X., Li, L., Ji, Z., Zhang, T. J. (2026). *Position: Multi-Agent Systems Should Prioritize Concurrency Control.* arXiv:2608.18092; ICML 2026 (per OpenAlex). **[venue]**
28. Lyu, H., Zhang, D., Wu, M., Wei, X. (2026). *CoAgent: Concurrency Control for Multi-Agent Systems.* arXiv:2606.15376. **[preprint]**
29. Chen, Y., Ahmad, A., Zhou, Y., Jabbarvand, R. (2026). *Unlocking Model Potentials Through Adaptive Multi-Agent Scaffolding for Efficient Issue Resolution.* arXiv:2606.25514. **[preprint]**
30. Deligiannis, P., Peshawaria, R. G., Sanchez, G. M., Hunt, G. (2026). *Compose: Orchestrating Coding Agents for Large-Scale Multi-Repository Code Migrations.* arXiv:2612.06202. **[preprint]**
31. Zhang, G., Wang, J., Chen, J., Zhou, W. (2025). *AgenTracer: Who Is Inducing Failure in the LLM Agentic Systems?* arXiv:2509.03312; ICLR 2026 (per OpenAlex). **[venue]**
32. Qiao, H., Tong, H., Lim, E.-P., Liu, B. (2026). *VerifyMAS: Hypothesis Verification for Failure Attribution in LLM-based Multi-Agent Systems.* arXiv:2605.17467. **[preprint]**
33. Jia, J., Deng, Z., Chen, Z., Wang, Y. (2026). *MAS-FIRE: Fault Injection and Reliability Evaluation for LLM-Based Multi-Agent Systems.* arXiv:2602.19843. **[preprint]**
34. Ma, X., Xie, X., Wang, Y., Wang, J. (2025). *Demystifying the Lifecycle of Failures in Platform-Orchestrated Agentic Workflows.* arXiv:2509.23735. **[preprint]**
35. Morante, J. (2026). *Auditing the Winner: An Upper Bound on What Critic Disagreement Adds Beyond the Selector on SWE-Agent Trajectories.* arXiv:2612.22849. **[preprint]**
36. Aly, S. R., Assaf, H., Kobt, Z. (2026). *Beyond the Verdict: Strengthening LLM Code Judges with Specification-Driven Evidence.* arXiv:2612.21269. **[preprint]**
37. Pereira, K., Sinha, N., Ghosh, R., Dutta, D. (2026). *CR-Bench: Evaluating the Real-World Utility of AI Code Review Agents.* arXiv:2603.11078. **[preprint]**
38. He, X., Wang, Y., Liu, M., Chen, J. (2026). *SWE-Gate: Passing Functional Tests Is Not Enough for Software Engineering Agents.* arXiv:2609.04167. **[preprint]**
39. Truong, H. D., Goh, R., Le-Cong, T., Huo, Y. (2026). *Correct Code, Broken Contributions? SWE-CC: Benchmarking Repository Policy Compliance for Coding Agents.* arXiv:2610.06193. **[preprint]**
40. Pinto, G. (2026). *Do AI-Generated Tests Verify Anything?* arXiv:2612.22284. **[preprint]**
41. Liu, P., Wang, L., Yang, N., Wei, F. (2026). *GoodCodeBench: Evaluating Repository-Level Maintainability Agents from Real Code Reviews.* arXiv:2612.07307. **[preprint]**
42. Goel, A., Steenhoek, B., Hu, Y. (2026). *How Much Do Coding Agents Over-Edit, and Why? An Empirical Study of Unneeded Edits in Repository-Level Agent Patches.* arXiv:2611.34875. **[preprint]**
43. Liang, S., Garg, S., Moghaddam, R. Z. (2025). *The SWE-Bench Illusion: When State-of-the-Art LLMs Remember Instead of Reason.* arXiv:2506.12286. **[preprint]**
44. Zheng, P., Shang, Z., Jiang, S., Tian, W. (2026). *SWE-Bench Pro Verified: A Reliable Benchmark for Software Engineering Agents.* arXiv:2609.08149. **[preprint]**
45. Li, J., Storhaug, A. (2026). *Reproducible, Explainable, and Effective Evaluations of Agentic AI for Software Engineering.* arXiv:2604.01437. **[preprint]**
46. Li, H., Zhang, H., Hassan, A. E. (2026). *AIDev: Studying AI Coding Agents on GitHub.* arXiv:2602.09185. **[preprint]**
47. Zhang, Q., Hu, C., Upasani, S., Ma, B., et al. (2025). *Agentic Context Engineering: Evolving Contexts for Self-Improving Language Models.* arXiv:2510.04618; ICLR 2026 (per OpenAlex). **[venue]**
48. Dadhich, G. (2026). *Agentic Context Management: Solving Agent Memory and Cost by Treating Them as Lifecycle and Architecture Problems.* arXiv:2607.21503. **[preprint]**
49. Tirmazi, H., Markelon, S., Bishop, A., Mitzenmacher, M. (2026). *Context Compaction Theory.* arXiv:2608.01326. **[preprint]**
50. Chen, S. (2026). *Governance Decay: How Context Compaction Silently Erases Safety Constraints in Long-Horizon LLM Agents.* arXiv:2606.22528. **[preprint]**
51. Wu, J., Hu, M., Zhu, J., Pan, J. (2025). *Git Context Controller: Manage the Context of LLM-based Agents like Git.* arXiv:2508.00031. **[preprint]**
52. Wang, Y., Chen, G., Lu, Y., Xiong, Y. (2026). *Endless-Harness: Parallel Context Management and On-Demand Skill Routing for Long-Horizon Agents.* arXiv:2612.22220. **[preprint]**
53. Sokolov, A. (2026). *Testing Context Compression for Long AI Agent Runs: An Evidence-Retention Benchmark.* arXiv:2612.22551. **[preprint]**
54. Surapani, R. K., Kakitapelli, P. K. D., Morampudi, A., Padi, P. (2026). *Authorization Architectures for Tool-Using AI Agents.* arXiv:2609.15906. **[preprint]**
55. Narayan, V., Wajid, F., Agrawala, A. (2026). *Reliability Must Be A Protocol-Level Requirement of the Agentic Web.* arXiv:2612.16953. **[preprint]**
56. Bucknall, B., Byrley, A., Hammond, L. (2026). *From TCP/IP to MCP: Security and Governance Lessons from Internet Protocols for Agentic AI.* arXiv:2610.26624. **[preprint]**
57. Zhang, D., Li, Z., Luo, X., Liu, X., Li, P., Xu, W. (2025). *MCP Security Bench (MSB): Benchmarking Attacks Against Model Context Protocol in LLM Agents.* arXiv:2510.15994; ICLR 2026 (per OpenAlex). **[venue]**
58. Wu, X., Zhang, Y., Ji, Y., Shirkavand, R. (2026). *Privacy-Preserving LLMs Routing.* arXiv:2604.15728. **[preprint]**
59. Zhang, C., Li, Y., Tian, Y., Bachras, M. (2026). *When Agentic Executions Fail: Detecting and Localizing Runtime Faults from Telemetry.* arXiv:2608.14680. **[preprint]**
60. Zhou, C., Chai, H., Chen, W., Guo, Z. (2026). *Externalization in LLM Agents: A Unified Review of Memory, Skills, Protocols and Harness Engineering.* arXiv:2604.08224. **[preprint]**
61. You, R., Cai, H., Zhang, C., Xu, Q., Liu, M., Yu, T. (2026). *Agent-as-a-Judge.* arXiv:2601.05111. **[preprint]**
62. Chen, Z., Zhao, X., Zhao, P. (2026). *RACE: Rule-evolving Agentic Context Engineering.* arXiv:2612.03366. **[preprint]**
63. Zhang, H., Zhang, S., Li, K., Zhang, C. (2026). *Self-Harness: Harnesses That Improve Themselves.* arXiv:2606.09498. **[preprint]**
64. He, J., Treude, C., Lo, D. (2025). *LLM-Based Multi-Agent Systems for Software Engineering: Literature Review, Vision, and the Road Ahead.* ACM TOSEM 2025. https://doi.org/10.1145/3712003 **[venue]**

---

## 附录 A：检索方法

- **arXiv API**：`export.arxiv.org/api/query`，检索词覆盖 8 个主题组（多 Agent 软件工程/编码、harness、路由与预算、上下文压缩、验证与代码审查、基准评测、协议与授权、并行/分支），时间窗口 `submittedDate:[202501010000 TO 202612312359]`，按相关度与提交时间两种排序各取候选，再按主题人工筛选。
- **OpenAlex API**：`api.openalex.org/works`，以相同主题检索 2025-01-01 之后文献，按 relevance 排序，保留会议/期刊来源、DOI、引用数；用于补充非 arXiv 收录的 venue 版本与综述（如 PACMSE、TOSEM、ICLR/ICML/NeurIPS/EMNLP 论文）。
- 检索结果共覆盖 **300+ 篇去重候选**；本文引用 64 篇高相关工作，其中 2026 年论文占多数。所有数字直接来自论文摘要，未做独立复现；引用数随 OpenAlex 更新时间变化。
- 由于该领域预印本迭代极快，部分 2026 年 12 月的工作尚未经同行评审（已标注 `[preprint]`），在对外定位/申请材料中请注明证据等级。

---

## 附录 B：如何用这份调研改进 Lemma 的定位与材料

1. **一句话叙事**：把 Lemma 从“多 Agent 聊天工作台”改成  
   > *A local-first harness for heterogeneous coding agents: worktree-isolated concurrency control, execution-gated blind review, and per-task cost accounting at the model gateway.*
2. **README 首屏**：先讲问题（多 Agent 高成本、共享状态不可靠、审查易放水）、再讲三个机制（隔离并发、执行证据、成本边界）、最后给 demo；benchmark 与自建数据放附录取信度，不要当唯一卖点。
3. **评测口径**：对外只报 **cost per accepted task under non-inferiority quality gate**，并说明分母（隐藏测试/验收检查/约束检查）与重复次数；主动报告失败与未解决类别。
4. **研究议程**：可直接采用第 9 节的空白 1/2/3 作为 technical report/论文的三个贡献框架；第 10 节实验 A/B 可作为第一轮预注册实验。
5. **产品默认值**：`/workspace` 默认模式建议从 `orchestrate` 改为 `auto`（显式建议而非自动决策），并在模式旁显示预计成本/适用条件——与“选择性协作、成本可知”一致。
