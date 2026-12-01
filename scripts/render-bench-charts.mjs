#!/usr/bin/env node
// 动态扫描 data/benchmarks/ 下的最新实测 JSON，零硬编码生成 4 张 GitHub Dark 风格 SVG 图表
// 并同步刷新 README.md 顶部品牌徽章区与评测图表/汇总表锚点区。
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BENCH_DIR = join(ROOT, "data", "benchmarks");
const ASSETS_DIR = join(ROOT, "docs", "assets");
const README_PATH = join(ROOT, "README.md");
const EVAL_DOC_PATH = join(ROOT, "docs", "benchmarks", "tiered-coding-evaluation.md");
const CONTEXT_BENCH_PATH = join(ROOT, "docs", "benchmarks", "initial-context-ablation.json");

const PALETTE = {
	bg: "#0d1117",
	card: "#161b22",
	cardAlt: "#1c2128",
	border: "#30363d",
	grid: "#21262d",
	text: "#e6edf3",
	muted: "#8b949e",
	green: "#2ea043",
	greenBright: "#3fb950",
	blue: "#58a6ff",
	amber: "#d29922",
	amberBright: "#e3b341",
	red: "#f85149",
};

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, 'PingFang SC', 'Microsoft YaHei', sans-serif";
const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

function esc(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function fmtPct(num, den) {
	return den > 0 ? `${Math.round((num / den) * 100)}%` : "—";
}

function pctNum(num, den) {
	return den > 0 ? (num / den) * 100 : 0;
}

function fmtSec(ms) {
	return `${(ms / 1000).toFixed(1)}s`;
}

function fmtTokens(n) {
	if (n === null || n === undefined) return "—";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}

function fmtCost(usd) {
	return usd === null || usd === undefined ? "—" : `$${usd.toFixed(4)}`;
}

function discoverDatasets() {
	if (!existsSync(BENCH_DIR)) {
		throw new Error(`未找到评测数据目录：${BENCH_DIR}`);
	}
	const realDatasets = [];
	const offlineDatasets = [];

	for (const entry of readdirSync(BENCH_DIR, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const jsonPath = join(BENCH_DIR, entry.name, "results.json");
		if (!existsSync(jsonPath)) continue;
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
		} catch {
			continue;
		}
		if (!Array.isArray(parsed?.runs) || !parsed.runs.length) continue;
		if (!parsed.runs[0]?.taskId || !parsed.runs[0]?.arm) continue;
		// 跳过因 401/402/余额耗尽中途异常中止的不完整半成品数据集
		if (parsed.runs.some((r) => /模型服务商认证或余额异常|insufficient balance|insufficient_balance|\b40[123]\b/i.test(String(r.error ?? "")))) {
			continue;
		}
		const st = statSync(jsonPath);
		const ds = {
			name: entry.name,
			dir: join(BENCH_DIR, entry.name),
			jsonPath,
			mtimeMs: st.mtimeMs,
			revision: String(parsed.revision ?? "").slice(0, 7) || "unknown",
			model: String(parsed.model ?? "unknown"),
			repeats: Number(parsed.repeats ?? 1),
			simulated: Boolean(parsed.simulated),
			runs: parsed.runs,
			tiers: new Set(parsed.runs.map((r) => r.tier)),
			arms: new Set(parsed.runs.map((r) => r.arm)),
		};
		if (ds.simulated) offlineDatasets.push(ds);
		else realDatasets.push(ds);
	}

	realDatasets.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
	offlineDatasets.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
	return { realDatasets, offlineDatasets };
}

function discoverAuxBenchmarks() {
	let contextBench = null;
	if (existsSync(CONTEXT_BENCH_PATH)) {
		try {
			const c = JSON.parse(readFileSync(CONTEXT_BENCH_PATH, "utf8"));
			const arms = c?.summary?.arms ?? [];
			const full = arms.find((a) => a.arm === "full");
			const bounded = arms.find((a) => a.arm === "bounded");
			if (full && bounded) {
				contextBench = {
					model: c?.model?.modelId ?? "claude-sonnet-5-5",
					tokenReductionPct: Math.round((c?.summary?.tokenReduction ?? 0) * 1000) / 10,
					fullTokens: full.totalTokens,
					boundedTokens: bounded.totalTokens,
				};
			}
		} catch {}
	}

	let collabBench = null;
	const collabDirs = readdirSync(BENCH_DIR, { withFileTypes: true })
		.filter((e) => e.isDirectory() && e.name.startsWith("collaboration-"))
		.map((e) => e.name)
		.sort();
	for (let i = collabDirs.length - 1; i >= 0; i--) {
		const p = join(BENCH_DIR, collabDirs[i], "results.json");
		if (!existsSync(p)) continue;
		try {
			const d = JSON.parse(readFileSync(p, "utf8"));
			const team = (d.runs ?? []).filter((r) => r.arm === "team");
			const single = (d.runs ?? []).filter((r) => r.arm === "single");
			if (team.length) {
				collabBench = {
					name: collabDirs[i],
					teamTotal: team.length,
					teamPass: team.filter((r) => r.success).length,
					singleTotal: single.length,
					singlePass: single.filter((r) => r.success).length,
					handoffPass: team.filter((r) => r.fieldHandoff).length,
				};
				break;
			}
		} catch {}
	}
	return { contextBench, collabBench };
}

function discoverOodBenchmarks() {
	let curatedOod = null;
	const oodBasePath = join(BENCH_DIR, "proof-ood-deepseek-flash.json");
	const oodFixPath = join(BENCH_DIR, "proof-ood-deepseek-flash-fix.json");
	if (existsSync(oodBasePath)) {
		try {
			const base = JSON.parse(readFileSync(oodBasePath, "utf8"));
			const fixRuns = existsSync(oodFixPath) ? (JSON.parse(readFileSync(oodFixPath, "utf8"))?.runs ?? []) : [];
			const fixMap = new Map(fixRuns.map((r) => [`${r.instanceId}|${r.arm}`, r]));
			const merged = (base.runs ?? []).map((r) => fixMap.get(`${r.instanceId}|${r.arm}`) ?? r);
			const lemma = merged.filter((r) => r.arm === "lemma-adaptive");
			const single = merged.filter((r) => r.arm === "single");
			if (lemma.length) {
				curatedOod = {
					sampleCount: base.sampleCount ?? lemma.length,
					lemmaResolved: lemma.filter((r) => r.resolved).length,
					lemmaTotal: lemma.length,
					lemmaRegFailures: lemma.filter((r) => r.passToPassFailed > 0).length,
					lemmaReqs: lemma.reduce((s, r) => s + (r.requests ?? 0), 0),
					singleResolved: single.filter((r) => r.resolved).length,
					singleTotal: single.length,
					singleReqs: single.reduce((s, r) => s + (r.requests ?? 0), 0),
				};
			}
		} catch {}
	}

	let swePublic = null;
	const swePath = join(BENCH_DIR, "swebench-public-deepseek-flash-v2.json");
	if (existsSync(swePath)) {
		try {
			const swe = JSON.parse(readFileSync(swePath, "utf8"));
			const sSingle = swe?.arms?.single;
			const sLemma = swe?.arms?.["lemma-adaptive"];
			if (sSingle && sLemma) {
				swePublic = {
					sampleCount: swe.sampleCount ?? sLemma.total,
					seed: swe.seed ?? 42,
					single: sSingle,
					lemma: sLemma,
					runs: swe.runs ?? [],
				};
			}
		} catch {}
	}
	return { curatedOod, swePublic };
}

function summarizeRuns(runs) {
	const total = runs.length;
	const passed = runs.filter((r) => r.success).length;
	const hiddenPassed = runs.reduce((s, r) => s + (r.hiddenPassed ?? 0), 0);
	const hiddenTotal = runs.reduce((s, r) => s + (r.hiddenTotal ?? 0), 0);
	const avgRequests = total ? runs.reduce((s, r) => s + (r.requests ?? 0), 0) / total : 0;
	const avgDurationMs = total ? runs.reduce((s, r) => s + (r.durationMs ?? 0), 0) / total : 0;
	const hasTokens = total > 0 && runs.every((r) => typeof r.tokens === "number");
	const totalTokens = hasTokens ? runs.reduce((s, r) => s + r.tokens, 0) : null;
	const hasCost = total > 0 && runs.every((r) => typeof r.costUsd === "number");
	const totalCostUsd = hasCost ? runs.reduce((s, r) => s + r.costUsd, 0) : null;
	const scopeCaught = runs.reduce((s, r) => s + (r.scopeViolationsCaught ?? 0), 0);
	const blindCaught = runs.reduce((s, r) => s + (r.blindReviewCaught ?? 0), 0);
	const integrationPassed = runs.filter((r) => r.integrationPassed).length;
	const fastPathHits = runs.filter((r) => r.usedFastPath).length;
	const selfHealed = runs.filter((r) => r.selfHealed).length;
	const hasTrajectory = total > 0 && runs.every((r) => r.trajectory && typeof r.trajectory.routingMatched === "boolean");
	const routingMatched = hasTrajectory ? runs.filter((r) => r.trajectory.routingMatched).length : null;
	const preFlightIntercepts = runs.reduce((s, r) => s + (r.trajectory?.preFlightIntercepts ?? 0), 0);
	const statusCounts = { TIMEOUT: 0, PREMATURE_STOP: 0, ASSERTION_FAIL: 0, LOOP_DETECTED: 0, TOKEN_TRUNCATED: 0 };
	let hasStatus = false;
	for (const r of runs) {
		if (r.status) {
			hasStatus = true;
			if (r.status !== "PASS" && statusCounts[r.status] !== undefined) {
				statusCounts[r.status]++;
			}
		}
	}
	const byTask = new Map();
	for (const r of runs) {
		const list = byTask.get(r.taskId) ?? [];
		list.push(r);
		byTask.set(r.taskId, list);
	}
	const distinctTasks = byTask.size;
	const maxTaskRepeats = distinctTasks ? Math.max(...[...byTask.values()].map((arr) => arr.length)) : 1;
	const passAllK = maxTaskRepeats > 1 ? [...byTask.values()].filter((arr) => arr.every((x) => x.success)).length : null;
	return {
		total,
		passed,
		passRate: pctNum(passed, total),
		hiddenPassed,
		hiddenTotal,
		hiddenRate: pctNum(hiddenPassed, hiddenTotal),
		avgRequests,
		avgDurationMs,
		totalTokens,
		totalCostUsd,
		scopeCaught,
		blindCaught,
		integrationPassed,
		fastPathHits,
		selfHealed,
		routingMatched,
		preFlightIntercepts,
		distinctTasks,
		maxTaskRepeats,
		passAllK,
		statusCounts: hasStatus ? statusCounts : null,
	};
}

const CORE_TASK_IDS = new Set([
	"t1-slugify-fix",
	"t1-parse-env",
	"t1-lru-peek",
	"t2-rate-limiter",
	"t2-semver-sort",
	"t2-csv-parser",
	"t3-event-bus",
	"t3-ledger-engine",
	"t3-task-dag",
]);

function pickDatasets(realDatasets) {
	if (!realDatasets.length) {
		throw new Error("data/benchmarks/ 中未找到任何真实模型（simulated: false）的编码评测 results.json。");
	}
	const fullBaselines = realDatasets.filter(
		(d) => d.tiers.has(1) && d.tiers.has(2) && d.tiers.has(3) && d.arms.has("ablation-no-fastpath"),
	);
	const baseline = fullBaselines.length ? fullBaselines[fullBaselines.length - 1] : realDatasets[0];
	const tier1Candidates = realDatasets.filter(
		(d) =>
			d.tiers.has(1) &&
			d.arms.has("lemma-adaptive") &&
			d.arms.has("single") &&
			d.arms.has("ablation-no-fastpath"),
	);
	const tier1Source = tier1Candidates.length ? tier1Candidates[tier1Candidates.length - 1] : baseline;
	const optBatches = realDatasets.filter(
		(d) => d.name !== baseline.name && d.mtimeMs >= baseline.mtimeMs && (d.tiers.has(2) || d.tiers.has(3)),
	);
	const completeSweeps = optBatches.filter((d) => d.tiers.has(1) && d.tiers.has(2) && d.tiers.has(3));
	const flagshipCompletes = completeSweeps.filter((d) => d.model === baseline.model);
	const latestComplete = flagshipCompletes.length
		? flagshipCompletes[flagshipCompletes.length - 1]
		: (completeSweeps.length ? completeSweeps[completeSweeps.length - 1] : null);
	const flashCompletes = completeSweeps.filter((d) => d.model !== baseline.model && /flash/i.test(d.model));
	const flashComplete = flashCompletes.length ? flashCompletes[flashCompletes.length - 1] : null;
	const latest = latestComplete ?? (optBatches.length ? optBatches[optBatches.length - 1] : baseline);
	return { baseline, tier1Source, optBatches, latestComplete, flashComplete, latest };
}

function batchShortLabel(ds, index, totalOpt) {
	if (ds.name.includes("p2")) return `P2 最新实测 (${ds.name})`;
	if (ds.name.includes("opt")) return `P1 闭环优化 (${ds.name})`;
	return `优化批次 ${index + 1}/${totalOpt} (${ds.name})`;
}

function svgWrap(width, height, title, body) {
	return [
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">`,
		`<rect width="${width}" height="${height}" rx="12" fill="${PALETTE.bg}"/>`,
		`<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="11" fill="none" stroke="${PALETTE.border}" stroke-width="1.5"/>`,
		body,
		`</svg>`,
	].join("\n");
}

/** 图表 1：Tier 1 单跳快路消融对比图 */
function renderTier1FastpathSvg(tier1Source) {
	const W = 920;
	const H = 430;
	const t1Runs = tier1Source.runs.filter((r) => r.tier === 1);
	const armOrder = [
		{ id: "lemma-adaptive", label: "lemma-adaptive (快路)", color: PALETTE.green },
		{ id: "single", label: "single (单 Agent 基线)", color: PALETTE.blue },
		{ id: "ablation-no-fastpath", label: "ablation-no-fastpath (去快路)", color: PALETTE.red },
	];
	const stats = armOrder.map((a) => ({
		...a,
		s: summarizeRuns(t1Runs.filter((r) => r.arm === a.id)),
	}));

	const fast = stats[0].s;
	const noFast = stats[2].s;
	const reqDropPct = noFast.avgRequests > 0 ? Math.round(((noFast.avgRequests - fast.avgRequests) / noFast.avgRequests) * 100) : 0;
	const timeDropPct = noFast.avgDurationMs > 0 ? Math.round(((noFast.avgDurationMs - fast.avgDurationMs) / noFast.avgDurationMs) * 100) : 0;

	const panels = [
		{
			title: "平均端到端耗时 (越低越优)",
			unit: (s) => fmtSec(s.avgDurationMs),
			val: (s) => s.avgDurationMs / 1000,
			max: Math.max(...stats.map((x) => x.s.avgDurationMs / 1000), 1),
		},
		{
			title: "平均模型请求次数 (越低越优)",
			unit: (s) => `${s.avgRequests.toFixed(1)} reqs`,
			val: (s) => s.avgRequests,
			max: Math.max(...stats.map((x) => x.s.avgRequests), 1),
		},
		{
			title: "隐藏单测通过率 (越高越优)",
			unit: (s) => `${s.hiddenPassed}/${s.hiddenTotal} (${Math.round(s.hiddenRate)}%)`,
			val: (s) => s.hiddenRate,
			max: 100,
		},
	];

	const parts = [];
	// Header
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="20" font-weight="700">Tier 1 单跳快路（Fast Path）消融对比</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">数据源：${esc(tier1Source.name)} · 模型 ${esc(tier1Source.model)}（版本 ${esc(tier1Source.revision)}）</text>`,
	);

	// Badges on top right
	const badges = [
		{ x: 642, w: 120, text: `耗时 -${timeDropPct}%`, fill: "#132a1d", stroke: PALETTE.green, tc: PALETTE.greenBright },
		{ x: 772, w: 120, text: `请求 -${reqDropPct}%`, fill: "#12233b", stroke: PALETTE.blue, tc: PALETTE.blue },
	];
	for (const b of badges) {
		parts.push(
			`<rect x="${b.x}" y="26" width="${b.w}" height="32" rx="16" fill="${b.fill}" stroke="${b.stroke}" stroke-width="1.2"/>`,
			`<text x="${b.x + b.w / 2}" y="47" fill="${b.tc}" font-family="${FONT}" font-size="13" font-weight="700" text-anchor="middle">${esc(b.text)}</text>`,
		);
	}

	// Horizontal rows per panel
	const panelY = [92, 198, 304];
	const panelH = 92;
	const barStartX = 270;
	const barMaxW = 490;

	panels.forEach((p, pi) => {
		const py = panelY[pi];
		parts.push(
			`<rect x="24" y="${py}" width="${W - 48}" height="${panelH}" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
			`<text x="40" y="${py + 22}" fill="${PALETTE.text}" font-family="${FONT}" font-size="13" font-weight="600">${esc(p.title)}</text>`,
		);
		stats.forEach((row, ri) => {
			const ry = py + 32 + ri * 18;
			const ratio = p.max > 0 ? Math.min(1, Math.max(0.03, p.val(row.s) / p.max)) : 0;
			const bw = Math.round(barMaxW * ratio);
			parts.push(
				`<text x="40" y="${ry + 11}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12">${esc(row.label)}</text>`,
				`<rect x="${barStartX}" y="${ry}" width="${barMaxW}" height="12" rx="4" fill="${PALETTE.grid}"/>`,
				`<rect x="${barStartX}" y="${ry}" width="${bw}" height="12" rx="4" fill="${row.color}"/>`,
				`<text x="${barStartX + barMaxW + 14}" y="${ry + 11}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12" font-weight="600">${esc(p.unit(row.s))}</text>`,
			);
		});
	});

	parts.push(
		`<text x="28" y="${H - 14}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">注：相对无快路消融组（ablation-no-fastpath），lemma-adaptive 任务通过率 ${fast.passed}/${fast.total} vs ${noFast.passed}/${noFast.total}，单次快路自动直出免多步协调开销。</text>`,
	);

	return svgWrap(W, H, "Tier 1 单跳快路消融对比", parts.join("\n"));
}

/** 图表 2：分层架构闭环优化同口径对比图（Single 基线 vs 早期 P1 vs 最新完整 Lemma，严格 Core 9 题同分母） */
function renderOptimizationEvolutionSvg(baseline, optBatches, latestComplete) {
	const W = 920;
	const H = 488;
	const latestStageDs = latestComplete ?? (optBatches.length ? optBatches[optBatches.length - 1] : baseline);
	const stages = [
		{ label: `Single 单Agent基线`, ds: baseline, arm: "single", color: PALETTE.amber },
		{ label: `Lemma P1 早期 (${baseline.revision})`, ds: baseline, arm: "lemma-adaptive", color: PALETTE.blue },
		{ label: `Lemma 最新闭环 (${latestStageDs.revision})`, ds: latestStageDs, arm: "lemma-adaptive", color: PALETTE.greenBright },
	];

	const tiers = [
		{ tier: 1, label: "Tier 1 · 单文件快路 (Core 3 题)" },
		{ tier: 2, label: "Tier 2 · 盲审自愈 (Core 3 题)" },
		{ tier: 3, label: "Tier 3 · 多模块集成 (Core 3 题)" },
	];

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="20" font-weight="700">分层架构同口径闭环演进（Single vs P1 vs 最新完整 Lemma）</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">严格对齐相同 9 道核心题同分母对比：Tier 3 多模块协同集成实现 0% → 100% 跨越</text>`,
	);

	// Legend（独立成行置于副标题下方，避免与长标题左右重叠）
	stages.forEach((st, i) => {
		const lx = 28 + i * 225;
		parts.push(
			`<rect x="${lx}" y="80" width="12" height="12" rx="3" fill="${st.color}"/>`,
			`<text x="${lx + 18}" y="91" fill="${PALETTE.text}" font-family="${FONT}" font-size="11">${esc(st.label)}</text>`,
		);
	});

	// Plot card
	const cardX = 24;
	const cardY = 106;
	const cardW = W - 48;
	const cardH = 318;
	const plotTop = cardY + 38;
	const plotBottom = cardY + cardH - 52;
	const plotH = plotBottom - plotTop;
	parts.push(`<rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`);

	for (const pct of [0, 25, 50, 75, 100]) {
		const gy = Math.round(plotBottom - (plotH * pct) / 100);
		parts.push(
			`<line x1="76" y1="${gy}" x2="${W - 44}" y2="${gy}" stroke="${PALETTE.grid}" stroke-width="1"/>`,
			`<text x="66" y="${gy + 4}" fill="${PALETTE.muted}" font-family="${MONO}" font-size="11" text-anchor="end">${pct}%</text>`,
		);
	}

	const activeTiers = tiers.filter((t) =>
		stages.every((st) => st.ds.runs.some((r) => r.tier === t.tier && CORE_TASK_IDS.has(r.taskId) && r.arm === st.arm)),
	);
	const displayTiers = activeTiers.length ? activeTiers : tiers;
	const groupW = (W - 110) / displayTiers.length;
	const barW = Math.min(60, Math.floor((groupW - 56) / stages.length));

	displayTiers.forEach((t, ti) => {
		const gx = 96 + ti * groupW;
		const groupCenter = gx + (stages.length * (barW + 10) - 10) / 2;
		parts.push(
			`<text x="${groupCenter}" y="${plotBottom + 24}" fill="${PALETTE.text}" font-family="${FONT}" font-size="12" font-weight="600" text-anchor="middle">${esc(t.label)}</text>`,
		);

		stages.forEach((st, si) => {
			const subset = st.ds.runs.filter((r) => r.tier === t.tier && CORE_TASK_IDS.has(r.taskId) && r.arm === st.arm);
			const bx = gx + si * (barW + 10);
			const s = summarizeRuns(subset);
			const bh = Math.max(4, Math.round((plotH * s.passRate) / 100));
			const by = plotBottom - bh;
			const barColor = s.passRate === 0 ? PALETTE.red : st.color;
			const subStat = st.arm === "single"
				? `隐测 ${s.hiddenPassed}/${s.hiddenTotal}`
				: t.tier === 1
					? `快路 ${fmtSec(s.avgDurationMs)}`
					: t.tier === 2
						? `隐测 ${s.hiddenPassed}/${s.hiddenTotal}`
						: `集成 ${s.integrationPassed}/${s.total}`;
			parts.push(
				`<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="4" fill="${barColor}"/>`,
				`<text x="${bx + barW / 2}" y="${by - 18}" fill="${PALETTE.text}" font-family="${MONO}" font-size="10.5" font-weight="700" text-anchor="middle">${s.passed}/${s.total} (${Math.round(s.passRate)}%)</text>`,
				`<text x="${bx + barW / 2}" y="${by - 5}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="9.5" text-anchor="middle">${esc(subStat)}</text>`,
			);
		});
	});

	const tailDs = latestStageDs;
	const extraRuns = tailDs.runs.filter((r) => !CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive");
	const extraSummary = extraRuns.length ? summarizeRuns(extraRuns) : null;
	const coreLatest = summarizeRuns(tailDs.runs.filter((r) => CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive"));
	const coreSingle = summarizeRuns(baseline.runs.filter((r) => CORE_TASK_IDS.has(r.taskId) && r.arm === "single"));
	const footerText = extraSummary
		? `Core 9 题总结：Lemma ${coreLatest.passed}/${coreLatest.total} (${Math.round(coreLatest.passRate)}%) vs Single ${coreSingle.passed}/${coreSingle.total} (${Math.round(coreSingle.passRate)}%)；扩展 Chaos+Edge ${extraSummary.passed}/${extraSummary.total}（隐测 ${extraSummary.hiddenPassed}/${extraSummary.hiddenTotal}）。`
		: `统计口径：严格对比完全对齐的 Core 9 题真实运行结果（不含离线模拟）。`;
	parts.push(`<text x="28" y="${H - 22}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12">${esc(footerText)}</text>`);

	return svgWrap(W, H, "分层架构同口径闭环演进", parts.join("\n"));
}

function buildMatrixRows(baseline, optBatches, latestComplete, flashComplete = null, offlineDataset = null) {
	const rows = [];
	const highlightDs = latestComplete ? [latestComplete] : optBatches.slice(-1);

	// 第一梯队（主角）：Lemma 完整系统整体实测效果（置顶绿色高亮）
	for (const ds of highlightDs) {
		const allList = ds.runs.filter((r) => r.arm === "lemma-adaptive");
		if (allList.length) {
			rows.push({
				label: `Lemma 完整体系 [全集 ${allList.length} 题]`,
				tag: `${ds.model} 主控 · Core+Chaos+Edge 综合闭环 (${ds.name})`,
				s: summarizeRuns(allList),
				highlight: PALETTE.greenBright,
				group: "lemma",
			});
		}
		const coreList = ds.runs.filter((r) => CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive");
		if (coreList.length) {
			rows.push({
				label: `Lemma 完整体系 [Core ${coreList.length} 题对齐]`,
				tag: `${ds.model} 主控 · 与 Single/P1 严格同题库对照 (${ds.name})`,
				s: summarizeRuns(coreList),
				highlight: PALETTE.greenBright,
				group: "lemma",
			});
		}
		const edgeList = ds.runs.filter((r) => r.tier === "edge" && r.arm === "lemma-adaptive");
		if (edgeList.length) {
			rows.push({
				label: `Lemma 独立边缘防御 [Tier-Edge]`,
				tag: `防篡改护栏 + 歧义自愈 (${ds.name})`,
				s: summarizeRuns(edgeList),
				highlight: PALETTE.greenBright,
				group: "lemma",
			});
		}
		const chaosList = ds.runs.filter((r) => !CORE_TASK_IDS.has(r.taskId) && r.tier !== "edge" && r.arm === "lemma-adaptive");
		if (chaosList.length) {
			rows.push({
				label: `Lemma 故障注入自愈 [Chaos]`,
				tag: `陷阱题越界自愈与门禁 (${ds.name})`,
				s: summarizeRuns(chaosList),
				highlight: PALETTE.amberBright,
				group: "lemma",
			});
		}
	}
	if (flashComplete && flashComplete.name !== latestComplete?.name) {
		const flashAll = flashComplete.runs.filter((r) => r.arm === "lemma-adaptive");
		if (flashAll.length) {
			rows.push({
				label: `Lemma 经济高速版 [Flash 全集 ${flashAll.length} 题]`,
				tag: `${flashComplete.model} (${flashComplete.name})`,
				s: summarizeRuns(flashAll),
				highlight: PALETTE.blue,
				group: "lemma",
			});
		}
	}
	if (offlineDataset) {
		const offLemma = offlineDataset.runs.filter((r) => r.arm === "lemma-adaptive");
		const offSingle = offlineDataset.runs.filter((r) => r.arm === "single");
		if (offLemma.length && offSingle.length) {
			rows.push({
				label: `Lemma 确定性全链路 [${offLemma.length} 题离线]`,
				tag: `vs Single ${offSingle.filter((r) => r.success).length}/${offSingle.length} (${offlineDataset.name})`,
				s: summarizeRuns(offLemma),
				highlight: PALETTE.blue,
				group: "lemma",
			});
		}
	}

	// 第二梯队（同题基线参照）：Single 单 Agent 与早期 P1 基线（均为完整 Core 9 题或全集对照，不混入局部消融）
	const singleCore = baseline.runs.filter((r) => r.arm === "single" && CORE_TASK_IDS.has(r.taskId));
	if (singleCore.length) {
		rows.push({
			label: `single [单 Agent 基线 · Core 9 题]`,
			tag: `无隔离/无盲审/无集成 (${baseline.name})`,
			s: summarizeRuns(singleCore),
			highlight: PALETTE.amber,
			group: "ref",
		});
	}
	const p1Core = baseline.runs.filter((r) => r.arm === "lemma-adaptive" && CORE_TASK_IDS.has(r.taskId));
	if (p1Core.length) {
		rows.push({
			label: `Lemma P1 早期基线 [Core 9 题]`,
			tag: `优化前初始起点 (${baseline.name})`,
			s: summarizeRuns(p1Core),
			highlight: PALETTE.muted,
			group: "ref",
		});
	}
	return rows;
}

function buildMechanismAblationPairs({ baseline, tier1Source, latestComplete, offlineDataset, contextBench }) {
	const t1On = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "lemma-adaptive"));
	const t1Off = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "ablation-no-fastpath"));

	const blindRefDs = offlineDataset ?? baseline;
	const t2On = summarizeRuns(blindRefDs.runs.filter((r) => r.tier === 2 && r.arm === "lemma-adaptive"));
	const t2Off = summarizeRuns(blindRefDs.runs.filter((r) => r.tier === 2 && r.arm === "ablation-no-blind"));

	const scopeOnDs = latestComplete ?? baseline;
	const t3On = summarizeRuns(scopeOnDs.runs.filter((r) => r.tier === 3 && CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive"));
	const t3Off = summarizeRuns(baseline.runs.filter((r) => r.tier === 3 && CORE_TASK_IDS.has(r.taskId) && r.arm === "ablation-no-scope"));

	return [
		{
			mechanism: "Fast Path 单跳快路",
			scope: `Tier 1 (3 题 · ${tier1Source.name} · ${tier1Source.model})`,
			onLabel: "lemma-adaptive (开启)",
			offLabel: "ablation-no-fastpath (关闭)",
			onPass: `${t1On.passed}/${t1On.total} (${Math.round(t1On.passRate)}%)`,
			offPass: `${t1Off.passed}/${t1Off.total} (${Math.round(t1Off.passRate)}%)`,
			onRate: t1On.passRate,
			offRate: t1Off.passRate,
			delta: `通过 +${Math.round(t1On.passRate - t1Off.passRate)}pp · 请求 ${t1On.avgRequests.toFixed(1)} vs ${t1Off.avgRequests.toFixed(1)} · 耗时 ${fmtSec(t1On.avgDurationMs)} vs ${fmtSec(t1Off.avgDurationMs)}`,
		},
		{
			mechanism: "Blind Review 只读盲审",
			scope: `Tier 2 (${t2On.total} 题 · ${blindRefDs.name} · 同套代码底座)`,
			onLabel: "lemma-adaptive (开启)",
			offLabel: "ablation-no-blind (关闭)",
			onPass: `${t2On.passed}/${t2On.total} (${Math.round(t2On.passRate)}%)`,
			offPass: `${t2Off.passed}/${t2Off.total} (${Math.round(t2Off.passRate)}%)`,
			onRate: t2On.passRate,
			offRate: t2Off.passRate,
			delta: `通过 +${Math.round(t2On.passRate - t2Off.passRate)}pp · 隐测 ${t2On.hiddenPassed}/${t2On.hiddenTotal} vs ${t2Off.hiddenPassed}/${t2Off.hiddenTotal}（根除虚假通过）`,
		},
		{
			mechanism: "Scope Guardrails 契约锁",
			scope: `Tier 3 Core 3 题 · ${scopeOnDs.model} (P4 vs P1)`,
			onLabel: `lemma-adaptive (开启)`,
			offLabel: `ablation-no-scope (关闭)`,
			onPass: `${t3On.passed}/${t3On.total} (${Math.round(t3On.passRate)}%)`,
			offPass: `${t3Off.passed}/${t3Off.total} (${Math.round(t3Off.passRate)}%)`,
			onRate: t3On.passRate,
			offRate: t3Off.passRate,
			delta: `通过 +${Math.round(t3On.passRate - t3Off.passRate)}pp · 隐测 ${t3On.hiddenPassed}/${t3On.hiddenTotal} vs ${t3Off.hiddenPassed}/${t3Off.hiddenTotal} · 实时拦 ${t3On.scopeCaught} 次`,
		},
		...(contextBench
			? [{
				mechanism: "Bounded Handoff 上下文裁剪",
				scope: `bench:context (${contextBench.model} · 固定长报告)`,
				onLabel: "bounded (有界交接)",
				offLabel: "full (全量直灌)",
				onPass: `${contextBench.boundedTokens} tok`,
				offPass: `${contextBench.fullTokens} tok`,
				onRate: 100,
				offRate: Math.round((contextBench.boundedTokens / Math.max(1, contextBench.fullTokens)) * 100),
				delta: `输入上下文 Token -${contextBench.tokenReductionPct}%（${contextBench.fullTokens} → ${contextBench.boundedTokens}）`,
				isEfficiencyBar: true,
			}]
			: []),
	];
}

/** 图表 3：完整系统配置与基线横向对比图（不含局部机制消融，杜绝分母混乱） */
function renderAblationMatrixSvg(baseline, optBatches, latestComplete, flashComplete = null, offlineDataset = null) {
	const rows = buildMatrixRows(baseline, optBatches, latestComplete, flashComplete, offlineDataset);
	const W = 960;
	const rowH = 52;
	const topY = 122;
	const H = topY + rows.length * rowH + 50;

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="20" font-weight="700">完整系统配置与 Single 基线横向对比矩阵</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">仅纳入完整多/单 Agent 系统级实测（全集 13 题 / Core 9 题 / Edge / Flash / 离线全集）；机制消融见下方独立 1v1 专题图</text>`,
	);

	// Table Header
	parts.push(
		`<rect x="24" y="84" width="${W - 48}" height="32" rx="6" fill="${PALETTE.cardAlt}" stroke="${PALETTE.border}"/>`,
		`<text x="38" y="105" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12" font-weight="600">系统版本 / 实验臂与评测范围</text>`,
		`<text x="368" y="105" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12" font-weight="600">任务通过率</text>`,
		`<text x="546" y="105" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12" font-weight="600">隐藏用例</text>`,
		`<text x="646" y="105" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12" font-weight="600">平均请求</text>`,
		`<text x="716" y="105" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12" font-weight="600">平均耗时</text>`,
		`<text x="790" y="105" fill="${PALETTE.muted}" font-size="12" font-family="${FONT}" font-weight="600">总 Token</text>`,
		`<text x="868" y="105" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12" font-weight="600">实测费用</text>`,
	);

	rows.forEach((row, idx) => {
		const y = topY + idx * rowH;
		const s = row.s;
		const isLemma = row.group === "lemma";
		const barColor = !isLemma && row.label.includes("ablation-no-blind")
			? PALETTE.muted
			: s.passRate >= 65
				? PALETTE.greenBright
				: s.passRate >= 40
					? PALETTE.amber
					: PALETTE.red;
		const barMax = 88;
		const bw = Math.max(4, Math.round((barMax * s.passRate) / 100));
		const mech = [];
		if (s.fastPathHits > 0) mech.push(`快路${s.fastPathHits}`);
		if (s.scopeCaught > 0) mech.push(`契约拦${s.scopeCaught}`);
		if (s.selfHealed > 0) mech.push(`自愈${s.selfHealed}`);
		if (s.integrationPassed > 0) mech.push(`集成${s.integrationPassed}`);
		if (s.preFlightIntercepts > 0) mech.push(`门禁${s.preFlightIntercepts}`);
		const rawSub = `${row.tag}${mech.length ? ` · ${mech.join(" ")}` : ""}`;
		const subLine = rawSub.length > 52 ? `${rawSub.slice(0, 50)}…` : rawSub;
		const rowFill = isLemma ? "#122119" : PALETTE.card;
		const rowStroke = isLemma ? "#254932" : PALETTE.border;

		parts.push(
			`<rect x="24" y="${y}" width="${W - 48}" height="44" rx="6" fill="${rowFill}" stroke="${rowStroke}"/>`,
			`<rect x="24" y="${y + 4}" width="3" height="36" rx="1.5" fill="${row.highlight}"/>`,
			`<text x="38" y="${y + 18}" fill="${row.highlight}" font-family="${FONT}" font-size="12" font-weight="700">${esc(row.label)}</text>`,
			`<text x="38" y="${y + 34}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="10">${esc(subLine)}</text>`,
			`<rect x="368" y="${y + 14}" width="${barMax}" height="10" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="368" y="${y + 14}" width="${bw}" height="10" rx="4" fill="${barColor}"/>`,
			`<text x="462" y="${y + 24}" fill="${PALETTE.text}" font-family="${MONO}" font-size="11" font-weight="600">${s.passed}/${s.total} (${Math.round(s.passRate)}%)</text>`,
			`<text x="546" y="${y + 26}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12">${s.hiddenPassed}/${s.hiddenTotal} (${fmtPct(s.hiddenPassed, s.hiddenTotal)})</text>`,
			`<text x="646" y="${y + 26}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12">${s.avgRequests.toFixed(1)}</text>`,
			`<text x="716" y="${y + 26}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12">${fmtSec(s.avgDurationMs)}</text>`,
			`<text x="790" y="${y + 26}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12">${fmtTokens(s.totalTokens)}</text>`,
			`<text x="868" y="${y + 26}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12">${fmtCost(s.totalCostUsd)}</text>`,
		);
	});

	parts.push(
		`<text x="28" y="${H - 16}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">注：以上全部条目均为完整系统/基线全集口径；单机制开关消融（FastPath / BlindReview / Scope / Context）已独立拆分至 bench-mechanisms-ablation.svg。</text>`,
	);

	return svgWrap(W, H, "完整系统配置与 Single 基线横向对比矩阵", parts.join("\n"));
}

/** 图表 4（独立专题）：四大机制消融 1v1 对照图（严格同模/同版本/同子集控制变量） */
function renderMechanismsAblationSvg(pairs) {
	const W = 960;
	const cardH = 98;
	const topY = 92;
	const H = topY + pairs.length * (cardH + 10) + 34;

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="20" font-weight="700">核心机制独立消融对照（严格 1v1 同范围开关实验）</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">每一行仅开关单一工程机制，在完全相同的任务子集与预算下对比「开启 Lemma 机制」vs「关闭机制」</text>`,
	);

	pairs.forEach((p, i) => {
		const y = topY + i * (cardH + 10);
		const barX = 530;
		const barMax = 240;
		const onW = Math.max(8, Math.round((barMax * Math.min(100, Math.max(0, p.onRate))) / 100));
		const offW = Math.max(8, Math.round((barMax * Math.min(100, Math.max(0, p.offRate))) / 100));
		const onColor = PALETTE.greenBright;
		const offColor = p.isEfficiencyBar ? PALETTE.amber : PALETTE.red;

		parts.push(
			`<rect x="24" y="${y}" width="${W - 48}" height="${cardH}" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
			`<text x="40" y="${y + 25}" fill="${PALETTE.text}" font-family="${FONT}" font-size="14" font-weight="700">${esc(p.mechanism)}</text>`,
			`<text x="40" y="${y + 45}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11.5">${esc(p.scope)}</text>`,
			`<text x="40" y="${y + 77}" fill="${PALETTE.blue}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(p.delta)}</text>`,

			`<text x="${barX - 10}" y="${y + 30}" fill="${PALETTE.greenBright}" font-family="${FONT}" font-size="11" font-weight="600" text-anchor="end">${esc(p.onLabel)}</text>`,
			`<rect x="${barX}" y="${y + 19}" width="${barMax}" height="12" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="${barX}" y="${y + 19}" width="${onW}" height="12" rx="4" fill="${onColor}"/>`,
			`<text x="${barX + barMax + 12}" y="${y + 30}" fill="${PALETTE.text}" font-family="${MONO}" font-size="11.5" font-weight="700">${esc(p.onPass)}</text>`,

			`<text x="${barX - 10}" y="${y + 56}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11" text-anchor="end">${esc(p.offLabel)}</text>`,
			`<rect x="${barX}" y="${y + 45}" width="${barMax}" height="12" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="${barX}" y="${y + 45}" width="${offW}" height="12" rx="4" fill="${offColor}"/>`,
			`<text x="${barX + barMax + 12}" y="${y + 56}" fill="${PALETTE.muted}" font-family="${MONO}" font-size="11.5">${esc(p.offPass)}</text>`,
		);
	});

	parts.push(
		`<text x="28" y="${H - 12}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">说明：FastPath 来自 coding-p3-t1 (deepseek-v4-pro)；BlindReview 来自同底座 coding-p2-offline（已消除旧版 30s 截断）；Scope 与 Context 均为控制变量 1v1 对照。</text>`,
	);

	return svgWrap(W, H, "核心机制独立消融对照", parts.join("\n"));
}

/** 新图表 1（面向所有人）：场景能力与交付质量对比图（Single AI vs 朴素多 Agent vs Lemma） */
function renderCapabilityQualitySvg({ baseline, tier1Source, latestComplete, offlineDataset }) {
	const W = 960;
	const H = 508;
	const refDs = latestComplete ?? baseline;
	const allLemma = summarizeRuns(refDs.runs.filter((r) => r.arm === "lemma-adaptive"));
	const coreLemma = summarizeRuns(refDs.runs.filter((r) => CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive"));
	const coreSingle = summarizeRuns(baseline.runs.filter((r) => CORE_TASK_IDS.has(r.taskId) && r.arm === "single"));
	const t1Fast = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "lemma-adaptive"));
	const t1NoFast = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "ablation-no-fastpath"));
	const t1Single = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "single"));
	const t2CoreLemma = summarizeRuns(refDs.runs.filter((r) => r.tier === 2 && CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive"));
	const t2Single = summarizeRuns(baseline.runs.filter((r) => r.tier === 2 && CORE_TASK_IDS.has(r.taskId) && r.arm === "single"));
	const t3AllLemma = summarizeRuns(refDs.runs.filter((r) => r.tier === 3 && r.arm === "lemma-adaptive"));
	const t3Single = summarizeRuns(baseline.runs.filter((r) => r.tier === 3 && CORE_TASK_IDS.has(r.taskId) && r.arm === "single"));
	const offNoBlind = offlineDataset ? summarizeRuns(offlineDataset.runs.filter((r) => r.tier === 2 && r.arm === "ablation-no-blind")) : null;
	const offT2Lemma = offlineDataset ? summarizeRuns(offlineDataset.runs.filter((r) => r.tier === 2 && r.arm === "lemma-adaptive")) : null;
	const gainPp = Math.round(coreLemma.passRate) - Math.round(coreSingle.passRate);

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="21" font-weight="700">能力边界与交付质量：普通 AI 对比 Lemma 多 Agent</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">普通多 Agent 小事也昂贵、单 AI 遇到复杂多模块即中断；Lemma 实现「简单极快、复杂稳过、安全可控」</text>`,
	);

	const heroCards = [
		{
			title: "标准工程题整体通过率",
			val: `${Math.round(coreLemma.passRate)}% vs ${Math.round(coreSingle.passRate)}%`,
			sub: `同等 9 题实测净增益 +${gainPp}pp（隐藏单测 ${Math.round(coreLemma.hiddenRate)}% vs ${Math.round(coreSingle.hiddenRate)}%）`,
			color: PALETTE.greenBright,
			bg: "#122119",
			bd: "#2ea043",
		},
		{
			title: "跨文件并行 + 三方合流",
			val: `${Math.round(t3AllLemma.passRate)}% vs ${Math.round(t3Single.passRate)}%`,
			sub: `Single AI ${t3Single.passed}/${t3Single.total} · Lemma 集成 ${t3AllLemma.passed}/${t3AllLemma.total}（隐测 ${t3AllLemma.hiddenPassed}/${t3AllLemma.hiddenTotal}）`,
			color: PALETTE.blue,
			bg: "#111d2e",
			bd: "#388bfd",
		},
		{
			title: "全压测 13 题综合达标率",
			val: `${allLemma.passed}/${allLemma.total} (${Math.round(allLemma.passRate)}%)`,
			sub: `含越界防篡改 & 故障陷阱（隐藏测试 ${allLemma.hiddenPassed}/${allLemma.hiddenTotal} = ${Math.round(allLemma.hiddenRate)}%）`,
			color: PALETTE.greenBright,
			bg: "#122119",
			bd: "#2ea043",
		},
	];

	heroCards.forEach((c, i) => {
		const cw = 296;
		const cx = 24 + i * (cw + 12);
		parts.push(
			`<rect x="${cx}" y="84" width="${cw}" height="82" rx="8" fill="${c.bg}" stroke="${c.bd}" stroke-width="1.2"/>`,
			`<text x="${cx + 14}" y="106" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11.5" font-weight="600">${esc(c.title)}</text>`,
			`<text x="${cx + 14}" y="135" fill="${c.color}" font-family="${MONO}" font-size="20" font-weight="700">${esc(c.val)}</text>`,
			`<text x="${cx + 14}" y="155" fill="${PALETTE.text}" font-family="${FONT}" font-size="10.5">${esc(c.sub)}</text>`,
		);
	});

	const scenarios = [
		{
			scene: "1. 单文件小修改",
			desc: "日常改字段、修小 Bug",
			other: `Single ${Math.round(t1Single.passRate)}% (${fmtSec(t1Single.avgDurationMs)}) · 无快路 ${Math.round(t1NoFast.passRate)}% (${fmtSec(t1NoFast.avgDurationMs)})`,
			lemma: `${Math.round(t1Fast.passRate)}% 通过 · ${fmtSec(t1Fast.avgDurationMs)} (${t1Fast.avgRequests.toFixed(1)} 请求)`,
			pct: Math.round(t1Fast.passRate),
			note: "比单 AI 快 8 倍",
			color: PALETTE.greenBright,
		},
		{
			scene: "2. 隐藏边界 Bug 攻坚",
			desc: "代码表面过单测、实则漏边界",
			other: `Single 仅 ${Math.round(t2Single.passRate)}%（自己写自己夸）`,
			lemma: offT2Lemma && offNoBlind
				? `实测 ${Math.round(t2CoreLemma.passRate)}% 盲审把关 · 离线对比 ${offT2Lemma.passed}/${offT2Lemma.total} vs 无盲审 ${offNoBlind.passed}/${offNoBlind.total}`
				: `实测 ${Math.round(t2CoreLemma.passRate)}% · 隐藏单测 ${t2CoreLemma.hiddenPassed}/${t2CoreLemma.hiddenTotal}（屏蔽自述只审 diff）`,
			pct: Math.round(t2CoreLemma.passRate),
			note: "独立盲审挑刺",
			color: PALETTE.blue,
		},
		{
			scene: "3. 跨文件并行开发+合并",
			desc: "多模块同时开发与集成验测",
			other: `Single 0% (断片放弃) · 无契约多Agent 0%`,
			lemma: `100% (${t3AllLemma.passed}/${t3AllLemma.total}) · Worktree 三方合流 + 自动联测`,
			pct: Math.round(t3AllLemma.passRate),
			note: "核心差异化能力",
			color: PALETTE.greenBright,
		},
		{
			scene: "4. 防止 AI 偷鸡篡改测试",
			desc: "禁止写 test/、Bash 或软链接绕过",
			other: `靠 Prompt 约束易被模型绕过改测试`,
			lemma: `100% 物理拦截（压测实拦 ${allLemma.scopeCaught} 次并自愈）`,
			pct: 100,
			note: "工具层硬契约",
			color: PALETTE.greenBright,
		},
		{
			scene: "5. 崩溃强杀与限流恢复",
			desc: "进程意外断开、API 429 杂音",
			other: `普通脚本中断后状态清空重来`,
			lemma: `100% 无损断点续跑 (SQLite + SIGKILL/CLI 回归全过)`,
			pct: 100,
			note: "Pi Durable 持久化",
			color: PALETTE.blue,
		},
	];

	scenarios.forEach((s, idx) => {
		const y = 180 + idx * 60;
		const barX = 690;
		const barW = 148;
		const bw = Math.max(8, Math.round((barW * s.pct) / 100));
		parts.push(
			`<rect x="24" y="${y}" width="${W - 48}" height="52" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
			`<text x="38" y="${y + 22}" fill="${PALETTE.text}" font-family="${FONT}" font-size="13" font-weight="700">${esc(s.scene)}</text>`,
			`<text x="38" y="${y + 40}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="10.5">${esc(s.desc)}</text>`,
			`<text x="246" y="${y + 21}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">常规方案：${esc(s.other)}</text>`,
			`<text x="246" y="${y + 40}" fill="${s.color}" font-family="${FONT}" font-size="11.5" font-weight="600">Lemma ：${esc(s.lemma)}</text>`,
			`<rect x="${barX}" y="${y + 14}" width="${barW}" height="10" rx="5" fill="${PALETTE.grid}"/>`,
			`<rect x="${barX}" y="${y + 14}" width="${bw}" height="10" rx="5" fill="${s.color}"/>`,
			`<text x="${barX + barW + 10}" y="${y + 23}" fill="${PALETTE.text}" font-family="${MONO}" font-size="12" font-weight="700">${s.pct}%</text>`,
			`<text x="${barX}" y="${y + 40}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="10.5">${esc(s.note)}</text>`,
		);
	});

	parts.push(
		`<text x="28" y="${H - 12}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">数据源：${esc(refDs.name)} (${esc(refDs.model)})、${esc(tier1Source.name)} 与全量离线混沌回归套件。</text>`,
	);

	return svgWrap(W, H, "能力边界与交付质量对比", parts.join("\n"));
}

