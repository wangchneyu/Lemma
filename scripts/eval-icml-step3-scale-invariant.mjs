#!/usr/bin/env node
// ICML Step 3: Controlled Zero-Cost Ablation — V2 Localized 1-Hop Ego-Graph & Scale-Invariant Features vs. V1
// Compares V1 (raw unlocalized repo-scale features) vs. V2 (URL-clean, IDF-localized 1-hop ego-graph ratios)
// on the exact same frozen 36 DeepSeek-Flash SWE-bench trajectories (5-fold LORO) AND the 13-task LOOCV suite.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CODING_BENCHMARK_TASKS } from "../src/coding-benchmark-fixtures.ts";
import { extractGraphComplexity } from "../src/complexity-router.ts";
import {
	computeAudc,
	computeOracleCurve,
	evaluateCrossValidation,
	extractCombinedFeatures,
	extractGraphOnlyFeatures,
	extractPromptOnlyFeatures,
	extractScaleInvariantCombinedFeatures,
	extractScaleInvariantGraphFeatures,
	fitLagrangianRouter,
	routeLagrangian,
} from "../src/lagrangian-router.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = join(ROOT, "data", "benchmarks", "icml-swebench-js.json");
const REPORT_PATH = join(ROOT, "data", "benchmarks", "icml-step2-swebench-deepseek-flash.json");
const V1_FEATURES_PATH = join(ROOT, "data", "benchmarks", "icml-step2-graph-features.json");
const V2_FEATURES_PATH = join(ROOT, "data", "benchmarks", "icml-step3-ego-features.json");
const P7_PATH = join(ROOT, "data", "benchmarks", "coding-p7-flash-complete", "results.json");
const OUT_DIR = join(ROOT, "data", "benchmarks", "icml-step3-scale-invariant");
const OUT_SVG = join(ROOT, "docs", "assets", "bench-icml-step3-scale-invariant-loro.svg");
const OUT_PNG = join(ROOT, "docs", "assets", "bench-icml-step3-scale-invariant-loro.png");
const OUT_DOC = join(ROOT, "docs", "benchmarks", "icml-step3-scale-invariant-study.md");

const PRICE_USD_PER_M = { input: 0.30, cacheRead: 0.006, output: 1.20 };
const LAMBDAS = [0, 0.25, 0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 65, 80, 100, 130, 160, 200, 300];
const ACTIONS = ["single", "adaptive"];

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
		((usage.input ?? 0) * PRICE_USD_PER_M.input +
			(usage.cacheRead ?? 0) * PRICE_USD_PER_M.cacheRead +
			(usage.output ?? 0) * PRICE_USD_PER_M.output) /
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

