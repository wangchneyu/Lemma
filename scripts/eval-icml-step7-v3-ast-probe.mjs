#!/usr/bin/env node
// ICML Step 7: V3 Zero-Token Read-Only AST & Structural-Semantic Probe Evaluation
// Compares V3 (Ego-Graph + AST/Probe + Prompt) against V2 (Ego-Graph) and Prompt-Only (RouteLLM)
// on the frozen real n=51 (6.63x cost contrast, 102 trajectories, $2.7652 spend) SWE-bench cohort ($0.00 extra API cost).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractGraphComplexity } from "../src/complexity-router.ts";
import {
	computeAudc,
	computeQuantileOracleCurve,
	evaluateMarginRatioCV,
	extractAstProbeFeatures,
	extractPromptOnlyFeatures,
	extractScaleInvariantCombinedFeatures,
	extractScaleInvariantGraphFeatures,
	extractV3CombinedFeatures,
	extractV3EgoAstFeatures,
} from "../src/lagrangian-router.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = join(ROOT, "data", "benchmarks", "icml-swebench-50.json");
const REPORT_PATH = join(ROOT, "data", "benchmarks", "icml-step6-cost-contrast.json");
const V3_FEAT_CACHE = join(ROOT, "data", "benchmarks", "icml-step7-v3-ast-features.json");

const OUT_DIR = join(ROOT, "data", "benchmarks", "icml-step7-v3-ast-probe");
const OUT_SVG = join(ROOT, "docs", "assets", "bench-icml-step7-v3-ast-probe.svg");
const OUT_PNG = join(ROOT, "docs", "assets", "bench-icml-step7-v3-ast-probe.png");
const OUT_DOC = join(ROOT, "docs", "benchmarks", "icml-step7-v3-ast-probe-study.md");

const PRICING = {
	single: { input: 0.28, cacheRead: 0.028, output: 0.42 },
	"lemma-adaptive": { input: 0.55, cacheRead: 0.14, output: 2.19 },
};

