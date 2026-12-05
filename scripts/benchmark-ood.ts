// OOD 外部仓库基准抽样与评测 CLI：
//   npm run bench:ood -- --manifest path/to/swebench.jsonl --count 30 --seed 42 [--sample-only] [--real] [--seed-from prev.json] [--resume] [--out data/benchmarks/ood-latest.json]
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { createOrchestratorModel } from "../src/models.ts";
import {
	buildOodReport,
	formatOodMarkdownReport,
	loadOodManifest,
	mapOodTier,
	runOodBenchmark,
	sampleOodInstances,
	writeOodReport,
	type OodArm,
	type OodRunResult,
} from "../src/ood-benchmark.ts";

function parseArgs(argv: string[]) {
	let manifest = "";
	let count = 30;
	let seed = 42;
	let out = "data/benchmarks/ood-latest.json";
	let seedFrom: string | undefined;
	let model: string | undefined;
	let baseUrl: string | undefined;
	let sampleOnly = false;
	let real = false;
	let resume = false;
	let arms: OodArm[] = ["single", "lemma-adaptive"];

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--manifest" && argv[i + 1]) manifest = argv[++i]!;
		else if (a === "--count" && argv[i + 1]) count = Math.max(1, Number.parseInt(argv[++i]!, 10) || 30);
		else if (a === "--seed" && argv[i + 1]) seed = Number.parseInt(argv[++i]!, 10) || 42;
		else if (a === "--out" && argv[i + 1]) out = argv[++i]!;
		else if (a === "--seed-from" && argv[i + 1]) seedFrom = argv[++i]!;
		else if (a === "--model" && argv[i + 1]) model = argv[++i]!;
		else if (a === "--base-url" && argv[i + 1]) baseUrl = argv[++i]!;
		else if (a === "--arms" && argv[i + 1]) arms = argv[++i]!.split(",").map((x) => x.trim()).filter((x): x is OodArm => x === "single" || x === "lemma-adaptive");
		else if (a === "--sample-only") sampleOnly = true;
		else if (a === "--real") real = true;
		else if (a === "--resume") resume = true;
	}
	return { manifest, count, seed, out, seedFrom, model, baseUrl, sampleOnly, real, resume, arms };
}

function loadRunsFromReport(path?: string): OodRunResult[] {
	if (!path || !existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { runs?: OodRunResult[] };
		return Array.isArray(parsed?.runs) ? parsed.runs : [];
	} catch {
		return [];
	}
}

const args = parseArgs(process.argv.slice(2));
if (!args.manifest) {
	console.error("用法: npm run bench:ood -- --manifest <swebench.jsonl|json> [--count 30] [--seed 42] [--sample-only] [--real] [--seed-from prev.json] [--resume] [--out <json>]");
	process.exit(1);
}

const all = loadOodManifest(args.manifest);
const sampled = sampleOodInstances(all, { count: args.count, seed: args.seed });
console.log(`已加载外部题库 ${all.length} 题，确定性分层抽样 ${sampled.length} 题（seed=${args.seed}）：`);
const dist = { 1: 0, 2: 0, 3: 0 };
for (const item of sampled) dist[mapOodTier(item)] += 1;
console.log(`  Tier 1: ${dist[1]} 题 | Tier 2: ${dist[2]} 题 | Tier 3: ${dist[3]} 题`);

if (args.sampleOnly) {
	for (const item of sampled) {
		console.log(`  [Tier ${mapOodTier(item)}] ${item.instance_id} (${item.repo ?? item.repo_path ?? "unknown"})`);
	}
	process.exit(0);
}

if (!args.real) {
	console.error("执行实测对比需要传 --real（若仅检查分层抽样分布，请加 --sample-only）。");
	process.exit(1);
}

const seededMap = new Map<string, OodRunResult>();
for (const path of [args.seedFrom, args.resume ? args.out : undefined]) {
	for (const r of loadRunsFromReport(path)) {
		if (r && r.usage !== null) {
			seededMap.set(`${r.instanceId}::${r.arm}`, r);
		}
	}
}
const initialRuns = [...seededMap.values()];
if (initialRuns.length > 0) {
	console.log(`[RESUME] 已预加载 ${initialRuns.length} 条有效历史轨迹（将自动跳过并增量写入 ${args.out}）`);
	const seededReport = buildOodReport(
		initialRuns.filter((r) => sampled.some((s) => s.instance_id === r.instanceId) && args.arms.includes(r.arm)),
		{ arms: args.arms, seed: args.seed, sampleCount: sampled.length },
	);
	writeOodReport(args.out, seededReport);
}

const base = loadConfig(process.env.PI_AGENT_CONFIG ?? "pi-agent.config.json");
if (args.model) {
	const isDeepseek = /deepseek/i.test(args.model);
	base.orchestrator = {
		...base.orchestrator,
		modelId: args.model,
		...(isDeepseek
			? {
					type: "openai-compatible",
					baseUrl: args.baseUrl ?? "https://api.deepseek.com",
					apiKeyEnv: ["DEEPSEEK_API_KEY"],
				}
			: args.baseUrl
				? { baseUrl: args.baseUrl }
				: {}),
	};
}
const report = await runOodBenchmark({
	base,
	instances: sampled,
	arms: args.arms,
	simulated: false,
	seed: args.seed,
	initialRuns,
	runtime: () => createOrchestratorModel(base.orchestrator),
	onProgress: (r, idx, total, partialReport) => {
		writeOodReport(args.out, partialReport);
		console.log(`[${idx}/${total}] [T${r.tier}] ${r.instanceId} · ${r.arm} => ${r.status} (f2p ${r.failToPassPassed}/${r.failToPassTotal}, reg ${r.passToPassFailed}/${r.passToPassTotal}, ${r.requests} reqs, ${(r.durationMs / 1000).toFixed(1)}s${r.failureAttribution ? `, attr=${r.failureAttribution}` : ""})`);
	},
});

writeOodReport(args.out, report);
console.log("\n" + formatOodMarkdownReport(report));
console.log(`\n完整报告已写入: ${args.out}`);
