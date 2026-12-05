# ICML Step 6: High-Cost-Contrast (6.63×) SWE-bench LORO & Cross-Language Study ($n=51$, 10 Repos)

> **18 JS/TS + 33 Python** Gold-Patch Pre-Flight verified public SWE-bench instances across **10 distinct repositories**, comparing **`single:deepseek-chat`** vs. **`lemma-adaptive:deepseek-reasoner`** (102 real trajectories, total spend: $2.7652, prompt cache hit rate: 91.6%).

![ICML Step 6 High-Cost-Contrast LORO](../assets/bench-icml-step6-cost-contrast.png)

## 1. Cohort Summary (51 Instances across 10 Repositories)

- **JS/TS (18 tasks)**: Single (Chat) **6/18**, Adaptive (Reasoner) **4/18**
- **Python (33 tasks)**: Single (Chat) **0/33**, Adaptive (Reasoner) **16/33**
- **Combined (51 tasks)**: Single (Chat) **11.8%** ($0.0071) vs. Adaptive (Reasoner) **39.2%** ($0.0471) (6.63× cost contrast) vs. **Oracle Union 47.1%**

## 2. Full-Budget Quantile Sweep ($q \in [0, 1]$, RouteLLM Protocol) — 10-Fold LORO (Domain [$0.0068, $0.0472])

| Method (10-Fold LORO) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC ↑ |
|---|---:|:---:|---:|---:|
| **Oracle Upper Bound** | **46.50%** | [32.81, 59.68] | 0.00 pts | 57.56% |
| **V2 Scale-Invariant Ego+Prompt** | **22.89%** | [12.92, 35.98] | 23.61 pts | 41.71% |
| **V2 Scale-Invariant Ego-Only** | **22.20%** | [12.67, 35.54] | 24.30 pts | 40.60% |
| **Prompt-Only Supervised (RouteLLM)** | **20.70%** | [12.11, 34.88] | 25.80 pts | 38.34% |
| **V1 Raw Unlocalized Graph+Prompt** | **22.53%** | [12.81, 35.95] | 23.97 pts | 38.77% |

Paired 2,000-resample Bootstrap one-sided p-values:
- `V2 Ego+Prompt > Prompt-Only`: $p = 0.312$
- `V2 Ego-Only > Prompt-Only`: $p = 0.3965$
- `V2 Ego+Prompt > V1 Raw`: $p = 0.454$
- `V2 Ego-Only > V1 Raw`: $p = 0.537$

## 3. Zero-Shot Cross-Language Transfer (Train Python ↔ Test JS/TS, Full-Budget Quantile Sweep)

| Method (Cross-Language Split) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ |
|---|---:|:---:|---:|
| **Oracle Upper Bound** | **46.50%** | [32.81, 59.67] | 0.00 pts |
| **V2 Scale-Invariant Ego+Prompt** | **19.36%** | [11.20, 33.30] | 27.14 pts |
| **V2 Scale-Invariant Ego-Only** | **17.88%** | [9.32, 32.50] | 28.62 pts |
| **Prompt-Only Supervised (RouteLLM)** | **16.83%** | [9.38, 31.02] | 29.67 pts |
| **V1 Raw Unlocalized Graph+Prompt** | **17.38%** | [9.61, 32.04] | 29.12 pts |

Paired Cross-Language p-values:
- `V2 Ego+Prompt > Prompt-Only`: $p = 0.0678$
- `V2 Ego-Only > Prompt-Only`: $p = 0.3245$

## 4. Wide-$\lambda$ Lagrangian Dual Sweep ($\lambda \in [0, 10^6]$)

| Method | 10-Fold LORO AUDC ↑ | Regret ↓ | Cross-Language AUDC ↑ |
|---|---:|---:|---:|
| **Oracle Upper Bound** | **46.39%** | 0.00 pts | 46.39% |
| **V2 Scale-Invariant Ego+Prompt** | **18.41%** | 27.98 pts | 16.15% |
| **V2 Scale-Invariant Ego-Only** | **20.77%** | 25.62 pts | 11.69% |
| **Prompt-Only Supervised (RouteLLM)** | **19.31%** | 27.07 pts | 13.64% |
| **V1 Raw Unlocalized Graph+Prompt** | **19.98%** | 26.40 pts | 13.65% |
