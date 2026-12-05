# ICML Step 6: Zero-Cost Router Error Diagnosis & Ablation Study (`$0.00` Extra API Spend)

> Analyzes frozen real trajectories (`n=31` multi-language paired `single` vs `adaptive`, plus `n=18` JS/TS 3-arm trajectories with `single-pro`). Section 5 uses an **explicitly labeled cost-scaling simulation** over frozen real pass/fail outcomes.

## 1. Quadrant Breakdown (`n=31`: 18 JS/TS + 13 Python)

| Quadrant | Count (JS / Py) | Avg Single Cost | Avg Adaptive Cost | Med `egoSizeRatio` | Med `egoEdgeDensity` | Med `egoMaxInDeg` | Med `egoModSpread` | Med `egoTestCoupling` | Med `promptLen` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **both-pass** | 2 (2/0) | $0.01773 | $0.01460 | 0.2035 | 0.0585 | 0.1615 | 0.247 | 1 | 629 |
| **single-only** | 2 (2/0) | $0.01878 | $0.04426 | 0.08 | 0.0315 | 0.077 | 0.24 | 1 | 1199 |
| **adaptive-only** | 10 (4/6) | $0.01122 | $0.00569 | 0.0595 | 0.049 | 0.131 | 0.1085 | 1 | 1084 |
| **both-fail** | 17 (10/7) | $0.01935 | $0.02244 | 0.062 | 0.06 | 0.167 | 0.108 | 1 | 1721 |

## 2. Out-of-Fold Upgrade Rank Diagnostics (`adaptive-only` & `single-only` Tasks)

- **9-Fold LORO (`V2 ego-7`=16.0835% vs `Prompt-6`=15.6746%, Oracle=45.1018%)**: Mean rank on `adaptive-only` (lower = upgraded earlier, better): V2=22.3 vs Prompt=20.4; on `single-only` (higher = avoided unnecessary upgrade, better): V2=4 vs Prompt=3.5.
- **Cross-Language Zero-Shot (`V2 ego-7`=15.2915% vs `Prompt-6`=12.7378%, Oracle=45.0872%)**: Mean rank on `adaptive-only`: V2=16.7 vs Prompt=18.1; on `single-only`: V2=7.5 vs Prompt=7.

| Instance | Lang | Quadrant | LORO Rank (Ego / Prompt) | Cross-Lang Rank (Ego / Prompt) |
|---|---|---|---:|---:|
| `facebook__docusaurus-10130` | js_ts | adaptive-only | 8 / 17 | 2 / 17 |
| `immutable-js__immutable-js-2006` | js_ts | adaptive-only | 17 / 10 | 22 / 4 |
| `pytest-dev__pytest-8906` | python | adaptive-only | 20 / 22 | 17 / 29 |
| `vuejs__core-11915` | js_ts | adaptive-only | 21 / 4 | 6 / 1 |
| `django__django-15790` | python | adaptive-only | 22 / 23 | 24 / 19 |
| `vuejs__core-11870` | js_ts | adaptive-only | 23 / 27 | 13 / 9 |
| `django__django-16139` | python | adaptive-only | 26 / 19 | 21 / 26 |
| `django__django-16255` | python | adaptive-only | 27 / 31 | 25 / 31 |
| `django__django-15789` | python | adaptive-only | 28 / 26 | 18 / 22 |
| `django__django-15819` | python | adaptive-only | 31 / 25 | 19 / 23 |
| `mrdoob__three.js-25687` | js_ts | single-only | 2 / 5 | 8 / 8 |
| `mrdoob__three.js-26589` | js_ts | single-only | 6 / 2 | 7 / 6 |

## 3. L2 Regularization & Feature-Subset Ablation (`n=31`, Quantile Sweep)

