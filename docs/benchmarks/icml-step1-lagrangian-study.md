# ICML Step 1: Lagrangian Budget-Constrained Routing (LOOCV)

> Zero-API-cost offline evaluation of CPU-trainable Lagrangian routing (`src/lagrangian-router.ts`) on real DeepSeek-Flash execution trajectories (`coding-p7-flash-complete`).

![Lagrangian LOOCV Pareto Comparison](../assets/bench-icml-lagrangian-pareto.png)

## Quantitative LOOCV Results (Cost Domain $[$0.0092, $0.0299]$)

| Method (13-Fold LOOCV) | AUDC (%) ↑ | Regret vs. Oracle ↓ | Min Cost @ 100% Acc |
|---|---:|---:|---:|
| **Oracle Upper Bound (Post-hoc)** | **99.22%** | 0.00 pts | $0.0113 |
| **Graph-Prior Lagrangian (Ours, LOOCV)** | **98.45%** | 0.77 pts | $0.0133 |
| **Graph-Only Supervised (LOOCV)** | **87.12%** | 12.10 pts | — (max < 100%) |
| **Prompt-Only Supervised (RouteLLM, LOOCV)** | **92.31%** | 6.91 pts | — (max < 100%) |

## Key Observations & Honest Scientific Takeaway

- **Does a learned Lagrangian router recover the Pareto frontier out-of-fold?** Inspect exact LOOCV points above.
- **How much does static Repo-Graph add over Prompt-Only?** Compare `Repo-Graph + Prompt` vs. `Prompt-Only` AUDC and Regret.
- **Next Step (ICML Step 2)**: Collect real trajectory matrix (`fast-path / single / multi-agent`) across **25–50 SWE-bench Lite / Verified** instances with **Leave-One-Repo-Out** splits to test cross-repository OOD generalization statistically.