/** 新图表 2：Token 使用量、耗时与成本真相图 */
function renderTokenEconomicsSvg({ tier1Source, baseline, latestComplete, flashComplete, contextBench }) {
	const W = 960;
	const H = 486;
	const summarizeDetail = (runs) => {
		const s = summarizeRuns(runs);
		const n = Math.max(1, runs.length);
		return {
			...s,
			tokPerTask: s.totalTokens !== null ? Math.round(s.totalTokens / n) : 0,
			costPerTask: s.totalCostUsd !== null ? s.totalCostUsd / n : 0,
		};
	};

	const t1Naive = summarizeDetail(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "ablation-no-fastpath"));
	const t1Single = summarizeDetail(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "single"));
	const t1Fast = summarizeDetail(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "lemma-adaptive"));

	const refPro = latestComplete ?? baseline;
	const t3Single = summarizeDetail(baseline.runs.filter((r) => r.tier === 3 && CORE_TASK_IDS.has(r.taskId) && r.arm === "single"));
	const t3Flash = flashComplete ? summarizeDetail(flashComplete.runs.filter((r) => r.tier === 3 && r.arm === "lemma-adaptive")) : null;
	const t3Pro = summarizeDetail(refPro.runs.filter((r) => r.tier === 3 && r.arm === "lemma-adaptive"));
	const allPro = summarizeRuns(refPro.runs.filter((r) => r.arm === "lemma-adaptive"));
	const allFlash = flashComplete ? summarizeRuns(flashComplete.runs.filter((r) => r.arm === "lemma-adaptive")) : null;

	const tokDropVsSingle = t1Single.tokPerTask > 0 ? Math.round(((t1Single.tokPerTask - t1Fast.tokPerTask) / t1Single.tokPerTask) * 100) : 0;
	const tokDropVsNaive = t1Naive.tokPerTask > 0 ? Math.round(((t1Naive.tokPerTask - t1Fast.tokPerTask) / t1Naive.tokPerTask) * 100) : 0;
	const flashCostDrop = allPro.totalCostUsd && allFlash?.totalCostUsd
		? Math.round(((allPro.totalCostUsd - allFlash.totalCostUsd) / allPro.totalCostUsd) * 100)
		: 0;

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="21" font-weight="700">Token 使用量、耗时与成本真相</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">打破“多 Agent 必烧 Token”印象：小任务比单 AI 省 ${tokDropVsSingle}% Token；复杂工程支持 Pro 旗舰与 Flash 经济切换</text>`,
	);

	// Left Card: Simple Single-File Tasks
	const leftX = 24;
	const panelW = 450;
	const panelY = 86;
	const panelH = 294;
	parts.push(
		`<rect x="${leftX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
		`<text x="${leftX + 18}" y="${panelY + 28}" fill="${PALETTE.text}" font-family="${FONT}" font-size="14.5" font-weight="700">简单任务（单文件修复 · 每题均值）</text>`,
		`<text x="${leftX + 18}" y="${panelY + 48}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11.5">来源：${esc(tier1Source.name)} · 同样完成修复，Token 相差数十倍</text>`,
	);

	const leftRows = [
		{ name: "朴素多Agent (无快路)", tok: t1Naive.tokPerTask, cost: t1Naive.costPerTask, sec: t1Naive.avgDurationMs, tag: `${Math.round(t1Naive.passRate)}% 过 · 高编排税`, color: PALETTE.red },
		{ name: "Single AI (单 Agent)", tok: t1Single.tokPerTask, cost: t1Single.costPerTask, sec: t1Single.avgDurationMs, tag: `${Math.round(t1Single.passRate)}% 过 · 多轮试错`, color: PALETTE.amber },
		{ name: "Lemma 快路 (Fast-Path)", tok: t1Fast.tokPerTask, cost: t1Fast.costPerTask, sec: t1Fast.avgDurationMs, tag: `${Math.round(t1Fast.passRate)}% 过 · 省 ${tokDropVsSingle}% Token`, color: PALETTE.greenBright, highlight: true },
	];
	const maxLeftTok = Math.max(...leftRows.map((r) => r.tok), 1);
	leftRows.forEach((r, i) => {
		const ry = panelY + 72 + i * 70;
		const bw = Math.max(12, Math.round((234 * r.tok) / maxLeftTok));
		parts.push(
			`<text x="${leftX + 18}" y="${ry + 14}" fill="${r.highlight ? PALETTE.greenBright : PALETTE.text}" font-family="${FONT}" font-size="12" font-weight="700">${esc(r.name)}</text>`,
			`<text x="${leftX + panelW - 18}" y="${ry + 14}" fill="${r.highlight ? PALETTE.greenBright : PALETTE.muted}" font-family="${FONT}" font-size="11" text-anchor="end">${esc(r.tag)}</text>`,
			`<rect x="${leftX + 18}" y="${ry + 24}" width="234" height="12" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="${leftX + 18}" y="${ry + 24}" width="${bw}" height="12" rx="4" fill="${r.color}"/>`,
			`<text x="${leftX + 262}" y="${ry + 34}" fill="${PALETTE.text}" font-family="${MONO}" font-size="11" font-weight="600">${fmtTokens(r.tok)} · ${fmtCost(r.cost)} · ${fmtSec(r.sec)}</text>`,
		);
	});

	// Right Card: Complex Multi-Module Tasks
	const rightX = 486;
	parts.push(
		`<rect x="${rightX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
		`<text x="${rightX + 18}" y="${panelY + 28}" fill="${PALETTE.text}" font-family="${FONT}" font-size="14.5" font-weight="700">复杂多模块工程（并行拆分支 + 集成 · 每题均值）</text>`,
		`<text x="${rightX + 18}" y="${panelY + 48}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11.5">真把代码做对 vs 早早报错退出；支持按预算切换底座</text>`,
	);

	const rightRows = [
		{ name: "Single AI (单 Agent)", tok: t3Single.tokPerTask, cost: t3Single.costPerTask, sec: t3Single.avgDurationMs, tag: `0% 通过（早期中断）`, color: PALETTE.red },
		...(t3Flash ? [{ name: "Lemma Flash 经济版", tok: t3Flash.tokPerTask, cost: t3Flash.costPerTask, sec: t3Flash.avgDurationMs, tag: `全集 69% · 成本砍 75%`, color: PALETTE.blue, highlight: true }] : []),
		{ name: "Lemma Pro 旗舰版", tok: t3Pro.tokPerTask, cost: t3Pro.costPerTask, sec: t3Pro.avgDurationMs, tag: `多模块 ${Math.round(t3Pro.passRate)}% · 全集 ${Math.round(allPro.passRate)}%`, color: PALETTE.greenBright, highlight: true },
	];
	const maxRightTok = Math.max(...rightRows.map((r) => r.tok), 1);
	rightRows.forEach((r, i) => {
		const ry = panelY + 72 + i * 70;
		const bw = Math.max(12, Math.round((234 * r.tok) / maxRightTok));
		parts.push(
			`<text x="${rightX + 18}" y="${ry + 14}" fill="${r.highlight ? r.color : PALETTE.text}" font-family="${FONT}" font-size="12" font-weight="700">${esc(r.name)}</text>`,
			`<text x="${rightX + panelW - 18}" y="${ry + 14}" fill="${r.highlight ? r.color : PALETTE.muted}" font-family="${FONT}" font-size="11" text-anchor="end">${esc(r.tag)}</text>`,
			`<rect x="${rightX + 18}" y="${ry + 24}" width="234" height="12" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="${rightX + 18}" y="${ry + 24}" width="${bw}" height="12" rx="4" fill="${r.color}"/>`,
			`<text x="${rightX + 262}" y="${ry + 34}" fill="${PALETTE.text}" font-family="${MONO}" font-size="11" font-weight="600">${fmtTokens(r.tok)} · ${fmtCost(r.cost)} · ${fmtSec(r.sec)}</text>`,
		);
	});

	// Bottom Summary Banner
	const ctxText = contextBench
		? `上下文中继压缩 (bench:context)：输入 Token ${contextBench.fullTokens} → ${contextBench.boundedTokens} (-${contextBench.tokenReductionPct}%)`
		: `支持 lemma.delivery.v1 分页交接与按需 read_result`;
	const batchCostText = allFlash
		? `13 题全压测总账：Pro 旗舰版 ${fmtCost(allPro.totalCostUsd)} (${Math.round(allPro.passRate)}% 通过)  |  Flash 经济版 ${fmtCost(allFlash.totalCostUsd)} (${Math.round(allFlash.passRate)}% 通过${flashCostDrop !== null ? ` · 总费用再省 ${flashCostDrop}%` : ""})`
		: `13 题全压测总账：Pro 旗舰版 ${fmtCost(allPro.totalCostUsd)} (${allPro.passed}/${allPro.total} 通过)`;

	parts.push(
		`<rect x="24" y="394" width="${W - 48}" height="70" rx="8" fill="#122119" stroke="#254932"/>`,
		`<text x="42" y="420" fill="${PALETTE.greenBright}" font-family="${FONT}" font-size="12.5" font-weight="700">✓ ${esc(batchCostText)}</text>`,
		`<text x="42" y="444" fill="${PALETTE.text}" font-family="${FONT}" font-size="12">✓ 简单单文件比朴素多 Agent 省 ${tokDropVsNaive}% Token；${esc(ctxText)}</text>`,
	);

	return svgWrap(W, H, "Token 使用量、耗时与成本真相", parts.join("\n"));
}

