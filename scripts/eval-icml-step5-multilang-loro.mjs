#!/usr/bin/env node
// ICML Step 5: 50+ Multi-Language SWE-bench Evaluation (JS/TS + Python across 10+ Repos)
// Evaluates:
//   (A) Strict Multi-Repo Leave-One-Repo-Out (LORO) Cross-Validation across all JS/TS + Python instances
//   (B) Zero-Shot Cross-Language Transfer (Train Python -> Test JS/TS & Train JS/TS -> Test Python)
//   Paired 2000-resample Bootstrap 95% CI + exact paired p-value comparing V2 Ego-Graph vs. Prompt-Only (RouteLLM) & V1.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractGraphComplexity } from "../src/complexity-router.ts";
import {
	computeAudc,
	computeOracleCurve,
	computeQuantileOracleCurve,
	evaluateCrossValidation,
	evaluateMarginRatioCV,
	extractCombinedFeatures,
	extractPromptOnlyFeatures,
	extractScaleInvariantCombinedFeatures,
	extractScaleInvariantGraphFeatures,
	fitLagrangianRouter,
	routeLagrangian,
} from "../src/lagrangian-router.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MERGED_MANIFEST_PATH = join(ROOT, "data", "benchmarks", "icml-swebench-50.json");
const JS_REPORT_PATH = join(ROOT, "data", "benchmarks", "icml-step4-swebench-deepseek-flash-clean.json");
const PY_REPORT_PATH = join(ROOT, "data", "benchmarks", "icml-step5-swebench-python-flash.json");
const JS_FEAT_V2_PATH = join(ROOT, "data", "benchmarks", "icml-step3-ego-features.json");
const PY_FEAT_PATH = join(ROOT, "data", "benchmarks", "icml-step5-python-ego-features.json");
const OUT_DIR = join(ROOT, "data", "benchmarks", "icml-step5-multilang-loro");
const OUT_SVG = join(ROOT, "docs", "assets", "bench-icml-step5-multilang-loro.svg");
const OUT_PNG = join(ROOT, "docs", "assets", "bench-icml-step5-multilang-loro.png");
const OUT_DOC = join(ROOT, "docs", "benchmarks", "icml-step5-multilang-loro-study.md");

const PRICE_FLASH = { input: 0.30, cacheRead: 0.006, output: 1.20 };
const ACTIONS = ["single", "adaptive"];
const LAMBDAS = [
	0, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60, 120, 250, 500, 800, 1200, 2000, 3500, 6000, 10000, 25000, 100000, 1000000,
];

