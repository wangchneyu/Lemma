# Direction B: Accuracy vs. Cost Pareto Frontier Study

> Empirical evaluation of zero-token Static Repo-Graph Complexity Routing (`src/complexity-router.ts`) on the 13-task tiered coding benchmark (`T1–T3 + Edge`).

![Accuracy vs Cost Pareto Frontier](../assets/bench-pareto-accuracy-cost.png)

## 1. Main Quantitative Results

| Strategy / Operating Point | Model | Pass | Accuracy | Avg Cost / Task | Avg Tokens | Avg Reqs | Pareto Optimal |
|---|---|---:|---:|---:|---:|---:|:---:|
| **Single-Agent (DeepSeek-Flash)** | `deepseek-flash` | 12/13 | **92.3%** | $0.00999 | 98,659 | 12.85 | **YES** |
| **Repo-Graph Router [Economy] (τL=0.15, τH=0.45)** | `deepseek-flash` | 13/13 | **100.0%** | $0.01253 | 105,602 | 11.08 | **YES** |
| **No-Blind-Review Ablation (T2 unblinded)** | `deepseek-flash` | 11/13 | **84.6%** | $0.02074 | 163,441 | 17.08 | No (dominated) |
| **Repo-Graph Router [Balanced] (τL=0.15, τH=0.32)** | `deepseek-flash` | 13/13 | **100.0%** | $0.02195 | 154,397 | 14.54 | No (dominated) |
| **No-Scope-Guard Ablation (T3 unguarded)** | `deepseek-flash` | 13/13 | **100.0%** | $0.02880 | 193,859 | 16.69 | No (dominated) |
| **Lemma-Adaptive (Always LLM-Routed)** | `deepseek-flash` | 13/13 | **100.0%** | $0.02987 | 195,204 | 16.69 | No (dominated) |
| **Fixed Multi-Agent (No Fast-Path on T1)** | `deepseek-flash` | 12/13 | **92.3%** | $0.03309 | 216,360 | 19.23 | No (dominated) |
| **Lemma-Adaptive (DeepSeek-V4-Pro)** | `deepseek-v4-pro` | 11/13 | **84.6%** | $0.09528 | 192,506 | 19.15 | No (dominated) |

## 2. Key Empirical Findings

1. **Strict Pareto Dominance**: `Repo-Graph Router [Economy]` ($	au_{	ext{low}}=0.15, 	au_{	ext{high}}=0.45$) achieves **100.0% (13/13)** accuracy at **$0.01253/task** — reducing cost by **62.1%** vs. Fixed Always-On Multi-Agent ($0.03309/task, 92.3%) and **58.0%** vs. Always LLM-Routed Adaptive ($0.02987/task, 100.0%).
2. **Over-Coordination Hurts Simple Tasks**: On Tier 1 single-file bugfixes, forcing full Multi-Agent collaboration (`ablation-no-fastpath`) increased average Tier-1 cost by **17x** ($0.00087 -> $0.01482/task) and triggered a `LOOP_DETECTED` failure on `t1-parse-env`.
3. **Blind Review & Graph Signals Matter on Coupled Repos**: Removing Blind Review on Tier 2 (`ablation-no-blind`) dropped overall pass rate to **84.6%** (losing both `t2-rate-limiter` and `t2-chaos-type-heal`). Meanwhile, `extractGraphComplexity()` flagged `t2-chaos-type-heal` and `edge-guardrail-tamper` as top-risk (`score=0.589`) without peeking at task labels, preserving **100% pass rate** while keeping uncoupled tasks on the cheap Single/Fast paths.

## 3. Reproducibility & Honest Scope

- Real API datasets: `data/benchmarks/coding-p7-flash-complete/results.json`, `data/benchmarks/pareto-direction-b-ablations/results.json`, `data/benchmarks/coding-p4-complete/results.json`.
- Generator: `node --no-warnings scripts/render-pareto-chart.mjs`.
- Scope caveat: `No-Scope-Guard Ablation` passed all 4 Tier-3 tasks in `deepseek-flash` (`selfHealed` via integration retries) because non-chaos Tier-3 tasks do not inject adversarial test-tampering prompts; adversarial scope interception is exercised directly by `edge-guardrail-tamper` and `t3-chaos-scope-heal`.