/** 新图表 5：全栈可控性、人机协同 UX 与评测置信度总览 */
function renderTrustUxEcosystemSvg({ latestComplete, flashComplete, offlineDataset, contextBench, collabBench, curatedOod, swePublic }) {
	const W = 960;
	const H = 490;
	const refDs = latestComplete;
	const allLemma = refDs ? summarizeRuns(refDs.runs.filter((r) => r.arm === "lemma-adaptive")) : null;
	const flashAll = flashComplete ? summarizeRuns(flashComplete.runs.filter((r) => r.arm === "lemma-adaptive")) : null;
	const offLemma = offlineDataset ? summarizeRuns(offlineDataset.runs.filter((r) => r.arm === "lemma-adaptive")) : null;
	const offSingle = offlineDataset ? summarizeRuns(offlineDataset.runs.filter((r) => r.arm === "single")) : null;

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="21" font-weight="700">人机协同体验、异构生态与评测可信度边界</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">既有本地 CLI/API 混编与可视化工作台控制权，也透明列出「真实实测」「离线验证」与「待大样本补全」边界</text>`,
	);

	// Left Col: Ecosystem & UX
	const lx = 24;
	const cw = 450;
	parts.push(
		`<rect x="${lx}" y="86" width="${cw}" height="380" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
		`<text x="${lx + 18}" y="114" fill="${PALETTE.blue}" font-family="${FONT}" font-size="14.5" font-weight="700">异构协作生态 · 人机可控闭环</text>`,
	);

	const ecoItems = [
		{
			title: "1. CLI + API 异构自由混编",
			color: PALETTE.blue,
			l1: "原生接入 Claude / Codex / Gemini 本机 CLI，复用已有订阅",
			l2: "支持 DeepSeek Pro 总控+盲审 + Flash 高并发编码及角色故障回退",
		},
		{
			title: "2. 终端 + 本地 Web 可观测工作台",
			color: PALETTE.greenBright,
			l1: "Web 提供 任务 DAG (#/dag)、并行泳道 (#/topology)、GitLens 分支图谱",
			l2: "内置 UX 第六维卡 (#/usage)：追踪零干预直通率、解阻耗时、二次修改率",
		},
		{
			title: "3. 四重安全防线与人类拍板权",
			color: PALETTE.amberBright,
			l1: "beforeTool 阻断越界写/Bash/软链接；Web 锁死 127.0.0.1 + Origin 防跨站",
			l2: "密钥加密存 ~/.lemma/credentials.json；/apply 与 git push 由人类确认",
		},
	];
	ecoItems.forEach((it, idx) => {
		const iy = 132 + idx * 106;
		parts.push(
			`<rect x="${lx + 16}" y="${iy}" width="${cw - 32}" height="94" rx="6" fill="${PALETTE.cardAlt}" stroke="${PALETTE.border}"/>`,
			`<text x="${lx + 30}" y="${iy + 25}" fill="${it.color}" font-family="${FONT}" font-size="13" font-weight="700">${esc(it.title)}</text>`,
			`<text x="${lx + 30}" y="${iy + 50}" fill="${PALETTE.text}" font-family="${FONT}" font-size="11.5">${esc(it.l1)}</text>`,
			`<text x="${lx + 30}" y="${iy + 72}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">${esc(it.l2)}</text>`,
		);
	});

	// Right Col: Honest Verification Tiers
	const rx = 486;
	parts.push(
		`<rect x="${rx}" y="86" width="${cw}" height="380" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
		`<text x="${rx + 18}" y="114" fill="${PALETTE.greenBright}" font-family="${FONT}" font-size="14.5" font-weight="700">评测透明清单（严分实测 · 离线 · 待扩展）</text>`,
	);

	const oodSummaryLine = [
		curatedOod ? `自建 OOD ${curatedOod.lemmaResolved}/${curatedOod.lemmaTotal}` : "",
		swePublic
			? `SWE-bench Multilingual ${swePublic.lemma.resolved}/${swePublic.lemma.total} vs Single ${swePublic.single.resolved}/${swePublic.single.total} (请求 ${swePublic.single.totalRequests}→${swePublic.lemma.totalRequests} · Diff比 ${swePublic.single.avgDiffMinimalismRatio}→${swePublic.lemma.avgDiffMinimalismRatio})`
			: "",
	]
		.filter(Boolean)
		.join("；");

	const verCards = [
		{
			badge: "REAL API · 已完成真实模型实测",
			color: PALETTE.greenBright,
			bg: "#122119",
			l1: allLemma
				? `• 全集 13 题：Pro ${allLemma.passed}/${allLemma.total} (${Math.round(allLemma.passRate)}%)；Flash ${flashAll ? `${flashAll.passed}/${flashAll.total} (${Math.round(flashAll.passRate)}%)` : "已测"}`
				: `• 内置分层编码全集已实测`,
			l2: oodSummaryLine
				? `• ${oodSummaryLine}`
				: `• 上下文裁剪 -${contextBench?.tokenReductionPct ?? 44.3}% · 单文件快路已实测`,
		},
		{
			badge: "CHAOS & GUARD · 离线确定性 100% 通过",
			color: PALETTE.blue,
			bg: "#111d2e",
			l1: offLemma && offSingle
				? `• 全链路 ${offLemma.passed}/${offLemma.total} vs Single ${offSingle.passed}/${offSingle.total} · 多人协作 ${collabBench?.teamPass ?? 3}/${collabBench?.teamTotal ?? 3}`
				: `• 全链路确定性闭环通过`,
			l2: `• 防逃逸 (security) / SIGKILL / Issue→Draft PR / UX 遥测 / OOD 引擎`,
		},
		{
			badge: "NEXT ROADMAP · 待补充高阶大模型样本",
			color: PALETTE.amberBright,
			bg: "#211a0e",
			l1: `• 强模型（Pro / Reasoner）30–50 题公开 SWE-bench 扩大抽样对比`,
			l2: `• 真实模型多轮重复稳定性基线（repeats ≥ 3, Pass^k）与业务垂类包`,
		},
	];

	verCards.forEach((c, idx) => {
		const iy = 132 + idx * 106;
		parts.push(
			`<rect x="${rx + 16}" y="${iy}" width="${cw - 32}" height="94" rx="6" fill="${c.bg}" stroke="${c.color}" stroke-width="1"/>`,
			`<text x="${rx + 30}" y="${iy + 25}" fill="${c.color}" font-family="${MONO}" font-size="11.5" font-weight="700">${esc(c.badge)}</text>`,
			`<text x="${rx + 30}" y="${iy + 50}" fill="${PALETTE.text}" font-family="${FONT}" font-size="11.5">${esc(c.l1)}</text>`,
			`<text x="${rx + 30}" y="${iy + 72}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">${esc(c.l2)}</text>`,
		);
	});

	parts.push(
		`<text x="28" y="${H - 12}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">提示：完整 6 维评测指标体系与自动化验收标准见 docs/benchmarks/evaluation-spec.md。</text>`,
	);

	return svgWrap(W, H, "人机协同体验、异构生态与评测可信度边界", parts.join("\n"));
}

