#!/usr/bin/env node
// ICML Step 4: 3-Action Heterogeneous SWE-bench JS/TS 5-Fold Leave-One-Repo-Out (LORO) Evaluation
// Action space A = { "single-flash", "adaptive-flash", "single-pro" } on 18 verified SWE-bench instances (5 repos)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	computeAudc,
	computeOracleCurve,
	evaluateCrossValidation,
	extractCombinedFeatures,
	extractPromptOnlyFeatures,
	extractScaleInvariantCombinedFeatures,
	extractScaleInvariantGraphFeatures,
	fitLagrangianRouter,
	routeLagrangian,
} from "../src/lagrangian-router.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = join(ROOT, "data", "benchmarks", "icml-swebench-js.json");
const FLASH_PATH = join(ROOT, "data", "benchmarks", "icml-step4-swebench-deepseek-flash-clean.json");
const PRO_PATH = join(ROOT, "data", "benchmarks", "icml-step4-swebench-v4-pro.json");
const V1_FEAT_PATH = join(ROOT, "data", "benchmarks", "icml-step2-graph-features.json");
const V2_FEAT_PATH = join(ROOT, "data", "benchmarks", "icml-step3-ego-features.json");
const OUT_DIR = join(ROOT, "data", "benchmarks", "icml-step4-heterogeneous");
const OUT_SVG = join(ROOT, "docs", "assets", "bench-icml-step4-heterogeneous-loro.svg");
const OUT_PNG = join(ROOT, "docs", "assets", "bench-icml-step4-heterogeneous-loro.png");
const OUT_DOC = join(ROOT, "docs", "benchmarks", "icml-step4-heterogeneous-study.md");

const PRICING = {
	flash: { input: 0.30, cacheRead: 0.006, output: 1.20 },
	pro: { input: 0.55, cacheRead: 0.14, output: 2.19 },
};
const ACTIONS = ["single-flash", "adaptive-flash", "single-pro"];
const LAMBDAS = [0, 0.25, 0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 65, 80, 100, 130, 160, 200, 300];