function esc(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function calcCostUsd(usage) {
	if (!usage) return 0;
	return (
		((usage.input ?? 0) * PRICE_FLASH.input +
			(usage.cacheRead ?? 0) * PRICE_FLASH.cacheRead +
			(usage.output ?? 0) * PRICE_FLASH.output) /
		1_000_000
	);
}

const gitEnv = {
	...process.env,
	GIT_CONFIG_COUNT: "3",
	GIT_CONFIG_KEY_0: "http.proxy",
	GIT_CONFIG_VALUE_0: "",
	GIT_CONFIG_KEY_1: "https.proxy",
	GIT_CONFIG_VALUE_1: "",
	GIT_CONFIG_KEY_2: "core.longpaths",
	GIT_CONFIG_VALUE_2: "true",
};

function ensureCachedCheckout(repo, baseCommit) {
	const cacheRoot = join(tmpdir(), "lemma-ood-cache", `${repo.replace("/", "__")}_${baseCommit.slice(0, 12)}`);
	const valid = existsSync(join(cacheRoot, ".git")) && spawnSync("git", ["-C", cacheRoot, "rev-parse", "--verify", "HEAD"], { windowsHide: true }).status === 0;
	if (!valid) {
		try { rmSync(cacheRoot, { recursive: true, force: true }); } catch {}
		mkdirSync(cacheRoot, { recursive: true });
		try {
			spawnSync("git", ["init", "-q", cacheRoot], { env: gitEnv, windowsHide: true });
			spawnSync("git", ["-C", cacheRoot, "remote", "add", "origin", `https://github.com/${repo}.git`], { env: gitEnv, windowsHide: true });
			const fetched = spawnSync("git", ["-C", cacheRoot, "fetch", "--depth=1", "--quiet", "origin", baseCommit], {
				env: gitEnv,
				encoding: "utf8",
				timeout: 120_000,
				windowsHide: true,
			});
			if (fetched.status !== 0) throw new Error(fetched.stderr || "git fetch failed");
			spawnSync("git", ["-C", cacheRoot, "-c", "core.longpaths=true", "checkout", "--force", "--quiet", "FETCH_HEAD"], { env: gitEnv, windowsHide: true });
		} catch (err) {
			try { rmSync(cacheRoot, { recursive: true, force: true }); } catch {}
			throw err;
		}
	}
	return cacheRoot;
}

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function computeOutOfFoldObsMatrix(samples, actions, lambdas, fitOpts, splitMode = "groupKey") {
	const groups = [...new Set(samples.map((s) => s[splitMode] ?? s.id))];
	return lambdas.map((lam) => {
		const obsBySample = new Array(samples.length);
		for (const g of groups) {
			const train = [];
			const testIdx = [];
			samples.forEach((s, idx) => {
				if ((s[splitMode] ?? s.id) === g) testIdx.push(idx);
				else train.push(s);
			});
			const model = fitLagrangianRouter(train, actions, fitOpts);
			for (const idx of testIdx) {
				const pick = routeLagrangian(model, samples[idx].features, lam, fitOpts.costScale ?? 1000, fitOpts.priorLogitAdjust);
				obsBySample[idx] = samples[idx].outcomes[pick.action];
			}
		}
		return obsBySample;
	});
}

function summarizeObsSweep(samples, actions, lambdas, obsMatrix) {
	const sweep = lambdas.map((lam, li) => {
		const list = obsMatrix[li];
		let passed = 0;
		let cost = 0;
		let tokens = 0;
		const counts = Object.fromEntries(actions.map((a) => [a, 0]));
		for (let i = 0; i < samples.length; i++) {
			const obs = list[i];
			if (obs.passed) passed += 1;
			cost += obs.costUsd;
			tokens += obs.tokens ?? 0;
			const act = Object.keys(samples[i].outcomes).find((k) => samples[i].outcomes[k] === obs) ?? actions[0];
			counts[act] = (counts[act] ?? 0) + 1;
		}
		return {
			lambda: lam,
			passed,
			total: samples.length,
			accuracyPct: Number(((passed / samples.length) * 100).toFixed(4)),
			avgCostUsd: Number((cost / samples.length).toFixed(6)),
			totalCostUsd: Number(cost.toFixed(6)),
			avgTokens: Math.round(tokens / samples.length),
			actionCounts: counts,
		};
	});
	return sweep;
}

function extractParetoFrontierLocal(sweep) {
	const sorted = [...sweep].sort((a, b) => a.avgCostUsd - b.avgCostUsd || b.accuracyPct - a.accuracyPct);
	const out = [];
	let bestAcc = -Infinity;
	for (const p of sorted) {
		const prev = out[out.length - 1];
		if (prev && Math.abs(prev.avgCostUsd - p.avgCostUsd) < 1e-9) {
			if (p.accuracyPct > prev.accuracyPct) {
				out[out.length - 1] = p;
				bestAcc = Math.max(bestAcc, p.accuracyPct);
			}
			continue;
		}
		if (p.accuracyPct > bestAcc + 1e-9) {
			out.push(p);
			bestAcc = p.accuracyPct;
		}
	}
	return out;
}

function runPairedBootstrap(methodEntries, oracleSamples, cMin, cMax, resamples = 2000) {
	const rng = mulberry32(202607);
	const n = oracleSamples.length;
	const audcDraws = Object.fromEntries(methodEntries.map((m) => [m.id, []]));

	for (let b = 0; b < resamples; b++) {
		const drawIdx = Array.from({ length: n }, () => Math.floor(rng() * n));
		for (const entry of methodEntries) {
			if (entry.isOracle) {
				const sub = drawIdx.map((i) => oracleSamples[i]);
				const oracle = computeOracleCurve(sub, ACTIONS, LAMBDAS);
				audcDraws[entry.id].push(computeAudc(oracle.sweep, cMin, cMax));
			} else {
				const sweep = LAMBDAS.map((lam, li) => {
					const list = entry.obsMatrix[li];
					let passed = 0;
					let cost = 0;
					for (const idx of drawIdx) {
						if (list[idx].passed) passed += 1;
						cost += list[idx].costUsd;
					}
					return {
						lambda: lam,
						passed,
						total: n,
						accuracyPct: (passed / n) * 100,
						avgCostUsd: cost / n,
						totalCostUsd: cost,
						avgTokens: 0,
						actionCounts: {},
					};
				});
				audcDraws[entry.id].push(computeAudc(sweep, cMin, cMax));
			}
		}
	}

	const ciByMethod = {};
	for (const entry of methodEntries) {
		const arr = [...audcDraws[entry.id]].sort((a, b) => a - b);
		ciByMethod[entry.id] = {
			low: Number(arr[Math.floor(0.025 * resamples)].toFixed(2)),
			high: Number(arr[Math.min(resamples - 1, Math.floor(0.975 * resamples))].toFixed(2)),
		};
	}

	const pairedDiffP = (idA, idB) => {
		const a = audcDraws[idA];
		const b = audcDraws[idB];
		if (!a || !b) return null;
		let wins = 0;
		let ties = 0;
		for (let i = 0; i < resamples; i++) {
			if (a[i] > b[i] + 1e-9) wins++;
			else if (Math.abs(a[i] - b[i]) <= 1e-9) ties++;
		}
		return Number(((resamples - wins - 0.5 * ties) / resamples).toFixed(4));
	};

	return { ciByMethod, pairedDiffP };
}

function evaluateSplitSuite(metricName, bundles, methodSpecs, splitMode = "groupKey") {
	const makeSamples = (featKey) =>
		bundles.map((b) => ({
			id: b.id,
			groupKey: b.repo,
			langKey: b.language,
			features: b[featKey],
			outcomes: b.outcomes[metricName],
		}));

	const oracleSamples = makeSamples(methodSpecs[0].featKey);
	const resOracle = computeOracleCurve(oracleSamples, ACTIONS, LAMBDAS);

	const prepared = methodSpecs.map((sp) => {
		const samples = makeSamples(sp.featKey);
		if (sp.isOracle) {
			return { id: sp.id, label: sp.label, isOracle: true, samples, sweep: resOracle.sweep, curve: resOracle.paretoFrontier };
		}
		const obsMatrix = computeOutOfFoldObsMatrix(samples, ACTIONS, LAMBDAS, sp.fitOpts, splitMode);
		const sweep = summarizeObsSweep(samples, ACTIONS, LAMBDAS, obsMatrix);
		const curve = extractParetoFrontierLocal(sweep);
		return { id: sp.id, label: sp.label, isOracle: false, samples, obsMatrix, sweep, curve };
	});

	const singleAvgCost = Number((bundles.reduce((s, b) => s + b.outcomes[metricName].single.costUsd, 0) / bundles.length).toFixed(6));
	const singleAccPct = Number(((bundles.filter((b) => b.outcomes[metricName].single.passed).length / bundles.length) * 100).toFixed(2));
	const adapAvgCost = Number((bundles.reduce((s, b) => s + b.outcomes[metricName].adaptive.costUsd, 0) / bundles.length).toFixed(6));
	const adapAccPct = Number(((bundles.filter((b) => b.outcomes[metricName].adaptive.passed).length / bundles.length) * 100).toFixed(2));

	const allCosts = [singleAvgCost, adapAvgCost, ...prepared.flatMap((x) => x.sweep.map((p) => p.avgCostUsd))];
	const cMin = Number(Math.min(...allCosts).toFixed(6));
	const cMax = Number(Math.max(...allCosts).toFixed(6));

	const { ciByMethod, pairedDiffP } = runPairedBootstrap(prepared, oracleSamples, cMin, cMax, 2000);
	const oracleAudc = computeAudc(resOracle.sweep, cMin, cMax);
	const oraclePeakAccPct = Number(Math.max(...resOracle.paretoFrontier.map((p) => p.accuracyPct), 0).toFixed(2));

	const methods = prepared.map((p) => {
		const audc = computeAudc(p.sweep, cMin, cMax);
		const maxAcc = Math.max(...p.curve.map((pt) => pt.accuracyPct), 0);
		const minCostAtOraclePeak = p.curve.find((pt) => pt.accuracyPct >= oraclePeakAccPct - 0.01)?.avgCostUsd ?? null;
		const minPointCost = Math.min(...p.curve.map((pt) => pt.avgCostUsd));
		return {
			id: p.id,
			label: p.label,
			audc,
			ci95: ciByMethod[p.id],
			regret: Number((oracleAudc - audc).toFixed(4)),
			maxAcc: Number(maxAcc.toFixed(2)),
			minPointCost: Number(minPointCost.toFixed(6)),
			minCostAtOraclePeak,
			curve: p.curve,
			sweep: p.sweep,
		};
	});

	return {
		metric: metricName,
		splitMode,
		n: bundles.length,
		costDomain: { cMin, cMax },
		oraclePeakAccPct,
		baselines: {
			single: { accuracyPct: singleAccPct, avgCostUsd: singleAvgCost },
			adaptive: { accuracyPct: adapAccPct, avgCostUsd: adapAvgCost },
		},
		pValues: {
			v2CombVsPrompt: pairedDiffP("v2-combined", "prompt-only"),
			v2GraphVsPrompt: pairedDiffP("v2-graph", "prompt-only"),
			v2CombVsV1: pairedDiffP("v2-combined", "v1-combined"),
		},
		methods,
	};
}

function evaluateQuantileSplitSuite(metricName, bundles, methodSpecs, splitMode = "groupKey") {
	const makeSamples = (featKey) =>
		bundles.map((b) => ({
			id: b.id,
			groupKey: splitMode === "langKey" ? b.language : b.repo,
			features: b[featKey],
			outcomes: b.outcomes[metricName],
		}));

	const oracleSamples = makeSamples(methodSpecs[0].featKey);
	const resQOracle = computeQuantileOracleCurve(oracleSamples, "single", "adaptive");

	const prepared = methodSpecs.map((sp) => {
		const samples = makeSamples(sp.featKey);
		const byId = new Map(samples.map((s) => [s.id, s]));
		if (sp.isOracle) {
			return {
				id: sp.id,
				label: sp.label,
				isOracle: true,
				samples,
				sweep: resQOracle.sweep,
				curve: resQOracle.paretoFrontier,
			};
		}
		const res = evaluateMarginRatioCV(samples, "single", "adaptive", sp.fitOpts);
		const itemsByIdx = samples.map((s) => {
			const r = res.rankedOrder.find((x) => x.id === s.id);
			return {
				id: s.id,
				priority: r.priority,
				single: s.outcomes.single,
				adaptive: s.outcomes.adaptive,
			};
		});
		return {
			id: sp.id,
			label: sp.label,
			isOracle: false,
			samples,
			itemsByIdx,
			sweep: res.sweep,
			curve: res.paretoFrontier,
		};
	});

	const singleAvgCost = Number((bundles.reduce((s, b) => s + b.outcomes[metricName].single.costUsd, 0) / bundles.length).toFixed(6));
	const singleAccPct = Number(((bundles.filter((b) => b.outcomes[metricName].single.passed).length / bundles.length) * 100).toFixed(2));
	const adapAvgCost = Number((bundles.reduce((s, b) => s + b.outcomes[metricName].adaptive.costUsd, 0) / bundles.length).toFixed(6));
	const adapAccPct = Number(((bundles.filter((b) => b.outcomes[metricName].adaptive.passed).length / bundles.length) * 100).toFixed(2));

	const allCosts = [singleAvgCost, adapAvgCost, ...prepared.flatMap((x) => x.sweep.map((p) => p.avgCostUsd))];
	const cMin = Number(Math.min(...allCosts).toFixed(6));
	const cMax = Number(Math.max(...allCosts).toFixed(6));

	// Paired 2000-resample bootstrap preserving full-budget quantile ranking per draw
	const rng = mulberry32(202608);
	const resamples = 2000;
	const n = oracleSamples.length;
	const audcDraws = Object.fromEntries(prepared.map((p) => [p.id, []]));
	for (let b = 0; b < resamples; b++) {
		const drawIdx = Array.from({ length: n }, () => Math.floor(rng() * n));
		for (const p of prepared) {
			if (p.isOracle) {
				const sub = drawIdx.map((i, j) => ({ ...oracleSamples[i], id: `${oracleSamples[i].id}#${j}` }));
				const qOr = computeQuantileOracleCurve(sub, "single", "adaptive");
				audcDraws[p.id].push(computeAudc(qOr.sweep, cMin, cMax));
			} else {
				const sorted = drawIdx
					.map((i) => p.itemsByIdx[i])
					.sort((a, b2) => b2.priority - a.priority || a.id.localeCompare(b2.id));
				const basePassTotal = sorted.reduce((s, x) => s + (x.single.passed ? 1 : 0), 0);
				const baseCostTotal = sorted.reduce((s, x) => s + x.single.costUsd, 0);
				let passAcc = basePassTotal;
				let costAcc = baseCostTotal;
				const sweep = [
					{
						lambda: 0,
						passed: passAcc,
						total: n,
						accuracyPct: (passAcc / n) * 100,
						avgCostUsd: costAcc / n,
						totalCostUsd: costAcc,
						avgTokens: 0,
						actionCounts: {},
					},
				];
				for (let k = 1; k <= n; k++) {
					const item = sorted[k - 1];
					passAcc += (item.adaptive.passed ? 1 : 0) - (item.single.passed ? 1 : 0);
					costAcc += item.adaptive.costUsd - item.single.costUsd;
					sweep.push({
						lambda: k / n,
						passed: passAcc,
						total: n,
						accuracyPct: (passAcc / n) * 100,
						avgCostUsd: costAcc / n,
						totalCostUsd: costAcc,
						avgTokens: 0,
						actionCounts: {},
					});
				}
				audcDraws[p.id].push(computeAudc(sweep, cMin, cMax));
			}
		}
	}

	const ciByMethod = {};
	for (const p of prepared) {
		const arr = [...audcDraws[p.id]].sort((a, b) => a - b);
		ciByMethod[p.id] = {
			low: Number(arr[Math.floor(0.025 * resamples)].toFixed(2)),
			high: Number(arr[Math.min(resamples - 1, Math.floor(0.975 * resamples))].toFixed(2)),
		};
	}
	const pairedDiffP = (idA, idB) => {
		const a = audcDraws[idA];
		const b = audcDraws[idB];
		if (!a || !b) return null;
		let wins = 0;
		let ties = 0;
		for (let i = 0; i < resamples; i++) {
			if (a[i] > b[i] + 1e-9) wins++;
			else if (Math.abs(a[i] - b[i]) <= 1e-9) ties++;
		}
		return Number(((resamples - wins - 0.5 * ties) / resamples).toFixed(4));
	};

	const oracleAudc = computeAudc(resQOracle.sweep, cMin, cMax);
	const oraclePeakAccPct = Number(Math.max(...resQOracle.paretoFrontier.map((p) => p.accuracyPct), 0).toFixed(2));
	const methods = prepared.map((p) => {
		const audc = computeAudc(p.sweep, cMin, cMax);
		const maxAcc = Math.max(...p.curve.map((pt) => pt.accuracyPct), 0);
		const minCostAtOraclePeak = p.curve.find((pt) => pt.accuracyPct >= oraclePeakAccPct - 0.01)?.avgCostUsd ?? null;
		const minPointCost = Math.min(...p.curve.map((pt) => pt.avgCostUsd));
		return {
			id: p.id,
			label: p.label,
			audc,
			ci95: ciByMethod[p.id],
			regret: Number((oracleAudc - audc).toFixed(4)),
			maxAcc: Number(maxAcc.toFixed(2)),
			minPointCost: Number(minPointCost.toFixed(6)),
			minCostAtOraclePeak,
			curve: p.curve,
			sweep: p.sweep,
		};
	});

	return {
		metric: metricName,
		splitMode,
		sweepMode: "quantile-margin-ratio",
		n: bundles.length,
		costDomain: { cMin, cMax },
		oraclePeakAccPct,
		baselines: {
			single: { accuracyPct: singleAccPct, avgCostUsd: singleAvgCost },
			adaptive: { accuracyPct: adapAccPct, avgCostUsd: adapAvgCost },
		},
		pValues: {
			v2CombVsPrompt: pairedDiffP("v2-combined", "prompt-only"),
			v2GraphVsPrompt: pairedDiffP("v2-graph", "prompt-only"),
			v2CombVsV1: pairedDiffP("v2-combined", "v1-combined"),
			v2GraphVsV1: pairedDiffP("v2-graph", "v1-combined"),
		},
		methods,
	};
}

function buildStepPath(frontier, mapX, mapY, xMaxCoord) {
	if (!frontier.length) return "";
	const sorted = [...frontier].sort((a, b) => a.avgCostUsd - b.avgCostUsd);
	const parts = [`M ${mapX(sorted[0].avgCostUsd).toFixed(1)} ${mapY(sorted[0].accuracyPct).toFixed(1)}`];
	for (let i = 1; i < sorted.length; i++) {
		const prev = sorted[i - 1];
		const cur = sorted[i];
		parts.push(`L ${mapX(cur.avgCostUsd).toFixed(1)} ${mapY(prev.accuracyPct).toFixed(1)}`);
		parts.push(`L ${mapX(cur.avgCostUsd).toFixed(1)} ${mapY(cur.accuracyPct).toFixed(1)}`);
	}
	parts.push(`L ${xMaxCoord.toFixed(1)} ${mapY(sorted[sorted.length - 1].accuracyPct).toFixed(1)}`);
	return parts.join(" ");
}

function buildMultiLangSvg(loroSuite, crossLangSuite, meta) {
	const W = 1280;
	const H = 740;
	const C = {
		bg: "#0d1117",
		card: "#161b22",
		cardAlt: "#1c2128",
		border: "#30363d",
		grid: "#21262d",
		text: "#e6edf3",
		muted: "#8b949e",
		oracle: "#e3b341",
		v2comb: "#3fb950",
		v2graph: "#58a6ff",
		prompt: "#f0883e",
		v1: "#a371f7",
	};
	const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
	const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

	const mOracle = loroSuite.methods.find((m) => m.id === "oracle");
	const mV2Comb = loroSuite.methods.find((m) => m.id === "v2-combined");
	const mV2Graph = loroSuite.methods.find((m) => m.id === "v2-graph");
	const mPrompt = loroSuite.methods.find((m) => m.id === "prompt-only");
	const mV1Comb = loroSuite.methods.find((m) => m.id === "v1-combined");

	const clV2Comb = crossLangSuite.methods.find((m) => m.id === "v2-combined");
	const clV2Graph = crossLangSuite.methods.find((m) => m.id === "v2-graph");
	const clPrompt = crossLangSuite.methods.find((m) => m.id === "prompt-only");
	const clOracle = crossLangSuite.methods.find((m) => m.id === "oracle");

	const px0 = 94;
	const px1 = 764;
	const py0 = 198;
	const py1 = 636;
	const rawXMin = loroSuite.costDomain.cMin;
	const rawXMax = loroSuite.costDomain.cMax;
	const xPad = Math.max(0.002, (rawXMax - rawXMin) * 0.14);
	const xMin = Math.max(0, rawXMin - xPad * 0.6);
	const xMax = rawXMax + xPad;

	const allAccs = [
		loroSuite.baselines.single.accuracyPct,
		loroSuite.baselines.adaptive.accuracyPct,
		...loroSuite.methods.flatMap((m) => m.curve.map((p) => p.accuracyPct)),
	];
	const yMin = Math.max(0, Math.floor((Math.min(...allAccs) - 6) / 5) * 5);
	const yMax = Math.min(100, Math.ceil((Math.max(...allAccs) + 8) / 5) * 5);
	const mapX = (c) => px0 + ((Math.max(xMin, Math.min(xMax, c)) - xMin) / (xMax - xMin || 1)) * (px1 - px0);
	const mapY = (a) => py1 - ((Math.max(yMin, Math.min(yMax, a)) - yMin) / (yMax - yMin || 1)) * (py1 - py0);

	const bestOurs = mV2Comb.audc >= mV2Graph.audc ? mV2Comb : mV2Graph;
	const gainVsPrompt = (bestOurs.audc - mPrompt.audc).toFixed(2);
	const gainVsV1 = (bestOurs.audc - mV1Comb.audc).toFixed(2);

	const svg = [];
	svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
	svg.push(`<rect width="${W}" height="${H}" fill="${C.bg}"/>`);
	svg.push(`<text x="32" y="40" fill="${C.text}" font-family="${FONT}" font-size="20" font-weight="700">Multi-Language SWE-bench LORO &amp; Cross-Language Transfer (n=${meta.n}: ${meta.jsCount} JS/TS + ${meta.pyCount} Python)</text>`);
	svg.push(`<text x="32" y="63" fill="${C.muted}" font-family="${FONT}" font-size="12.2">${meta.repoCount} Repositories · Zero-Token 1-Hop Ego-Graph Routing · Real DeepSeek-Flash Trajectories ($${meta.totalSpendUsd.toFixed(2)} Total)</text>`);

	const clBestV2 = clV2Graph.audc >= clV2Comb.audc ? clV2Graph : clV2Comb;
	const kpis = [
		{ title: "Best V2 Ego-Graph (LORO AUDC)", val: `${bestOurs.audc.toFixed(2)}%`, sub: `Δ Prompt: ${Number(gainVsPrompt) >= 0 ? "+" : ""}${gainVsPrompt} · Δ V1: ${Number(gainVsV1) >= 0 ? "+" : ""}${gainVsV1}`, accent: C.v2comb },
		{ title: "Prompt-Only Supervised (LORO)", val: `${mPrompt.audc.toFixed(2)}%`, sub: `95% CI [${mPrompt.ci95.low}, ${mPrompt.ci95.high}]`, accent: C.prompt },
		{ title: "Cross-Language (Py ↔ JS/TS)", val: `${clBestV2.audc.toFixed(2)}% vs ${clPrompt.audc.toFixed(2)}%`, sub: `V2 Ego-Only vs Prompt (Comb ${clV2Comb.audc.toFixed(2)}%, Oracle ${clOracle.audc.toFixed(1)}%)`, accent: C.v2graph },
		{ title: "Oracle / Single / Adaptive Peak", val: `${loroSuite.oraclePeakAccPct.toFixed(1)}% / ${loroSuite.baselines.single.accuracyPct.toFixed(1)}% / ${loroSuite.baselines.adaptive.accuracyPct.toFixed(1)}%`, sub: `Regret: V2 ${bestOurs.regret.toFixed(2)} vs Prompt ${mPrompt.regret.toFixed(2)}`, accent: C.oracle },
	];
	kpis.forEach((k, i) => {
		const cx = 32 + i * 308;
		svg.push(`<rect x="${cx}" y="80" width="292" height="66" rx="8" fill="${C.card}" stroke="${C.border}"/>`);
		svg.push(`<rect x="${cx}" y="80" width="4" height="66" rx="2" fill="${k.accent}"/>`);
		svg.push(`<text x="${cx + 14}" y="100" fill="${C.muted}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(k.title)}</text>`);
		svg.push(`<text x="${cx + 14}" y="122" fill="${C.text}" font-family="${MONO}" font-size="16.5" font-weight="700">${esc(k.val)}</text>`);
		svg.push(`<text x="${cx + 14}" y="138" fill="${C.muted}" font-family="${FONT}" font-size="11">${esc(k.sub)}</text>`);
	});

	// Panel A
	svg.push(`<rect x="32" y="160" width="756" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="52" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">A. ${meta.repoCount}-Fold Leave-One-Repo-Out Pareto Envelope (Strict Resolved Rate vs. Cost)</text>`);

	const yStep = Math.max(5, Math.round((yMax - yMin) / 5 / 5) * 5);
	for (let yt = yMin; yt <= yMax; yt += yStep) {
		const yy = mapY(yt);
		svg.push(`<line x1="${px0}" y1="${yy.toFixed(1)}" x2="${px1}" y2="${yy.toFixed(1)}" stroke="${C.grid}" stroke-dasharray="3,3"/>`);
		svg.push(`<text x="${px0 - 10}" y="${(yy + 4).toFixed(1)}" text-anchor="end" fill="${C.muted}" font-family="${MONO}" font-size="11">${yt}%</text>`);
	}
	for (let i = 0; i <= 5; i++) {
		const xt = xMin + ((xMax - xMin) * i) / 5;
		const xx = mapX(xt);
		svg.push(`<line x1="${xx.toFixed(1)}" y1="${py0}" x2="${xx.toFixed(1)}" y2="${py1}" stroke="${C.grid}" stroke-dasharray="3,3"/>`);
		svg.push(`<text x="${xx.toFixed(1)}" y="${py1 + 17}" text-anchor="middle" fill="${C.muted}" font-family="${MONO}" font-size="10.5">$${xt.toFixed(3)}</text>`);
	}
	svg.push(`<line x1="${px0}" y1="${py0}" x2="${px0}" y2="${py1}" stroke="${C.border}" stroke-width="1.5"/>`);
	svg.push(`<line x1="${px0}" y1="${py1}" x2="${px1}" y2="${py1}" stroke="${C.border}" stroke-width="1.5"/>`);
	svg.push(`<text x="${(px0 + px1) / 2}" y="${py1 + 38}" text-anchor="middle" fill="${C.muted}" font-family="${FONT}" font-size="12" font-weight="600">Average API Cost per Instance (USD, out-of-repo LORO selection)</text>`);
	svg.push(`<text x="48" y="${(py0 + py1) / 2}" text-anchor="middle" fill="${C.muted}" font-family="${FONT}" font-size="12" font-weight="600" transform="rotate(-90 48 ${(py0 + py1) / 2})">Strict Resolved Rate (%)</text>`);

	const series = [
		{ m: mV1Comb, color: C.v1, dash: "7,4", width: 2.1, yOff: 0.3 },
		{ m: mPrompt, color: C.prompt, dash: "5,3", width: 2.3, yOff: -0.3 },
		{ m: mV2Graph, color: C.v2graph, dash: "3,3", width: 2.5, yOff: 0.15 },
		{ m: mV2Comb, color: C.v2comb, dash: "", width: 3.1, yOff: -0.1 },
		{ m: mOracle, color: C.oracle, dash: "2,3", width: 2.4, yOff: 0 },
	];

	for (const s of series) {
		const shifted = s.m.curve.map((p) => ({ ...p, accuracyPct: p.accuracyPct + s.yOff }));
		const d = buildStepPath(shifted, mapX, mapY, px1);
		if (d) svg.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		for (const p of s.m.curve) {
			svg.push(`<circle cx="${mapX(p.avgCostUsd).toFixed(1)}" cy="${mapY(p.accuracyPct).toFixed(1)}" r="${s.m.id === "v2-combined" ? 4.8 : 3.6}" fill="${s.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		}
	}

	const refs = [
		{ label: "Single-Flash", f: loroSuite.baselines.single, color: "#79c0ff", dx: -10, dy: 4, anchor: "end" },
		{ label: "Adaptive-Flash", f: loroSuite.baselines.adaptive, color: C.v1, dx: 0, dy: -12, anchor: "end" },
	];
	for (const r of refs) {
		const rx = mapX(r.f.avgCostUsd);
		const ry = mapY(r.f.accuracyPct);
		svg.push(`<polygon points="${rx},${ry - 6} ${rx + 6},${ry} ${rx},${ry + 6} ${rx - 6},${ry}" fill="${r.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		svg.push(`<text x="${(rx + r.dx).toFixed(1)}" y="${(ry + r.dy).toFixed(1)}" text-anchor="${r.anchor}" fill="${r.color}" font-family="${FONT}" font-size="10.2" font-weight="600">${esc(r.label)} (${r.f.accuracyPct.toFixed(1)}%, $${r.f.avgCostUsd.toFixed(4)})</text>`);
	}

	// Legend placed in empty right region (x >= 492) strictly clear of vertical transition (~480)
	svg.push(`<rect x="${px1 - 268}" y="${py1 - 128}" width="258" height="116" rx="6" fill="${C.cardAlt}" stroke="${C.border}" fill-opacity="0.95"/>`);
	series.slice().reverse().forEach((s, idx) => {
		const ly = py1 - 108 + idx * 21;
		svg.push(`<line x1="${px1 - 258}" y1="${ly}" x2="${px1 - 238}" y2="${ly}" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		svg.push(`<text x="${px1 - 231}" y="${ly + 3.5}" fill="${C.text}" font-family="${FONT}" font-size="9.4">${esc(s.m.label)} · ${s.m.audc.toFixed(2)}%</text>`);
	});

	// Panel B
	const bx = 804;
	svg.push(`<rect x="${bx}" y="160" width="444" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 18}" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">B. Multi-Repo LORO &amp; Cross-Language Summary</text>`);
	svg.push(`<text x="${bx + 18}" y="204" fill="${C.muted}" font-family="${FONT}" font-size="11">Paired Bootstrap 95% CI (2,000 resamples) across ${meta.repoCount} Repositories</text>`);

	const bars = [
		{ label: "Oracle Upper Bound", m: mOracle, color: C.oracle },
		{ label: "V2 Scale-Invariant Ego+Prompt", m: mV2Comb, color: C.v2comb },
		{ label: "V2 Scale-Invariant Ego-Only", m: mV2Graph, color: C.v2graph },
		{ label: "Prompt-Only (RouteLLM)", m: mPrompt, color: C.prompt },
		{ label: "V1 Raw Unlocalized Graph+Prompt", m: mV1Comb, color: C.v1 },
	];
	const maxScale = Math.max(25, Math.ceil((mOracle.audc + 5) / 5) * 5);
	bars.forEach((b, idx) => {
		const ry = 230 + idx * 50;
		svg.push(`<text x="${bx + 18}" y="${ry}" fill="${C.text}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(b.label)}</text>`);
		svg.push(`<text x="${bx + 424}" y="${ry}" text-anchor="end" fill="${b.color}" font-family="${MONO}" font-size="11" font-weight="700">${b.m.audc.toFixed(2)}% [${b.m.ci95.low}, ${b.m.ci95.high}]</text>`);
		const barX = bx + 18;
		const barMaxW = 406;
		const w = Math.max(4, Math.min(barMaxW, (b.m.audc / maxScale) * barMaxW));
		svg.push(`<rect x="${barX}" y="${ry + 8}" width="${barMaxW}" height="15" rx="4" fill="${C.cardAlt}"/>`);
		svg.push(`<rect x="${barX}" y="${ry + 8}" width="${w.toFixed(1)}" height="15" rx="4" fill="${b.color}" fill-opacity="0.88"/>`);
	});

	svg.push(`<rect x="${bx + 18}" y="492" width="406" height="186" rx="8" fill="${C.cardAlt}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 30}" y="514" fill="${C.text}" font-family="${FONT}" font-size="12" font-weight="700">Zero-Shot Cross-Language &amp; Statistical Tests</text>`);
	const bullets = [
		`1. Cohort: ${meta.n} tasks (${meta.jsCount} JS/TS, ${meta.pyCount} Python, ${meta.repoCount} repos)`,
		`2. Single vs Adaptive: ${loroSuite.baselines.single.accuracyPct.toFixed(1)}% vs ${loroSuite.baselines.adaptive.accuracyPct.toFixed(1)}% (Oracle ${loroSuite.oraclePeakAccPct.toFixed(1)}%)`,
		`3. LORO p (Ego-Only / Comb > Prompt): p=${loroSuite.pValues.v2GraphVsPrompt} / p=${loroSuite.pValues.v2CombVsPrompt}`,
		`4. Cross-Lang V2 Ego-Only vs Prompt: ${clBestV2.audc.toFixed(2)}% vs ${clPrompt.audc.toFixed(2)}%`,
		`5. Prompt Cache Hit: ${meta.cacheHitPct.toFixed(1)}% · Verified Spend: $${meta.totalSpendUsd.toFixed(2)}`,
	];
	bullets.forEach((line, idx) => {
		svg.push(`<text x="${bx + 30}" y="${540 + idx * 25}" fill="${C.muted}" font-family="${FONT}" font-size="10.8">${esc(line)}</text>`);
	});

	svg.push(`<text x="32" y="720" fill="${C.muted}" font-family="${FONT}" font-size="11">Data: icml-swebench-50.json (JS/TS + Python Gold-Patch Verified) · Script: scripts/eval-icml-step5-multilang-loro.mjs</text>`);
	svg.push("</svg>");
	return svg.join("\n");
}

function renderPng(svgPath, pngPath) {
	const browsers = [
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
	];
	const browser = browsers.find((p) => existsSync(p));
	if (!browser) return false;
	const tmpHtml = join(tmpdir(), `lemma-icml-step5-${Date.now()}.html`);
	const svgText = readFileSync(svgPath, "utf8");
	writeFileSync(tmpHtml, `<!doctype html><html><body style="margin:0;padding:0;background:#0d1117;overflow:hidden;">${svgText}</body></html>`, "utf8");
	try {
		execFileSync(
			browser,
			["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2", "--window-size=1280,740", `--screenshot=${pngPath}`, `file:///${tmpHtml.replace(/\\/g, "/")}`],
			{ stdio: "ignore", timeout: 30_000, windowsHide: true },
		);
		return existsSync(pngPath);
	} finally {
		rmSync(tmpHtml, { force: true });
	}
}

const manifest = JSON.parse(readFileSync(MERGED_MANIFEST_PATH, "utf8"));
const jsReport = JSON.parse(readFileSync(JS_REPORT_PATH, "utf8"));
const pyReport = JSON.parse(readFileSync(PY_REPORT_PATH, "utf8"));
const jsFeatsV2 = existsSync(JS_FEAT_V2_PATH) ? JSON.parse(readFileSync(JS_FEAT_V2_PATH, "utf8")) : {};
const pyFeatsV2 = existsSync(PY_FEAT_PATH) ? JSON.parse(readFileSync(PY_FEAT_PATH, "utf8")) : {};

const runsMap = new Map();
for (const r of [...(jsReport.runs ?? []), ...(pyReport.runs ?? [])]) {
	runsMap.set(`${r.instanceId}::${r.arm}`, r);
}

const bundles = [];
let totalSpendUsd = 0;
let totalCacheRead = 0;
let totalPromptRead = 0;

for (const inst of manifest) {
	const rSingle = runsMap.get(`${inst.instance_id}::single`);
	const rAdapt = runsMap.get(`${inst.instance_id}::lemma-adaptive`);
	if (!rSingle || !rAdapt || !rSingle.usage || !rAdapt.usage) continue;

	const lang = inst.language ?? (pyFeatsV2[inst.instance_id] || jsFeatsV2[inst.instance_id] ? (inst.language ?? "js_ts") : "unknown");
	let feat = pyFeatsV2[inst.instance_id] ?? jsFeatsV2[inst.instance_id];
	if (!feat) {
		const repoDir = ensureCachedCheckout(inst.repo, inst.base_commit);
		feat = extractGraphComplexity(repoDir, inst.problem_statement);
		pyFeatsV2[inst.instance_id] = feat;
	}

	const cS = calcCostUsd(rSingle.usage);
	const cA = calcCostUsd(rAdapt.usage);
	totalSpendUsd += cS + cA;
	totalCacheRead += (rSingle.usage.cacheRead ?? 0) + (rAdapt.usage.cacheRead ?? 0);
	totalPromptRead += (rSingle.usage.input ?? 0) + (rSingle.usage.cacheRead ?? 0) + (rAdapt.usage.input ?? 0) + (rAdapt.usage.cacheRead ?? 0);

	bundles.push({
		id: inst.instance_id,
		repo: inst.repo,
		language: inst.language ?? (inst.dataset?.includes("Lite") ? "python" : "js_ts"),
		feat,
		v1Combined: extractCombinedFeatures(feat, inst.problem_statement),
		v2GraphOnly: extractScaleInvariantGraphFeatures(feat),
		v2Combined: extractScaleInvariantCombinedFeatures(feat, inst.problem_statement),
		promptOnly: extractPromptOnlyFeatures(inst.problem_statement),
		runs: { single: rSingle, adaptive: rAdapt },
		outcomes: {
			resolved: {
				single: { passed: Boolean(rSingle.resolved), costUsd: cS, tokens: rSingle.usage.totalTokens },
				adaptive: { passed: Boolean(rAdapt.resolved), costUsd: cA, tokens: rAdapt.usage.totalTokens },
			},
			f2pSolved: {
				single: { passed: rSingle.failToPassTotal > 0 && rSingle.failToPassPassed === rSingle.failToPassTotal, costUsd: cS, tokens: rSingle.usage.totalTokens },
				adaptive: { passed: rAdapt.failToPassTotal > 0 && rAdapt.failToPassPassed === rAdapt.failToPassTotal, costUsd: cA, tokens: rAdapt.usage.totalTokens },
			},
		},
	});
}

writeFileSync(PY_FEAT_PATH, `${JSON.stringify(pyFeatsV2, null, 2)}\n`, "utf8");

const v2Fit = { l2Prob: 3.0, l2Cost: 3.0, costScale: 1000 };
const v1Fit = { l2Prob: 1.5, l2Cost: 2.0, costScale: 1000 };

const specs = [
	{ id: "oracle", label: "Oracle Upper Bound", featKey: "v2Combined", isOracle: true },
	{ id: "v2-combined", label: "V2 Scale-Invariant Ego+Prompt", featKey: "v2Combined", fitOpts: v2Fit },
	{ id: "v2-graph", label: "V2 Scale-Invariant Ego-Only", featKey: "v2GraphOnly", fitOpts: v2Fit },
	{ id: "prompt-only", label: "Prompt-Only Supervised (RouteLLM)", featKey: "promptOnly", fitOpts: v1Fit },
	{ id: "v1-combined", label: "V1 Raw Unlocalized Graph+Prompt", featKey: "v1Combined", fitOpts: v1Fit },
];

const loroStrict = evaluateQuantileSplitSuite("resolved", bundles, specs, "groupKey");
const loroF2p = evaluateQuantileSplitSuite("f2pSolved", bundles, specs, "groupKey");
const crossLangStrict = evaluateQuantileSplitSuite("resolved", bundles, specs, "langKey");

const loroWideDual = evaluateSplitSuite("resolved", bundles, specs, "groupKey");
const crossLangWideDual = evaluateSplitSuite("resolved", bundles, specs, "langKey");

const repoCount = new Set(bundles.map((b) => b.repo)).size;
const jsCount = bundles.filter((b) => b.language === "js_ts").length;
const pyCount = bundles.filter((b) => b.language === "python").length;
const cacheHitPct = totalPromptRead > 0 ? (totalCacheRead / totalPromptRead) * 100 : 0;

const meta = {
	n: bundles.length,
	jsCount,
	pyCount,
	repoCount,
	totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
	cacheHitPct: Number(cacheHitPct.toFixed(2)),
};

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(dirname(OUT_SVG), { recursive: true });
mkdirSync(dirname(OUT_DOC), { recursive: true });

const outputObj = {
	generatedAt: new Date().toISOString(),
	meta,
	loroQuantile: loroStrict,
	loroF2pQuantile: loroF2p,
	crossLangQuantile: crossLangStrict,
	loroWideDual,
	crossLangWideDual,
	byLanguage: {
		js_ts: {
			n: jsCount,
			singleResolved: bundles.filter((b) => b.language === "js_ts" && b.runs.single.resolved).length,
			adaptiveResolved: bundles.filter((b) => b.language === "js_ts" && b.runs.adaptive.resolved).length,
		},
		python: {
			n: pyCount,
			singleResolved: bundles.filter((b) => b.language === "python" && b.runs.single.resolved).length,
			adaptiveResolved: bundles.filter((b) => b.language === "python" && b.runs.adaptive.resolved).length,
		},
	},
};
writeFileSync(join(OUT_DIR, "results.json"), `${JSON.stringify(outputObj, null, 2)}\n`, "utf8");

const svgStr = buildMultiLangSvg(loroStrict, crossLangStrict, meta);
writeFileSync(OUT_SVG, svgStr, "utf8");
const pngOk = renderPng(OUT_SVG, OUT_PNG);

const md = `# ICML Step 5: Multi-Language SWE-bench LORO & Zero-Shot Cross-Language Study ($n=${meta.n}$, ${meta.repoCount} Repos)

> **${meta.jsCount} JS/TS + ${meta.pyCount} Python** Gold-Patch Pre-Flight verified public SWE-bench instances across **${meta.repoCount} distinct repositories**, evaluated with real DeepSeek-Flash dual-arm trajectories (total spend: \$${meta.totalSpendUsd.toFixed(4)}, prompt cache hit rate: ${meta.cacheHitPct.toFixed(1)}%).

![ICML Step 5 Multi-Language LORO](../assets/bench-icml-step5-multilang-loro.png)

## 1. Cohort Summary (${meta.n} Instances across ${meta.repoCount} Repositories)

- **JS/TS (${jsCount} tasks)**: Single **${outputObj.byLanguage.js_ts.singleResolved}/${jsCount}**, Adaptive **${outputObj.byLanguage.js_ts.adaptiveResolved}/${jsCount}**
- **Python (${pyCount} tasks)**: Single **${outputObj.byLanguage.python.singleResolved}/${pyCount}**, Adaptive **${outputObj.byLanguage.python.adaptiveResolved}/${pyCount}**
- **Combined (${meta.n} tasks)**: Single **${loroStrict.baselines.single.accuracyPct.toFixed(1)}%** (\$${loroStrict.baselines.single.avgCostUsd.toFixed(4)}) vs. Adaptive **${loroStrict.baselines.adaptive.accuracyPct.toFixed(1)}%** (\$${loroStrict.baselines.adaptive.avgCostUsd.toFixed(4)}) vs. **Oracle Union ${loroStrict.oraclePeakAccPct.toFixed(1)}%**

## 2. Full-Budget Quantile Sweep ($q \\in [0, 1]$, RouteLLM Protocol) — ${meta.repoCount}-Fold LORO (Domain $[\$${loroStrict.costDomain.cMin.toFixed(4)}, \$${loroStrict.costDomain.cMax.toFixed(4)}]$)

| Method (${meta.repoCount}-Fold LORO) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC ↑ |
|---|---:|:---:|---:|---:|
${loroStrict.methods.map((m) => {
	const f = loroF2p.methods.find((x) => x.id === m.id);
	return `| **${m.label}** | **${m.audc.toFixed(2)}%** | [${m.ci95.low.toFixed(2)}, ${m.ci95.high.toFixed(2)}] | ${m.regret.toFixed(2)} pts | ${f ? `${f.audc.toFixed(2)}%` : "—"} |`;
}).join("\n")}

Paired 2,000-resample Bootstrap one-sided p-values:
- \`V2 Ego+Prompt > Prompt-Only\`: $p = ${loroStrict.pValues.v2CombVsPrompt}$
- \`V2 Ego-Only > Prompt-Only\`: $p = ${loroStrict.pValues.v2GraphVsPrompt}$
- \`V2 Ego+Prompt > V1 Raw\`: $p = ${loroStrict.pValues.v2CombVsV1}$
- \`V2 Ego-Only > V1 Raw\`: $p = ${loroStrict.pValues.v2GraphVsV1}$

## 3. Zero-Shot Cross-Language Transfer (Train Python ↔ Test JS/TS, Full-Budget Quantile Sweep)

| Method (Cross-Language Split) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ |
|---|---:|:---:|---:|
${crossLangStrict.methods.map((m) => `| **${m.label}** | **${m.audc.toFixed(2)}%** | [${m.ci95.low.toFixed(2)}, ${m.ci95.high.toFixed(2)}] | ${m.regret.toFixed(2)} pts |`).join("\n")}

## 4. Wide-$\\lambda$ Lagrangian Dual Sweep ($\\lambda \\in [0, 10^6]$)

| Method | 9-Fold LORO AUDC ↑ | Regret ↓ | Cross-Language AUDC ↑ |
|---|---:|---:|---:|
${loroWideDual.methods.map((m) => {
	const c = crossLangWideDual.methods.find((x) => x.id === m.id);
	return `| **${m.label}** | **${m.audc.toFixed(2)}%** | ${m.regret.toFixed(2)} pts | ${c ? `${c.audc.toFixed(2)}%` : "—"} |`;
}).join("\n")}
`;
writeFileSync(OUT_DOC, md, "utf8");

console.log(`Multi-language LORO evaluated: n=${meta.n} (${meta.jsCount} JS/TS + ${meta.pyCount} Py) across ${meta.repoCount} repos. PNG=${pngOk}`);
console.log(`Fixed: Single=${loroStrict.baselines.single.accuracyPct}% ($${loroStrict.baselines.single.avgCostUsd.toFixed(4)}), Adaptive=${loroStrict.baselines.adaptive.accuracyPct}% ($${loroStrict.baselines.adaptive.avgCostUsd.toFixed(4)}), Oracle=${loroStrict.oraclePeakAccPct}%`);
console.log("\n=== Full-Budget Quantile Sweep: 9-Fold LORO ===");
for (const m of loroStrict.methods) {
	console.log(`${m.label.padEnd(36)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}] Regret=${m.regret.toFixed(2)}`);
}
console.log("Quantile p-values:", loroStrict.pValues);
console.log("\n=== Full-Budget Quantile Sweep: Cross-Language (Train Py <-> Test JS/TS) ===");
for (const m of crossLangStrict.methods) {
	console.log(`${m.label.padEnd(36)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}] Regret=${m.regret.toFixed(2)}`);
}
console.log("\n=== Wide-Lambda Dual (0..1e6): 9-Fold LORO ===");
for (const m of loroWideDual.methods) {
	console.log(`${m.label.padEnd(36)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}] Regret=${m.regret.toFixed(2)}`);
}
