#!/usr/bin/env node
// 构建 ICML Step 2 扩展公开 SWE-bench Multilingual JS/TS 基准清单：
// 1. 复用 data/benchmarks/swebench-multilingual-public.json 中已验证的 8 道种子题（传 --force 可重新验证）；
// 2. 从 HuggingFace SWE-bench/SWE-bench_Multilingual 拉取其余 JS/TS 候选（axios / vuejs / three.js / docusaurus / babel）；
// 3. 逐题运行严格 Gold-Patch Pre-Flight（未修 fail_to_pass 必挂 + Gold 必过 + pass_to_pass 零回归）；
// 4. 支持 --resume 与每题增量落盘至 data/benchmarks/icml-swebench-js.json，并预热 lemma-ood-cache 浅克隆缓存。
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const HF_URL = "https://datasets-server.huggingface.co/rows?dataset=SWE-bench%2FSWE-bench_Multilingual&config=default&split=test";
const SEED_PATH = "data/benchmarks/swebench-multilingual-public.json";
const OUT_PATH = "data/benchmarks/icml-swebench-js.json";

const CANDIDATE_SPECS = [
	// vuejs/core (2 new)
	{
		id: "vuejs__core-11899",
		install: "pnpm install --ignore-scripts --no-frozen-lockfile",
		passToPass: ["pnpm run test packages/reactivity/__tests__/computed.spec.ts --no-watch"],
	},
	{
		id: "vuejs__core-11915",
		install: "pnpm install --ignore-scripts --no-frozen-lockfile",
		passToPass: ["pnpm run test packages/reactivity/__tests__/computed.spec.ts --no-watch"],
	},
	// mrdoob/three.js (3 new)
	{
		id: "mrdoob__three.js-25687",
		install: "npm install --no-audit --no-fund",
		passToPass: ["npx qunit test/unit/src/math/Vector3.tests.js"],
	},
	{
		id: "mrdoob__three.js-26589",
		install: "npm install --no-audit --no-fund",
		passToPass: ["npx qunit test/unit/src/math/Vector3.tests.js"],
	},
	{
		id: "mrdoob__three.js-27395",
		install: "npm install --no-audit --no-fund --ignore-scripts",
		passToPass: ["npx qunit test/unit/src/math/Vector3.tests.js"],
	},
	// facebook/docusaurus (5 new; needs build:packages so workspace @docusaurus/* exports resolve)
	{
		id: "facebook__docusaurus-8927",
		install: "npx --yes yarn install --ignore-engines --ignore-scripts",
		build: "npx --yes yarn build:packages",
		passToPass: ["npx --yes yarn test packages/docusaurus-utils/src/__tests__/urlUtils.test.ts"],
	},
	{
		id: "facebook__docusaurus-9183",
		install: "npx --yes yarn install --ignore-engines --ignore-scripts",
		build: "npx --yes yarn build:packages",
		passToPass: ["npx --yes yarn test packages/docusaurus-utils/src/__tests__/urlUtils.test.ts"],
	},
	{
		id: "facebook__docusaurus-9897",
		install: "npx --yes yarn install --ignore-engines --ignore-scripts",
		build: "npx --yes yarn build:packages",
		passToPass: ["npx --yes yarn test packages/docusaurus-utils/src/__tests__/urlUtils.test.ts"],
	},
	{
		id: "facebook__docusaurus-10130",
		install: "npx --yes yarn install --ignore-engines --ignore-scripts",
		build: "npx --yes yarn build:packages",
		passToPass: ["npx --yes yarn test packages/docusaurus-utils/src/__tests__/urlUtils.test.ts"],
	},
	{
		id: "facebook__docusaurus-10309",
		install: "npx --yes yarn install --ignore-engines --ignore-scripts",
		build: "npx --yes yarn build:packages",
		passToPass: ["npx --yes yarn test packages/docusaurus-utils/src/__tests__/urlUtils.test.ts"],
	},
];

