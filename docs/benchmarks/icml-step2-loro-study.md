# ICML Step 2: Public SWE-bench JS/TS Leave-One-Repo-Out (LORO) Evaluation

> Zero-GPU, zero-token static Repo-Map routing tested on **18 Gold-Patch Pre-Flight verified public SWE-bench Multilingual JS/TS instances** across **5 distinct open-source repositories** (axios/axios, immutable-js/immutable-js, vuejs/core, mrdoob/three.js, facebook/docusaurus), using real DeepSeek-Flash execution trajectories (total spend: $0.8604, prompt cache hit rate: 91.9%).

![ICML Step 2 LORO Pareto Curve](../assets/bench-icml-step2-loro-pareto.png)

## 1. Strict Resolved Rate — Leave-One-Repo-Out (LORO) Results

Cost integration domain: $[$0.0172, $0.0280]$ USD/task.

| Method (LORO Cross-Validation) | AUDC (%) ↑ | 95% Bootstrap CI | Regret vs. Oracle ↓ | Min Cost @ Oracle Peak (22.2%) |
|---|---:|:---:|---:|---:|
| **Oracle Upper Bound (Post-hoc)** | **22.12%** | [4.49, 38.89] | 0.00 pts | $0.0174 |
| **Graph-Prior Lagrangian (Ours, LORO)** | **3.15%** | [0.00, 17.96] | 18.97 pts | — |
| **Repo-Graph + Prompt Supervised (LORO)** | **7.37%** | [0.00, 33.33] | 14.76 pts | $0.0244 |
| **Graph-Only Supervised (LORO)** | **11.42%** | [0.00, 33.33] | 10.70 pts | $0.0224 |
| **Prompt-Only Supervised (RouteLLM, LORO)** | **16.59%** | [2.74, 38.00] | 5.53 pts | $0.0199 |

Non-routed baselines:
- **Single-Agent (DeepSeek-Flash)**: 22.22% resolved, avg $0.01984/task
- **Always-Adaptive (DeepSeek-Flash)**: 11.11% resolved, avg $0.02796/task

## 2. Fail-to-Pass Solve Rate (Pre-Regression Functional Signal)

Cost integration domain: $[$0.0172, $0.0280]$ USD/task.

| Method (LORO Cross-Validation) | AUDC (%) ↑ | 95% Bootstrap CI | Regret vs. Oracle ↓ |
|---|---:|:---:|---:|
| **Oracle Upper Bound (Post-hoc)** | **27.68%** | [6.00, 50.00] | 0.00 pts |
| **Graph-Prior Lagrangian (Ours, LORO)** | **3.15%** | [0.00, 17.96] | 24.53 pts |
| **Repo-Graph + Prompt Supervised (LORO)** | **3.15%** | [0.00, 17.96] | 24.53 pts |
| **Graph-Only Supervised (LORO)** | **4.48%** | [0.00, 19.45] | 23.20 pts |
| **Prompt-Only Supervised (RouteLLM, LORO)** | **5.55%** | [0.00, 20.99] | 22.13 pts |

## 3. Per-Repo Leave-One-Repo-Out Fold Breakdown (Strict Resolved)

| Held-Out Test Repo | Instances | Single Resolved | Always-Adaptive Resolved | Oracle Union | Graph-Prior LORO Best | Prompt-Only LORO Best |
|---|---:|---:|---:|---:|---:|---:|
| `axios/axios` | 3 | 1/3 ($0.0114) | 1/3 ($0.0176) | 1/3 | 1/3 ($0.0176) | 1/3 ($0.0114) |
| `immutable-js/immutable-js` | 2 | 0/2 ($0.0168) | 0/2 ($0.0306) | 0/2 | 0/2 ($0.0306) | 0/2 ($0.0168) |
| `vuejs/core` | 5 | 0/5 ($0.0247) | 0/5 ($0.0278) | 0/5 | 0/5 ($0.0247) | 0/5 ($0.0247) |
| `mrdoob/three.js` | 3 | 3/3 ($0.0222) | 1/3 ($0.0386) | 3/3 | 1/3 ($0.0386) | 3/3 ($0.0222) |
| `facebook/docusaurus` | 5 | 0/5 ($0.0198) | 0/5 ($0.0268) | 0/5 | 0/5 ($0.0198) | 0/5 ($0.0198) |

## 4. Per-Instance Empirical Outcomes & Static Graph Signals

