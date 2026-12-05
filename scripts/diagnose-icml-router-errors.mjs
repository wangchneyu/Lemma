#!/usr/bin/env node
// ICML Step 6 (Track 1): Zero-Cost Error Diagnosis, L2/Feature Ablation,
// Heterogeneous Quantile Evaluation, and Cost-Contrast Sensitivity ($0.00 API Spend)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	computeAudc,
	computeQuantileOracleCurve,
	evaluateMarginRatioCV,
	extractPromptOnlyFeatures,
	extractScaleInvariantCombinedFeatures,
	extractScaleInvariantGraphFeatures,
} from "../src/lagrangian-router.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_50_PATH = join(ROOT, "data", "benchmarks", "icml-swebench-50.json");
const MANIFEST_JS_PATH = join(ROOT, "data", "benchmarks", "icml-swebench-js.json");
const JS_FLASH_PATH = join(ROOT, "data", "benchmarks", "icml-step4-swebench-deepseek-flash-clean.json");
const JS_PRO_PATH = join(ROOT, "data", "benchmarks", "icml-step4-swebench-v4-pro.json");
const PY_FLASH_PATH = join(ROOT, "data", "benchmarks", "icml-step5-swebench-python-flash.json");
const JS_FEAT_V2_PATH = join(ROOT, "data", "benchmarks", "icml-step3-ego-features.json");
const PY_FEAT_PATH = join(ROOT, "data", "benchmarks", "icml-step5-python-ego-features.json");

const OUT_JSON = join(ROOT, "data", "benchmarks", "icml-step6-error-diagnosis", "results.json");
const OUT_MD = join(ROOT, "docs", "benchmarks", "icml-step6-error-diagnosis.md");

const PRICING = {
	flash: { input: 0.30, cacheRead: 0.006, output: 1.20 },
	pro: { input: 0.55, cacheRead: 0.14, output: 2.19 },
};

function calcCost(usage, price) {
	if (!usage) return 0;
	return (
		((usage.input ?? 0) * price.input +
			(usage.cacheRead ?? 0) * price.cacheRead +
			(usage.output ?? 0) * price.output) /
		1_000_000
	);
}

