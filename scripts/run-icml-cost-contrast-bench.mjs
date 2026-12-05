#!/usr/bin/env node
// ICML Step 6 (Track 2): High-Cost-Contrast Multi-Arm SWE-bench Benchmark Harness
// Designed for 5x-20x cost-contrast evaluation (e.g., cheap single-arm vs strong adaptive/reasoner arm)
// with checkpoint --resume, --max-usd budget cap, and 0-API-call --dry-run planning mode.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createOrchestratorModel } from "../src/models.ts";
import {
	buildOodReport,
	loadOodManifest,
	mapOodTier,
	runOodBenchmark,
	writeOodReport,
} from "../src/ood-benchmark.ts";

const DEFAULT_PRIOR_REPORTS = [
	"data/benchmarks/icml-step4-swebench-deepseek-flash-clean.json",
	"data/benchmarks/icml-step5-swebench-python-flash.json",
];

const MODEL_PRICING_PER_1M = {
	"deepseek-chat": { input: 0.28, cacheRead: 0.028, output: 0.42 },
	"deepseek-reasoner": { input: 0.55, cacheRead: 0.14, output: 2.19 },
	"claude-haiku-4-5": { input: 1.0, cacheRead: 0.1, output: 5.0 },
	"claude-sonnet-4-6": { input: 3.0, cacheRead: 0.3, output: 15.0 },
	"gpt-4o-mini": { input: 0.15, cacheRead: 0.075, output: 0.6 },
	"gpt-4.1": { input: 2.0, cacheRead: 0.5, output: 8.0 },
};

function parseArgs(argv) {
	let manifest = "data/benchmarks/icml-swebench-50.json";
	let out = "data/benchmarks/icml-step6-cost-contrast.json";
	let cheapModel = "deepseek-chat";
	let strongModel = "deepseek-reasoner";
	let provider = "auto";
	let baseUrl;
	let limit = 0;
	let maxUsd = 5.0;
	let resume = false;
	let dryRun = false;
	const seedFrom = [];

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--manifest" && argv[i + 1]) manifest = argv[++i];
		else if (a === "--out" && argv[i + 1]) out = argv[++i];
		else if (a === "--cheap-model" && argv[i + 1]) cheapModel = argv[++i];
		else if (a === "--strong-model" && argv[i + 1]) strongModel = argv[++i];
		else if (a === "--provider" && argv[i + 1]) provider = argv[++i];
		else if (a === "--base-url" && argv[i + 1]) baseUrl = argv[++i];
		else if (a === "--limit" && argv[i + 1]) limit = Math.max(0, Number.parseInt(argv[++i], 10) || 0);
		else if (a === "--max-usd" && argv[i + 1]) maxUsd = Math.max(0, Number.parseFloat(argv[++i]) || 0);
		else if (a === "--seed-from" && argv[i + 1]) seedFrom.push(argv[++i]);
		else if (a === "--resume") resume = true;
		else if (a === "--dry-run") dryRun = true;
	}
	return { manifest, out, cheapModel, strongModel, provider, baseUrl, limit, maxUsd, resume, dryRun, seedFrom };
}

function resolveProviderSpec(modelId, providerFlag, baseUrlOverride) {
	const chosen = providerFlag === "auto"
		? (/deepseek/i.test(modelId)
			? "deepseek"
			: /claude/i.test(modelId)
				? "anthropic"
				: /gpt|o1|o3|o4/i.test(modelId)
					? "openai"
					: "openai-compatible")
		: providerFlag;

	if (chosen === "deepseek") {
		return {
			provider: "deepseek",
			type: "openai-compatible",
			baseUrl: baseUrlOverride ?? "https://api.deepseek.com",
			apiKeyEnv: ["DEEPSEEK_API_KEY"],
		};
	}
	if (chosen === "anthropic") {
		return {
			provider: "anthropic",
			type: "anthropic-compatible",
			baseUrl: baseUrlOverride ?? "https://api.anthropic.com",
			apiKeyEnv: ["ANTHROPIC_API_KEY"],
		};
	}
	return {
		provider: chosen,
		type: "openai-compatible",
		baseUrl: baseUrlOverride ?? "https://api.openai.com/v1",
		apiKeyEnv: ["OPENAI_API_KEY"],
	};
}

function estimateUsageCostUsd(usage, modelId) {
	if (!usage) return 0;
	const p = MODEL_PRICING_PER_1M[modelId] ?? { input: 0.5, cacheRead: 0.05, output: 2.0 };
	return (
		((usage.input ?? 0) * p.input +
			(usage.cacheRead ?? 0) * p.cacheRead +
			(usage.output ?? 0) * p.output) /
		1_000_000
	);
}

function loadRuns(filePath) {
	if (!filePath || !existsSync(filePath)) return [];
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8"));
		return Array.isArray(raw?.runs) ? raw.runs : [];
	} catch {
		return [];
	}
}

function checkEnvPresence(envs) {
	return envs.map((name) => ({ name, present: Boolean(process.env[name]?.trim()) }));
}