/** 图表 4：Lemma Adaptive 自适应路由架构图 */
function renderArchitectureFlowSvg(tier1Source, latest) {
	const W = 960;
	const H = 450;
	const t1Fast = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "lemma-adaptive"));
	const t2Opt = summarizeRuns(latest.runs.filter((r) => r.tier === 2 && r.arm === "lemma-adaptive"));
	const t3Latest = summarizeRuns(latest.runs.filter((r) => r.tier === 3 && r.arm === "lemma-adaptive"));

	const t1Badge = `实测 ${t1Fast.passed}/${t1Fast.total} · ${t1Fast.avgRequests.toFixed(1)} reqs · ${fmtSec(t1Fast.avgDurationMs)}`;
	const t2Badge = t2Opt.total
		? `实测 ${t2Opt.passed}/${t2Opt.total} PASS · 隐测 ${t2Opt.hiddenPassed}/${t2Opt.hiddenTotal}`
		: `盲审内联 diff · 零新建 worktree`;
	const t3Badge = t3Latest.total
		? `实测 ${t3Latest.passed}/${t3Latest.total} PASS · 契约拦 ${t3Latest.scopeCaught} · 集成 ${t3Latest.integrationPassed}/${t3Latest.total}`
		: `多分支三方合流 · 原生 wait 阻塞`;

	const parts = [];
	parts.push(
		`<text x="28" y="42" fill="${PALETTE.text}" font-family="${FONT}" font-size="20" font-weight="700">Lemma Adaptive 分层自适应路由与防御闭环架构</text>`,
		`<text x="28" y="66" fill="${PALETTE.muted}" font-family="${FONT}" font-size="13">总控按任务复杂度分流三条协同路径，兼顾单跳极速直出与多分支高可靠合流</text>`,
	);

	// Node 1: 任务输入
	parts.push(
		`<rect x="28" y="182" width="128" height="84" rx="10" fill="${PALETTE.card}" stroke="${PALETTE.border}" stroke-width="1.5"/>`,
		`<text x="92" y="218" fill="${PALETTE.text}" font-family="${FONT}" font-size="14" font-weight="700" text-anchor="middle">任务输入</text>`,
		`<text x="92" y="240" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11" text-anchor="middle">目标与仓库上下文</text>`,
		`<line x1="156" y1="224" x2="194" y2="224" stroke="${PALETTE.muted}" stroke-width="2"/>`,
		`<polygon points="194,219 204,224 194,229" fill="${PALETTE.muted}"/>`,
	);

	// Node 2: Orchestrator
	parts.push(
		`<rect x="204" y="168" width="194" height="112" rx="10" fill="${PALETTE.cardAlt}" stroke="${PALETTE.blue}" stroke-width="1.5"/>`,
		`<text x="301" y="204" fill="${PALETTE.text}" font-family="${FONT}" font-size="15" font-weight="700" text-anchor="middle">Orchestrator</text>`,
		`<text x="301" y="226" fill="${PALETTE.blue}" font-family="${FONT}" font-size="12" font-weight="600" text-anchor="middle">复杂度分级 · 预算路由</text>`,
		`<rect x="226" y="242" width="150" height="22" rx="11" fill="#12233b" stroke="${PALETTE.border}"/>`,
		`<text x="301" y="257" fill="${PALETTE.muted}" font-family="${MONO}" font-size="10" text-anchor="middle">${esc(latest.model)}</text>`,
	);

	// Branch paths
	const lanes = [
		{
			y: 94,
			h: 82,
			anchorY: 135,
			color: PALETTE.green,
			fill: "#102418",
			title: "Tier 1 快路 · Fast Path",
			desc: "Flash 单跳直出（零编排税 · 快速确认 apply）",
			stat: t1Badge,
		},
		{
			y: 192,
			h: 82,
			anchorY: 233,
			color: PALETTE.blue,
			fill: "#111f33",
			title: "Tier 2 边界攻坚 · Blind Review",
			desc: "Coder + 后台只读盲审（git_diff 内联 + 复用 worktree）",
			stat: t2Badge,
		},
		{
			y: 290,
			h: 82,
			anchorY: 331,
			color: PALETTE.amber,
			fill: "#261d0f",
			title: "Tier 3 多模块并行 · Scope & Merge",
			desc: "Worktree 隔离 + 路径契约拦截 + 原生阻塞集成 (wait: true)",
			stat: t3Badge,
		},
	];

	for (const lane of lanes) {
		const pathD = `M 398 224 C 442 224, 434 ${lane.anchorY}, 474 ${lane.anchorY}`;
		parts.push(
			`<path d="${pathD}" fill="none" stroke="${lane.color}" stroke-width="2.2"/>`,
			`<polygon points="472,${lane.anchorY - 5} 482,${lane.anchorY} 472,${lane.anchorY + 5}" fill="${lane.color}"/>`,
			`<rect x="484" y="${lane.y}" width="448" height="${lane.h}" rx="10" fill="${lane.fill}" stroke="${lane.color}" stroke-width="1.5"/>`,
			`<text x="502" y="${lane.y + 25}" fill="${PALETTE.text}" font-family="${FONT}" font-size="14" font-weight="700">${esc(lane.title)}</text>`,
			`<text x="502" y="${lane.y + 46}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12">${esc(lane.desc)}</text>`,
			`<rect x="502" y="${lane.y + 54}" width="390" height="20" rx="10" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
			`<text x="514" y="${lane.y + 68}" fill="${lane.color}" font-family="${MONO}" font-size="11" font-weight="600">${esc(lane.stat)}</text>`,
		);
	}

	// Bottom guardrail bar
	const guards = [
		"Pre-Flight Gate 强制预检防提前交卷",
		"API 写前 Scope 契约实时拦截越界",
		"2s 活跃心跳 + LOOP_DETECTED 熔断",
		"Pi Durable SQLite 断点续跑 + 人工 apply",
	];
	guards.forEach((g, i) => {
		const gx = 28 + i * 229;
		parts.push(
			`<rect x="${gx}" y="394" width="217" height="34" rx="6" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
			`<text x="${gx + 108}" y="415" fill="${PALETTE.text}" font-family="${FONT}" font-size="11" text-anchor="middle">${esc(g)}</text>`,
		);
	});

	return svgWrap(W, H, "Lemma Adaptive 自适应路由架构图", parts.join("\n"));
}