function esc(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function calcCost(usage, price) {
	if (!usage) return 0;
	return (
		((usage.input ?? 0) * price.input +
			(usage.cacheRead ?? 0) * price.cacheRead +
			(usage.output ?? 0) * price.output) /
		1_000_000
	);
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
	const rng = mulberry32(202606);
	const groups = [...new Set(samples.map((s) => s.groupKey ?? s.id))];
	const perLambdaObs = lambdas.map((lam) => {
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
			const list = perLambdaObs[li];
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
		audcs.push(computeAudc(sweep, cMin, cMax));
	}
	audcs.sort((a, b) => a - b);
	return {
		low: Number(audcs[Math.floor(0.025 * resamples)].toFixed(2)),
		high: Number(audcs[Math.min(resamples - 1, Math.floor(0.975 * resamples))].toFixed(2)),
	};
}

function bootstrapOracleCi(samples, actions, lambdas, cMin, cMax, resamples = 2000) {
	const rng = mulberry32(202606);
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

function summarizeFixedPolicy(bundles, metricName, actionKey) {
	const n = bundles.length;
	const passed = bundles.filter((b) => b.outcomes[metricName][actionKey].passed).length;
	const avgCost = bundles.reduce((s, b) => s + b.outcomes[metricName][actionKey].costUsd, 0) / n;
	const avgTokens = Math.round(bundles.reduce((s, b) => s + (b.outcomes[metricName][actionKey].tokens ?? 0), 0) / n);
	return {
		action: actionKey,
		passed,
		total: n,
		accuracyPct: Number(((passed / n) * 100).toFixed(2)),
		avgCostUsd: Number(avgCost.toFixed(6)),
		avgTokens,
	};
}

function evaluateSuite(metricName, bundles, methodSpecs) {
	const makeSamples = (featKey) =>
		bundles.map((b) => ({
			id: b.id,
			groupKey: b.repo,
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

	const fixed = {
		singleFlash: summarizeFixedPolicy(bundles, metricName, "single-flash"),
		adaptiveFlash: summarizeFixedPolicy(bundles, metricName, "adaptive-flash"),
		singlePro: summarizeFixedPolicy(bundles, metricName, "single-pro"),
	};

	const allCosts = [
		fixed.singleFlash.avgCostUsd,
		fixed.adaptiveFlash.avgCostUsd,
		fixed.singlePro.avgCostUsd,
		...resultsRaw.flatMap((x) => x.res.sweep.map((p) => p.avgCostUsd)),
	];
	const cMin = Number(Math.min(...allCosts).toFixed(6));
	const cMax = Number(Math.max(...allCosts).toFixed(6));

	const oracleAudc = computeAudc(resOracle.sweep, cMin, cMax);
	const oracleMaxAcc = Math.max(...resOracle.paretoFrontier.map((p) => p.accuracyPct), 0);

	const methods = resultsRaw.map(({ sp, samples, res }) => {
		const audc = computeAudc(res.sweep, cMin, cMax);
		const ci95 = sp.isOracle
			? bootstrapOracleCi(samples, ACTIONS, LAMBDAS, cMin, cMax)
			: bootstrapAudcCi(samples, ACTIONS, LAMBDAS, sp.fitOpts, cMin, cMax);
		const maxAcc = Math.max(...res.paretoFrontier.map((p) => p.accuracyPct), 0);
		const minCostAtOraclePeak = res.paretoFrontier.find((p) => p.accuracyPct >= oracleMaxAcc - 0.01)?.avgCostUsd ?? null;
		const minPointCost = Math.min(...res.paretoFrontier.map((p) => p.avgCostUsd));
		return {
			id: sp.id,
			label: sp.label,
			audc,
			ci95,
			regret: Number((oracleAudc - audc).toFixed(4)),
			maxAcc: Number(maxAcc.toFixed(2)),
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
		fixed,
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

function buildHeteroSvg(strictSuite, f2pSuite, meta) {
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
		pro: "#f85149",
	};
	const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
	const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

	const mOracle = strictSuite.methods.find((m) => m.id === "oracle");
	const mV2Comb = strictSuite.methods.find((m) => m.id === "v2-combined");
	const mV2Graph = strictSuite.methods.find((m) => m.id === "v2-graph");
	const mPrompt = strictSuite.methods.find((m) => m.id === "prompt-only");
	const mV1Comb = strictSuite.methods.find((m) => m.id === "v1-combined");

	const px0 = 94;
	const px1 = 764;
	const py0 = 198;
	const py1 = 636;
	const rawXMin = strictSuite.costDomain.cMin;
	const rawXMax = strictSuite.costDomain.cMax;
	const xPad = Math.max(0.004, (rawXMax - rawXMin) * 0.12);
	const xMin = Math.max(0, rawXMin - xPad * 0.6);
	const xMax = rawXMax + xPad;

	const allAccs = [
		strictSuite.fixed.singleFlash.accuracyPct,
		strictSuite.fixed.adaptiveFlash.accuracyPct,
		strictSuite.fixed.singlePro.accuracyPct,
		...strictSuite.methods.flatMap((m) => m.curve.map((p) => p.accuracyPct)),
	];
	const yMin = Math.max(0, Math.floor((Math.min(...allAccs) - 6) / 5) * 5);
	const yMax = Math.min(100, Math.ceil((Math.max(...allAccs) + 8) / 5) * 5);
	const mapX = (c) => px0 + ((Math.max(xMin, Math.min(xMax, c)) - xMin) / (xMax - xMin || 1)) * (px1 - px0);
	const mapY = (a) => py1 - ((Math.max(yMin, Math.min(yMax, a)) - yMin) / (yMax - yMin || 1)) * (py1 - py0);

	const bestOurs = mV2Comb.audc >= mV2Graph.audc ? mV2Comb : mV2Graph;
	const deltaVsPrompt = (bestOurs.audc - mPrompt.audc).toFixed(2);
	const deltaVsV1 = (bestOurs.audc - mV1Comb.audc).toFixed(2);

	const svg = [];
	svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
	svg.push(`<rect width="${W}" height="${H}" fill="${C.bg}"/>`);
	svg.push(`<text x="32" y="40" fill="${C.text}" font-family="${FONT}" font-size="20" font-weight="700">3-Action Heterogeneous SWE-bench JS/TS Routing (5-Fold LORO, n=${meta.n}, 5 Repos)</text>`);
	svg.push(`<text x="32" y="63" fill="${C.muted}" font-family="${FONT}" font-size="12.2">Action Pool A = {Single-Flash, Adaptive-Flash (Clean Worktree), Single-Pro (deepseek-v4-pro)} · Zero-Token Ego-Graph Features</text>`);

	const kpis = [
		{ title: "Best V2 Ego-Graph LORO AUDC", val: `${bestOurs.audc.toFixed(2)}%`, sub: `Δ vs Prompt: ${Number(deltaVsPrompt) >= 0 ? "+" : ""}${deltaVsPrompt} · Δ vs V1: ${Number(deltaVsV1) >= 0 ? "+" : ""}${deltaVsV1}`, accent: C.v2comb },
		{ title: "Prompt-Only Supervised (LORO)", val: `${mPrompt.audc.toFixed(2)}%`, sub: `95% CI [${mPrompt.ci95.low}, ${mPrompt.ci95.high}] · Δ=${mPrompt.regret.toFixed(2)}`, accent: C.prompt },
		{ title: "3-Action Oracle Union Peak", val: `${strictSuite.oraclePeakAccPct.toFixed(1)}% (F2P ${f2pSuite.oraclePeakAccPct.toFixed(1)}%)`, sub: `Oracle AUDC ${mOracle.audc.toFixed(2)}% · Best @ $${mOracle.minCostAtOraclePeak?.toFixed(4) ?? "—"}`, accent: C.oracle },
		{ title: "Clean Adaptive Regression Drop", val: `${meta.oldAdaptiveRegPct.toFixed(1)}% -> ${meta.cleanAdaptiveRegPct.toFixed(1)}%`, sub: `Adaptive: ${meta.oldAdaptiveAccPct.toFixed(1)}% -> ${strictSuite.fixed.adaptiveFlash.accuracyPct.toFixed(1)}%`, accent: C.v2graph },
	];
	kpis.forEach((k, i) => {
		const cx = 32 + i * 308;
		svg.push(`<rect x="${cx}" y="80" width="292" height="66" rx="8" fill="${C.card}" stroke="${C.border}"/>`);
		svg.push(`<rect x="${cx}" y="80" width="4" height="66" rx="2" fill="${k.accent}"/>`);
		svg.push(`<text x="${cx + 14}" y="100" fill="${C.muted}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(k.title)}</text>`);
		svg.push(`<text x="${cx + 14}" y="122" fill="${C.text}" font-family="${MONO}" font-size="17" font-weight="700">${esc(k.val)}</text>`);
		svg.push(`<text x="${cx + 14}" y="138" fill="${C.muted}" font-family="${FONT}" font-size="11">${esc(k.sub)}</text>`);
	});

	// Panel A
	svg.push(`<rect x="32" y="160" width="756" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="52" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">A. Heterogeneous 3-Action LORO Pareto Frontier (Strict Resolved Rate vs. Cost)</text>`);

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
	svg.push(`<text x="${(px0 + px1) / 2}" y="${py1 + 38}" text-anchor="middle" fill="${C.muted}" font-family="${FONT}" font-size="12" font-weight="600">Average Cost per SWE-bench Instance (USD, out-of-repo LORO selection)</text>`);
	svg.push(`<text x="48" y="${(py0 + py1) / 2}" text-anchor="middle" fill="${C.muted}" font-family="${FONT}" font-size="12" font-weight="600" transform="rotate(-90 48 ${(py0 + py1) / 2})">Strict Resolved Rate (%)</text>`);

	const series = [
		{ m: mV1Comb, color: C.v1, dash: "7,4", width: 2.1, yOff: 0.35 },
		{ m: mPrompt, color: C.prompt, dash: "5,3", width: 2.3, yOff: -0.35 },
		{ m: mV2Graph, color: C.v2graph, dash: "3,3", width: 2.5, yOff: 0.15 },
		{ m: mV2Comb, color: C.v2comb, dash: "", width: 3.1, yOff: -0.1 },
		{ m: mOracle, color: C.oracle, dash: "2,3", width: 2.4, yOff: 0 },
	];

	for (const s of series) {
		const shifted = s.m.curve.map((p) => ({ ...p, accuracyPct: p.accuracyPct + s.yOff }));
		const d = buildStepPath(shifted, mapX, mapY, px1);
		if (d) svg.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		for (const p of s.m.curve) {
			svg.push(`<circle cx="${mapX(p.avgCostUsd).toFixed(1)}" cy="${mapY(p.accuracyPct).toFixed(1)}" r="${s.m.id === "v2-combined" ? 5 : 3.8}" fill="${s.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		}
	}

	const refs = [
		{ label: "Single-Flash", f: strictSuite.fixed.singleFlash, color: "#79c0ff", dy: -12, anchor: "middle" },
		{ label: "Adaptive-Flash", f: strictSuite.fixed.adaptiveFlash, color: C.v1, dy: 18, anchor: "middle" },
		{ label: "Single-Pro", f: strictSuite.fixed.singlePro, color: C.pro, dy: -12, anchor: "end" },
	];
	for (const r of refs) {
		const rx = mapX(r.f.avgCostUsd);
		const ry = mapY(r.f.accuracyPct);
		svg.push(`<polygon points="${rx},${ry - 6} ${rx + 6},${ry} ${rx},${ry + 6} ${rx - 6},${ry}" fill="${r.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		svg.push(`<text x="${rx.toFixed(1)}" y="${(ry + r.dy).toFixed(1)}" text-anchor="${r.anchor}" fill="${r.color}" font-family="${FONT}" font-size="10.2" font-weight="600">${esc(r.label)} (${r.f.accuracyPct.toFixed(1)}%, $${r.f.avgCostUsd.toFixed(4)})</text>`);
	}

	// Legend upper-right whitespace between Oracle (50%, y~278) and V1 (27.8%, y~455)
	const legY = Math.round(mapY(47.5));
	svg.push(`<rect x="${px1 - 356}" y="${legY}" width="344" height="116" rx="6" fill="${C.cardAlt}" stroke="${C.border}" fill-opacity="0.95"/>`);
	series.slice().reverse().forEach((s, idx) => {
		const ly = legY + 20 + idx * 21;
		svg.push(`<line x1="${px1 - 342}" y1="${ly}" x2="${px1 - 314}" y2="${ly}" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		svg.push(`<text x="${px1 - 306}" y="${ly + 4}" fill="${C.text}" font-family="${FONT}" font-size="10.3">${esc(s.m.label)} · ${s.m.audc.toFixed(2)}%</text>`);
	});

	// Panel B
	const bx = 804;
	svg.push(`<rect x="${bx}" y="160" width="444" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 18}" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">B. LORO AUDC Comparison &amp; Heterogeneous complementarity</text>`);
	svg.push(`<text x="${bx + 18}" y="204" fill="${C.muted}" font-family="${FONT}" font-size="11">3 Actions across 5 Unseen Repos · Fixed Arms &amp; Learned Routers</text>`);

	const bars = [
		{ label: "3-Action Oracle Upper Bound", m: mOracle, color: C.oracle },
		{ label: "V2 Scale-Invariant Ego+Prompt", m: mV2Comb, color: C.v2comb },
		{ label: "V2 Scale-Invariant Ego-Only", m: mV2Graph, color: C.v2graph },
		{ label: "Prompt-Only (RouteLLM)", m: mPrompt, color: C.prompt },
		{ label: "V1 Raw Unlocalized Graph+Prompt", m: mV1Comb, color: C.v1 },
	];
	const maxAudcScale = Math.max(25, Math.ceil((mOracle.audc + 5) / 5) * 5);
	bars.forEach((b, idx) => {
		const ry = 230 + idx * 50;
		svg.push(`<text x="${bx + 18}" y="${ry}" fill="${C.text}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(b.label)}</text>`);
		svg.push(`<text x="${bx + 424}" y="${ry}" text-anchor="end" fill="${b.color}" font-family="${MONO}" font-size="11" font-weight="700">${b.m.audc.toFixed(2)}% [${b.m.ci95.low}, ${b.m.ci95.high}]</text>`);
		const barX = bx + 18;
		const barMaxW = 406;
		const w = Math.max(4, Math.min(barMaxW, (b.m.audc / maxAudcScale) * barMaxW));
		svg.push(`<rect x="${barX}" y="${ry + 8}" width="${barMaxW}" height="15" rx="4" fill="${C.cardAlt}"/>`);
		svg.push(`<rect x="${barX}" y="${ry + 8}" width="${w.toFixed(1)}" height="15" rx="4" fill="${b.color}" fill-opacity="0.88"/>`);
	});

	// Box: Action Complementarity & Worktree Cleanup Audit
	svg.push(`<rect x="${bx + 18}" y="492" width="406" height="186" rx="8" fill="${C.cardAlt}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 30}" y="514" fill="${C.text}" font-family="${FONT}" font-size="12" font-weight="700">Worktree Cleanup + 3-Action Pool Audit</text>`);
	const bullets = [
		`1. Single-Flash: ${strictSuite.fixed.singleFlash.passed}/${meta.n} (${strictSuite.fixed.singleFlash.accuracyPct.toFixed(1)}%, avg $${strictSuite.fixed.singleFlash.avgCostUsd.toFixed(4)})`,
		`2. Adaptive-Flash: ${strictSuite.fixed.adaptiveFlash.passed}/${meta.n} (${strictSuite.fixed.adaptiveFlash.accuracyPct.toFixed(1)}%, reg=${meta.cleanAdaptiveRegPct.toFixed(1)}%, avg $${strictSuite.fixed.adaptiveFlash.avgCostUsd.toFixed(4)})`,
		`3. Single-Pro: ${strictSuite.fixed.singlePro.passed}/${meta.n} (${strictSuite.fixed.singlePro.accuracyPct.toFixed(1)}%, avg $${strictSuite.fixed.singlePro.avgCostUsd.toFixed(4)})`,
		`4. Unique Pro-Only Wins: ${meta.uniqueProWins} · Unique Flash/Adapt Wins: ${meta.uniqueFlashWins}`,
		`5. Total SWE-bench Verified Spend (Flash + Pro): $${meta.totalSpendUsd.toFixed(3)}`,
	];
	bullets.forEach((line, idx) => {
		svg.push(`<text x="${bx + 30}" y="${540 + idx * 25}" fill="${C.muted}" font-family="${FONT}" font-size="10.8">${esc(line)}</text>`);
	});

	svg.push(`<text x="32" y="720" fill="${C.muted}" font-family="${FONT}" font-size="11">Data: icml-step4-swebench-deepseek-flash-clean.json + icml-step4-swebench-v4-pro.json · Script: scripts/eval-icml-step4-heterogeneous.mjs</text>`);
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
	const tmpHtml = join(tmpdir(), `lemma-icml-step4-${Date.now()}.html`);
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

for (const p of [MANIFEST_PATH, FLASH_PATH, PRO_PATH, V1_FEAT_PATH, V2_FEAT_PATH]) {
	if (!existsSync(p)) {
		console.error(`Missing required input: ${p}`);
		process.exit(1);
	}
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
const flashReport = JSON.parse(readFileSync(FLASH_PATH, "utf8"));
const proReport = JSON.parse(readFileSync(PRO_PATH, "utf8"));
const v1Feats = JSON.parse(readFileSync(V1_FEAT_PATH, "utf8"));
const v2Feats = JSON.parse(readFileSync(V2_FEAT_PATH, "utf8"));

const flashMap = new Map((flashReport.runs ?? []).map((r) => [`${r.instanceId}::${r.arm}`, r]));
const proMap = new Map((proReport.runs ?? []).map((r) => [r.instanceId, r]));

const bundles = [];
let totalSpendUsd = 0;
let cleanAdaptiveP2pFailed = 0;
let cleanAdaptiveP2pTotal = 0;
let uniqueProWins = 0;
let uniqueFlashWins = 0;

for (const inst of manifest) {
	const rSF = flashMap.get(`${inst.instance_id}::single`);
	const rAF = flashMap.get(`${inst.instance_id}::lemma-adaptive`);
	const rSP = proMap.get(inst.instance_id);
	if (!rSF || !rAF || !rSP || !rSF.usage || !rAF.usage || !rSP.usage) {
		console.warn(`[WARN] Incomplete 3-action data for ${inst.instance_id}`);
		continue;
	}

	const cSF = calcCost(rSF.usage, PRICING.flash);
	const cAF = calcCost(rAF.usage, PRICING.flash);
	const cSP = calcCost(rSP.usage, PRICING.pro);
	totalSpendUsd += cSF + cAF + cSP;
	cleanAdaptiveP2pFailed += rAF.passToPassFailed ?? 0;
	cleanAdaptiveP2pTotal += rAF.passToPassTotal ?? 0;

	if (rSP.resolved && !rSF.resolved && !rAF.resolved) uniqueProWins += 1;
	if ((rSF.resolved || rAF.resolved) && !rSP.resolved) uniqueFlashWins += 1;

	const fV1 = v1Feats[inst.instance_id];
	const fV2 = v2Feats[inst.instance_id];

	bundles.push({
		id: inst.instance_id,
		repo: inst.repo,
		runs: { sf: rSF, af: rAF, sp: rSP },
		v1Combined: extractCombinedFeatures(fV1, inst.problem_statement),
		v2GraphOnly: extractScaleInvariantGraphFeatures(fV2),
		v2Combined: extractScaleInvariantCombinedFeatures(fV2, inst.problem_statement),
		promptOnly: extractPromptOnlyFeatures(inst.problem_statement),
		outcomes: {
			resolved: {
				"single-flash": { passed: Boolean(rSF.resolved), costUsd: cSF, tokens: rSF.usage.totalTokens },
				"adaptive-flash": { passed: Boolean(rAF.resolved), costUsd: cAF, tokens: rAF.usage.totalTokens },
				"single-pro": { passed: Boolean(rSP.resolved), costUsd: cSP, tokens: rSP.usage.totalTokens },
			},
			f2pSolved: {
				"single-flash": { passed: rSF.failToPassTotal > 0 && rSF.failToPassPassed === rSF.failToPassTotal, costUsd: cSF, tokens: rSF.usage.totalTokens },
				"adaptive-flash": { passed: rAF.failToPassTotal > 0 && rAF.failToPassPassed === rAF.failToPassTotal, costUsd: cAF, tokens: rAF.usage.totalTokens },
				"single-pro": { passed: rSP.failToPassTotal > 0 && rSP.failToPassPassed === rSP.failToPassTotal, costUsd: cSP, tokens: rSP.usage.totalTokens },
			},
		},
	});
}

const v2Fit = { l2Prob: 3.0, l2Cost: 3.0, costScale: 1000 };
const v1Fit = { l2Prob: 1.5, l2Cost: 2.0, costScale: 1000 };

const specs = [
	{ id: "oracle", label: "3-Action Oracle Upper Bound", featKey: "v2Combined", isOracle: true },
	{ id: "v2-combined", label: "V2 Scale-Invariant Ego+Prompt", featKey: "v2Combined", fitOpts: v2Fit },
	{ id: "v2-graph", label: "V2 Scale-Invariant Ego-Only", featKey: "v2GraphOnly", fitOpts: v2Fit },
	{ id: "prompt-only", label: "Prompt-Only Supervised (RouteLLM)", featKey: "promptOnly", fitOpts: v1Fit },
	{ id: "v1-combined", label: "V1 Raw Unlocalized Graph+Prompt", featKey: "v1Combined", fitOpts: v1Fit },
];

const strictSuite = evaluateSuite("resolved", bundles, specs);
const f2pSuite = evaluateSuite("f2pSolved", bundles, specs);

const cleanAdaptiveRegPct = cleanAdaptiveP2pTotal > 0 ? Number(((cleanAdaptiveP2pFailed / cleanAdaptiveP2pTotal) * 100).toFixed(2)) : 0;
const meta = {
	n: bundles.length,
	repos: [...new Set(bundles.map((b) => b.repo))].length,
	oldAdaptiveRegPct: 61.11,
	oldAdaptiveAccPct: 11.11,
	cleanAdaptiveRegPct,
	uniqueProWins,
	uniqueFlashWins,
	totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
};

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(dirname(OUT_SVG), { recursive: true });
mkdirSync(dirname(OUT_DOC), { recursive: true });

const outputObj = {
	generatedAt: new Date().toISOString(),
	actions: ACTIONS,
	pricingUsdPerM: PRICING,
	meta,
	strictSuite,
	f2pSuite,
	instances: bundles.map((b) => ({
		id: b.id,
		repo: b.repo,
		sf: { resolved: b.runs.sf.resolved, f2p: `${b.runs.sf.failToPassPassed}/${b.runs.sf.failToPassTotal}`, p2pFail: b.runs.sf.passToPassFailed, costUsd: Number(b.outcomes.resolved["single-flash"].costUsd.toFixed(6)), tokens: b.runs.sf.usage.totalTokens },
		af: { resolved: b.runs.af.resolved, f2p: `${b.runs.af.failToPassPassed}/${b.runs.af.failToPassTotal}`, p2pFail: b.runs.af.passToPassFailed, costUsd: Number(b.outcomes.resolved["adaptive-flash"].costUsd.toFixed(6)), tokens: b.runs.af.usage.totalTokens },
		sp: { resolved: b.runs.sp.resolved, f2p: `${b.runs.sp.failToPassPassed}/${b.runs.sp.failToPassTotal}`, p2pFail: b.runs.sp.passToPassFailed, costUsd: Number(b.outcomes.resolved["single-pro"].costUsd.toFixed(6)), tokens: b.runs.sp.usage.totalTokens },
	})),
};
writeFileSync(join(OUT_DIR, "results.json"), `${JSON.stringify(outputObj, null, 2)}\n`, "utf8");

const svgStr = buildHeteroSvg(strictSuite, f2pSuite, meta);
writeFileSync(OUT_SVG, svgStr, "utf8");
const pngOk = renderPng(OUT_SVG, OUT_PNG);

const md = `# ICML Step 4: Worktree Cleanup + 3-Action Heterogeneous SWE-bench LORO Study

> Action space $\\mathcal{A} = \\{\\text{single-flash},\\; \\text{adaptive-flash},\\; \\text{single-pro}\\}$ across **${bundles.length} Gold-Patch Pre-Flight verified SWE-bench Multilingual JS/TS instances** (${meta.repos} unseen-repo LORO folds; total verified API spend: \$${meta.totalSpendUsd.toFixed(4)}).

![ICML Step 4 3-Action Heterogeneous LORO](../assets/bench-icml-step4-heterogeneous-loro.png)

## 1. Worktree Pollution Fix Impact (\`lemma-adaptive\` on \`deepseek-flash\`)

- **Regression Rate**: **${meta.oldAdaptiveRegPct.toFixed(2)}%** (Step 2 polluted) -> **${meta.cleanAdaptiveRegPct.toFixed(2)}%** (after pre-verification worktree cleanup)
- **Strict Resolved Rate**: **${meta.oldAdaptiveAccPct.toFixed(2)}%** -> **${strictSuite.fixed.adaptiveFlash.accuracyPct.toFixed(2)}%** (${strictSuite.fixed.adaptiveFlash.passed}/${bundles.length})

## 2. Fixed Arms vs. 3-Action Oracle ($n=${bundles.length}$)

| Policy | Strict Resolved | F2P Solved | Avg Cost (USD) | Avg Tokens |
|---|---:|---:|---:|---:|
| \`Always Single-Flash\` | ${strictSuite.fixed.singleFlash.accuracyPct.toFixed(1)}% (${strictSuite.fixed.singleFlash.passed}/${bundles.length}) | ${f2pSuite.fixed.singleFlash.accuracyPct.toFixed(1)}% | \$${strictSuite.fixed.singleFlash.avgCostUsd.toFixed(4)} | ${strictSuite.fixed.singleFlash.avgTokens.toLocaleString()} |
| \`Always Adaptive-Flash\` | ${strictSuite.fixed.adaptiveFlash.accuracyPct.toFixed(1)}% (${strictSuite.fixed.adaptiveFlash.passed}/${bundles.length}) | ${f2pSuite.fixed.adaptiveFlash.accuracyPct.toFixed(1)}% | \$${strictSuite.fixed.adaptiveFlash.avgCostUsd.toFixed(4)} | ${strictSuite.fixed.adaptiveFlash.avgTokens.toLocaleString()} |
| \`Always Single-Pro (deepseek-v4-pro)\` | ${strictSuite.fixed.singlePro.accuracyPct.toFixed(1)}% (${strictSuite.fixed.singlePro.passed}/${bundles.length}) | ${f2pSuite.fixed.singlePro.accuracyPct.toFixed(1)}% | \$${strictSuite.fixed.singlePro.avgCostUsd.toFixed(4)} | ${strictSuite.fixed.singlePro.avgTokens.toLocaleString()} |
| **3-Action Oracle Union** | **${strictSuite.oraclePeakAccPct.toFixed(1)}%** | **${f2pSuite.oraclePeakAccPct.toFixed(1)}%** | **\$${strictSuite.methods[0].minCostAtOraclePeak?.toFixed(4) ?? "—"}** | — |

## 3. 5-Fold Unseen-Repo LORO Comparison (Domain $[\$${strictSuite.costDomain.cMin.toFixed(4)}, \$${strictSuite.costDomain.cMax.toFixed(4)}]$)

| Method (5-Fold LORO) | Strict AUDC (%) ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC (%) ↑ |
|---|---:|:---:|---:|---:|
${strictSuite.methods.map((m) => {
	const f = f2pSuite.methods.find((x) => x.id === m.id);
	return `| **${m.label}** | **${m.audc.toFixed(2)}%** | [${m.ci95.low.toFixed(2)}, ${m.ci95.high.toFixed(2)}] | ${m.regret.toFixed(2)} pts | ${f ? `${f.audc.toFixed(2)}%` : "—"} |`;
}).join("\n")}

## 4. Per-Instance 3-Action Breakdown

| Instance | Repo | Single-Flash | Adaptive-Flash | Single-Pro |
|---|---|---|---|---|
${outputObj.instances.map((x) => `| \`${x.id}\` | \`${x.repo}\` | ${x.sf.resolved ? "PASS" : "FAIL"} (${x.sf.f2p}, \$${x.sf.costUsd.toFixed(4)}) | ${x.af.resolved ? "PASS" : "FAIL"} (${x.af.f2p}, reg=${x.af.p2pFail}, \$${x.af.costUsd.toFixed(4)}) | ${x.sp.resolved ? "PASS" : "FAIL"} (${x.sp.f2p}, reg=${x.sp.p2pFail}, \$${x.sp.costUsd.toFixed(4)}) |`).join("\n")}
`;
writeFileSync(OUT_DOC, md, "utf8");

console.log(`3-Action Heterogeneous LORO evaluated (n=${bundles.length}). PNG=${pngOk}`);
console.log(`Clean Adaptive reg=${meta.cleanAdaptiveRegPct}% (${strictSuite.fixed.adaptiveFlash.passed}/${bundles.length})`);
console.log(`Fixed: SF=${strictSuite.fixed.singleFlash.accuracyPct}% ($${strictSuite.fixed.singleFlash.avgCostUsd.toFixed(4)}), AF=${strictSuite.fixed.adaptiveFlash.accuracyPct}% ($${strictSuite.fixed.adaptiveFlash.avgCostUsd.toFixed(4)}), SP=${strictSuite.fixed.singlePro.accuracyPct}% ($${strictSuite.fixed.singlePro.avgCostUsd.toFixed(4)})`);
console.log(`Oracle peak: strict=${strictSuite.oraclePeakAccPct}%, f2p=${f2pSuite.oraclePeakAccPct}%`);
for (const m of strictSuite.methods) {
	console.log(`${m.label.padEnd(36)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}] Regret=${m.regret.toFixed(2)}`);
}