const args = parseArgs(process.argv.slice(2));
const manifestPath = resolve(args.manifest);
if (!existsSync(manifestPath)) {
	console.error(`Manifest not found: ${manifestPath}`);
	process.exit(1);
}

const allInstances = loadOodManifest(manifestPath);
const selectedInstances = args.limit > 0 ? allInstances.slice(0, args.limit) : allInstances;

// Inspect prior reports to see already-completed Flash pairs vs remaining cohort
const flashCompletedPairs = new Set();
const flashRunMap = new Map();
for (const rel of DEFAULT_PRIOR_REPORTS) {
	for (const r of loadRuns(resolve(rel))) {
		if (r?.usage) flashRunMap.set(`${r.instanceId}::${r.arm}`, r);
	}
}
for (const inst of allInstances) {
	if (flashRunMap.has(`${inst.instance_id}::single`) && flashRunMap.has(`${inst.instance_id}::lemma-adaptive`)) {
		flashCompletedPairs.add(inst.instance_id);
	}
}

// Load target checkpoint state (when --resume or inspecting existing --out)
const outJsonPath = resolve(args.out);
const outJsonlPath = outJsonPath.replace(/\.json$/i, ".jsonl");
const completedCheap = new Map();
const completedStrong = new Map();

const resumeSources = [
	...(args.resume ? [outJsonPath] : []),
	...args.seedFrom.map((p) => resolve(p)),
];
for (const src of resumeSources) {
	for (const r of loadRuns(src)) {
		if (!r || !r.usage) continue;
		if (r.arm === "single") completedCheap.set(r.instanceId, r);
		if (r.arm === "lemma-adaptive") completedStrong.set(r.instanceId, r);
	}
}
if (args.resume && existsSync(outJsonlPath)) {
	const lines = readFileSync(outJsonlPath, "utf8").split(/\r?\n/).filter(Boolean);
	for (const line of lines) {
		try {
			const r = JSON.parse(line);
			if (!r || !r.usage) continue;
			if (r.arm === "single") completedCheap.set(r.instanceId, r);
			if (r.arm === "lemma-adaptive") completedStrong.set(r.instanceId, r);
		} catch {}
	}
}

const remainingInstances = selectedInstances.filter(
	(inst) => !completedCheap.has(inst.instance_id) || !completedStrong.has(inst.instance_id),
);
const remainingWithoutAnyFlashPair = allInstances.filter((inst) => !flashCompletedPairs.has(inst.instance_id));

const byRepo = new Map();
const byLang = { js_ts: 0, python: 0, other: 0 };
for (const inst of selectedInstances) {
	const repo = inst.repo ?? inst.repo_path ?? "unknown";
	byRepo.set(repo, (byRepo.get(repo) ?? 0) + 1);
	const lang = inst.language ?? (inst.dataset?.includes("Lite") ? "python" : "js_ts");
	if (lang === "python") byLang.python += 1;
	else if (lang === "js_ts") byLang.js_ts += 1;
	else byLang.other += 1;
}

// Conservative cost envelope estimation per instance (cheap single + strong adaptive)
const cheapSpec = resolveProviderSpec(args.cheapModel, args.provider, args.baseUrl);
const strongSpec = resolveProviderSpec(args.strongModel, args.provider, args.baseUrl);
const estCheapPerTask = 0.018;
const estStrongPerTask = /sonnet|gpt-4\.1/i.test(args.strongModel) ? 0.35 : 0.095;
const needCheapCount = remainingInstances.filter((i) => !completedCheap.has(i.instance_id)).length;
const needStrongCount = remainingInstances.filter((i) => !completedStrong.has(i.instance_id)).length;
const estTotalUsd = needCheapCount * estCheapPerTask + needStrongCount * estStrongPerTask;

if (args.dryRun) {
	console.log("=== ICML Cost-Contrast SWE-bench Benchmark Plan (--dry-run, $0.00 API) ===");
	console.log(`Manifest        : ${manifestPath} (${allInstances.length} total, ${selectedInstances.length} selected)`);
	console.log(`Languages       : JS/TS=${byLang.js_ts}, Python=${byLang.python}, Other=${byLang.other} across ${byRepo.size} repos`);
	console.log(`Prior Flash Pool: ${flashCompletedPairs.size} complete pairs (${allInstances.length - flashCompletedPairs.size} manifest items unrun in Flash archive)`);
	console.log(`Arms            : single (${args.cheapModel}) vs lemma-adaptive (${args.strongModel})`);
	console.log(`Resume State    : cheap=${completedCheap.size}/${selectedInstances.length}, strong=${completedStrong.size}/${selectedInstances.length}, remaining=${remainingInstances.length}`);
	console.log(`Budget Ceiling  : --max-usd $${args.maxUsd.toFixed(2)} | Est. remaining spend ~$${estTotalUsd.toFixed(2)} ($${estCheapPerTask.toFixed(3)} cheap + $${estStrongPerTask.toFixed(3)} strong per task)`);
	const envStatus = [
		...checkEnvPresence(cheapSpec.apiKeyEnv),
		...checkEnvPresence(strongSpec.apiKeyEnv),
	];
	const uniqEnv = [...new Map(envStatus.map((e) => [e.name, e])).values()];
	console.log(`API Key Env     : ${uniqEnv.map((e) => `${e.name}=${e.present ? "SET" : "MISSING"}`).join(", ")}`);
	console.log(`Checkpoint Out  : ${outJsonPath} (+ ${outJsonlPath})`);
	console.log("\nRepositories in selected cohort:");
	for (const [repo, cnt] of [...byRepo.entries()].sort((a, b) => b[1] - a[1])) {
		console.log(`  - ${repo}: ${cnt} instances`);
	}
	console.log(`\nFirst ${Math.min(12, remainingWithoutAnyFlashPair.length)} unrun manifest instances (for reference):`);
	for (const inst of remainingWithoutAnyFlashPair.slice(0, 12)) {
		console.log(`  - [T${mapOodTier(inst)}] ${inst.instance_id} (${inst.repo}, ${inst.language ?? "unknown"})`);
	}
	process.exit(0);
}