function median(values) {
	if (!values.length) return 0;
	const s = [...values].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function round4(v) {
	return Number(Number(v).toFixed(4));
}

function round2(v) {
	return Number(Number(v).toFixed(2));
}

function buildCore3Features(feat) {
	const v2 = extractScaleInvariantGraphFeatures(feat);
	// [egoSizeRatio, egoEdgeDensity, egoModuleSpread]
	return [v2[0], v2[1], v2[3]];
}

// ---------------------------------------------------------------------------
// Load n=31 Multi-Language Frozen Corpus
// ---------------------------------------------------------------------------
const manifest50 = JSON.parse(readFileSync(MANIFEST_50_PATH, "utf8"));
const jsFlash = JSON.parse(readFileSync(JS_FLASH_PATH, "utf8"));
const pyFlash = JSON.parse(readFileSync(PY_FLASH_PATH, "utf8"));
const jsFeats = JSON.parse(readFileSync(JS_FEAT_V2_PATH, "utf8"));
const pyFeats = JSON.parse(readFileSync(PY_FEAT_PATH, "utf8"));

const runs31Map = new Map();
for (const r of [...(jsFlash.runs ?? []), ...(pyFlash.runs ?? [])]) {
	runs31Map.set(`${r.instanceId}::${r.arm}`, r);
}

const bundles31 = [];
for (const inst of manifest50) {
	const rS = runs31Map.get(`${inst.instance_id}::single`);
	const rA = runs31Map.get(`${inst.instance_id}::lemma-adaptive`);
	if (!rS || !rA || !rS.usage || !rA.usage) continue;
	const feat = pyFeats[inst.instance_id] ?? jsFeats[inst.instance_id];
	if (!feat) continue;
	const lang = inst.language ?? (pyFeats[inst.instance_id] ? "python" : "js_ts");
	const cS = calcCost(rS.usage, PRICING.flash);
	const cA = calcCost(rA.usage, PRICING.flash);
	const seedMatchRatio = (feat.localizedSeedCount ?? 0) / Math.max(1, feat.totalFiles ?? 1);
	bundles31.push({
		id: inst.instance_id,
		repo: inst.repo,
		language: lang,
		prompt: inst.problem_statement ?? "",
		promptLength: (inst.problem_statement ?? "").length,
		feat,
		seedMatchRatio: round4(seedMatchRatio),
		features: {
			"core-3": buildCore3Features(feat),
			"ego-7": extractScaleInvariantGraphFeatures(feat),
			"ego+prompt-13": extractScaleInvariantCombinedFeatures(feat, inst.problem_statement ?? ""),
			"prompt-6": extractPromptOnlyFeatures(inst.problem_statement ?? ""),
		},
		outcomes: {
			single: { passed: Boolean(rS.resolved), costUsd: cS, tokens: rS.usage.totalTokens ?? 0 },
			adaptive: { passed: Boolean(rA.resolved), costUsd: cA, tokens: rA.usage.totalTokens ?? 0 },
		},
	});
}

// ---------------------------------------------------------------------------
// 1. Quadrant Breakdown (n=31)
// ---------------------------------------------------------------------------
function classifyQuadrant(b) {
	const s = b.outcomes.single.passed;
	const a = b.outcomes.adaptive.passed;
	if (s && a) return "both-pass";
	if (s && !a) return "single-only";
	if (!s && a) return "adaptive-only";
	return "both-fail";
}

const QUADRANTS = ["both-pass", "single-only", "adaptive-only", "both-fail"];
const quadrantSummary = QUADRANTS.map((q) => {
	const items = bundles31.filter((b) => classifyQuadrant(b) === q);
	return {
		quadrant: q,
		count: items.length,
		jsCount: items.filter((b) => b.language === "js_ts").length,
		pyCount: items.filter((b) => b.language === "python").length,
		avgSingleCost: items.length ? Number((items.reduce((s, b) => s + b.outcomes.single.costUsd, 0) / items.length).toFixed(5)) : 0,
		avgAdaptiveCost: items.length ? Number((items.reduce((s, b) => s + b.outcomes.adaptive.costUsd, 0) / items.length).toFixed(5)) : 0,
		medians: {
			egoSizeRatio: round4(median(items.map((b) => b.feat.egoSizeRatio ?? 0))),
			egoEdgeDensity: round4(median(items.map((b) => b.feat.egoEdgeDensity ?? 0))),
			egoMaxInDegreeRatio: round4(median(items.map((b) => b.feat.egoMaxInDegreeRatio ?? 0))),
			egoModuleSpread: round4(median(items.map((b) => b.feat.egoModuleSpread ?? 0))),
			egoTestCoupling: round4(median(items.map((b) => b.feat.egoTestCoupling ?? 0))),
			seedMatchRatio: round4(median(items.map((b) => b.seedMatchRatio))),
			promptLength: Math.round(median(items.map((b) => b.promptLength))),
		},
		ids: items.map((b) => `${b.id} (${b.language})`),
	};
});

// ---------------------------------------------------------------------------
// 2. Out-of-Fold Ranking Diagnostics (9-Fold LORO & Cross-Language)
// ---------------------------------------------------------------------------
function evalQuantileForSubset(bundles, featKey, splitMode, l2 = 3.0) {
	const samples = bundles.map((b) => ({
		id: b.id,
		groupKey: splitMode === "langKey" ? b.language : b.repo,
		features: b.features[featKey],
		outcomes: b.outcomes,
	}));
	const fitOpts = { l2Prob: l2, l2Cost: l2, costScale: 1000 };
	const cv = evaluateMarginRatioCV(samples, "single", "adaptive", fitOpts);
	const oracle = computeQuantileOracleCurve(samples, "single", "adaptive");
	const allCosts = [...cv.sweep.map((p) => p.avgCostUsd), ...oracle.sweep.map((p) => p.avgCostUsd)];
	const cMin = Math.min(...allCosts);
	const cMax = Math.max(...allCosts);
	const audc = computeAudc(cv.sweep, cMin, cMax);
	const oracleAudc = computeAudc(oracle.sweep, cMin, cMax);
	return { cv, oracle, audc, oracleAudc, cMin, cMax };
}

function buildRankDiagnostics(splitMode) {
	const v2Ego = evalQuantileForSubset(bundles31, "ego-7", splitMode, 3.0);
	const prompt = evalQuantileForSubset(bundles31, "prompt-6", splitMode, 1.5);
	const rankV2 = new Map(v2Ego.cv.rankedOrder.map((x, idx) => [x.id, { rank: idx + 1, ...x }]));
	const rankPr = new Map(prompt.cv.rankedOrder.map((x, idx) => [x.id, { rank: idx + 1, ...x }]));
	const interesting = bundles31
		.filter((b) => b.outcomes.single.passed !== b.outcomes.adaptive.passed)
		.map((b) => {
			const quad = classifyQuadrant(b);
			const rV2 = rankV2.get(b.id);
			const rPr = rankPr.get(b.id);
			return {
				id: b.id,
				repo: b.repo,
				language: b.language,
				quadrant: quad,
				egoRank: rV2.rank,
				promptRank: rPr.rank,
				rankDeltaV2MinusPrompt: rV2.rank - rPr.rank,
				egoDeltaProb: rV2.deltaProb,
				egoDeltaCost: rV2.deltaCostUsd,
				promptDeltaProb: rPr.deltaProb,
				promptDeltaCost: rPr.deltaCostUsd,
			};
		})
		.sort((a, b) => a.quadrant.localeCompare(b.quadrant) || a.egoRank - b.egoRank);

	const adaptiveOnly = interesting.filter((x) => x.quadrant === "adaptive-only");
	const singleOnly = interesting.filter((x) => x.quadrant === "single-only");
	return {
		splitMode,
		v2EgoAudc: v2Ego.audc,
		promptAudc: prompt.audc,
		oracleAudc: v2Ego.oracleAudc,
		meanRankAdaptiveOnlyV2: round2(adaptiveOnly.reduce((s, x) => s + x.egoRank, 0) / Math.max(1, adaptiveOnly.length)),
		meanRankAdaptiveOnlyPrompt: round2(adaptiveOnly.reduce((s, x) => s + x.promptRank, 0) / Math.max(1, adaptiveOnly.length)),
		meanRankSingleOnlyV2: round2(singleOnly.reduce((s, x) => s + x.egoRank, 0) / Math.max(1, singleOnly.length)),
		meanRankSingleOnlyPrompt: round2(singleOnly.reduce((s, x) => s + x.promptRank, 0) / Math.max(1, singleOnly.length)),
		tasks: interesting,
	};
}

const rankDiagLoro = buildRankDiagnostics("groupKey");
const rankDiagCrossLang = buildRankDiagnostics("langKey");

// ---------------------------------------------------------------------------
// 3. L2 & Feature-Subset Ablation (n=31)
// ---------------------------------------------------------------------------
const L2_GRID = [0.1, 0.5, 1.0, 3.0, 10.0];
const FEAT_SETS = ["core-3", "ego-7", "ego+prompt-13", "prompt-6"];
const ablationRows = [];
for (const featKey of FEAT_SETS) {
	for (const l2 of L2_GRID) {
		const loro = evalQuantileForSubset(bundles31, featKey, "groupKey", l2);
		const cross = evalQuantileForSubset(bundles31, featKey, "langKey", l2);
		ablationRows.push({
			featKey,
			dim: bundles31[0].features[featKey].length,
			l2,
			loroAudc: loro.audc,
			loroRegret: round4(loro.oracleAudc - loro.audc),
			crossLangAudc: cross.audc,
			crossLangRegret: round4(cross.oracleAudc - cross.audc),
		});
	}
}

// ---------------------------------------------------------------------------
// 4. Heterogeneous Real n=18 Quantile Sweep (Step 4 trajectories)
// ---------------------------------------------------------------------------
const manifestJs = JSON.parse(readFileSync(MANIFEST_JS_PATH, "utf8"));
const jsPro = JSON.parse(readFileSync(JS_PRO_PATH, "utf8"));
const jsProMap = new Map((jsPro.runs ?? []).map((r) => [r.instanceId, r]));

const bundles18 = [];
for (const inst of manifestJs) {
	const rSF = runs31Map.get(`${inst.instance_id}::single`);
	const rAF = runs31Map.get(`${inst.instance_id}::lemma-adaptive`);
	const rSP = jsProMap.get(inst.instance_id);
	const feat = jsFeats[inst.instance_id];
	if (!rSF || !rAF || !rSP || !feat) continue;
	bundles18.push({
		id: inst.instance_id,
		repo: inst.repo,
		features: {
			"ego-7": extractScaleInvariantGraphFeatures(feat),
			"ego+prompt-13": extractScaleInvariantCombinedFeatures(feat, inst.problem_statement ?? ""),
			"prompt-6": extractPromptOnlyFeatures(inst.problem_statement ?? ""),
		},
		outcomes: {
			"single-flash": { passed: Boolean(rSF.resolved), costUsd: calcCost(rSF.usage, PRICING.flash), tokens: rSF.usage?.totalTokens ?? 0 },
			"adaptive-flash": { passed: Boolean(rAF.resolved), costUsd: calcCost(rAF.usage, PRICING.flash), tokens: rAF.usage?.totalTokens ?? 0 },
			"single-pro": { passed: Boolean(rSP.resolved), costUsd: calcCost(rSP.usage, PRICING.pro), tokens: rSP.usage?.totalTokens ?? 0 },
		},
	});
}

function evalHeteroPair(baseAction, upgradeAction) {
	const oracleSamples = bundles18.map((b) => ({ id: b.id, groupKey: b.repo, features: b.features["ego-7"], outcomes: b.outcomes }));
	const oracle = computeQuantileOracleCurve(oracleSamples, baseAction, upgradeAction);
	const methods = ["ego-7", "ego+prompt-13", "prompt-6"].map((featKey) => {
		const l2 = featKey === "prompt-6" ? 1.5 : 3.0;
		const samples = bundles18.map((b) => ({ id: b.id, groupKey: b.repo, features: b.features[featKey], outcomes: b.outcomes }));
		const cv = evaluateMarginRatioCV(samples, baseAction, upgradeAction, { l2Prob: l2, l2Cost: l2, costScale: 1000 });
		return { featKey, cv };
	});
	const allCosts = [
		...oracle.sweep.map((p) => p.avgCostUsd),
		...methods.flatMap((m) => m.cv.sweep.map((p) => p.avgCostUsd)),
	];
	const cMin = Math.min(...allCosts);
	const cMax = Math.max(...allCosts);
	const oracleAudc = computeAudc(oracle.sweep, cMin, cMax);
	const basePass = bundles18.filter((b) => b.outcomes[baseAction].passed).length;
	const upPass = bundles18.filter((b) => b.outcomes[upgradeAction].passed).length;
	const baseCost = bundles18.reduce((s, b) => s + b.outcomes[baseAction].costUsd, 0) / bundles18.length;
	const upCost = bundles18.reduce((s, b) => s + b.outcomes[upgradeAction].costUsd, 0) / bundles18.length;

	return {
		pair: `${baseAction} -> ${upgradeAction}`,
		n: bundles18.length,
		baseAccPct: round2((basePass / bundles18.length) * 100),
		upgradeAccPct: round2((upPass / bundles18.length) * 100),
		baseAvgCostUsd: Number(baseCost.toFixed(5)),
		upgradeAvgCostUsd: Number(upCost.toFixed(5)),
		costRatio: round2(upCost / Math.max(1e-9, baseCost)),
		costDomain: { cMin: Number(cMin.toFixed(6)), cMax: Number(cMax.toFixed(6)) },
		oracleAudc,
		results: methods.map((m) => ({
			featKey: m.featKey,
			audc: computeAudc(m.cv.sweep, cMin, cMax),
			regret: round4(oracleAudc - computeAudc(m.cv.sweep, cMin, cMax)),
		})),
	};
}

const heteroPairs = [
	evalHeteroPair("single-flash", "single-pro"),
	evalHeteroPair("single-flash", "adaptive-flash"),
];

// ---------------------------------------------------------------------------
// 5. Explicitly Labeled Cost-Contrast Sensitivity Simulation (n=31)
// ---------------------------------------------------------------------------
const COST_SCALES = [1, 2, 5, 10, 20];
const costSensitivity = COST_SCALES.map((mult) => {
	const simBundles = bundles31.map((b) => ({
		...b,
		outcomes: {
			single: { ...b.outcomes.single },
			adaptive: { ...b.outcomes.adaptive, costUsd: b.outcomes.adaptive.costUsd * mult },
		},
	}));
	const runMode = (splitMode) => {
		const oracleSamples = simBundles.map((b) => ({
			id: b.id,
			groupKey: splitMode === "langKey" ? b.language : b.repo,
			features: b.features["ego-7"],
			outcomes: b.outcomes,
		}));
		const oracle = computeQuantileOracleCurve(oracleSamples, "single", "adaptive");
		const specs = [
			{ id: "ego-7", l2: 3.0 },
			{ id: "ego+prompt-13", l2: 3.0 },
			{ id: "prompt-6", l2: 1.5 },
		].map((sp) => {
			const samples = simBundles.map((b) => ({
				id: b.id,
				groupKey: splitMode === "langKey" ? b.language : b.repo,
				features: b.features[sp.id],
				outcomes: b.outcomes,
			}));
			const cv = evaluateMarginRatioCV(samples, "single", "adaptive", { l2Prob: sp.l2, l2Cost: sp.l2, costScale: 1000 });
			return { ...sp, cv };
		});
		const allCosts = [...oracle.sweep.map((p) => p.avgCostUsd), ...specs.flatMap((s) => s.cv.sweep.map((p) => p.avgCostUsd))];
		const cMin = Math.min(...allCosts);
		const cMax = Math.max(...allCosts);
		const oracleAudc = computeAudc(oracle.sweep, cMin, cMax);
		const out = { oracleAudc };
		for (const s of specs) out[s.id] = computeAudc(s.cv.sweep, cMin, cMax);
		return out;
	};
	return {
		adaptiveCostMultiplier: mult,
		effectiveCostRatio: round2(
			(bundles31.reduce((s, b) => s + b.outcomes.adaptive.costUsd * mult, 0)) /
			Math.max(1e-9, bundles31.reduce((s, b) => s + b.outcomes.single.costUsd, 0)),
		),
		loro: runMode("groupKey"),
		crossLang: runMode("langKey"),
	};
});

// ---------------------------------------------------------------------------
// Persist JSON + Markdown Report
// ---------------------------------------------------------------------------
const reportObj = {
	generatedAt: new Date().toISOString(),
	note: "Zero-cost ($0.00 API) error diagnosis, L2/feature ablation, heterogeneous n=18 check, and explicitly labeled cost-contrast simulation.",
	cohort31: {
		n: bundles31.length,
		singleAvgCostUsd: Number((bundles31.reduce((s, b) => s + b.outcomes.single.costUsd, 0) / bundles31.length).toFixed(5)),
		adaptiveAvgCostUsd: Number((bundles31.reduce((s, b) => s + b.outcomes.adaptive.costUsd, 0) / bundles31.length).toFixed(5)),
	},
	quadrantSummary,
	rankDiagLoro,
	rankDiagCrossLang,
	ablationRows,
	heteroPairs,
	costSensitivity,
};

mkdirSync(dirname(OUT_JSON), { recursive: true });
mkdirSync(dirname(OUT_MD), { recursive: true });
writeFileSync(OUT_JSON, `${JSON.stringify(reportObj, null, 2)}\n`, "utf8");

const md = [];
md.push("# ICML Step 6: Zero-Cost Router Error Diagnosis & Ablation Study (`$0.00` Extra API Spend)");
md.push("");
md.push("> Analyzes frozen real trajectories (`n=31` multi-language paired `single` vs `adaptive`, plus `n=18` JS/TS 3-arm trajectories with `single-pro`). Section 5 uses an **explicitly labeled cost-scaling simulation** over frozen real pass/fail outcomes.");
md.push("");
md.push("## 1. Quadrant Breakdown (`n=31`: 18 JS/TS + 13 Python)");
md.push("");
md.push("| Quadrant | Count (JS / Py) | Avg Single Cost | Avg Adaptive Cost | Med `egoSizeRatio` | Med `egoEdgeDensity` | Med `egoMaxInDeg` | Med `egoModSpread` | Med `egoTestCoupling` | Med `promptLen` |");
md.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const q of quadrantSummary) {
	md.push(
		`| **${q.quadrant}** | ${q.count} (${q.jsCount}/${q.pyCount}) | $${q.avgSingleCost.toFixed(5)} | $${q.avgAdaptiveCost.toFixed(5)} | ${q.medians.egoSizeRatio} | ${q.medians.egoEdgeDensity} | ${q.medians.egoMaxInDegreeRatio} | ${q.medians.egoModuleSpread} | ${q.medians.egoTestCoupling} | ${q.medians.promptLength} |`,
	);
}
md.push("");
md.push("## 2. Out-of-Fold Upgrade Rank Diagnostics (`adaptive-only` & `single-only` Tasks)");
md.push("");
md.push(`- **9-Fold LORO (\`V2 ego-7\`=${rankDiagLoro.v2EgoAudc}% vs \`Prompt-6\`=${rankDiagLoro.promptAudc}%, Oracle=${rankDiagLoro.oracleAudc}%)**: Mean rank on \`adaptive-only\` (lower = upgraded earlier, better): V2=${rankDiagLoro.meanRankAdaptiveOnlyV2} vs Prompt=${rankDiagLoro.meanRankAdaptiveOnlyPrompt}; on \`single-only\` (higher = avoided unnecessary upgrade, better): V2=${rankDiagLoro.meanRankSingleOnlyV2} vs Prompt=${rankDiagLoro.meanRankSingleOnlyPrompt}.`);
md.push(`- **Cross-Language Zero-Shot (\`V2 ego-7\`=${rankDiagCrossLang.v2EgoAudc}% vs \`Prompt-6\`=${rankDiagCrossLang.promptAudc}%, Oracle=${rankDiagCrossLang.oracleAudc}%)**: Mean rank on \`adaptive-only\`: V2=${rankDiagCrossLang.meanRankAdaptiveOnlyV2} vs Prompt=${rankDiagCrossLang.meanRankAdaptiveOnlyPrompt}; on \`single-only\`: V2=${rankDiagCrossLang.meanRankSingleOnlyV2} vs Prompt=${rankDiagCrossLang.meanRankSingleOnlyPrompt}.`);
md.push("");
md.push("| Instance | Lang | Quadrant | LORO Rank (Ego / Prompt) | Cross-Lang Rank (Ego / Prompt) |");
md.push("|---|---|---|---:|---:|");
for (let i = 0; i < rankDiagLoro.tasks.length; i++) {
	const a = rankDiagLoro.tasks[i];
	const c = rankDiagCrossLang.tasks.find((x) => x.id === a.id);
	md.push(`| \`${a.id}\` | ${a.language} | ${a.quadrant} | ${a.egoRank} / ${a.promptRank} | ${c.egoRank} / ${c.promptRank} |`);
}
md.push("");
md.push("## 3. L2 Regularization & Feature-Subset Ablation (`n=31`, Quantile Sweep)");
md.push("");
md.push("| Feature Set (Dim) | L2 | 9-Fold LORO AUDC ↑ | LORO Regret ↓ | Cross-Lang AUDC ↑ | Cross-Lang Regret ↓ |");
md.push("|---|---:|---:|---:|---:|---:|");
for (const row of ablationRows) {
	md.push(`| \`${row.featKey}\` (${row.dim}d) | ${row.l2} | ${row.loroAudc}% | ${row.loroRegret} | ${row.crossLangAudc}% | ${row.crossLangRegret} |`);
}
md.push("");
md.push("## 4. Heterogeneous Real `n=18` JS/TS 5-Fold LORO Quantile Sweep");
md.push("");
md.push("| Arm Pair | Base / Upgrade Acc | Avg Cost (Ratio) | Oracle AUDC ↑ | `ego-7` AUDC ↑ | `ego+prompt-13` AUDC ↑ | `prompt-6` AUDC ↑ |");
md.push("|---|---:|---:|---:|---:|---:|---:|");
for (const hp of heteroPairs) {
	const g = (k) => hp.results.find((r) => r.featKey === k)?.audc ?? 0;
	md.push(`| \`${hp.pair}\` | ${hp.baseAccPct}% / ${hp.upgradeAccPct}% | $${hp.baseAvgCostUsd} / $${hp.upgradeAvgCostUsd} (${hp.costRatio}×) | ${hp.oracleAudc}% | ${g("ego-7")}% | ${g("ego+prompt-13")}% | ${g("prompt-6")}% |`);
}
md.push("");
md.push("## 5. [Simulation] Cost-Contrast Sensitivity (`n=31` Real Outcomes, Scaled Upgrade Cost)");
md.push("");
md.push("> **Note**: Pass/fail labels are real `n=31` outcomes; only `adaptive` cost is synthetically multiplied to isolate budget-domain compression from model ranking accuracy.");
md.push("");
md.push("| Scale (`adaptive` Cost) | Cost Ratio | LORO Oracle | LORO `ego-7` | LORO `ego+prompt-13` | LORO `prompt-6` | Cross-Lang `ego-7` | Cross-Lang `prompt-6` |");
md.push("|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const s of costSensitivity) {
	md.push(`| ${s.adaptiveCostMultiplier}× | ${s.effectiveCostRatio}× | ${s.loro.oracleAudc}% | ${s.loro["ego-7"]}% | ${s.loro["ego+prompt-13"]}% | ${s.loro["prompt-6"]}% | ${s.crossLang["ego-7"]}% | ${s.crossLang["prompt-6"]}% |`);
}
md.push("");
writeFileSync(OUT_MD, `${md.join("\n")}\n`, "utf8");

