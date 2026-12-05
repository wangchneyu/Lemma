# ICML Step 3: Zero-Token Localized 1-Hop Ego-Graph & Scale-Invariant Ablation (V1 vs. V2)

> Controlled zero-API-cost evaluation on the **exact same 36 frozen DeepSeek-Flash SWE-bench trajectories** (5 unseen repositories, $n=18$) plus the **13-task internal LOOCV benchmark**.

![ICML Step 3 V1 vs V2 LORO Comparison](../assets/bench-icml-step3-scale-invariant-loro.png)

## 1. Zero-Token Localization Audit (V1 -> V2)

- **URL False-Positive Poisoning**: **7/18** corrupted in V1 -> **0/18** in V2
- **Task-Specific Ego-Graph Localization**: **18/18** instances localized via IDF symbol/filename retrieval (avg **52.44 nodes** per 1-hop ego-graph vs. whole-repo sums up to 7,017 edges in V1)

| Instance | Repo | Total Files | V1 Subgraph Edges | V2 Seeds | V2 Ego Nodes | Ego Size Ratio | Ego Density | Max InDeg Ratio |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `axios__axios-5892` | `axios/axios` | 144 | 376 | 8 | 54 | 0.375 | 0.039 | 0.259 |
| `axios__axios-6539` | `axios/axios` | 161 | 448 | 8 | 31 | 0.193 | 0.055 | 0.250 |
| `immutable-js__immutable-js-2006` | `immutable-js/immutable-js` | 195 | 716 | 8 | 48 | 0.246 | 0.080 | 0.098 |
| `vuejs__core-11870` | `vuejs/core` | 519 | 2592 | 8 | 92 | 0.177 | 0.045 | 0.112 |
| `axios__axios-5085` | `axios/axios` | 121 | 326 | 8 | 35 | 0.289 | 0.064 | 0.283 |
| `immutable-js__immutable-js-2005` | `immutable-js/immutable-js` | 192 | 0 *(URL-0)* | 8 | 51 | 0.266 | 0.085 | 0.099 |
| `vuejs__core-11589` | `vuejs/core` | 516 | 2574 | 8 | 63 | 0.122 | 0.086 | 0.113 |
| `vuejs__core-11739` | `vuejs/core` | 519 | 2590 | 8 | 53 | 0.102 | 0.106 | 0.112 |
| `vuejs__core-11899` | `vuejs/core` | 519 | 2594 | 8 | 58 | 0.112 | 0.045 | 0.112 |
| `vuejs__core-11915` | `vuejs/core` | 519 | 0 *(URL-0)* | 8 | 37 | 0.071 | 0.051 | 0.031 |
| `mrdoob__three.js-25687` | `mrdoob/three.js` | 1281 | 6061 | 8 | 117 | 0.091 | 0.026 | 0.070 |
| `mrdoob__three.js-26589` | `mrdoob/three.js` | 1300 | 6240 | 8 | 90 | 0.069 | 0.037 | 0.084 |
| `mrdoob__three.js-27395` | `mrdoob/three.js` | 1338 | 7017 | 8 | 43 | 0.032 | 0.078 | 0.064 |
| `facebook__docusaurus-8927` | `facebook/docusaurus` | 916 | 0 *(URL-0)* | 8 | 37 | 0.040 | 0.036 | 0.008 |
| `facebook__docusaurus-9183` | `facebook/docusaurus` | 917 | 0 *(URL-0)* | 8 | 28 | 0.031 | 0.050 | 0.012 |
| `facebook__docusaurus-9897` | `facebook/docusaurus` | 952 | 0 *(URL-0)* | 8 | 25 | 0.026 | 0.052 | 0.012 |
| `facebook__docusaurus-10130` | `facebook/docusaurus` | 981 | 0 *(URL-0)* | 8 | 30 | 0.031 | 0.044 | 0.012 |
| `facebook__docusaurus-10309` | `facebook/docusaurus` | 1003 | 0 *(URL-0)* | 8 | 52 | 0.052 | 0.033 | 0.011 |

## 2. Controlled SWE-bench LORO Results (Strict Resolved, $[$0.0172, $0.0280]$)

| Method (5-Fold LORO) | AUDC (%) ↑ | 95% Bootstrap CI | Regret vs. Oracle ↓ | Min Point Cost |
|---|---:|:---:|---:|---:|
| **Oracle Upper Bound (Post-hoc)** | **22.12%** | [4.56, 38.89] | 0.00 pts | $0.0172 |
| **Scale-Invariant Ego+Prompt (V2, L2=3.0)** | **13.57%** | [0.00, 33.38] | 8.56 pts | $0.0214 |
| **Scale-Invariant Ego+Prompt (V2, L2=1.5)** | **13.57%** | [0.00, 33.38] | 8.56 pts | $0.0214 |
| **Scale-Invariant Ego-Only (V2, L2=3.0)** | **16.71%** | [2.82, 37.50] | 5.41 pts | $0.0198 |
| **Prompt-Only Supervised (RouteLLM)** | **16.59%** | [2.81, 37.54] | 5.53 pts | $0.0199 |
| **Raw Unlocalized Graph+Prompt (V1)** | **7.37%** | [0.00, 32.35] | 14.76 pts | $0.0244 |
| **Hardcoded Edge Prior (V1)** | **3.15%** | [0.00, 19.36] | 18.97 pts | $0.0249 |

## 3. Fail-to-Pass SWE-bench LORO & 13-Task LOOCV Retention

| Method | SWE F2P LORO AUDC ↑ | 13-Task LOOCV AUDC ↑ |
|---|---:|---:|
| **Oracle Upper Bound (Post-hoc)** | 27.68% | 99.22% |
| **Scale-Invariant Ego+Prompt (V2, L2=3.0)** | 2.90% | 92.31% |
| **Scale-Invariant Ego+Prompt (V2, L2=1.5)** | 2.90% | — |
| **Scale-Invariant Ego-Only (V2, L2=3.0)** | 2.90% | 88.68% |
| **Prompt-Only Supervised (RouteLLM)** | 5.55% | 92.31% |
| **Raw Unlocalized Graph+Prompt (V1)** | 3.15% | 92.31% |
| **Hardcoded Edge Prior (V1)** | 3.15% | — |