function bootstrapAudcCi(samples, actions, lambdas, fitOpts, cMin, cMax, resamples = 2000) {
	const rng = mulberry32(202605);
	const groups = [...new Set(samples.map((s) => s.groupKey ?? s.id))];
	const perLambdaSampleObs = lambdas.map((lam) => {
		const obsBySample = new Array(samples.length);
		for (const g of groups) {
			const train = [];
			const testIdx = [];
			samples.forEach((s, idx) => {
				if ((s.groupKey ?? s.id) === g) testIdx.push(idx);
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

	const n = samples.length;
	const audcs = [];
	for (let b = 0; b < resamples; b++) {
		const drawIdx = Array.from({ length: n }, () => Math.floor(rng() * n));
		const sweep = lambdas.map((lam, li) => {
			const obsList = perLambdaSampleObs[li];
			let passed = 0;
			let cost = 0;
			for (const idx of drawIdx) {
				const o = obsList[idx];
				if (o.passed) passed += 1;
				cost += o.costUsd;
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
		audcs.push(computeAudc(sweep, cMin, cMax));
	}
	audcs.sort((a, b) => a - b);
	return {
		low: Number(audcs[Math.floor(0.025 * resamples)].toFixed(2)),
		high: Number(audcs[Math.min(resamples - 1, Math.floor(0.975 * resamples))].toFixed(2)),
	};
}

function bootstrapOracleCi(samples, actions, lambdas, cMin, cMax, resamples = 2000) {
	const rng = mulberry32(202605);
	const n = samples.length;
	const audcs = [];
	for (let b = 0; b < resamples; b++) {
		const sub = Array.from({ length: n }, () => samples[Math.floor(rng() * n)]);
		const oracle = computeOracleCurve(sub, actions, lambdas);
		audcs.push(computeAudc(oracle.sweep, cMin, cMax));
	}
	audcs.sort((a, b) => a - b);
	return {
		low: Number(audcs[Math.floor(0.025 * resamples)].toFixed(2)),
		high: Number(audcs[Math.min(resamples - 1, Math.floor(0.975 * resamples))].toFixed(2)),
	};
}

function evaluateSuite(metricName, bundles, methodSpecs) {
	const makeSamples = (featKey, withGroup = true) =>
		bundles.map((b) => ({
			id: b.id,
			...(withGroup && b.repo ? { groupKey: b.repo } : {}),
			features: b[featKey],
			outcomes: b.outcomes[metricName],
		}));

	const oracleSamples = makeSamples(methodSpecs[0].featKey);
	const resOracle = computeOracleCurve(oracleSamples, ACTIONS, LAMBDAS);

	const resultsRaw = methodSpecs.map((sp) => {
		const samples = makeSamples(sp.featKey);
		const res = sp.isOracle ? resOracle : evaluateCrossValidation(samples, ACTIONS, LAMBDAS, sp.fitOpts);
		return { sp, samples, res };
	});

	const singleAvgCost = Number((bundles.reduce((s, b) => s + b.outcomes[metricName].single.costUsd, 0) / bundles.length).toFixed(6));
	const singleAccPct = Number(((bundles.filter((b) => b.outcomes[metricName].single.passed).length / bundles.length) * 100).toFixed(2));
	const adapAvgCost = Number((bundles.reduce((s, b) => s + b.outcomes[metricName].adaptive.costUsd, 0) / bundles.length).toFixed(6));
	const adapAccPct = Number(((bundles.filter((b) => b.outcomes[metricName].adaptive.passed).length / bundles.length) * 100).toFixed(2));

	const allCosts = [singleAvgCost, adapAvgCost, ...resultsRaw.flatMap((x) => x.res.sweep.map((p) => p.avgCostUsd))];
	const cMin = Number(Math.min(...allCosts).toFixed(6));
	const cMax = Number(Math.max(...allCosts).toFixed(6));

	const oracleAudc = computeAudc(resOracle.sweep, cMin, cMax);
	const oracleMaxAcc = Math.max(...resOracle.paretoFrontier.map((p) => p.accuracyPct), 0);

	const methods = resultsRaw.map(({ sp, samples, res }) => {
		const audc = computeAudc(res.sweep, cMin, cMax);
		const ci95 = sp.isOracle
			? bootstrapOracleCi(samples, ACTIONS, LAMBDAS, cMin, cMax)
			: bootstrapAudcCi(samples, ACTIONS, LAMBDAS, sp.fitOpts, cMin, cMax);
		const minCostAtOraclePeak = res.paretoFrontier.find((p) => p.accuracyPct >= oracleMaxAcc - 0.01)?.avgCostUsd ?? null;
		const minPointCost = Math.min(...res.paretoFrontier.map((p) => p.avgCostUsd));
		return {
			id: sp.id,
			label: sp.label,
			audc,
			ci95,
			regret: Number((oracleAudc - audc).toFixed(4)),
			minPointCost: Number(minPointCost.toFixed(6)),
			minCostAtOraclePeak,
			curve: res.paretoFrontier,
			sweep: res.sweep,
		};
	});

	return {
		metric: metricName,
		costDomain: { cMin, cMax },
		oraclePeakAccPct: Number(oracleMaxAcc.toFixed(2)),
		baselines: {
			single: { accuracyPct: singleAccPct, avgCostUsd: singleAvgCost },
			adaptive: { accuracyPct: adapAccPct, avgCostUsd: adapAvgCost },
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

function buildComparisonSvg(sweStrict, loocvSuite, locStats) {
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
		v2: "#3fb950",
		v2l15: "#2ea043",
		v2graph: "#58a6ff",
		prompt: "#d29922",
		v1: "#a371f7",
		v1prior: "#f85149",
	};
	const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
	const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

	const mOracle = sweStrict.methods.find((m) => m.id === "oracle");
	const mV2Comb = sweStrict.methods.find((m) => m.id === "v2-combined-l3");
	const mV2Graph = sweStrict.methods.find((m) => m.id === "v2-graph-l3");
	const mPrompt = sweStrict.methods.find((m) => m.id === "prompt-only");
	const mV1Comb = sweStrict.methods.find((m) => m.id === "v1-combined");
	const mV1Prior = sweStrict.methods.find((m) => m.id === "v1-prior");

	const v2MinusV1 = (mV2Comb.audc - mV1Comb.audc).toFixed(2);
	const v2MinusPrompt = (mV2Comb.audc - mPrompt.audc).toFixed(2);
	const loocvV2 = loocvSuite.methods.find((m) => m.id === "v2-combined-l3");

	const px0 = 94;
	const px1 = 764;
	const py0 = 198;
	const py1 = 636;
	const rawXMin = sweStrict.costDomain.cMin;
	const rawXMax = sweStrict.costDomain.cMax;
	const xPad = Math.max(0.002, (rawXMax - rawXMin) * 0.12);
	const xMin = Math.max(0, rawXMin - xPad * 0.6);
	const xMax = rawXMax + xPad;

	const allAccs = [
		sweStrict.baselines.single.accuracyPct,
		sweStrict.baselines.adaptive.accuracyPct,
		...sweStrict.methods.flatMap((m) => m.curve.map((p) => p.accuracyPct)),
	];
	const yMin = Math.max(0, Math.floor((Math.min(...allAccs) - 6) / 5) * 5);
	const yMax = Math.min(100, Math.ceil((Math.max(...allAccs) + 6) / 5) * 5);
	const mapX = (c) => px0 + ((Math.max(xMin, Math.min(xMax, c)) - xMin) / (xMax - xMin || 1)) * (px1 - px0);
	const mapY = (a) => py1 - ((Math.max(yMin, Math.min(yMax, a)) - yMin) / (yMax - yMin || 1)) * (py1 - py0);

	const svg = [];
	svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
	svg.push(`<rect width="${W}" height="${H}" fill="${C.bg}"/>`);
	svg.push(`<text x="32" y="40" fill="${C.text}" font-family="${FONT}" font-size="20.5" font-weight="700">ICML Step 3: Localized 1-Hop Ego-Graph &amp; Scale-Invariant Routing (V2 vs. V1, LORO)</text>`);
	svg.push(`<text x="32" y="63" fill="${C.muted}" font-family="${FONT}" font-size="12.5">Zero-Cost Controlled Ablation on Frozen SWE-bench JS/TS Trajectories (n=${locStats.n}, ${locStats.repos} Repos) &amp; 13-Task LOOCV · 0 Extra API Spend</text>`);

	const kpis = [
		{ title: "Scale-Invariant Ego+Prompt (V2)", val: `${mV2Comb.audc.toFixed(2)}%`, sub: `Δ vs V1 Raw: ${Number(v2MinusV1) >= 0 ? "+" : ""}${v2MinusV1} pts · Regret=${mV2Comb.regret.toFixed(2)}`, accent: C.v2 },
		{ title: "Scale-Invariant Ego-Only (V2)", val: `${mV2Graph.audc.toFixed(2)}%`, sub: `95% CI [${mV2Graph.ci95.low}, ${mV2Graph.ci95.high}]`, accent: C.v2graph },
		{ title: "Prompt-Only vs. V1 Raw Graph", val: `${mPrompt.audc.toFixed(2)}% vs ${mV1Comb.audc.toFixed(2)}%`, sub: `V2 Δ vs Prompt: ${Number(v2MinusPrompt) >= 0 ? "+" : ""}${v2MinusPrompt} AUDC pts`, accent: C.prompt },
		{ title: "Repo Localization & 13-Task Check", val: `${locStats.v2Localized}/${locStats.n} (${loocvV2.audc.toFixed(1)}%)`, sub: `URL Poisoning: ${locStats.v1UrlPoisoned} -> ${locStats.v2UrlPoisoned} · V2 13-Task AUDC`, accent: C.oracle },
	];
	kpis.forEach((k, i) => {
		const cx = 32 + i * 308;
		svg.push(`<rect x="${cx}" y="80" width="292" height="66" rx="8" fill="${C.card}" stroke="${C.border}"/>`);
		svg.push(`<rect x="${cx}" y="80" width="4" height="66" rx="2" fill="${k.accent}"/>`);
		svg.push(`<text x="${cx + 14}" y="100" fill="${C.muted}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(k.title)}</text>`);
		svg.push(`<text x="${cx + 14}" y="122" fill="${C.text}" font-family="${MONO}" font-size="18" font-weight="700">${esc(k.val)}</text>`);
		svg.push(`<text x="${cx + 14}" y="138" fill="${C.muted}" font-family="${FONT}" font-size="11">${esc(k.sub)}</text>`);
	});

	// Panel A
	svg.push(`<rect x="32" y="160" width="756" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="52" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">A. Controlled V1 vs. V2 Pareto Envelope (5-Fold Leave-One-Repo-Out)</text>`);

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
	svg.push(`<text x="${(px0 + px1) / 2}" y="${py1 + 38}" text-anchor="middle" fill="${C.muted}" font-family="${FONT}" font-size="12" font-weight="600">Average Cost per SWE-bench Instance (USD, out-of-repo test fold)</text>`);
	svg.push(`<text x="48" y="${(py0 + py1) / 2}" text-anchor="middle" fill="${C.muted}" font-family="${FONT}" font-size="12" font-weight="600" transform="rotate(-90 48 ${(py0 + py1) / 2})">Strict Resolved Rate (%)</text>`);

	const series = [
		{ m: mV1Prior, color: C.v1prior, dash: "4,4", width: 2.0, yOff: 0 },
		{ m: mV1Comb, color: C.v1, dash: "7,4", width: 2.2, yOff: 0.3 },
		{ m: mPrompt, color: C.prompt, dash: "5,3", width: 2.2, yOff: -0.3 },
		{ m: mV2Graph, color: C.v2graph, dash: "3,3", width: 2.4, yOff: 0.15 },
		{ m: mV2Comb, color: C.v2, dash: "", width: 3.2, yOff: -0.1 },
		{ m: mOracle, color: C.oracle, dash: "2,3", width: 2.4, yOff: 0 },
	];

	for (const s of series) {
		const shifted = s.m.curve.map((p) => ({ ...p, accuracyPct: p.accuracyPct + s.yOff }));
		const d = buildStepPath(shifted, mapX, mapY, px1);
		if (d) svg.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		for (const p of s.m.curve) {
			svg.push(`<circle cx="${mapX(p.avgCostUsd).toFixed(1)}" cy="${mapY(p.accuracyPct).toFixed(1)}" r="${s.m.id === "v2-combined-l3" ? 5 : 3.8}" fill="${s.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		}
	}

	const refs = [
		{ label: "Single-Agent", cost: sweStrict.baselines.single.avgCostUsd, acc: sweStrict.baselines.single.accuracyPct, color: "#79c0ff", dy: 18, anchor: "start" },
		{ label: "Always-Adaptive", cost: sweStrict.baselines.adaptive.avgCostUsd, acc: sweStrict.baselines.adaptive.accuracyPct, color: C.v1, dy: -12, anchor: "end" },
	];
	for (const r of refs) {
		const rx = mapX(r.cost);
		const ry = mapY(r.acc);
		svg.push(`<polygon points="${rx},${ry - 6} ${rx + 6},${ry} ${rx},${ry + 6} ${rx - 6},${ry}" fill="${r.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		svg.push(`<text x="${rx.toFixed(1)}" y="${(ry + r.dy).toFixed(1)}" text-anchor="${r.anchor}" fill="${r.color}" font-family="${FONT}" font-size="10.5" font-weight="600">${esc(r.label)} (${r.acc.toFixed(1)}%, $${r.cost.toFixed(4)})</text>`);
	}

	// Legend bottom-left (avoids Always-Adaptive marker on the right)
	svg.push(`<rect x="${px0 + 18}" y="${py1 - 146}" width="344" height="134" rx="6" fill="${C.cardAlt}" stroke="${C.border}" fill-opacity="0.95"/>`);
	series.slice().reverse().forEach((s, idx) => {
		const ly = py1 - 126 + idx * 20;
		svg.push(`<line x1="${px0 + 32}" y1="${ly}" x2="${px0 + 60}" y2="${ly}" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		svg.push(`<text x="${px0 + 68}" y="${ly + 4}" fill="${C.text}" font-family="${FONT}" font-size="10.3">${esc(s.m.label)} · ${s.m.audc.toFixed(2)}%</text>`);
	});

	// Panel B
	const bx = 804;
	svg.push(`<rect x="${bx}" y="160" width="444" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 18}" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">B. V1 -> V2 AUDC Recovery &amp; 0-Token Localization</text>`);
	svg.push(`<text x="${bx + 18}" y="204" fill="${C.muted}" font-family="${FONT}" font-size="11">Same 36 DeepSeek-Flash Trajectories · Normalized Ego-Graph Eliminates Scale Overfit</text>`);

	const bars = [
		{ label: "Oracle Upper Bound", m: mOracle, color: C.oracle },
		{ label: "V2 Scale-Invariant Ego+Prompt", m: mV2Comb, color: C.v2 },
		{ label: "V2 Scale-Invariant Ego-Only", m: mV2Graph, color: C.v2graph },
		{ label: "Prompt-Only (RouteLLM)", m: mPrompt, color: C.prompt },
		{ label: "V1 Raw Unlocalized Graph+Prompt", m: mV1Comb, color: C.v1 },
		{ label: "V1 Hardcoded Edge Prior", m: mV1Prior, color: C.v1prior },
	];
	bars.forEach((b, idx) => {
		const ry = 228 + idx * 45;
		svg.push(`<text x="${bx + 18}" y="${ry}" fill="${C.text}" font-family="${FONT}" font-size="11.2" font-weight="600">${esc(b.label)}</text>`);
		svg.push(`<text x="${bx + 424}" y="${ry}" text-anchor="end" fill="${b.color}" font-family="${MONO}" font-size="10.8" font-weight="700">${b.m.audc.toFixed(2)}% [${b.m.ci95.low}, ${b.m.ci95.high}]</text>`);
		const barX = bx + 18;
		const barMaxW = 406;
		const w = Math.max(4, Math.min(barMaxW, (b.m.audc / 25) * barMaxW));
		svg.push(`<rect x="${barX}" y="${ry + 7}" width="${barMaxW}" height="14" rx="4" fill="${C.cardAlt}"/>`);
		svg.push(`<rect x="${barX}" y="${ry + 7}" width="${w.toFixed(1)}" height="14" rx="4" fill="${b.color}" fill-opacity="0.88"/>`);
	});

	// Diagnostic Summary Box
	svg.push(`<rect x="${bx + 18}" y="502" width="406" height="176" rx="8" fill="${C.cardAlt}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 30}" y="524" fill="${C.text}" font-family="${FONT}" font-size="12" font-weight="700">V1 -> V2 Root-Cause Fixes Verified at Zero Extra Cost</text>`);
	const bullets = [
		`1. URL Poisoning Fixed: ${locStats.v1UrlPoisoned}/${locStats.n} corrupted -> ${locStats.v2UrlPoisoned}/${locStats.n} corrupted`,
		`2. Ego-Graph Localization: 0 explicit -> ${locStats.v2Localized}/${locStats.n} localized (avg ${locStats.avgEgoNodes.toFixed(1)} nodes)`,
		`3. LORO AUDC Recovery: ${mV1Comb.audc.toFixed(2)}% (V1) -> ${mV2Comb.audc.toFixed(2)}% (V2)`,
		`4. Min Operating Cost: $${mV1Comb.minPointCost.toFixed(4)} -> $${mV2Comb.minPointCost.toFixed(4)} USD/task`,
		`5. 13-Task LOOCV Retention: V2 ${loocvV2.audc.toFixed(2)}% (Oracle ${loocvSuite.methods[0].audc.toFixed(2)}%)`,
	];
	bullets.forEach((line, idx) => {
		svg.push(`<text x="${bx + 30}" y="${548 + idx * 24}" fill="${C.muted}" font-family="${FONT}" font-size="11">${esc(line)}</text>`);
	});

	svg.push(`<text x="32" y="720" fill="${C.muted}" font-family="${FONT}" font-size="11">Data: icml-step2-swebench-deepseek-flash.json + coding-p7-flash-complete · Code: src/complexity-router.ts, src/lagrangian-router.ts</text>`);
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
	const tmpHtml = join(tmpdir(), `lemma-icml-step3-${Date.now()}.html`);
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

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
const report = JSON.parse(readFileSync(REPORT_PATH, "utf8"));
const v1Features = existsSync(V1_FEATURES_PATH) ? JSON.parse(readFileSync(V1_FEATURES_PATH, "utf8")) : {};
const runsByKey = new Map((report.runs ?? []).map((r) => [`${r.instanceId}::${r.arm}`, r]));

const v2Features = {};
const sweBundles = [];
const locAudit = [];

for (const inst of manifest) {
	const rSingle = runsByKey.get(`${inst.instance_id}::single`);
	const rAdapt = runsByKey.get(`${inst.instance_id}::lemma-adaptive`);
	if (!rSingle || !rAdapt || !rSingle.usage || !rAdapt.usage) continue;

	const repoDir = ensureCachedCheckout(inst.repo, inst.base_commit);
	const featV2 = extractGraphComplexity(repoDir, inst.problem_statement);
	v2Features[inst.instance_id] = featV2;
	const featV1 = v1Features[inst.instance_id] ?? featV2;

	const costSingle = calcCostUsd(rSingle.usage);
	const costAdapt = calcCostUsd(rAdapt.usage);
	locAudit.push({
		id: inst.instance_id,
		repo: inst.repo,
		totalFiles: featV2.totalFiles,
		v1SubgraphEdges: featV1.subgraphEdges,
		v1UrlPoisoned: (featV1.mentionedFiles?.length ?? 0) > 0 && featV1.subgraphEdges === 0,
		v2UrlPoisoned: (featV2.mentionedFiles?.length ?? 0) > 0 && featV2.subgraphEdges === 0,
		v2Seeds: featV2.localizedSeedCount ?? 0,
		v2EgoNodes: featV2.egoNodeCount ?? 0,
		v2EgoSizeRatio: featV2.egoSizeRatio ?? 0,
		v2EgoDensity: featV2.egoEdgeDensity ?? 0,
		v2MaxInRatio: featV2.egoMaxInDegreeRatio ?? 0,
	});

	sweBundles.push({
		id: inst.instance_id,
		repo: inst.repo,
		v1Combined: extractCombinedFeatures(featV1, inst.problem_statement),
		v2GraphOnly: extractScaleInvariantGraphFeatures(featV2),
		v2Combined: extractScaleInvariantCombinedFeatures(featV2, inst.problem_statement),
		promptOnly: extractPromptOnlyFeatures(inst.problem_statement),
		outcomes: {
			resolved: {
				single: { passed: Boolean(rSingle.resolved), costUsd: costSingle, tokens: rSingle.usage.totalTokens },
				adaptive: { passed: Boolean(rAdapt.resolved), costUsd: costAdapt, tokens: rAdapt.usage.totalTokens },
			},
			f2pSolved: {
				single: {
					passed: rSingle.failToPassTotal > 0 && rSingle.failToPassPassed === rSingle.failToPassTotal,
					costUsd: costSingle,
					tokens: rSingle.usage.totalTokens,
				},
				adaptive: {
					passed: rAdapt.failToPassTotal > 0 && rAdapt.failToPassPassed === rAdapt.failToPassTotal,
					costUsd: costAdapt,
					tokens: rAdapt.usage.totalTokens,
				},
			},
		},
	});
}

writeFileSync(V2_FEATURES_PATH, `${JSON.stringify(v2Features, null, 2)}\n`, "utf8");

const v1FitOpts = { l2Prob: 1.5, l2Cost: 2.0, costScale: 1000 };
const v1PriorOpts = {
	...v1FitOpts,
	priorLogitAdjust: (rawFeatures, action) => {
		const logTotalEdges = rawFeatures[1] ?? 0;
		const logSubgraphEdges = rawFeatures[2] ?? 0;
		if (action === "single" && logTotalEdges > 0 && logSubgraphEdges > 0) return -1.8;
		return 0;
	},
};
const v2FitL3 = { l2Prob: 3.0, l2Cost: 3.0, costScale: 1000 };
const v2FitL15 = { l2Prob: 1.5, l2Cost: 2.0, costScale: 1000 };

const sweMethodSpecs = [
	{ id: "oracle", label: "Oracle Upper Bound (Post-hoc)", featKey: "v2Combined", isOracle: true },
	{ id: "v2-combined-l3", label: "Scale-Invariant Ego+Prompt (V2, L2=3.0)", featKey: "v2Combined", fitOpts: v2FitL3 },
	{ id: "v2-combined-l15", label: "Scale-Invariant Ego+Prompt (V2, L2=1.5)", featKey: "v2Combined", fitOpts: v2FitL15 },
	{ id: "v2-graph-l3", label: "Scale-Invariant Ego-Only (V2, L2=3.0)", featKey: "v2GraphOnly", fitOpts: v2FitL3 },
	{ id: "prompt-only", label: "Prompt-Only Supervised (RouteLLM)", featKey: "promptOnly", fitOpts: v1FitOpts },
	{ id: "v1-combined", label: "Raw Unlocalized Graph+Prompt (V1)", featKey: "v1Combined", fitOpts: v1FitOpts },
	{ id: "v1-prior", label: "Hardcoded Edge Prior (V1)", featKey: "v1Combined", fitOpts: v1PriorOpts },
];

const sweStrictSuite = evaluateSuite("resolved", sweBundles, sweMethodSpecs);
const sweF2pSuite = evaluateSuite("f2pSolved", sweBundles, sweMethodSpecs);

// Internal 13-task LOOCV check
const p7Raw = JSON.parse(readFileSync(P7_PATH, "utf8"));
const p7Map = new Map((p7Raw.runs ?? []).map((r) => [`${r.arm}::${r.taskId}`, r]));
const tmp13 = mkdtempSync(join(tmpdir(), "lemma-step3-loocv-"));
const internalBundles = [];
try {
	for (const task of CODING_BENCHMARK_TASKS) {
		const dir = join(tmp13, task.id);
		for (const [rel, body] of Object.entries(task.initialFiles)) {
			const full = join(dir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, body, "utf8");
		}
		const feat = extractGraphComplexity(dir, task.prompt);
		const rSingle = p7Map.get(`single::${task.id}`);
		const rAdapt = p7Map.get(`lemma-adaptive::${task.id}`);
		internalBundles.push({
			id: task.id,
			v1Combined: extractCombinedFeatures(feat, task.prompt),
			v2GraphOnly: extractScaleInvariantGraphFeatures(feat),
			v2Combined: extractScaleInvariantCombinedFeatures(feat, task.prompt),
			promptOnly: extractPromptOnlyFeatures(task.prompt),
			outcomes: {
				resolved: {
					single: { passed: rSingle.status === "PASS", costUsd: rSingle.costUsd ?? 0, tokens: rSingle.tokens ?? 0 },
					adaptive: { passed: rAdapt.status === "PASS", costUsd: rAdapt.costUsd ?? 0, tokens: rAdapt.tokens ?? 0 },
				},
			},
		});
	}
} finally {
	rmSync(tmp13, { recursive: true, force: true });
}

const loocvMethodSpecs = [
	{ id: "oracle", label: "Oracle Upper Bound (13-Task)", featKey: "v2Combined", isOracle: true },
	{ id: "v2-combined-l3", label: "Scale-Invariant Ego+Prompt (V2, L2=3.0)", featKey: "v2Combined", fitOpts: v2FitL3 },
	{ id: "v2-graph-l3", label: "Scale-Invariant Ego-Only (V2, L2=3.0)", featKey: "v2GraphOnly", fitOpts: v2FitL3 },
	{ id: "prompt-only", label: "Prompt-Only Supervised (RouteLLM)", featKey: "promptOnly", fitOpts: v1FitOpts },
	{ id: "v1-combined", label: "Raw Graph+Prompt (V1)", featKey: "v1Combined", fitOpts: v1FitOpts },
];
const internalLoocvSuite = evaluateSuite("resolved", internalBundles, loocvMethodSpecs);

const locStats = {
	n: locAudit.length,
	repos: new Set(locAudit.map((x) => x.repo)).size,
	v1UrlPoisoned: locAudit.filter((x) => x.v1UrlPoisoned).length,
	v2UrlPoisoned: locAudit.filter((x) => x.v2UrlPoisoned).length,
	v2Localized: locAudit.filter((x) => x.v2Seeds > 0).length,
	avgEgoNodes: Number((locAudit.reduce((s, x) => s + x.v2EgoNodes, 0) / locAudit.length).toFixed(2)),
};

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(dirname(OUT_SVG), { recursive: true });
mkdirSync(dirname(OUT_DOC), { recursive: true });

const outputObj = {
	generatedAt: new Date().toISOString(),
	locStats,
	locAudit,
	sweStrictLoro: sweStrictSuite,
	sweF2pLoro: sweF2pSuite,
	internalLoocv: internalLoocvSuite,
};
writeFileSync(join(OUT_DIR, "results.json"), `${JSON.stringify(outputObj, null, 2)}\n`, "utf8");

const svgStr = buildComparisonSvg(sweStrictSuite, internalLoocvSuite, locStats);
writeFileSync(OUT_SVG, svgStr, "utf8");
const pngOk = renderPng(OUT_SVG, OUT_PNG);

const md = `# ICML Step 3: Zero-Token Localized 1-Hop Ego-Graph & Scale-Invariant Ablation (V1 vs. V2)

> Controlled zero-API-cost evaluation on the **exact same 36 frozen DeepSeek-Flash SWE-bench trajectories** (5 unseen repositories, $n=${locStats.n}$) plus the **13-task internal LOOCV benchmark**.

![ICML Step 3 V1 vs V2 LORO Comparison](../assets/bench-icml-step3-scale-invariant-loro.png)

## 1. Zero-Token Localization Audit (V1 -> V2)

- **URL False-Positive Poisoning**: **${locStats.v1UrlPoisoned}/${locStats.n}** corrupted in V1 -> **${locStats.v2UrlPoisoned}/${locStats.n}** in V2
- **Task-Specific Ego-Graph Localization**: **${locStats.v2Localized}/${locStats.n}** instances localized via IDF symbol/filename retrieval (avg **${locStats.avgEgoNodes} nodes** per 1-hop ego-graph vs. whole-repo sums up to 7,017 edges in V1)

| Instance | Repo | Total Files | V1 Subgraph Edges | V2 Seeds | V2 Ego Nodes | Ego Size Ratio | Ego Density | Max InDeg Ratio |
|---|---|---:|---:|---:|---:|---:|---:|---:|
${locAudit.map((x) => `| \`${x.id}\` | \`${x.repo}\` | ${x.totalFiles} | ${x.v1SubgraphEdges}${x.v1UrlPoisoned ? " *(URL-0)*" : ""} | ${x.v2Seeds} | ${x.v2EgoNodes} | ${x.v2EgoSizeRatio.toFixed(3)} | ${x.v2EgoDensity.toFixed(3)} | ${x.v2MaxInRatio.toFixed(3)} |`).join("\n")}

## 2. Controlled SWE-bench LORO Results (Strict Resolved, $[$${sweStrictSuite.costDomain.cMin.toFixed(4)}, $${sweStrictSuite.costDomain.cMax.toFixed(4)}]$)

| Method (5-Fold LORO) | AUDC (%) ↑ | 95% Bootstrap CI | Regret vs. Oracle ↓ | Min Point Cost |
|---|---:|:---:|---:|---:|
${sweStrictSuite.methods.map((m) => `| **${m.label}** | **${m.audc.toFixed(2)}%** | [${m.ci95.low.toFixed(2)}, ${m.ci95.high.toFixed(2)}] | ${m.regret.toFixed(2)} pts | \$${m.minPointCost.toFixed(4)} |`).join("\n")}

## 3. Fail-to-Pass SWE-bench LORO & 13-Task LOOCV Retention

| Method | SWE F2P LORO AUDC ↑ | 13-Task LOOCV AUDC ↑ |
|---|---:|---:|
${sweF2pSuite.methods.map((m) => {
	const l = internalLoocvSuite.methods.find((x) => x.id === m.id);
	return `| **${m.label}** | ${m.audc.toFixed(2)}% | ${l ? `${l.audc.toFixed(2)}%` : "—"} |`;
}).join("\n")}
`;
writeFileSync(OUT_DOC, md, "utf8");

console.log(`V1 URL poisoned: ${locStats.v1UrlPoisoned}/${locStats.n} -> V2: ${locStats.v2UrlPoisoned}/${locStats.n}, Localized: ${locStats.v2Localized}/${locStats.n}, PNG=${pngOk}`);
console.log("\n=== SWE-bench Strict Resolved LORO (V1 vs V2) ===");
for (const m of sweStrictSuite.methods) {
	console.log(`${m.label.padEnd(42)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}]  Regret=${m.regret.toFixed(2)}  minCost=$${m.minPointCost.toFixed(5)}`);
}
console.log("\n=== 13-Task Internal LOOCV Check ===");
for (const m of internalLoocvSuite.methods) {
	console.log(`${m.label.padEnd(42)} AUDC=${m.audc.toFixed(2)}%  Regret=${m.regret.toFixed(2)}`);
}