console.log(`Saved diagnosis JSON -> ${OUT_JSON}`);
console.log(`Saved diagnosis MD   -> ${OUT_MD}`);
console.log("\n=== 1. Quadrant Breakdown (n=31) ===");
for (const q of quadrantSummary) {
	console.log(`${q.quadrant.padEnd(14)} n=${String(q.count).padStart(2)} (JS=${q.jsCount}, Py=${q.pyCount}) avgCost=$${q.avgSingleCost.toFixed(5)}/$${q.avgAdaptiveCost.toFixed(5)} medEgoSize=${q.medians.egoSizeRatio} medModSpread=${q.medians.egoModuleSpread} medPromptLen=${q.medians.promptLength}`);
}
console.log("\n=== 2. Rank Diagnostics ===");
console.log("LORO      adaptive-only meanRank: V2=", rankDiagLoro.meanRankAdaptiveOnlyV2, "Prompt=", rankDiagLoro.meanRankAdaptiveOnlyPrompt, "| single-only meanRank: V2=", rankDiagLoro.meanRankSingleOnlyV2, "Prompt=", rankDiagLoro.meanRankSingleOnlyPrompt);
console.log("CrossLang adaptive-only meanRank: V2=", rankDiagCrossLang.meanRankAdaptiveOnlyV2, "Prompt=", rankDiagCrossLang.meanRankAdaptiveOnlyPrompt, "| single-only meanRank: V2=", rankDiagCrossLang.meanRankSingleOnlyV2, "Prompt=", rankDiagCrossLang.meanRankSingleOnlyPrompt);
console.log("\n=== 3. Best L2 per Feature Set ===");
for (const fk of FEAT_SETS) {
	const sub = ablationRows.filter((r) => r.featKey === fk);
	const bestLoro = [...sub].sort((a, b) => b.loroAudc - a.loroAudc)[0];
	const bestCross = [...sub].sort((a, b) => b.crossLangAudc - a.crossLangAudc)[0];
	console.log(`${fk.padEnd(14)} bestLORO=${bestLoro.loroAudc}% (l2=${bestLoro.l2}) | bestCrossLang=${bestCross.crossLangAudc}% (l2=${bestCross.l2})`);
}
console.log("\n=== 4. Real n=18 Heterogeneous Pairs ===");
for (const hp of heteroPairs) {
	console.log(`${hp.pair.padEnd(32)} ratio=${hp.costRatio}x oracle=${hp.oracleAudc}% | ego-7=${hp.results[0].audc}% | ego+p=${hp.results[1].audc}% | prompt=${hp.results[2].audc}%`);
}
console.log("\n=== 5. [Simulation] Cost-Contrast Sensitivity ===");
for (const s of costSensitivity) {
	console.log(`${String(s.adaptiveCostMultiplier).padStart(2)}x (ratio=${s.effectiveCostRatio}x): LORO Oracle=${s.loro.oracleAudc}% ego7=${s.loro["ego-7"]}% prompt=${s.loro["prompt-6"]}% | CrossLang ego7=${s.crossLang["ego-7"]}% prompt=${s.crossLang["prompt-6"]}%`);
}
