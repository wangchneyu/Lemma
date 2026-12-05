# ICML Step 4: Worktree Cleanup + 3-Action Heterogeneous SWE-bench LORO Study

> Action space $\mathcal{A} = \{\text{single-flash},\; \text{adaptive-flash},\; \text{single-pro}\}$ across **18 Gold-Patch Pre-Flight verified SWE-bench Multilingual JS/TS instances** (5 unseen-repo LORO folds; total verified API spend: $2.1946).

![ICML Step 4 3-Action Heterogeneous LORO](../assets/bench-icml-step4-heterogeneous-loro.png)

## 1. Worktree Pollution Fix Impact (`lemma-adaptive` on `deepseek-flash`)

- **Regression Rate**: **61.11%** (Step 2 polluted) -> **0.00%** (after pre-verification worktree cleanup)
- **Strict Resolved Rate**: **11.11%** -> **33.33%** (6/18)

## 2. Fixed Arms vs. 3-Action Oracle ($n=18$)

| Policy | Strict Resolved | F2P Solved | Avg Cost (USD) | Avg Tokens |
|---|---:|---:|---:|---:|
| `Always Single-Flash` | 22.2% (4/18) | 22.2% | $0.0201 | 458,977 |
| `Always Adaptive-Flash` | 33.3% (6/18) | 33.3% | $0.0235 | 266,893 |
| `Always Single-Pro (deepseek-v4-pro)` | 11.1% (2/18) | 16.7% | $0.0783 | 410,743 |
| **3-Action Oracle Union** | **50.0%** | **50.0%** | **$0.0198** | — |

## 3. 5-Fold Unseen-Repo LORO Comparison (Domain $[$0.0143, $0.0783]$)

| Method (5-Fold LORO) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC (%) ↑ |
|---|---:|:---:|---:|---:|
| **3-Action Oracle Upper Bound** | **49.51%** | [25.95, 71.95] | 0.00 pts | 49.51% |
| **V2 Scale-Invariant Ego+Prompt** | **14.03%** | [0.00, 32.37] | 35.47 pts | 14.13% |
| **V2 Scale-Invariant Ego-Only** | **14.40%** | [0.00, 32.94] | 35.10 pts | 14.40% |
| **Prompt-Only Supervised (RouteLLM)** | **17.83%** | [4.22, 40.83] | 31.68 pts | 17.83% |
| **V1 Raw Unlocalized Graph+Prompt** | **22.28%** | [4.55, 45.28] | 27.23 pts | 22.28% |

## 4. Per-Instance 3-Action Breakdown

| Instance | Repo | Single-Flash | Adaptive-Flash | Single-Pro |
|---|---|---|---|---|
| `axios__axios-5892` | `axios/axios` | PASS (1/1, $0.0063) | PASS (1/1, reg=0, $0.0019) | FAIL (1/1, reg=0, $0.0377) |
| `axios__axios-6539` | `axios/axios` | FAIL (0/1, $0.0102) | FAIL (0/1, reg=0, $0.0145) | FAIL (0/1, reg=0, $0.0498) |
| `immutable-js__immutable-js-2006` | `immutable-js/immutable-js` | FAIL (0/1, $0.0124) | PASS (1/1, reg=0, $0.0084) | FAIL (0/1, reg=0, $0.0313) |
| `vuejs__core-11870` | `vuejs/core` | FAIL (0/1, $0.0116) | PASS (1/1, reg=0, $0.0020) | FAIL (0/1, reg=0, $0.0396) |
| `axios__axios-5085` | `axios/axios` | FAIL (0/1, $0.0177) | FAIL (0/1, reg=0, $0.0365) | PASS (1/1, reg=0, $0.1130) |
| `immutable-js__immutable-js-2005` | `immutable-js/immutable-js` | FAIL (0/1, $0.0262) | FAIL (0/1, reg=0, $0.0483) | FAIL (0/1, reg=0, $0.1168) |
| `vuejs__core-11589` | `vuejs/core` | FAIL (0/1, $0.0373) | FAIL (0/1, reg=0, $0.0279) | FAIL (0/1, reg=0, $0.1036) |
| `vuejs__core-11739` | `vuejs/core` | FAIL (0/1, $0.0399) | FAIL (0/1, reg=0, $0.0065) | FAIL (0/1, reg=0, $0.2103) |
| `vuejs__core-11899` | `vuejs/core` | FAIL (0/1, $0.0256) | FAIL (0/1, reg=0, $0.0143) | FAIL (0/1, reg=0, $0.0485) |
| `vuejs__core-11915` | `vuejs/core` | FAIL (0/1, $0.0093) | PASS (1/1, reg=0, $0.0035) | FAIL (0/1, reg=0, $0.0395) |
| `mrdoob__three.js-25687` | `mrdoob/three.js` | PASS (1/1, $0.0213) | FAIL (0/1, reg=0, $0.0178) | FAIL (0/1, reg=0, $0.1068) |
| `mrdoob__three.js-26589` | `mrdoob/three.js` | PASS (1/1, $0.0163) | FAIL (0/1, reg=0, $0.0708) | FAIL (0/1, reg=0, $0.1436) |
| `mrdoob__three.js-27395` | `mrdoob/three.js` | PASS (1/1, $0.0291) | PASS (1/1, reg=0, $0.0273) | PASS (1/1, reg=0, $0.0479) |
| `facebook__docusaurus-8927` | `facebook/docusaurus` | FAIL (0/1, $0.0233) | FAIL (0/1, reg=0, $0.0154) | FAIL (0/1, reg=0, $0.0501) |
| `facebook__docusaurus-9183` | `facebook/docusaurus` | FAIL (0/1, $0.0385) | FAIL (0/1, reg=0, $0.0946) | FAIL (0/1, reg=0, $0.1187) |
| `facebook__docusaurus-9897` | `facebook/docusaurus` | FAIL (0/1, $0.0146) | FAIL (0/1, reg=0, $0.0132) | FAIL (0/1, reg=0, $0.0551) |
| `facebook__docusaurus-10130` | `facebook/docusaurus` | FAIL (0/1, $0.0161) | PASS (1/1, reg=0, $0.0044) | FAIL (0/1, reg=0, $0.0551) |
| `facebook__docusaurus-10309` | `facebook/docusaurus` | FAIL (0/1, $0.0064) | FAIL (0/1, reg=0, $0.0151) | FAIL (0/1, reg=0, $0.0429) |