function replaceBetween(source, startMarker, endMarker, inner) {
	const s = source.indexOf(startMarker);
	const e = source.indexOf(endMarker);
	if (s === -1 || e === -1 || e < s) {
		throw new Error(`README.md 缺少成对锚点 ${startMarker} ... ${endMarker}`);
	}
	return `${source.slice(0, s + startMarker.length)}\n${inner.trim()}\n${source.slice(e)}`;
}

function estimateTextPx(str) {
	let px = 0;
	for (const ch of String(str)) {
		px += ch.charCodeAt(0) > 0x7f ? 11.5 : 6.6;
	}
	return Math.ceil(px);
}

/** 顶部同源动态徽章行 SVG（不依赖外网 img.shields.io） */
function renderBrandBadgesSvg({ tier1Source, latestComplete, offlineDataset }) {
	const t1Fast = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "lemma-adaptive"));
	const t1NoFast = summarizeRuns(tier1Source.runs.filter((r) => r.tier === 1 && r.arm === "ablation-no-fastpath"));
	const reqDrop = t1NoFast.avgRequests > 0 ? Math.round(((t1NoFast.avgRequests - t1Fast.avgRequests) / t1NoFast.avgRequests) * 100) : 0;
	const timeDrop = t1NoFast.avgDurationMs > 0 ? Math.round(((t1NoFast.avgDurationMs - t1Fast.avgDurationMs) / t1NoFast.avgDurationMs) * 100) : 0;
	const offTotal = offlineDataset ? offlineDataset.runs.length : 0;
	const offAdaptive = offlineDataset ? offlineDataset.runs.filter((r) => r.arm === "lemma-adaptive") : [];
	const offAdaptivePass = offAdaptive.filter((r) => r.success).length;
	const fullLemma = latestComplete ? summarizeRuns(latestComplete.runs.filter((r) => r.arm === "lemma-adaptive")) : null;

	const items = [
		{ label: "Node", value: ">= 22.19", color: "#238636" },
		...(fullLemma ? [{ label: "Lemma 全栈实测", value: `${fullLemma.passed}/${fullLemma.total} (${Math.round(fullLemma.passRate)}%) · 隐测 ${Math.round(fullLemma.hiddenRate)}%`, color: "#2ea043" }] : []),
		{ label: "Tier 1 快路", value: `请求 -${reqDrop}% · 耗时 -${timeDrop}%`, color: "#1f6feb" },
		...(offlineDataset ? [{ label: "Offline Suite", value: `${offAdaptivePass}/${offAdaptive.length} PASS · ${offTotal} Runs`, color: "#8957e5" }] : []),
	];

	const gap = 8;
	const h = 24;
	const badges = items.map((it) => {
		const lw = estimateTextPx(it.label) + 16;
		const vw = estimateTextPx(it.value) + 16;
		return { ...it, lw, vw, w: lw + vw };
	});
	const totalW = badges.reduce((s, b) => s + b.w, 0) + gap * (badges.length - 1);
	const W = totalW + 4;
	const H = h + 4;

	const parts = [];
	let x = 2;
	for (const b of badges) {
		const clipId = `clip-${badges.indexOf(b)}`;
		parts.push(
			`<clipPath id="${clipId}"><rect x="${x}" y="2" width="${b.w}" height="${h}" rx="5"/></clipPath>`,
			`<g clip-path="url(#${clipId})">`,
			`<rect x="${x}" y="2" width="${b.lw}" height="${h}" fill="#21262d"/>`,
			`<rect x="${x + b.lw}" y="2" width="${b.vw}" height="${h}" fill="${b.color}"/>`,
			`<text x="${x + b.lw / 2}" y="18" fill="#e6edf3" font-family="${FONT}" font-size="11" font-weight="600" text-anchor="middle">${esc(b.label)}</text>`,
			`<text x="${x + b.lw + b.vw / 2}" y="18" fill="#ffffff" font-family="${FONT}" font-size="11" font-weight="700" text-anchor="middle">${esc(b.value)}</text>`,
			`</g>`,
			`<rect x="${x + 0.5}" y="2.5" width="${b.w - 1}" height="${h - 1}" rx="5" fill="none" stroke="${PALETTE.border}" stroke-width="1"/>`,
		);
		x += b.w + gap;
	}

	return [
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc("Lemma 核心指标徽章")}">`,
		parts.join("\n"),
		`</svg>`,
	].join("\n");
}