function esc(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function calcCostUsd(usage, arm) {
	if (!usage) return 0;
	const price = PRICING[arm] ?? PRICING.single;
	return (
		((usage.input ?? 0) * price.input +
			(usage.cacheRead ?? 0) * price.cacheRead +
			(usage.output ?? 0) * price.output) /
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
				timeout: 180_000,
				windowsHide: true,
			});
			if (fetched.status !== 0) throw new Error(fetched.stderr || `git fetch failed for ${repo}@${baseCommit}`);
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

function evaluateQuantileSuite(metricName, bundles, methodSpecs, splitMode = "groupKey") {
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

	const rng = mulberry32(202611);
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
				let passAcc = sorted.reduce((s, x) => s + (x.single.passed ? 1 : 0), 0);
				let costAcc = sorted.reduce((s, x) => s + x.single.costUsd, 0);
				const sweep = [
					{ lambda: 0, passed: passAcc, total: n, accuracyPct: (passAcc / n) * 100, avgCostUsd: costAcc / n, totalCostUsd: costAcc, avgTokens: 0, actionCounts: {} },
				];
				for (let k = 1; k <= n; k++) {
					const item = sorted[k - 1];
					passAcc += (item.adaptive.passed ? 1 : 0) - (item.single.passed ? 1 : 0);
					costAcc += item.adaptive.costUsd - item.single.costUsd;
					sweep.push({ lambda: k / n, passed: passAcc, total: n, accuracyPct: (passAcc / n) * 100, avgCostUsd: costAcc / n, totalCostUsd: costAcc, avgTokens: 0, actionCounts: {} });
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
		return {
			id: p.id,
			label: p.label,
			audc,
			ci95: ciByMethod[p.id],
			regret: Number((oracleAudc - audc).toFixed(4)),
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
			v3CombVsPrompt: pairedDiffP("v3-combined", "prompt-only"),
			v3EgoAstVsPrompt: pairedDiffP("v3-ego-ast", "prompt-only"),
			v3AstOnlyVsPrompt: pairedDiffP("v3-ast-only", "prompt-only"),
			v3CombVsV2Comb: pairedDiffP("v3-combined", "v2-combined"),
			v3EgoAstVsV2Graph: pairedDiffP("v3-ego-ast", "v2-graph"),
			v2CombVsPrompt: pairedDiffP("v2-combined", "prompt-only"),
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

function buildStep7Svg(loroSuite, crossLangSuite, meta) {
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
		v3comb: "#2ea043",
		v3egoast: "#58a6ff",
		v3ast: "#39d353",
		v2comb: "#a371f7",
		v2graph: "#79c0ff",
		prompt: "#f0883e",
	};
	const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
	const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

	const getM = (s, id) => s.methods.find((m) => m.id === id);
	const mOracle = getM(loroSuite, "oracle");
	const mV3Comb = getM(loroSuite, "v3-combined");
	const mV3EgoAst = getM(loroSuite, "v3-ego-ast");
	const mV3AstOnly = getM(loroSuite, "v3-ast-only");
	const mV2Comb = getM(loroSuite, "v2-combined");
	const mV2Graph = getM(loroSuite, "v2-graph");
	const mPrompt = getM(loroSuite, "prompt-only");

	const clCandidates = [getM(crossLangSuite, "v3-combined"), getM(crossLangSuite, "v3-ego-ast"), getM(crossLangSuite, "v3-ast-only")];
	const clBestV3 = [...clCandidates].sort((a, b) => b.audc - a.audc)[0];
	const clV2Best = [...[getM(crossLangSuite, "v2-combined"), getM(crossLangSuite, "v2-graph")]].sort((a, b) => b.audc - a.audc)[0];
	const clPrompt = getM(crossLangSuite, "prompt-only");
	const clOracle = getM(crossLangSuite, "oracle");

	const bestLoroV3 = [mV3Comb, mV3EgoAst, mV3AstOnly].sort((a, b) => b.audc - a.audc)[0];
	const bestLoroP =
		bestLoroV3.id === "v3-combined"
			? loroSuite.pValues.v3CombVsPrompt
			: bestLoroV3.id === "v3-ego-ast"
				? loroSuite.pValues.v3EgoAstVsPrompt
				: loroSuite.pValues.v3AstOnlyVsPrompt;
	const clBestP =
		clBestV3.id === "v3-combined"
			? crossLangSuite.pValues.v3CombVsPrompt
			: clBestV3.id === "v3-ego-ast"
				? crossLangSuite.pValues.v3EgoAstVsPrompt
				: crossLangSuite.pValues.v3AstOnlyVsPrompt;

	const px0 = 94;
	const px1 = 764;
	const py0 = 198;
	const py1 = 636;
	const rawXMin = loroSuite.costDomain.cMin;
	const rawXMax = loroSuite.costDomain.cMax;
	const xPad = Math.max(0.002, (rawXMax - rawXMin) * 0.08);
	const xMin = Math.max(0, rawXMin - xPad * 0.45);
	const xMax = rawXMax + xPad * 0.85;

	const allAccs = [
		loroSuite.baselines.single.accuracyPct,
		loroSuite.baselines.adaptive.accuracyPct,
		...loroSuite.methods.flatMap((m) => m.curve.map((p) => p.accuracyPct)),
	];
	const yMin = Math.max(0, Math.floor((Math.min(...allAccs) - 6) / 5) * 5);
	const yMax = Math.min(100, Math.ceil((Math.max(...allAccs) + 8) / 5) * 5);
	const mapX = (c) => px0 + ((Math.max(xMin, Math.min(xMax, c)) - xMin) / (xMax - xMin || 1)) * (px1 - px0);
	const mapY = (a) => py1 - ((Math.max(yMin, Math.min(yMax, a)) - yMin) / (yMax - yMin || 1)) * (py1 - py0);

	const costRatio = (loroSuite.baselines.adaptive.avgCostUsd / Math.max(1e-9, loroSuite.baselines.single.avgCostUsd)).toFixed(2);
	const dPrompt = (bestLoroV3.audc - mPrompt.audc).toFixed(2);
	const dV2 = (bestLoroV3.audc - mV2Comb.audc).toFixed(2);

	const svg = [];
	svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
	svg.push(`<rect width="${W}" height="${H}" fill="${C.bg}"/>`);
	svg.push(`<text x="32" y="40" fill="${C.text}" font-family="${FONT}" font-size="19.5" font-weight="700">V3 Zero-Token AST &amp; Read-Only Probe Routing vs. V2 &amp; RouteLLM (n=${meta.n}, ${costRatio}× Cost)</text>`);
	svg.push(`<text x="32" y="63" fill="${C.muted}" font-family="${FONT}" font-size="12.2">${meta.repoCount} Repositories (${meta.jsCount} JS/TS + ${meta.pyCount} Py) · Cyclomatic/Nesting/Symbol-Precision/Trace Probes · 102 Real Trajectories ($${meta.totalSpendUsd.toFixed(2)})</text>`);

	const kpis = [
		{ title: "Best V3 (10-Fold LORO)", val: `${bestLoroV3.audc.toFixed(2)}%`, sub: `Δ Prompt: ${Number(dPrompt) >= 0 ? "+" : ""}${dPrompt} · Δ V2 Comb: ${Number(dV2) >= 0 ? "+" : ""}${dV2}`, accent: C.v3comb },
		{ title: "V2 Ego+Prompt / Prompt-Only", val: `${mV2Comb.audc.toFixed(2)}% vs ${mPrompt.audc.toFixed(2)}%`, sub: `LORO Regret: V3 ${bestLoroV3.regret.toFixed(2)} vs Prompt ${mPrompt.regret.toFixed(2)}`, accent: C.v2comb },
		{ title: "Cross-Language (Py ↔ JS/TS)", val: `${clBestV3.audc.toFixed(2)}% vs ${clPrompt.audc.toFixed(2)}%`, sub: `Best V3 vs Prompt (p=${clBestP}, V2=${clV2Best.audc.toFixed(2)}%)`, accent: C.v3egoast },
		{ title: "Oracle / Chat / Reasoner", val: `${loroSuite.oraclePeakAccPct.toFixed(1)}% / ${loroSuite.baselines.single.accuracyPct.toFixed(1)}% / ${loroSuite.baselines.adaptive.accuracyPct.toFixed(1)}%`, sub: `Oracle AUDC: ${mOracle.audc.toFixed(2)}% (${costRatio}× cost gap)`, accent: C.oracle },
	];
	kpis.forEach((k, i) => {
		const cx = 32 + i * 308;
		svg.push(`<rect x="${cx}" y="80" width="292" height="66" rx="8" fill="${C.card}" stroke="${C.border}"/>`);
		svg.push(`<rect x="${cx}" y="80" width="4" height="66" rx="2" fill="${k.accent}"/>`);
		svg.push(`<text x="${cx + 14}" y="100" fill="${C.muted}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(k.title)}</text>`);
		svg.push(`<text x="${cx + 14}" y="122" fill="${C.text}" font-family="${MONO}" font-size="15.5" font-weight="700">${esc(k.val)}</text>`);
		svg.push(`<text x="${cx + 14}" y="138" fill="${C.muted}" font-family="${FONT}" font-size="11">${esc(k.sub)}</text>`);
	});

	// Panel A
	svg.push(`<rect x="32" y="160" width="756" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="52" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">A. 10-Fold LORO Quantile Pareto Envelope (V3 AST+Probe vs. V2 vs. RouteLLM)</text>`);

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
		{ m: mPrompt, color: C.prompt, dash: "5,3", width: 2.2, yOff: -0.35 },
		{ m: mV2Comb, color: C.v2comb, dash: "7,4", width: 2.2, yOff: 0.25 },
		{ m: mV3EgoAst, color: C.v3egoast, dash: "3,3", width: 2.5, yOff: 0.1 },
		{ m: mV3Comb, color: C.v3comb, dash: "", width: 3.1, yOff: -0.1 },
		{ m: mOracle, color: C.oracle, dash: "2,3", width: 2.4, yOff: 0 },
	];

	for (const s of series) {
		const shifted = s.m.curve.map((p) => ({ ...p, accuracyPct: p.accuracyPct + s.yOff }));
		const d = buildStepPath(shifted, mapX, mapY, px1);
		if (d) svg.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		for (const p of s.m.curve) {
			svg.push(`<circle cx="${mapX(p.avgCostUsd).toFixed(1)}" cy="${mapY(p.accuracyPct).toFixed(1)}" r="${s.m.id === "v3-combined" ? 4.4 : 3.3}" fill="${s.color}" stroke="${C.bg}" stroke-width="1.4"/>`);
		}
	}

	const refs = [
		{ label: "Single (Chat)", f: loroSuite.baselines.single, color: "#79c0ff", dx: 10, dy: 4, anchor: "start" },
		{ label: "Adaptive (Reasoner)", f: loroSuite.baselines.adaptive, color: C.v2comb, dx: -10, dy: -12, anchor: "end" },
	];
	for (const r of refs) {
		const rx = mapX(r.f.avgCostUsd);
		const ry = mapY(r.f.accuracyPct);
		svg.push(`<polygon points="${rx},${ry - 6} ${rx + 6},${ry} ${rx},${ry + 6} ${rx - 6},${ry}" fill="${r.color}" stroke="${C.bg}" stroke-width="1.5"/>`);
		svg.push(`<text x="${(rx + r.dx).toFixed(1)}" y="${(ry + r.dy).toFixed(1)}" text-anchor="${r.anchor}" fill="${r.color}" font-family="${FONT}" font-size="10.2" font-weight="600">${esc(r.label)} (${r.f.accuracyPct.toFixed(1)}%, $${r.f.avgCostUsd.toFixed(4)})</text>`);
	}

	svg.push(`<rect x="${px1 - 258}" y="${py1 - 120}" width="248" height="108" rx="6" fill="${C.cardAlt}" stroke="${C.border}" fill-opacity="0.95"/>`);
	series.slice().reverse().forEach((s, idx) => {
		const ly = py1 - 101 + idx * 20;
		svg.push(`<line x1="${px1 - 249}" y1="${ly}" x2="${px1 - 230}" y2="${ly}" stroke="${s.color}" stroke-width="${s.width}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/>`);
		svg.push(`<text x="${px1 - 223}" y="${ly + 3.5}" fill="${C.text}" font-family="${FONT}" font-size="9.0">${esc(s.m.label)} · ${s.m.audc.toFixed(2)}%</text>`);
	});

	// Panel B
	const bx = 804;
	svg.push(`<rect x="${bx}" y="160" width="444" height="536" rx="10" fill="${C.card}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 18}" y="186" fill="${C.text}" font-family="${FONT}" font-size="14.5" font-weight="700">B. V3 AST Probe Ablation (10-Fold LORO AUDC)</text>`);
	svg.push(`<text x="${bx + 18}" y="204" fill="${C.muted}" font-family="${FONT}" font-size="11">Paired Bootstrap 95% CI (2,000 resamples) across ${meta.n} Instances</text>`);

	const bars = [
		{ label: "Oracle Upper Bound", m: mOracle, color: C.oracle },
		{ label: "V3 Ego+AST+Prompt (19d)", m: mV3Comb, color: C.v3comb },
		{ label: "V3 Ego+AST-Only (13d)", m: mV3EgoAst, color: C.v3egoast },
		{ label: "V3 AST-Probe-Only (6d)", m: mV3AstOnly, color: C.v3ast },
		{ label: "V2 Ego+Prompt (13d)", m: mV2Comb, color: C.v2comb },
		{ label: "Prompt-Only (RouteLLM, 6d)", m: mPrompt, color: C.prompt },
	];
	const maxScale = Math.max(25, Math.ceil((mOracle.audc + 5) / 5) * 5);
	bars.forEach((b, idx) => {
		const ry = 228 + idx * 43;
		svg.push(`<text x="${bx + 18}" y="${ry}" fill="${C.text}" font-family="${FONT}" font-size="11.2" font-weight="600">${esc(b.label)}</text>`);
		svg.push(`<text x="${bx + 424}" y="${ry}" text-anchor="end" fill="${b.color}" font-family="${MONO}" font-size="10.8" font-weight="700">${b.m.audc.toFixed(2)}% [${b.m.ci95.low}, ${b.m.ci95.high}]</text>`);
		const barX = bx + 18;
		const barMaxW = 406;
		const w = Math.max(4, Math.min(barMaxW, (b.m.audc / maxScale) * barMaxW));
		svg.push(`<rect x="${barX}" y="${ry + 7}" width="${barMaxW}" height="13" rx="4" fill="${C.cardAlt}"/>`);
		svg.push(`<rect x="${barX}" y="${ry + 7}" width="${w.toFixed(1)}" height="13" rx="4" fill="${b.color}" fill-opacity="0.88"/>`);
	});

	svg.push(`<rect x="${bx + 18}" y="494" width="406" height="184" rx="8" fill="${C.cardAlt}" stroke="${C.border}"/>`);
	svg.push(`<text x="${bx + 30}" y="516" fill="${C.text}" font-family="${FONT}" font-size="12" font-weight="700">Ablation &amp; Cross-Language Significance</text>`);
	const bullets = [
		`1. Best LORO V3: ${bestLoroV3.label} = ${bestLoroV3.audc.toFixed(2)}% (p=${bestLoroP} vs Prompt)`,
		`2. AST+Probe Lift over V2: LORO ${mV3Comb.audc.toFixed(2)}% vs ${mV2Comb.audc.toFixed(2)}% (p=${loroSuite.pValues.v3CombVsV2Comb})`,
		`3. Pure AST-Only (6d): ${mV3AstOnly.audc.toFixed(2)}% (Cross-Lang ${getM(crossLangSuite, "v3-ast-only").audc.toFixed(2)}%)`,
		`4. Cross-Lang Best V3 vs Prompt: ${clBestV3.audc.toFixed(2)}% vs ${clPrompt.audc.toFixed(2)}% (p=${clBestP})`,
		`5. Cold Checkout+RepoMap+AST Init: ${(meta.avgProbeMs / 1000).toFixed(1)}s/repo ($0 API)`,
	];
	bullets.forEach((line, idx) => {
		svg.push(`<text x="${bx + 30}" y="${542 + idx * 25}" fill="${C.muted}" font-family="${FONT}" font-size="10.6">${esc(line)}</text>`);
	});

	svg.push(`<text x="32" y="720" fill="${C.muted}" font-family="${FONT}" font-size="11">Data: icml-step6-cost-contrast.json (n=51, 102 trajectories) · Script: scripts/eval-icml-step7-v3-ast-probe.mjs</text>`);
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
	const tmpHtml = join(tmpdir(), `lemma-icml-step7-${Date.now()}.html`);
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
const v3Cache = existsSync(V3_FEAT_CACHE) ? JSON.parse(readFileSync(V3_FEAT_CACHE, "utf8")) : {};

const runsMap = new Map();
for (const r of report.runs ?? []) {
	runsMap.set(`${r.instanceId}::${r.arm}`, r);
}

const bundles = [];
let totalSpendUsd = 0;
let probeTimeMsSum = 0;
let newlyExtracted = 0;

for (const inst of manifest) {
	const rSingle = runsMap.get(`${inst.instance_id}::single`);
	const rAdapt = runsMap.get(`${inst.instance_id}::lemma-adaptive`);
	if (!rSingle || !rAdapt || !rSingle.usage || !rAdapt.usage) continue;

	const lang = inst.language ?? (inst.dataset?.includes("Lite") ? "python" : "js_ts");
	let feat = v3Cache[inst.instance_id];
	if (!feat || feat.probeCyclomaticDensity === undefined) {
		const t0 = performance.now();
		const repoDir = ensureCachedCheckout(inst.repo, inst.base_commit);
		feat = extractGraphComplexity(repoDir, inst.problem_statement);
		const elapsed = performance.now() - t0;
		feat._extractMs = Number(elapsed.toFixed(2));
		v3Cache[inst.instance_id] = feat;
		newlyExtracted += 1;
	}
	probeTimeMsSum += feat._extractMs ?? 0;

	const cS = calcCostUsd(rSingle.usage, "single");
	const cA = calcCostUsd(rAdapt.usage, "lemma-adaptive");
	totalSpendUsd += cS + cA;

	bundles.push({
		id: inst.instance_id,
		repo: inst.repo,
		language: lang,
		feat,
		v3Combined: extractV3CombinedFeatures(feat, inst.problem_statement),
		v3EgoAst: extractV3EgoAstFeatures(feat),
		v3AstOnly: extractAstProbeFeatures(feat),
		v2Combined: extractScaleInvariantCombinedFeatures(feat, inst.problem_statement),
		v2GraphOnly: extractScaleInvariantGraphFeatures(feat),
		promptOnly: extractPromptOnlyFeatures(inst.problem_statement),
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

if (newlyExtracted > 0) {
	writeFileSync(V3_FEAT_CACHE, `${JSON.stringify(v3Cache, null, 2)}\n`, "utf8");
}

const v3Fit = { l2Prob: 3.0, l2Cost: 3.0, costScale: 1000 };
const v2Fit = { l2Prob: 3.0, l2Cost: 3.0, costScale: 1000 };
const promptFit = { l2Prob: 1.5, l2Cost: 2.0, costScale: 1000 };

const specs = [
	{ id: "oracle", label: "Oracle Upper Bound", featKey: "v3Combined", isOracle: true },
	{ id: "v3-combined", label: "V3 Ego+AST+Prompt (19d)", featKey: "v3Combined", fitOpts: v3Fit },
	{ id: "v3-ego-ast", label: "V3 Ego+AST-Only (13d)", featKey: "v3EgoAst", fitOpts: v3Fit },
	{ id: "v3-ast-only", label: "V3 AST-Probe-Only (6d)", featKey: "v3AstOnly", fitOpts: v3Fit },
	{ id: "v2-combined", label: "V2 Ego+Prompt (13d)", featKey: "v2Combined", fitOpts: v2Fit },
	{ id: "v2-graph", label: "V2 Ego-Only (7d)", featKey: "v2GraphOnly", fitOpts: v2Fit },
	{ id: "prompt-only", label: "Prompt-Only (RouteLLM, 6d)", featKey: "promptOnly", fitOpts: promptFit },
];

const loroStrict = evaluateQuantileSuite("resolved", bundles, specs, "groupKey");
const loroF2p = evaluateQuantileSuite("f2pSolved", bundles, specs, "groupKey");
const crossLangStrict = evaluateQuantileSuite("resolved", bundles, specs, "langKey");

const avgProbe = (key) => Number((bundles.reduce((s, b) => s + (b.feat[key] ?? 0), 0) / bundles.length).toFixed(4));
const avgProbeByLang = (lang, key) => {
	const sub = bundles.filter((b) => b.language === lang);
	return sub.length ? Number((sub.reduce((s, b) => s + (b.feat[key] ?? 0), 0) / sub.length).toFixed(4)) : 0;
};

const probeSummary = [
	"probeCyclomaticDensity",
	"probeMaxNestingNorm",
	"probeSymbolMatchPrecision",
	"probeTracebackSignal",
	"probeAvgFuncLenNorm",
	"probeSeedLocAmbiguity",
].map((k) => ({
	feature: k,
	overallMean: avgProbe(k),
	jsMean: avgProbeByLang("js_ts", k),
	pyMean: avgProbeByLang("python", k),
}));

const meta = {
	n: bundles.length,
	jsCount: bundles.filter((b) => b.language === "js_ts").length,
	pyCount: bundles.filter((b) => b.language === "python").length,
	repoCount: new Set(bundles.map((b) => b.repo)).size,
	totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
	avgProbeMs: Number((probeTimeMsSum / Math.max(1, bundles.length)).toFixed(2)),
};

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(dirname(OUT_SVG), { recursive: true });
mkdirSync(dirname(OUT_DOC), { recursive: true });

writeFileSync(
	join(OUT_DIR, "results.json"),
	`${JSON.stringify({ generatedAt: new Date().toISOString(), meta, probeSummary, loroQuantile: loroStrict, loroF2pQuantile: loroF2p, crossLangQuantile: crossLangStrict }, null, 2)}\n`,
	"utf8",
);

const svgStr = buildStep7Svg(loroStrict, crossLangStrict, meta);
writeFileSync(OUT_SVG, svgStr, "utf8");
const pngOk = renderPng(OUT_SVG, OUT_PNG);

const md = `# ICML Step 7: V3 Zero-Token Read-Only AST & Probe Study ($n=${meta.n}$, 10 Repos)

> Evaluates adding **6 zero-token AST & read-only localization probe features** on top of V2 1-hop Ego-Graph over the real \`n=${meta.n}\` (\`6.63×\` cost contrast) cohort ($0.00 extra API spend).

![ICML Step 7 V3 AST Probe](../assets/bench-icml-step7-v3-ast-probe.png)

## 1. Extracted V3 Probe Distribution (JS/TS vs. Python)

| AST / Probe Feature | Overall Mean | JS/TS Mean | Python Mean |
|---|---:|---:|---:|
${probeSummary.map((p) => `| \`${p.feature}\` | ${p.overallMean} | ${p.jsMean} | ${p.pyMean} |`).join("\n")}

## 2. 10-Fold LORO Full-Budget Quantile Sweep (Domain [$${loroStrict.costDomain.cMin.toFixed(4)}, $${loroStrict.costDomain.cMax.toFixed(4)}])

| Method | Strict AUDC ↑ | 95% Bootstrap CI | Regret ↓ | F2P AUDC ↑ |
|---|---:|:---:|---:|---:|
${loroStrict.methods.map((m) => {
	const f = loroF2p.methods.find((x) => x.id === m.id);
	return `| **${m.label}** | **${m.audc.toFixed(2)}%** | [${m.ci95.low.toFixed(2)}, ${m.ci95.high.toFixed(2)}] | ${m.regret.toFixed(2)} pts | ${f ? `${f.audc.toFixed(2)}%` : "—"} |`;
}).join("\n")}

Paired LORO one-sided p-values:
- \`V3 Ego+AST+Prompt > Prompt-Only\`: $p = ${loroStrict.pValues.v3CombVsPrompt}$
- \`V3 Ego+AST-Only > Prompt-Only\`: $p = ${loroStrict.pValues.v3EgoAstVsPrompt}$
- \`V3 AST-Probe-Only > Prompt-Only\`: $p = ${loroStrict.pValues.v3AstOnlyVsPrompt}$
- \`V3 Ego+AST+Prompt > V2 Ego+Prompt\`: $p = ${loroStrict.pValues.v3CombVsV2Comb}$
- \`V3 Ego+AST-Only > V2 Ego-Only\`: $p = ${loroStrict.pValues.v3EgoAstVsV2Graph}$

## 3. Zero-Shot Cross-Language Transfer (Train Python ↔ Test JS/TS)

| Method | Strict AUDC ↑ | 95% Bootstrap CI | Regret ↓ |
|---|---:|:---:|---:|
${crossLangStrict.methods.map((m) => `| **${m.label}** | **${m.audc.toFixed(2)}%** | [${m.ci95.low.toFixed(2)}, ${m.ci95.high.toFixed(2)}] | ${m.regret.toFixed(2)} pts |`).join("\n")}

Paired Cross-Language p-values:
- \`V3 Ego+AST+Prompt > Prompt-Only\`: $p = ${crossLangStrict.pValues.v3CombVsPrompt}$
- \`V3 Ego+AST-Only > Prompt-Only\`: $p = ${crossLangStrict.pValues.v3EgoAstVsPrompt}$
- \`V3 AST-Probe-Only > Prompt-Only\`: $p = ${crossLangStrict.pValues.v3AstOnlyVsPrompt}$
- \`V3 Ego+AST+Prompt > V2 Ego+Prompt\`: $p = ${crossLangStrict.pValues.v3CombVsV2Comb}$
`;
writeFileSync(OUT_DOC, md, "utf8");

console.log(`V3 AST+Probe evaluated: n=${meta.n} (newlyExtracted=${newlyExtracted}, avgMs=${meta.avgProbeMs}). PNG=${pngOk}`);
console.log("\n=== Probe Means ===");
for (const p of probeSummary) console.log(`${p.feature.padEnd(28)} overall=${p.overallMean} js=${p.jsMean} py=${p.pyMean}`);
console.log("\n=== 10-Fold LORO ===");
for (const m of loroStrict.methods) console.log(`${m.label.padEnd(32)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}] Regret=${m.regret.toFixed(2)}`);
console.log("LORO p-values:", loroStrict.pValues);
console.log("\n=== Cross-Language Zero-Shot ===");
for (const m of crossLangStrict.methods) console.log(`${m.label.padEnd(32)} AUDC=${m.audc.toFixed(2)}% [${m.ci95.low},${m.ci95.high}] Regret=${m.regret.toFixed(2)}`);
console.log("Cross-Lang p-values:", crossLangStrict.pValues);
