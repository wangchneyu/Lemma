# ICML Step 5: Multi-Language SWE-bench LORO & Zero-Shot Cross-Language Study ($n=31$, 9 Repos)

> **18 JS/TS + 13 Python** Gold-Patch Pre-Flight verified public SWE-bench instances across **9 distinct repositories**, evaluated with real DeepSeek-Flash dual-arm trajectories (total spend: $1.0704, prompt cache hit rate: 92.2%).

![ICML Step 5 Multi-Language LORO](../assets/bench-icml-step5-multilang-loro.png)

## 1. Cohort Summary (31 Instances across 9 Repositories)

- **JS/TS (18 tasks)**: Single **4/18**, Adaptive **6/18**
- **Python (13 tasks)**: Single **0/13**, Adaptive **6/13**
- **Combined (31 tasks)**: Single **12.9%** ($0.0166) vs. Adaptive **38.7%** ($0.0179) vs. **Oracle Union 45.2%**

## 2. Full-Budget Quantile Sweep ($q \in [0, 1]$, RouteLLM Protocol) — 9-Fold LORO (Domain $[$0.0118, $0.0215]$)

| Method (9-Fold LORO) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC ↑ |
|---|---:|:---:|---:|---:|
| **Oracle Upper Bound** | **45.10%** | [21.72, 61.29] | 0.00 pts | 48.37% |
| **V2 Scale-Invariant Ego+Prompt** | **15.97%** | [1.74, 50.63] | 29.13 pts | 20.19% |
| **V2 Scale-Invariant Ego-Only** | **16.08%** | [1.95, 51.39] | 29.02 pts | 19.70% |
| **Prompt-Only Supervised (RouteLLM)** | **16.05%** | [2.08, 50.63] | 29.05 pts | 20.19% |
| **V1 Raw Unlocalized Graph+Prompt** | **16.33%** | [1.92, 51.61] | 28.77 pts | 22.26% |

Paired 2,000-resample Bootstrap one-sided p-values:
- `V2 Ego+Prompt > Prompt-Only`: $p = 0.673$
- `V2 Ego-Only > Prompt-Only`: $p = 0.352$
- `V2 Ego+Prompt > V1 Raw`: $p = 0.8355$
- `V2 Ego-Only > V1 Raw`: $p = 0.7035$

## 3. Zero-Shot Cross-Language Transfer (Train Python ↔ Test JS/TS, Full-Budget Quantile Sweep)

| Method (Cross-Language Split) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ |
|---|---:|:---:|---:|
| **Oracle Upper Bound** | **45.09%** | [19.92, 61.29] | 0.00 pts |
| **V2 Scale-Invariant Ego+Prompt** | **14.35%** | [0.00, 51.61] | 30.74 pts |
| **V2 Scale-Invariant Ego-Only** | **16.12%** | [0.73, 51.61] | 28.97 pts |
| **Prompt-Only Supervised (RouteLLM)** | **12.74%** | [0.13, 51.04] | 32.35 pts |
| **V1 Raw Unlocalized Graph+Prompt** | **14.39%** | [0.00, 51.61] | 30.70 pts |

## 4. Wide-$\lambda$ Lagrangian Dual Sweep ($\lambda \in [0, 10^6]$)

| Method | 9-Fold LORO AUDC ↑ | Regret ↓ | Cross-Language AUDC ↑ |
|---|---:|---:|---:|
| **Oracle Upper Bound** | **44.98%** | 0.00 pts | 44.95% |
| **V2 Scale-Invariant Ego+Prompt** | **5.91%** | 39.08 pts | 7.27% |
| **V2 Scale-Invariant Ego-Only** | **13.54%** | 31.44 pts | 5.30% |
| **Prompt-Only Supervised (RouteLLM)** | **13.36%** | 31.62 pts | 8.36% |
| **V1 Raw Unlocalized Graph+Prompt** | **8.68%** | 36.30 pts | 6.60% |