// ---------------------------------------------------------------------------
// Live Execution Mode (gated by API key presence and --max-usd budget cap)
// ---------------------------------------------------------------------------
const requiredEnv = [...new Set([...cheapSpec.apiKeyEnv, ...strongSpec.apiKeyEnv])];
const missingEnv = requiredEnv.filter((k) => !process.env[k]?.trim());
if (missingEnv.length > 0) {
	console.error(`Missing required API key env var(s): ${missingEnv.join(", ")}. Re-run with --dry-run to inspect the plan.`);
	process.exit(1);
}

const baseCfg = loadConfig(process.env.PI_AGENT_CONFIG ?? "pi-agent.config.json");
mkdirSync(dirname(outJsonPath), { recursive: true });

let spentUsd = [...completedCheap.values()].reduce((s, r) => s + estimateUsageCostUsd(r.usage, args.cheapModel), 0)
	+ [...completedStrong.values()].reduce((s, r) => s + estimateUsageCostUsd(r.usage, args.strongModel), 0);

const allRuns = () => [...completedCheap.values(), ...completedStrong.values()];
const persistCheckpoint = (runRecord) => {
	if (runRecord) writeFileSync(outJsonlPath, `${JSON.stringify(runRecord)}\n`, { encoding: "utf8", flag: "a" });
	const report = buildOodReport(allRuns(), {
		arms: ["single", "lemma-adaptive"],
		seed: 202606,
		sampleCount: selectedInstances.length,
	});
	writeOodReport(outJsonPath, report);
};

async function runSingleArmCohort(arm, modelId, spec, doneMap) {
	const pending = selectedInstances.filter((inst) => !doneMap.has(inst.instance_id));
	if (!pending.length) return;
	const cfg = {
		...baseCfg,
		orchestrator: {
			...baseCfg.orchestrator,
			type: spec.type,
			baseUrl: spec.baseUrl,
			modelId,
			apiKeyEnv: spec.apiKeyEnv,
		},
	};
	for (const inst of pending) {
		if (spentUsd >= args.maxUsd) {
			console.warn(`[BUDGET CAP] Spent ~$${spentUsd.toFixed(4)} >= --max-usd $${args.maxUsd.toFixed(2)}. Stopping cleanly.`);
			break;
		}
		try {
			const res = await runOodBenchmark({
				base: cfg,
				instances: [inst],
				arms: [arm],
				simulated: false,
				seed: 202606,
				initialRuns: [],
				runtime: () => createOrchestratorModel(cfg.orchestrator),
				onProgress: (r) => {
					doneMap.set(r.instanceId, r);
					spentUsd += estimateUsageCostUsd(r.usage, modelId);
					persistCheckpoint(r);
					console.log(`[${arm}:${modelId}] ${r.instanceId} => ${r.status} (est cum $${spentUsd.toFixed(4)} / $${args.maxUsd.toFixed(2)})`);
				},
			});
			if (!doneMap.has(inst.instance_id) && res.runs?.[0]) {
				const r = res.runs[0];
				doneMap.set(r.instanceId, r);
				persistCheckpoint(r);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`[ERROR] ${arm}:${modelId} on ${inst.instance_id}: ${msg}`);
			if (/402|insufficient|balance|quota/i.test(msg)) {
				console.error("[BILLING STOP] Halting cleanly with checkpoint preserved; resume later with --resume.");
				break;
			}
		}
	}
}

await runSingleArmCohort("single", args.cheapModel, cheapSpec, completedCheap);
if (spentUsd < args.maxUsd) {
	await runSingleArmCohort("lemma-adaptive", args.strongModel, strongSpec, completedStrong);
}
persistCheckpoint(null);
console.log(`Completed cost-contrast run. Total estimated spend: $${spentUsd.toFixed(4)}. Report: ${outJsonPath}`);
