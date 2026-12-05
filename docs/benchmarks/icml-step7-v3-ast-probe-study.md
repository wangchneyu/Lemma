# ICML Step 7: V3 Zero-Token Read-Only AST & Probe Study ($n=51$, 10 Repos)

> Evaluates adding **6 zero-token AST & read-only localization probe features** on top of V2 1-hop Ego-Graph over the real `n=51` (`6.63×` cost contrast) cohort ($0.00 extra API spend).

![ICML Step 7 V3 AST Probe](../assets/bench-icml-step7-v3-ast-probe.png)

## 1. Extracted V3 Probe Distribution (JS/TS vs. Python)

| AST / Probe Feature | Overall Mean | JS/TS Mean | Python Mean |
|---|---:|---:|---:|
| `probeCyclomaticDensity` | 0.5427 | 0.3642 | 0.64 |
| `probeMaxNestingNorm` | 0.9265 | 0.8542 | 0.9659 |
| `probeSymbolMatchPrecision` | 0.3726 | 0.246 | 0.4417 |
| `probeTracebackSignal` | 0.4412 | 0.2778 | 0.5303 |
| `probeAvgFuncLenNorm` | 0.2448 | 0.3757 | 0.1734 |
| `probeSeedLocAmbiguity` | 0.7245 | 0.7172 | 0.7284 |

## 2. 10-Fold LORO Full-Budget Quantile Sweep (Domain [$0.0068, $0.0472])

| Method | Strict AUDC ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC ↑ |
|---|---:|:---:|---:|---:|
| **Oracle Upper Bound** | **46.50%** | [32.95, 60.22] | 0.00 pts | 57.56% |
| **V3 Ego+AST+Prompt (19d)** | **33.02%** | [21.59, 46.27] | 13.48 pts | 46.75% |
| **V3 Ego+AST-Only (13d)** | **34.38%** | [23.40, 48.88] | 12.12 pts | 49.51% |
| **V3 AST-Probe-Only (6d)** | **33.58%** | [22.31, 47.38] | 12.92 pts | 49.38% |
| **V2 Ego+Prompt (13d)** | **22.89%** | [13.59, 36.09] | 23.61 pts | 41.71% |
| **V2 Ego-Only (7d)** | **22.20%** | [12.83, 35.58] | 24.30 pts | 40.60% |
| **Prompt-Only (RouteLLM, 6d)** | **20.70%** | [12.46, 34.71] | 25.80 pts | 38.34% |

Paired LORO one-sided p-values:
- `V3 Ego+AST+Prompt > Prompt-Only`: $p = 0.0105$
- `V3 Ego+AST-Only > Prompt-Only`: $p = 0.007$
- `V3 AST-Probe-Only > Prompt-Only`: $p = 0.017$
- `V3 Ego+AST+Prompt > V2 Ego+Prompt`: $p = 0.0025$
- `V3 Ego+AST-Only > V2 Ego-Only`: $p = 0$

## 3. Zero-Shot Cross-Language Transfer (Train Python ↔ Test JS/TS)

| Method | Strict AUDC ↑ | 95% Bootstrap CI | Regret ↓ |
|---|---:|:---:|---:|
| **Oracle Upper Bound** | **46.50%** | [32.95, 60.22] | 0.00 pts |
| **V3 Ego+AST+Prompt (19d)** | **28.00%** | [18.34, 41.89] | 18.50 pts |
| **V3 Ego+AST-Only (13d)** | **23.10%** | [13.62, 37.44] | 23.40 pts |
| **V3 AST-Probe-Only (6d)** | **25.34%** | [15.79, 38.92] | 21.16 pts |
| **V2 Ego+Prompt (13d)** | **19.36%** | [11.14, 33.14] | 27.14 pts |
| **V2 Ego-Only (7d)** | **17.88%** | [9.45, 32.80] | 28.62 pts |
| **Prompt-Only (RouteLLM, 6d)** | **16.83%** | [9.31, 30.90] | 29.67 pts |

Paired Cross-Language p-values:
- `V3 Ego+AST+Prompt > Prompt-Only`: $p = 0.0035$
- `V3 Ego+AST-Only > Prompt-Only`: $p = 0.021$
- `V3 AST-Probe-Only > Prompt-Only`: $p = 0.0245$
- `V3 Ego+AST+Prompt > V2 Ego+Prompt`: $p = 0.0155$