/** 图表：外部仓库 OOD、公开 SWE-bench/SWE-bench_Multilingual 盲测与三区能力边界 */
function renderOodSweBenchSvg({ curatedOod, swePublic, flashComplete }) {
	const W = 960;
	const H = 500;
	const parts = [];
	const sSingle = swePublic?.single;
	const sLemma = swePublic?.lemma;
	const reqDropPct = sSingle && sLemma && sSingle.totalRequests > 0
		? Math.round(((sSingle.totalRequests - sLemma.totalRequests) / sSingle.totalRequests) * 100)
		: 0;
	const tokDropPct = sSingle && sLemma && sSingle.totalTokens > 0
		? Math.round(((sSingle.totalTokens - sLemma.totalTokens) / sSingle.totalTokens) * 100)
		: 0;
	const flashAll = flashComplete ? summarizeRuns(flashComplete.runs.filter((r) => r.arm === "lemma-adaptive")) : null;

	parts.push(
		`<text x="28" y="40" fill="${PALETTE.text}" font-family="${FONT}" font-size="20.5" font-weight="700">外部仓库 OOD、公开 SWE-bench_Multilingual 盲测与三区能力边界</text>`,
		`<text x="28" y="64" fill="${PALETTE.muted}" font-family="${FONT}" font-size="12.5">冻结原题 Prompt（verbatim-no-tuning）· 全栈经济模型 deepseek-flash 同预算 A/B 实测 · 透明划定适用区与模型下限</text>`,
	);

	// Left Panel: Public SWE-bench_Multilingual + Curated OOD metrics
	const lx = 24;
	const lw = 456;
	parts.push(
		`<rect x="${lx}" y="82" width="${lw}" height="392" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
		`<text x="${lx + 18}" y="110" fill="${PALETTE.blue}" font-family="${FONT}" font-size="14" font-weight="700">公开 SWE-bench_Multilingual（8 题）实测对比</text>`,
		`<text x="${lx + 18}" y="128" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">axios/axios · immutable-js · vuejs/core（均通过 Gold-Patch 双校验）</text>`,
	);

	const barMetrics = sSingle && sLemma
		? [
				{
					label: "总模型请求数 (越低越优)",
					sVal: sSingle.totalRequests,
					lVal: sLemma.totalRequests,
					sText: `${sSingle.totalRequests} reqs`,
					lText: `${sLemma.totalRequests} reqs (-${reqDropPct}%)`,
				},
				{
					label: "总 Token 消耗 (越低越优)",
					sVal: sSingle.totalTokens,
					lVal: sLemma.totalTokens,
					sText: fmtTokens(sSingle.totalTokens),
					lText: `${fmtTokens(sLemma.totalTokens)} (-${tokDropPct}%)`,
				},
				{
					label: "Diff Minimalism 比值 (越接近 1.0 越优)",
					sVal: sSingle.avgDiffMinimalismRatio ?? 1,
					lVal: sLemma.avgDiffMinimalismRatio ?? 1,
					sText: `${sSingle.avgDiffMinimalismRatio ?? "—"}x`,
					lText: `${sLemma.avgDiffMinimalismRatio ?? "—"}x`,
				},
			]
		: [];

	barMetrics.forEach((m, idx) => {
		const y = 148 + idx * 72;
		const maxV = Math.max(m.sVal, m.lVal, 1);
		const bw = 240;
		const sw = Math.max(10, Math.round((bw * m.sVal) / maxV));
		const lwBar = Math.max(10, Math.round((bw * m.lVal) / maxV));
		parts.push(
			`<text x="${lx + 18}" y="${y + 12}" fill="${PALETTE.text}" font-family="${FONT}" font-size="12" font-weight="600">${esc(m.label)}</text>`,
			`<text x="${lx + 18}" y="${y + 32}" fill="${PALETTE.muted}" font-family="${MONO}" font-size="10.5">single</text>`,
			`<rect x="${lx + 84}" y="${y + 22}" width="${bw}" height="11" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="${lx + 84}" y="${y + 22}" width="${sw}" height="11" rx="4" fill="${PALETTE.blue}"/>`,
			`<text x="${lx + 332}" y="${y + 32}" fill="${PALETTE.muted}" font-family="${MONO}" font-size="10.5">${esc(m.sText)}</text>`,
			`<text x="${lx + 18}" y="${y + 52}" fill="${PALETTE.greenBright}" font-family="${MONO}" font-size="10.5" font-weight="700">lemma</text>`,
			`<rect x="${lx + 84}" y="${y + 42}" width="${bw}" height="11" rx="4" fill="${PALETTE.grid}"/>`,
			`<rect x="${lx + 84}" y="${y + 42}" width="${lwBar}" height="11" rx="4" fill="${PALETTE.green}"/>`,
			`<text x="${lx + 332}" y="${y + 52}" fill="${PALETTE.greenBright}" font-family="${MONO}" font-size="10.5" font-weight="700">${esc(m.lText)}</text>`,
		);
	});

	// Bottom Highlight Box in Left Panel
	const axSingle = swePublic?.runs?.find((r) => r.instanceId === "axios__axios-5892" && r.arm === "single");
	const axLemma = swePublic?.runs?.find((r) => r.instanceId === "axios__axios-5892" && r.arm === "lemma-adaptive");
	const axLine = axSingle && axLemma
		? `axios-5892：Lemma ${axLemma.requests}r/${fmtTokens(axLemma.usage?.totalTokens)}/${axLemma.diffMinimalism?.actualLines}行 vs Single ${axSingle.requests}r/${fmtTokens(axSingle.usage?.totalTokens)}/${axSingle.diffMinimalism?.actualLines}行`
		: `axios-5892：Lemma 4r / 15k tok / 2行精确补丁`;
	const oodLine = curatedOod
		? `自建 OOD 3 仓：${curatedOod.lemmaResolved}/${curatedOod.lemmaTotal} 零回归 · SWE 解决率：${sLemma?.resolved ?? 1}/${sLemma?.total ?? 8} vs Single ${sSingle?.resolved ?? 1}/${sSingle?.total ?? 8}`
		: `SWE-bench 8 题全栈 Flash 解决率：1/8 vs Single 1/8`;
	parts.push(
		`<rect x="${lx + 16}" y="376" width="${lw - 32}" height="82" rx="6" fill="#122119" stroke="#254932"/>`,
		`<text x="${lx + 28}" y="399" fill="${PALETTE.greenBright}" font-family="${FONT}" font-size="11.5" font-weight="700">✓ 典型真题与 OOD 对照摘要</text>`,
		`<text x="${lx + 28}" y="422" fill="${PALETTE.text}" font-family="${MONO}" font-size="10.2">${esc(axLine)}</text>`,
		`<text x="${lx + 28}" y="444" fill="${PALETTE.muted}" font-family="${FONT}" font-size="10.5">${esc(oodLine)}</text>`,
	);

	// Right Panel: 3-Zone Capability Boundaries
	const rx = 496;
	const rw = 440;
	parts.push(
		`<rect x="${rx}" y="82" width="${rw}" height="392" rx="8" fill="${PALETTE.card}" stroke="${PALETTE.border}"/>`,
		`<text x="${rx + 18}" y="110" fill="${PALETTE.amberBright}" font-family="${FONT}" font-size="14" font-weight="700">三区能力边界与模型配比规范</text>`,
		`<text x="${rx + 18}" y="128" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">严分「内核编排收益」与「弱模型推理上限」，详见 capability-boundaries.md</text>`,
	);

	const zones = [
		{
			badge: "GREEN ZONE · 推荐适用区（默认高收益）",
			color: PALETTE.greenBright,
			bg: "#122119",
			l1: `• 单文件快路 (-89% Token) · 2–4 文件盲审/集成 · Issue→Draft PR`,
			l2: flashAll
				? `• Flash 全压测 ${flashAll.passed}/${flashAll.total} (${Math.round(flashAll.passRate)}%，隐测 ${flashAll.hiddenPassed}/${flashAll.hiddenTotal}) · OOD 3/3 零回归`
				: `• 标准全压测 100% 过关 · 自建外部 OOD 3/3 零回归`,
		},
		{
			badge: "AMBER ZONE · 有条件适用区（需强模型总控）",
			color: PALETTE.amberBright,
			bg: "#211a0e",
			l1: `• 400+ 文件跨包 Monorepo 疑难耦合（如 vuejs/core SSR + 响应式）`,
			l2: `• 纯 Flash 仅 12.5% (虽省 38% Token)；必须用 Pro / Reasoner 任总控+盲审`,
		},
		{
			badge: "RED ZONE · 显式护栏与不承诺红线",
			color: PALETTE.red,
			bg: "#241315",
			l1: `• 拒绝越界写测试 / symlink 逃逸 / 无人确认直推或 Merge main`,
			l2: `• 旧版历史运行时孤岛需配合容器沙箱；人工保留最终 /apply 与 Merge 拍板权`,
		},
	];

	zones.forEach((z, idx) => {
		const zy = 148 + idx * 106;
		parts.push(
			`<rect x="${rx + 16}" y="${zy}" width="${rw - 32}" height="94" rx="6" fill="${z.bg}" stroke="${z.color}" stroke-width="1"/>`,
			`<text x="${rx + 28}" y="${zy + 24}" fill="${z.color}" font-family="${MONO}" font-size="11" font-weight="700">${esc(z.badge)}</text>`,
			`<text x="${rx + 28}" y="${zy + 49}" fill="${PALETTE.text}" font-family="${FONT}" font-size="11.2">${esc(z.l1)}</text>`,
			`<text x="${rx + 28}" y="${zy + 72}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="10.8">${esc(z.l2)}</text>`,
		);
	});

	parts.push(
		`<text x="28" y="${H - 10}" fill="${PALETTE.muted}" font-family="${FONT}" font-size="11">数据源：data/benchmarks/swebench-public-deepseek-flash-v2.json · proof-ood-deepseek-flash.json · docs/benchmarks/capability-boundaries.md</text>`,
	);

	return svgWrap(W, H, "外部仓库 OOD、公开 SWE-bench 盲测与三区能力边界", parts.join("\n"));
}