| Feature Set (Dim) | L2 | 9-Fold LORO AUDC ↑ | LORO Regret ↓ | Cross-Lang AUDC ↑ | Cross-Lang Regret ↓ |
|---|---:|---:|---:|---:|---:|
| `core-3` (3d) | 0.1 | 14.5642% | 30.5337 | 15.6657% | 29.4248 |
| `core-3` (3d) | 0.5 | 13.9409% | 31.1553 | 15.1513% | 29.9376 |
| `core-3` (3d) | 1 | 13.9409% | 31.1553 | 15.144% | 29.9449 |
| `core-3` (3d) | 3 | 13.9605% | 31.1358 | 14.8911% | 30.1978 |
| `core-3` (3d) | 10 | 13.9605% | 31.1358 | 14.6452% | 30.4437 |
| `ego-7` (7d) | 0.1 | 16.021% | 29.081 | 15.4564% | 29.6314 |
| `ego-7` (7d) | 0.5 | 16.021% | 29.081 | 15.3649% | 29.7229 |
| `ego-7` (7d) | 1 | 16.021% | 29.081 | 15.9029% | 29.186 |
| `ego-7` (7d) | 3 | 16.0835% | 29.0183 | 15.2915% | 29.7957 |
| `ego-7` (7d) | 10 | 16.1971% | 28.9047 | 13.8302% | 31.257 |
| `ego+prompt-13` (13d) | 0.1 | 16.3945% | 28.708 | 14.8443% | 30.2348 |
| `ego+prompt-13` (13d) | 0.5 | 16.2128% | 28.8897 | 13.5073% | 31.5704 |
| `ego+prompt-13` (13d) | 1 | 16.2128% | 28.8897 | 15.565% | 29.5234 |
| `ego+prompt-13` (13d) | 3 | 15.2373% | 29.8626 | 13.7609% | 31.3272 |
| `ego+prompt-13` (13d) | 10 | 15.5441% | 29.5563 | 11.6034% | 33.4832 |
| `prompt-6` (6d) | 0.1 | 16.4673% | 28.6336 | 12.8777% | 32.2121 |
| `prompt-6` (6d) | 0.5 | 16.4673% | 28.6336 | 12.9344% | 32.1554 |
| `prompt-6` (6d) | 1 | 15.6746% | 29.4263 | 12.9344% | 32.1554 |
| `prompt-6` (6d) | 3 | 15.6746% | 29.4263 | 12.8657% | 32.2241 |
| `prompt-6` (6d) | 10 | 15.6746% | 29.4263 | 12.8657% | 32.2241 |

## 4. Heterogeneous Real `n=18` JS/TS 5-Fold LORO Quantile Sweep

| Arm Pair | Base / Upgrade Acc | Avg Cost (Ratio) | Oracle AUDC ↑ | `ego-7` AUDC ↑ | `ego+prompt-13` AUDC ↑ | `prompt-6` AUDC ↑ |
|---|---:|---:|---:|---:|---:|---:|
| `single-flash -> single-pro` | 22.22% / 11.11% | $0.02012 / $0.07834 (3.89×) | 27.273% | 22.2222% | 22.2222% | 22.2222% |
| `single-flash -> adaptive-flash` | 22.22% / 33.33% | $0.02012 / $0.02346 (1.17×) | 44.4444% | 16.3128% | 16.9039% | 16.2373% |

## 5. [Simulation] Cost-Contrast Sensitivity (`n=31` Real Outcomes, Scaled Upgrade Cost)

> **Note**: Pass/fail labels are real `n=31` outcomes; only `adaptive` cost is synthetically multiplied to isolate budget-domain compression from model ranking accuracy.

| Scale (`adaptive` Cost) | Cost Ratio | LORO Oracle | LORO `ego-7` | LORO `ego+prompt-13` | LORO `prompt-6` | Cross-Lang `ego-7` | Cross-Lang `prompt-6` |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1× | 1.08× | 45.1018% | 16.0835% | 15.9673% | 16.047% | 16.121% | 12.7378% |
| 2× | 2.16× | 44.8825% | 14.1471% | 13.2325% | 17.0961% | 20.2947% | 17.9562% |
| 5× | 5.41× | 44.6067% | 14.8656% | 16.3861% | 18.2125% | 21.5866% | 20.9042% |
| 10× | 10.82× | 44.4103% | 15.0344% | 16.2514% | 18.9808% | 21.4628% | 21.1219% |
| 20× | 21.64× | 44.2834% | 15.1406% | 15.4368% | 19.2472% | 21.5441% | 21.1526% |