function extractEvalTestCmd(evalScript, cmdRunner = "npx --yes yarn") {
	const m = String(evalScript ?? "").match(/: '>>>>> Start Test Output'\s*\n([\s\S]*?)\n: '>>>>> End Test Output'/);
	let cmd = (m?.[1] ?? "").trim();
	cmd = cmd.replace(/^\(([\s\S]*)\)\s*\|\s*cat$/, "$1").trim();
	cmd = cmd.replace(/\|\s*jq\b[\s\S]*$/, "").trim();
	cmd = cmd.replace(/^timeout\s+\d+s\s+/, "").trim();
	cmd = cmd.replace(/--silent\s+--json\b/, "--silent");
	// Strip outer parens if still wrapped
	if (cmd.startsWith("(") && cmd.endsWith(")")) {
		cmd = cmd.slice(1, -1).trim();
	}
	// yarn binary may not be globally on PATH on Windows
	cmd = cmd.replace(/^yarn\s+/, `${cmdRunner} `);
	return cmd.trim();
}

function runShell(cmd, cwd, timeout = 180_000) {
	return spawnSync(cmd, { cwd, shell: true, encoding: "utf8", timeout, windowsHide: true });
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

function saveManifest(items) {
	mkdirSync(dirname(OUT_PATH), { recursive: true });
	writeFileSync(OUT_PATH, `${JSON.stringify(items, null, 2)}\n`, "utf8");
}

function ensureCachedClone(repo, baseCommit) {
	const cacheRoot = join(tmpdir(), "lemma-ood-cache", `${repo.replace("/", "__")}_${baseCommit.slice(0, 12)}`);
	if (!existsSync(join(cacheRoot, ".git"))) {
		mkdirSync(cacheRoot, { recursive: true });
		try {
			execFileSync("git", ["init", "-q", cacheRoot], { env: gitEnv });
			execFileSync("git", ["-C", cacheRoot, "remote", "add", "origin", `https://github.com/${repo}.git`], { env: gitEnv });
			execFileSync("git", ["-C", cacheRoot, "fetch", "--depth=1", "--quiet", "origin", baseCommit], { env: gitEnv, timeout: 120_000 });
			execFileSync("git", ["-C", cacheRoot, "-c", "core.longpaths=true", "checkout", "--force", "--quiet", "FETCH_HEAD"], { env: gitEnv });
		} catch (err) {
			try { rmSync(cacheRoot, { recursive: true, force: true }); } catch {}
			throw err;
		}
	}
	return cacheRoot;
}

const args = new Set(process.argv.slice(2));
const force = args.has("--force");
const resume = args.has("--resume") || !force;
const skipPreflight = args.has("--no-preflight");

const manifest = [];
const seenIds = new Set();

if (resume && existsSync(OUT_PATH)) {
	const prev = JSON.parse(readFileSync(OUT_PATH, "utf8"));
	if (Array.isArray(prev)) {
		for (const item of prev) {
			if (item?.instance_id && !seenIds.has(item.instance_id)) {
				manifest.push(item);
				seenIds.add(item.instance_id);
			}
		}
	}
	console.log(`[RESUME] Loaded ${manifest.length} already-verified instances from ${OUT_PATH}`);
}

if (!force && existsSync(SEED_PATH)) {
	const seeds = JSON.parse(readFileSync(SEED_PATH, "utf8"));
	if (Array.isArray(seeds)) {
		let addedSeeds = 0;
		for (const item of seeds) {
			if (item?.instance_id && !seenIds.has(item.instance_id)) {
				manifest.push(item);
				seenIds.add(item.instance_id);
				addedSeeds++;
			}
		}
		if (addedSeeds > 0) {
			saveManifest(manifest);
			console.log(`[SEED] Added ${addedSeeds} pre-verified instances from ${SEED_PATH} (total=${manifest.length})`);
		}
	}
}

console.log("[FETCH] Fetching SWE-bench/SWE-bench_Multilingual rows from HuggingFace...");
const allRows = [];
for (let off = 0; off < 300; off += 100) {
	const resp = await fetch(`${HF_URL}&offset=${off}&length=100`);
	if (!resp.ok) throw new Error(`HF API HTTP ${resp.status}`);
	const data = await resp.json();
	allRows.push(...(data.rows ?? []).map((x) => x.row));
}
const byId = new Map(allRows.map((r) => [r.instance_id, r]));
console.log(`[FETCH] Loaded ${allRows.length} rows.`);

const skippedRepos = new Set();

for (const spec of CANDIDATE_SPECS) {
	if (seenIds.has(spec.id)) {
		console.log(`[SKIP-EXISTING] ${spec.id} already in manifest`);
		continue;
	}
	const row = byId.get(spec.id);
	if (!row) {
		console.warn(`[SKIP] Not found in HuggingFace dataset: ${spec.id}`);
		continue;
	}
	if (skippedRepos.has(row.repo)) {
		console.log(`[SKIP-REPO] Skipping ${spec.id} because ${row.repo} failed environment setup earlier`);
		continue;
	}

	const f2pCmd = extractEvalTestCmd(row.eval_script, spec.cmdRunner);
	const files = (row.patch.match(/^diff --git a\/(.+?) b\//gm) || []).map((l) =>
		l.replace(/^diff --git a\//, "").replace(/ b\/.*$/, ""),
	);

	if (!skipPreflight) {
		const dir = mkdtempSync(join(tmpdir(), "swe-icml-preflight-"));
		try {
			const cacheRoot = ensureCachedClone(row.repo, row.base_commit);
			execFileSync("git", ["clone", "-c", "core.longpaths=true", "--no-hardlinks", "-q", cacheRoot, dir], { env: gitEnv, encoding: "utf8", timeout: 60_000 });
			const ins = runShell(spec.install, dir, 300_000);
			if (ins.status !== 0) {
				const tail = String(ins.stderr || ins.stdout || "").slice(-300).replace(/\s+/g, " ");
				console.warn(`[SKIP] ${spec.id} (${row.repo}): install failed (exit=${ins.status}) :: ${tail}`);
				skippedRepos.add(row.repo);
				continue;
			}
			// Reset any lockfile edits created during install
			spawnSync("git", ["-C", dir, "checkout", "--", "."], { windowsHide: true });

			execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn", "-"], {
				input: row.test_patch,
				stdio: ["pipe", "pipe", "pipe"],
			});
			if (spec.build) {
				const b1 = runShell(spec.build, dir, 240_000);
				if (b1.status !== 0) {
					console.warn(`[SKIP] ${spec.id}: pre-patch build failed`);
					continue;
				}
			}
			const pre = runShell(f2pCmd, dir, 120_000);
			execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn", "-"], {
				input: row.patch,
				stdio: ["pipe", "pipe", "pipe"],
			});
			if (spec.build) {
				const b2 = runShell(spec.build, dir, 240_000);
				if (b2.status !== 0) {
					console.warn(`[SKIP] ${spec.id}: post-patch build failed`);
					continue;
				}
			}
			const post = runShell(f2pCmd, dir, 120_000);
			const p2pOk = spec.passToPass.every((c) => runShell(c, dir, 120_000).status === 0);
			console.log(
				`[PREFLIGHT] ${spec.id} (${row.repo}, files=${files.length}) | unpatched=${pre.status} | gold=${post.status} | p2p=${p2pOk ? "OK" : "FAIL"}`,
			);
			if (pre.status === 0 || post.status !== 0 || !p2pOk) {
				console.warn(`[SKIP] ${spec.id}: failed Gold-Patch Pre-Flight`);
				if (post.status !== 0) {
					console.warn(`  f2pCmd=${f2pCmd}`);
					console.warn(`  post tail: ${String(post.stderr || post.stdout || "").slice(-300).replace(/\s+/g, " ")}`);
				}
				continue;
			}
		} catch (err) {
			console.warn(`[SKIP] ${spec.id}: error :: ${err instanceof Error ? err.message : String(err)}`);
			continue;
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
	seenIds.add(row.instance_id);
	saveManifest(manifest);
}

const byRepo = new Map();
const byTier = { 1: 0, 2: 0, 3: 0 };
for (const m of manifest) {
	byRepo.set(m.repo, (byRepo.get(m.repo) ?? 0) + 1);
	const fc = m.expected_changed_files?.length ?? 1;
	const t = fc <= 1 ? 1 : fc === 2 ? 2 : 3;
	byTier[t]++;
}

console.log(`\n=== Final Verified ICML Manifest: ${manifest.length} instances ===`);
console.log(`Tiers: T1=${byTier[1]}, T2=${byTier[2]}, T3=${byTier[3]}`);
for (const [r, c] of [...byRepo.entries()].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${r.padEnd(28)} ${c}`);
}