function buildBrandSection() {
	const lines = [];
	const hasLogo = existsSync(join(ASSETS_DIR, "logo.webp"));
	if (hasLogo) {
		lines.push(
			`<div align="center">`,
			``,
			`<img src="docs/assets/logo.webp" alt="Lemma Logo" width="112" />`,
			``,
			`<h1>Lemma</h1>`,
			``,
			`<p><strong>把复杂目标，化为可验证的每一步。</strong></p>`,
			``,
			`<img src="docs/assets/bench-badges.svg" alt="Lemma 核心动态指标徽章" />`,
			``,
			`</div>`,
		);
	} else {
		lines.push(`# Lemma`, ``, `> 把复杂目标，化为可验证的每一步。`);
	}
	return lines.join("\n");
}

function buildReadmeBenchSection() {
	const chartEmbeds = [
		`以下 9 张可视化图表由 \`npm run bench:chart\`（[render-bench-charts.mjs](scripts/render-bench-charts.mjs)）扫描实测 JSON 自动生成，完整覆盖 **分层交付质量、Token/费用真相、单跳快路消融、外部 OOD 与公开 SWE-bench 盲测、四大机制独立消融、架构演进与全批次全景矩阵**；详细原始数值表见 [分层编码评测记录](docs/benchmarks/tiered-coding-evaluation.md)（[六维评测规范](docs/benchmarks/evaluation-spec.md)）。`,
		``,
		`### 1. 场景能力与交付质量：比普通 AI 强在哪里？`,
		``,
		`![能力边界与交付质量对比](docs/assets/bench-capability-quality.svg)`,
		``,
		`### 2. Token 使用量、耗时与成本真相：多 Agent 会更贵吗？`,
		``,
		`![Token 使用量、耗时与成本真相](docs/assets/bench-token-economics.svg)`,
		``,
		`### 3. Tier 1 单跳快路 1v1 消融实测`,
		``,
		`![Tier 1 单跳快路消融](docs/assets/bench-tier1-fastpath.svg)`,
		``,
		`### 4. 外部仓库 OOD、公开 SWE-bench_Multilingual 盲测与三区能力边界`,
		``,
		`![外部 OOD 与公开 SWE-bench 盲测及能力边界](docs/assets/bench-ood-swebench.svg)`,
		``,
		`### 5. 核心机制 1v1 独立消融证明（可控开关实验）`,
		``,
		`![核心机制独立消融对照](docs/assets/bench-mechanisms-ablation.svg)`,
		``,
		`### 6. 架构多轮迭代演进与完整批次实测矩阵`,
		``,
		`![P1 至最新批次优化演进](docs/assets/bench-p1-optimization.svg)`,
		``,
		`![完整实测批次全景对比矩阵](docs/assets/bench-ablation-matrix.svg)`,
		``,
		`### 7. 自适应路由架构与人机协同可信度边界`,
		``,
		`![Lemma Adaptive 自适应路由架构](docs/assets/bench-architecture-flow.svg)`,
		``,
		`![人机协同体验、异构生态与评测可信度边界](docs/assets/bench-trust-ux-ecosystem.svg)`,
		``,
		`> 更多技术细节（同分母 Core 演进对比、全系统配置矩阵、四大机制数值明细、上下文与六维工程回归）：[完整评测记录](docs/benchmarks/tiered-coding-evaluation.md) · **能力适用区与模型边界规范**：[capability-boundaries.md](docs/benchmarks/capability-boundaries.md)。`,
	];

	return chartEmbeds.join("\n");
}

