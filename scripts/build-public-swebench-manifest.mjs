#!/usr/bin/env node
// 从 HuggingFace 公开基准 SWE-bench/SWE-bench_Multilingual 拉取 JS/TS 真题，
// 运行 Gold-Patch Pre-Flight（未修必挂 + Gold 必过 + pass_to_pass 零回归）验证本地可复现性，
// 输出冻结原题 prompt 的标准 OOD Manifest：data/benchmarks/swebench-multilingual-public.json
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HF_URL = "https://datasets-server.huggingface.co/rows?dataset=SWE-bench%2FSWE-bench_Multilingual&config=default&split=test";
const OUT_PATH = "data/benchmarks/swebench-multilingual-public.json";

const SPECS = [
	// Tier 1 (单文件)
	{
		id: "axios__axios-5892",
		install: "npm install --no-audit --no-fund",
		passToPass: ["npx mocha -R tap test/unit/adapters/http.js -g \"body length\""],
	},
	{
		id: "axios__axios-6539",
		install: "npm install --no-audit --no-fund",
		passToPass: ["npx mocha -R tap test/unit/adapters/http.js -g \"body length\""],
	},
	{
		id: "immutable-js__immutable-js-2006",
		install: "npm install --no-audit --no-fund",
		build: "npm run build",
		passToPass: ["npx jest __tests__/Map.ts"],
	},
	{
		id: "vuejs__core-11870",
		install: "pnpm install --ignore-scripts --no-frozen-lockfile",
		passToPass: ["pnpm run test packages/reactivity/__tests__/computed.spec.ts --no-watch"],
	},
	// Tier 2 (双文件)
	{
		id: "axios__axios-5085",
		install: "npm install --no-audit --no-fund",
		passToPass: ["npx mocha -R tap test/unit/adapters/http.js -g \"body length\""],
	},
	{
		id: "immutable-js__immutable-js-2005",
		install: "npm install --no-audit --no-fund",
		build: "npm run build",
		passToPass: ["npx jest __tests__/Map.ts"],
	},
	{
		id: "vuejs__core-11589",
		install: "pnpm install --ignore-scripts --no-frozen-lockfile",
		passToPass: ["pnpm run test packages/reactivity/__tests__/computed.spec.ts --no-watch"],
	},
	// Tier 3 (多文件跨模块 >=3)
	{
		id: "vuejs__core-11739",
		install: "pnpm install --ignore-scripts --no-frozen-lockfile",
		passToPass: ["pnpm run test packages/reactivity/__tests__/computed.spec.ts --no-watch"],
	},
];

function extractEvalTestCmd(evalScript) {
	const m = String(evalScript ?? "").match(/: '>>>>> Start Test Output'\s*\n([\s\S]*?)\n: '>>>>> End Test Output'/);
	let cmd = (m?.[1] ?? "").trim();
	cmd = cmd.replace(/^\(([\s\S]*)\)\s*\|\s*cat$/, "$1");
	cmd = cmd.replace(/\|\s*jq\b[\s\S]*$/, "");
	cmd = cmd.replace(/^timeout\s+\d+s\s+/, "");
	cmd = cmd.replace(/--silent\s+--json\b/, "--silent");
	return cmd.trim();
}

function runShell(cmd, cwd, timeout = 120_000) {
	return spawnSync(cmd, { cwd, shell: true, encoding: "utf8", timeout, windowsHide: true });
}

const gitEnv = {
	...process.env,
	GIT_CONFIG_COUNT: "2",
	GIT_CONFIG_KEY_0: "http.proxy",
	GIT_CONFIG_VALUE_0: "",
	GIT_CONFIG_KEY_1: "https.proxy",
	GIT_CONFIG_VALUE_1: "",
};

const allRows = [];
for (let off = 0; off < 300; off += 100) {
	const resp = await fetch(`${HF_URL}&offset=${off}&length=100`);
	if (!resp.ok) throw new Error(`HF API HTTP ${resp.status}`);
	const data = await resp.json();
	allRows.push(...(data.rows ?? []).map((x) => x.row));
}
const byId = new Map(allRows.map((r) => [r.instance_id, r]));

const manifest = [];
const skipPreflight = process.argv.includes("--no-preflight");

for (const spec of SPECS) {
	const row = byId.get(spec.id);
	if (!row) {
		console.warn(`[SKIP] 未在 HuggingFace 数据集找到 ${spec.id}`);
		continue;
	}
	const f2pCmd = extractEvalTestCmd(row.eval_script);
	const files = (row.patch.match(/^diff --git a\/(.+?) b\//gm) || []).map((l) =>
		l.replace(/^diff --git a\//, "").replace(/ b\/.*$/, ""),
	);

	if (!skipPreflight) {
		const dir = mkdtempSync(join(tmpdir(), "swe-preflight-"));
		try {
			execFileSync("git", ["init", "-q", dir], { env: gitEnv });
			execFileSync("git", ["-C", dir, "remote", "add", "origin", `https://github.com/${row.repo}.git`], { env: gitEnv });
			execFileSync("git", ["-C", dir, "fetch", "--depth=1", "--quiet", "origin", row.base_commit], { env: gitEnv, timeout: 120_000 });
			execFileSync("git", ["-C", dir, "checkout", "--force", "--quiet", "FETCH_HEAD"], { env: gitEnv });
			const ins = runShell(spec.install, dir, 180_000);
			if (ins.status !== 0) {
				console.warn(`[SKIP] ${spec.id}: install failed`);
				continue;
			}
			execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn", "-"], { input: row.test_patch, stdio: ["pipe", "pipe", "pipe"] });
			if (spec.build) runShell(spec.build, dir, 90_000);
			const pre = runShell(f2pCmd, dir, 90_000);
			execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn", "-"], { input: row.patch, stdio: ["pipe", "pipe", "pipe"] });
			if (spec.build) runShell(spec.build, dir, 90_000);
			const post = runShell(f2pCmd, dir, 90_000);
			const p2pOk = spec.passToPass.every((c) => runShell(c, dir, 90_000).status === 0);
			console.log(`[PREFLIGHT] ${spec.id} (files=${files.length}) | unpatched=${pre.status} | gold=${post.status} | p2p=${p2pOk ? "OK" : "FAIL"}`);
			if (pre.status === 0 || post.status !== 0 || !p2pOk) {
				console.warn(`[SKIP] ${spec.id}: failed Gold-Patch Pre-Flight`);
				continue;
			}
		} finally {
			try { rmSync(dir, { recursive: true, force: true }); } catch {}
		}
	}

	manifest.push({
		dataset: "SWE-bench/SWE-bench_Multilingual",
		instance_id: row.instance_id,
		repo: row.repo,
		base_commit: row.base_commit,
		problem_statement: row.problem_statement,
		gold_patch: row.patch,
		test_patch: row.test_patch,
		expected_changed_files: files,
		fail_to_pass: [f2pCmd],
		pass_to_pass: spec.passToPass,
		install_command: spec.install,
		...(spec.build ? { build_command: spec.build } : {}),
	});
}

mkdirSync("data/benchmarks", { recursive: true });
writeFileSync(OUT_PATH, JSON.stringify(manifest, null, 2), "utf8");
console.log(`\n已写入 ${manifest.length} 道经 Gold-Patch Pre-Flight 验证的公开 SWE-bench 真题至 ${OUT_PATH}`);