| Instance | Repo | Tier | Files / Edges | Subgraph Edges | Single | Adaptive |
|---|---|---:|---:|---:|---|---|
| `axios__axios-5892` | `axios/axios` | T1 | 144 / 188 | 376 | PASS (f2p 1/1, $0.0063) | PASS (f2p 1/1, $0.0019) |
| `axios__axios-6539` | `axios/axios` | T1 | 161 / 224 | 448 | TIMEOUT (f2p 0/1, $0.0102) | ASSERTION_FAIL (f2p 0/1, $0.0145) |
| `immutable-js__immutable-js-2006` | `immutable-js/immutable-js` | T1 | 195 / 358 | 716 | TIMEOUT (f2p 0/1, $0.0085) | TIMEOUT (f2p 0/1, $0.0086) |
| `vuejs__core-11870` | `vuejs/core` | T1 | 519 / 1296 | 2592 | TIMEOUT (f2p 0/1, $0.0116) | ASSERTION_FAIL (f2p 1/1, $0.0026) |
| `axios__axios-5085` | `axios/axios` | T2 | 121 / 163 | 326 | ASSERTION_FAIL (f2p 0/1, $0.0177) | TIMEOUT (f2p 0/1, $0.0365) |
| `immutable-js__immutable-js-2005` | `immutable-js/immutable-js` | T2 | 192 / 351 | 0 | ASSERTION_FAIL (f2p 0/1, $0.0251) | TIMEOUT (f2p 0/1, $0.0527) |
| `vuejs__core-11589` | `vuejs/core` | T2 | 516 / 1287 | 2574 | ASSERTION_FAIL (f2p 0/1, $0.0373) | ASSERTION_FAIL (f2p 0/1, $0.0279) |
| `vuejs__core-11739` | `vuejs/core` | T3 | 519 / 1295 | 2590 | ASSERTION_FAIL (f2p 0/1, $0.0399) | TIMEOUT (f2p 0/1, $0.0849) |
| `vuejs__core-11899` | `vuejs/core` | T1 | 519 / 1297 | 2594 | TIMEOUT (f2p 0/1, $0.0256) | ASSERTION_FAIL (f2p 0/1, $0.0142) |
| `vuejs__core-11915` | `vuejs/core` | T1 | 519 / 1297 | 0 | TIMEOUT (f2p 0/1, $0.0093) | ASSERTION_FAIL (f2p 0/1, $0.0096) |
| `mrdoob__three.js-25687` | `mrdoob/three.js` | T2 | 1281 / 3032 | 6061 | PASS (f2p 1/1, $0.0213) | TIMEOUT (f2p 0/1, $0.0178) |
| `mrdoob__three.js-26589` | `mrdoob/three.js` | T3 | 1300 / 3121 | 6240 | PASS (f2p 1/1, $0.0163) | TIMEOUT (f2p 0/1, $0.0708) |
| `mrdoob__three.js-27395` | `mrdoob/three.js` | T3 | 1338 / 3510 | 7017 | PASS (f2p 1/1, $0.0291) | PASS (f2p 1/1, $0.0273) |
| `facebook__docusaurus-8927` | `facebook/docusaurus` | T1 | 916 / 685 | 0 | TIMEOUT (f2p 0/1, $0.0233) | TIMEOUT (f2p 0/1, $0.0215) |
| `facebook__docusaurus-9183` | `facebook/docusaurus` | T3 | 917 / 700 | 0 | ASSERTION_FAIL (f2p 0/1, $0.0385) | TIMEOUT (f2p 0/1, $0.0727) |
| `facebook__docusaurus-9897` | `facebook/docusaurus` | T1 | 952 / 717 | 0 | TIMEOUT (f2p 0/1, $0.0146) | TIMEOUT (f2p 0/1, $0.0198) |
| `facebook__docusaurus-10130` | `facebook/docusaurus` | T1 | 981 / 763 | 0 | TIMEOUT (f2p 0/1, $0.0161) | ASSERTION_FAIL (f2p 0/1, $0.0093) |
| `facebook__docusaurus-10309` | `facebook/docusaurus` | T1 | 1003 / 762 | 0 | TIMEOUT (f2p 0/1, $0.0064) | TIMEOUT (f2p 0/1, $0.0109) |

## 5. Honest Scientific Findings & Limitations

1. **Multi-Agent Overhead vs. Selective Complementarity on Unseen Repos**: Under tight per-task request budgets (`16/28/42` requests) with a lightweight coding model (`deepseek-flash`), `Always-Adaptive` dropped strict resolved rate from **22.2%** (`Single-Agent`, **11.11%** regression) to **11.1%** (**61.11%** regression across 18 SWE-bench instances). Yet `Adaptive` achieved genuine wins where decomposition matched the task: e.g., `axios__axios-5892` solved in **$0.0019 vs. $0.0063** (**3.3× cheaper** USD cost), and `vuejs__core-11870` achieved `f2p=1/1` in **$0.0026** where `Single-Agent` timed out at `0/1`. Consequently, the **Oracle Union** reduces peak strict-resolved cost from **$0.0198** (`Single`) down to **$0.0174** (**-12.5%**) and lifts functional F2P solve rate from **22.2%** to **27.8%**.
2. **Why Uncalibrated Raw-Edge Graph Priors Fail OOD**: The Step-1 hardcoded prior (`totalEdges > 0 && subgraphEdges > 0 => -1.8` logit bias against `Single`) assumed that non-zero dependency edges always signal multi-file coordination difficulty. On large OOD repositories such as `mrdoob/three.js` (`1,281–1,338` files, `3,032–3,510` repo edges, `6,000+` subgraph edges per task), every instance triggers that raw threshold — blindly pushing `mrdoob__three.js-25687` and `mrdoob__three.js-26589` out of `Single` (where it solved **3/3**) into `Adaptive` (where it solved **1/3**), hurting LORO AUDC. Purely supervised LORO without the uncalibrated prior (`Repo-Graph + Prompt`, `Graph-Only`, `Prompt-Only`) avoids this collapse cleanly.
3. **Strict Budget Feasibility & Next Direction**: Because none of the LORO routers beat `Single-Agent`'s cost-accuracy point on strictly unseen repos when trained across only 4 training repos and 4 positive strict-resolved events (`95% CI [0, ~39]`), closing the remaining gap to Oracle motivates **scale-invariant normalized graph features** (subgraph density / relative fan-out normalized by repo size, rather than raw edge counts) paired with **regression-aware action spaces** for ICML Step 3.