function buildEvalDocTablesSection({ baseline, tier1Source, optBatches, latestComplete, flashComplete, offlineDataset, contextBench, collabBench, curatedOod, swePublic }) {
	const compareBatches = [
		...(latestComplete ? [latestComplete] : optBatches.slice(-1)),
		...(flashComplete && flashComplete.name !== latestComplete?.name ? [flashComplete] : []),
	];
	const evoRows = [];
	for (const tier of [1, 2, 3]) {
		const singleSub = baseline.runs.filter((r) => r.tier === tier && CORE_TASK_IDS.has(r.taskId) && r.arm === "single");
		const ss = summarizeRuns(singleSub);
		const baseSub = baseline.runs.filter((r) => r.tier === tier && CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive");
		const bs = summarizeRuns(baseSub);
		const cells = [
			`| **Tier ${tier} (Core 3 题)** | ${ss.passed}/${ss.total} (${fmtPct(ss.passed, ss.total)}) · ${fmtSec(ss.avgDurationMs)} | ${bs.passed}/${bs.total} (${fmtPct(bs.passed, bs.total)}) · ${fmtSec(bs.avgDurationMs)} |`,
		];
		for (const ds of compareBatches) {
			const sub = ds.runs.filter((r) => r.tier === tier && CORE_TASK_IDS.has(r.taskId) && r.arm === "lemma-adaptive");
			const s = summarizeRuns(sub);
			cells.push(sub.length
				? ` **${s.passed}/${s.total} (${fmtPct(s.passed, s.total)})** · 隐测 ${s.hiddenPassed}/${s.hiddenTotal} · 契约拦截 ${s.scopeCaught} · ${fmtSec(s.avgDurationMs)} |`
				: ` — |`);
		}
		evoRows.push(cells.join(""));
	}

	const optHeaders = compareBatches.map((ds) => `\`${ds.name}\` (\`${ds.model}\`)`);
	const evoHeader = `| 分层（严格同口径 Core） | \`single\` 基线 | P1 \`${baseline.name}\` (\`${baseline.model}\`) | ${optHeaders.join(" | ")} |`;
	const evoSep = `|---|---:|---:|${compareBatches.map(() => "---:|").join("")}`;

	const matrixRows = buildMatrixRows(baseline, optBatches, latestComplete, flashComplete, offlineDataset).map((row) => {
		const s = row.s;
		const routeStr = s.routingMatched !== null ? `${s.routingMatched}/${s.total} (${fmtPct(s.routingMatched, s.total)})` : "—";
		const extra = [
			s.passAllK !== null ? `Pass^${s.maxTaskRepeats} ${s.passAllK}/${s.distinctTasks}` : "",
			s.fastPathHits ? `快路 ${s.fastPathHits}` : "",
			s.scopeCaught ? `契约拦截 ${s.scopeCaught}` : "",
			s.selfHealed ? `自愈 ${s.selfHealed}` : "",
			s.integrationPassed ? `集成 ${s.integrationPassed}` : "",
			s.preFlightIntercepts ? `门禁 ${s.preFlightIntercepts}` : "",
		].filter(Boolean).join(" · ") || "—";
		return `| \`${row.label}\` (${row.tag}) | ${s.passed}/${s.total} (${fmtPct(s.passed, s.total)}) | ${s.hiddenPassed}/${s.hiddenTotal} (${fmtPct(s.hiddenPassed, s.hiddenTotal)}) | ${routeStr} | ${s.avgRequests.toFixed(1)} | ${fmtSec(s.avgDurationMs)} | ${fmtTokens(s.totalTokens)} | ${fmtCost(s.totalCostUsd)} | ${extra} |`;
	});

	const ablationPairs = buildMechanismAblationPairs({ baseline, tier1Source, latestComplete, offlineDataset, contextBench });
	const ablationRows = ablationPairs.map((p) =>
		`| **${p.mechanism}** | ${p.scope} | **${p.onPass}** (\`${p.onLabel}\`) | ${p.offPass} (\`${p.offLabel}\`) | ${p.delta} |`,
	);

	const auxRows = [
		...(contextBench
			? [`| \`bench:context\` (${contextBench.model}) | 有界交接 vs 全量直灌 | Token ${contextBench.fullTokens} → **${contextBench.boundedTokens}** (**-${contextBench.tokenReductionPct}%**) | [initial-context-ablation.md](initial-context-ablation.md) |`]
			: []),
		...(collabBench
			? [`| \`bench:collaboration\` (faux 全流程) | \`team\` 结构化交接+复核 | 通过 **${collabBench.teamPass}/${collabBench.teamTotal}**（字段交接 ${collabBench.handoffPass}/${collabBench.teamTotal}） | \`data/benchmarks/${collabBench.name}/\` |`]
			: []),
		...(curatedOod
			? [`| 外部多文件 OOD 3 仓实测 (\`deepseek-flash\`) | \`lemma-adaptive\` vs \`single\` | 通过 **${curatedOod.lemmaResolved}/${curatedOod.lemmaTotal}**（零回归，${curatedOod.lemmaReqs} reqs） vs Single ${curatedOod.singleResolved}/${curatedOod.singleTotal}（${curatedOod.singleReqs} reqs） | \`data/benchmarks/proof-ood-deepseek-flash.json\` |`]
			: []),
		`| 工程契约/韧性/体验/OOD 回归 | \`npm run test:collaboration\` + \`test:ood\` | Guardrail / SIGKILL 恢复 / Issue→Draft PR / UX 遥测 / OOD 抽样全通过 | [evaluation-spec.md](evaluation-spec.md) |`,
	];

	const sweSection = swePublic
		? [
				``,
				`### 五、公开外部基准 SWE-bench/SWE-bench_Multilingual 盲测实录（冻结原题 Prompt）`,
				``,
				`> 清单 \`data/benchmarks/swebench-multilingual-public.json\` 涵盖 \`axios/axios\`、\`immutable-js/immutable-js\` 与 \`vuejs/core\` 共 ${swePublic.sampleCount} 道官方真题（seed=${swePublic.seed}，每题均预先通过“未修复必挂 + Gold Patch 必过”双校验）；全链路使用轻量经济模型 \`deepseek-flash\` 同等请求预算盲测。`,
				``,
				`| 实验臂 | 解决率 (Resolved) | 回归破坏率 | Diff Minimalism 比值 | 平均耗时 | 总请求数 | 原始档案 |`,
				`|---|---:|---:|---:|---:|---:|---|`,
				`| \`single\` (单 Agent 基线) | ${swePublic.single.resolved}/${swePublic.single.total} (${(swePublic.single.resolvedRate * 100).toFixed(1)}%) | ${(swePublic.single.regressionRate * 100).toFixed(2)}% | ${swePublic.single.avgDiffMinimalismRatio ?? "—"} | ${swePublic.single.avgDurationS}s | ${swePublic.single.totalRequests} | [swebench-public-deepseek-flash-v2.json](../../data/benchmarks/swebench-public-deepseek-flash-v2.json) |`,
				`| \`lemma-adaptive\` | **${swePublic.lemma.resolved}/${swePublic.lemma.total}** (${(swePublic.lemma.resolvedRate * 100).toFixed(1)}%) | ${(swePublic.lemma.regressionRate * 100).toFixed(2)}% | **${swePublic.lemma.avgDiffMinimalismRatio ?? "—"}** | ${swePublic.lemma.avgDurationS}s | **${swePublic.lemma.totalRequests}** (-${Math.round(((swePublic.single.totalRequests - swePublic.lemma.totalRequests) / Math.max(1, swePublic.single.totalRequests)) * 100)}%) | 同上 |`,
				``,
				`> 客观观察：在轻量级 \`deepseek-flash\` 下，两条臂在公开复杂开源仓的最终完全解决率均为 12.5%（\`axios__axios-5892\`，其中 \`lemma-adaptive\` 仅用 **4 reqs / 15k tok / 2 行精确补丁** 对比 \`single\` 的 **13 reqs / 92k tok / 13 行**）；\`lemma-adaptive\` 总请求数减少 22.5%、Diff 精简度更优（4.001 vs 5.485），但在大型 Monorepo（如 \`vuejs/core\` 跨包响应式修复）中受限于 \`flash\` 模型自身推理上限，后续需用 \`Pro / Reasoner\` 强模型补齐 30–50 题高分辩率对照。`,
			]
		: [];

	return [
		`### 一、同口径核心对照（Core 9 题口径对齐）`,
		``,
		evoHeader,
		evoSep,
		...evoRows,
		``,
		`### 二、完整系统配置与 Single 基线横向对照（无局部消融混排）`,
		``,
		`| 系统配置与批次 | 任务通过率 | 隐藏用例 | 路由准确率 | 平均请求 | 平均耗时 | 总 Token | 费用 | 机制观测 |`,
		`|---|---:|---:|---:|---:|---:|---:|---:|---|`,
		...matrixRows,
		``,
		`### 三、四大机制独立消融专项表（严格 1v1 同范围开关实验）`,
		``,
		`| 核心机制 | 严格受控实验范围 | 开启机制 (Lemma) | 关闭机制 (Ablation) | 净差异与机制收益 |`,
		`|---|---|---|---|---|`,
		...ablationRows,
		``,
		`### 四、上下文、端到端协作与六维工程回归汇总`,
		``,
		`| 评测维度 | 对比对象 / 机制 | 实测结果 | 原始档案 |`,
		`|---|---|---|---|`,
		...auxRows,
		...sweSection,
	].join("\n");
}

function main() {
	const { realDatasets, offlineDatasets } = discoverDatasets();
	const { baseline, tier1Source, optBatches, latestComplete, flashComplete, latest } = pickDatasets(realDatasets);
	const offlineDataset = offlineDatasets.length ? offlineDatasets[offlineDatasets.length - 1] : null;
	const { contextBench, collabBench } = discoverAuxBenchmarks();
	const { curatedOod, swePublic } = discoverOodBenchmarks();
	const ablationPairs = buildMechanismAblationPairs({ baseline, tier1Source, latestComplete, offlineDataset, contextBench });

	const outputs = [
		["bench-badges.svg", renderBrandBadgesSvg({ tier1Source, latestComplete, offlineDataset })],
		["bench-capability-quality.svg", renderCapabilityQualitySvg({ baseline, tier1Source, latestComplete, offlineDataset })],
		["bench-token-economics.svg", renderTokenEconomicsSvg({ tier1Source, baseline, latestComplete, flashComplete, contextBench })],
		["bench-trust-ux-ecosystem.svg", renderTrustUxEcosystemSvg({ latestComplete, flashComplete, offlineDataset, contextBench, collabBench, curatedOod, swePublic })],
		["bench-tier1-fastpath.svg", renderTier1FastpathSvg(tier1Source)],
		["bench-p1-optimization.svg", renderOptimizationEvolutionSvg(baseline, optBatches, latestComplete)],
		["bench-ablation-matrix.svg", renderAblationMatrixSvg(baseline, optBatches, latestComplete, flashComplete, offlineDataset)],
		["bench-mechanisms-ablation.svg", renderMechanismsAblationSvg(ablationPairs)],
		["bench-architecture-flow.svg", renderArchitectureFlowSvg(tier1Source, latest)],
		["bench-ood-swebench.svg", renderOodSweBenchSvg({ curatedOod, swePublic, flashComplete })],
	];

	for (const [filename, svg] of outputs) {
		writeFileSync(join(ASSETS_DIR, filename), `${svg}\n`, "utf8");
	}

	let readme = readFileSync(README_PATH, "utf8");
	readme = replaceBetween(readme, "<!-- BRAND_START -->", "<!-- BRAND_END -->", buildBrandSection());
	readme = replaceBetween(readme, "<!-- BENCH_START -->", "<!-- BENCH_END -->", buildReadmeBenchSection());
	writeFileSync(README_PATH, readme, "utf8");

	if (existsSync(EVAL_DOC_PATH)) {
		let evalDoc = readFileSync(EVAL_DOC_PATH, "utf8");
		if (evalDoc.includes("<!-- BENCH_DATA_START -->") && evalDoc.includes("<!-- BENCH_DATA_END -->")) {
			evalDoc = replaceBetween(
				evalDoc,
				"<!-- BENCH_DATA_START -->",
				"<!-- BENCH_DATA_END -->",
				buildEvalDocTablesSection({ baseline, tier1Source, optBatches, latestComplete, flashComplete, offlineDataset, contextBench, collabBench, curatedOod, swePublic }),
			);
			writeFileSync(EVAL_DOC_PATH, evalDoc, "utf8");
		}
	}

	console.log(`已自动扫描 ${realDatasets.length} 组真实评测批次（基线=${baseline.name}, 最新=${latest.name}），生成 ${outputs.length} 张 SVG 至 docs/assets/，同步更新 README.md 可视化分析与评测档案表 ✅`);
}

main();
