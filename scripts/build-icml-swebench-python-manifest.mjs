#!/usr/bin/env node
// 构建 ICML Step 5 扩展 SWE-bench_Lite Python 基准清单：
// 1. 从 HuggingFace princeton-nlp/SWE-bench_Lite 拉取 300 道公开 Python 真题；
// 2. 从 7 个纯 Python 仓库（django/sympy/pytest/sphinx/pylint/requests/flask，优先较新兼容 Python 3.11 的提交）挑选候选；
// 3. 使用 `uv venv --python 3.11 .venv` 快速隔离安装依赖，运行严格 Gold-Patch Pre-Flight（未修必挂 + Gold 必过 + PASS_TO_PASS 零回归）；
// 4. 增量落盘至 data/benchmarks/icml-swebench-python.json，并合并 JS/TS (18 题) 生成 data/benchmarks/icml-swebench-50.json。
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const HF_URL = "https://datasets-server.huggingface.co/rows?dataset=princeton-nlp%2FSWE-bench_Lite&config=default&split=test";
const JS_MANIFEST_PATH = "data/benchmarks/icml-swebench-js.json";
const PY_OUT_PATH = "data/benchmarks/icml-swebench-python.json";
const MERGED_OUT_PATH = "data/benchmarks/icml-swebench-50.json";

const REPO_PLANS = [
	{
		repo: "pytest-dev/pytest",
		target: 6,
		maxTries: 10,
		install: "set SETUPTOOLS_SCM_PRETEND_VERSION=8.0.0&& set SETUPTOOLS_SCM_PRETEND_VERSION_FOR_PYTEST=8.0.0&& uv venv --python 3.11 .venv && uv pip install --python .venv/Scripts/python.exe -e .",
	},
	{
		repo: "pallets/flask",
		target: 2,
		maxTries: 3,
		install: 'uv venv --python 3.11 .venv && uv pip install --python .venv/Scripts/python.exe -e . "werkzeug<3" pytest',
	},
	{
		repo: "sphinx-doc/sphinx",
		target: 5,
		maxTries: 12,
		install: "uv venv --python 3.11 .venv && uv pip install --python .venv/Scripts/python.exe -e . pytest setuptools",
	},
	{
		repo: "django/django",
		target: 13,
		maxTries: 22,
		install: "uv venv --python 3.11 .venv && uv pip install --python .venv/Scripts/python.exe -e . asgiref sqlparse pytz",
	},
	{
		repo: "sympy/sympy",
		target: 12,
		maxTries: 20,
		install: "uv venv --python 3.11 .venv && uv pip install --python .venv/Scripts/python.exe -e . mpmath pytest",
	},
	{
		repo: "pylint-dev/pylint",
		target: 4,
		maxTries: 6,
		install: "uv venv --python 3.11 .venv && uv pip install --python .venv/Scripts/python.exe -e . pytest",
	},
];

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

function runShell(cmd, cwd, timeout = 240_000) {
	return spawnSync(cmd, {
		cwd,
		shell: true,
		encoding: "utf8",
		timeout,
		windowsHide: true,
		env: { ...process.env, UV_LINK_MODE: "copy" },
	});
}

function parseJsonList(raw) {
	if (Array.isArray(raw)) return raw.map(String);
	try {
		const parsed = JSON.parse(String(raw ?? "[]"));
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function parseDjangoTarget(item) {
	// e.g. "test_override_file_upload_permissions (test_utils.tests.OverrideSettingsTests)"
	const m = String(item).match(/^([^\s(]+)\s+\(([^)]+)\)$/);
	if (!m) return null;
	return `${m[2]}.${m[1]}`;
}

function sanitizeExpr(expr) {
	return expr.replace(/"/g, '\\"');
}

function buildTestCommands(row) {
	const repo = row.repo;
	const testFiles = (row.test_patch.match(/^diff --git a\/(.+?) b\//gm) || [])
		.map((l) => l.replace(/^diff --git a\//, "").replace(/ b\/.*$/, ""))
		.filter((f) => f.endsWith(".py"));
	const f2pList = parseJsonList(row.FAIL_TO_PASS);
	const p2pList = parseJsonList(row.PASS_TO_PASS);
	const pyBin = ".venv\\Scripts\\python.exe";

	if (repo === "django/django") {
		const f2pTargets = f2pList.map(parseDjangoTarget).filter(Boolean).slice(0, 6);
		if (!f2pTargets.length) return null;
		const p2pTargets = p2pList.map(parseDjangoTarget).filter(Boolean).slice(0, 3);
		const f2pCmd = `${pyBin} tests/runtests.py --parallel 1 ${f2pTargets.join(" ")}`;
		const p2pCmds = p2pTargets.length ? [`${pyBin} tests/runtests.py --parallel 1 ${p2pTargets.join(" ")}`] : [];
		return { f2pCmd, p2pCmds };
	}

	if (repo === "sympy/sympy") {
		const pyTestFiles = testFiles.filter((f) => f.includes("test_")).slice(0, 3);
		if (!pyTestFiles.length || !f2pList.length) return null;
		const f2pNames = f2pList.map((s) => s.split("::").pop().replace(/\[.*\]$/, "")).slice(0, 5);
		const p2pNames = p2pList.map((s) => s.split("::").pop().replace(/\[.*\]$/, "")).slice(0, 3);
		const kF2p = sanitizeExpr([...new Set(f2pNames)].join(" or "));
		const kP2p = sanitizeExpr([...new Set(p2pNames)].join(" or "));
		const f2pCmd = `${pyBin} -m pytest ${pyTestFiles.join(" ")} -k "${kF2p}" -q --tb=short`;
		const p2pCmds = p2pNames.length ? [`${pyBin} -m pytest ${pyTestFiles.join(" ")} -k "${kP2p}" -q --tb=short`] : [];
		return { f2pCmd, p2pCmds };
	}

	// Standard pytest repos: pytest, sphinx, pylint, requests, flask
	const f2pNodes = f2pList.slice(0, 6);
	if (!f2pNodes.length) return null;
	const quoteNode = (n) => (/[[\]\s]/.test(n) ? `"${n}"` : n);
	const p2pNodes = p2pList.slice(0, 3);
	const f2pCmd = `${pyBin} -m pytest ${f2pNodes.map(quoteNode).join(" ")} -q --tb=short`;
	const p2pCmds = p2pNodes.length ? [`${pyBin} -m pytest ${p2pNodes.map(quoteNode).join(" ")} -q --tb=short`] : [];
	return { f2pCmd, p2pCmds };
}

function ensureCachedClone(repo, baseCommit) {
	const cacheRoot = join(tmpdir(), "lemma-ood-cache", `${repo.replace("/", "__")}_${baseCommit.slice(0, 12)}`);
	const valid = existsSync(join(cacheRoot, ".git")) && spawnSync("git", ["-C", cacheRoot, "rev-parse", "--verify", "HEAD"], { windowsHide: true }).status === 0;
	if (!valid) {
		try { rmSync(cacheRoot, { recursive: true, force: true }); } catch {}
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

function saveJson(path, data) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function extractNumericSuffix(instanceId) {
	const m = String(instanceId).match(/(\d+)$/);
	return m ? Number.parseInt(m[1], 10) : 0;
}

const resume = !process.argv.includes("--force");
const manifest = [];
const seenIds = new Set();

if (resume && existsSync(PY_OUT_PATH)) {
	const prev = JSON.parse(readFileSync(PY_OUT_PATH, "utf8"));
	if (Array.isArray(prev)) {
		for (const item of prev) {
			if (item?.instance_id && !seenIds.has(item.instance_id)) {
				manifest.push(item);
				seenIds.add(item.instance_id);
			}
		}
	}
	console.log(`[RESUME] Loaded ${manifest.length} existing verified Python instances from ${PY_OUT_PATH}`);
}

console.log("[FETCH] Loading princeton-nlp/SWE-bench_Lite from HuggingFace...");
const allRows = [];
for (let off = 0; off < 300; off += 100) {
	const resp = await fetch(`${HF_URL}&offset=${off}&length=100`);
	if (!resp.ok) throw new Error(`HF API HTTP ${resp.status}`);
	const data = await resp.json();
	allRows.push(...(data.rows ?? []).map((x) => x.row));
}
console.log(`[FETCH] Loaded ${allRows.length} rows.`);

for (const plan of REPO_PLANS) {
	const existingForRepo = manifest.filter((m) => m.repo === plan.repo).length;
	let verifiedForRepo = existingForRepo;
	if (verifiedForRepo >= plan.target) {
		console.log(`[DONE-REPO] ${plan.repo}: already have ${verifiedForRepo}/${plan.target}`);
		continue;
	}

	const candidates = allRows
		.filter((r) => r.repo === plan.repo)
		.sort((a, b) => {
			const fa = (a.patch.match(/^diff --git /gm) || []).length >= 2 ? 1 : 0;
			const fb = (b.patch.match(/^diff --git /gm) || []).length >= 2 ? 1 : 0;
			if (fa !== fb) return fb - fa;
			return extractNumericSuffix(b.instance_id) - extractNumericSuffix(a.instance_id);
		});

	let tries = 0;
	for (const row of candidates) {
		if (verifiedForRepo >= plan.target || tries >= plan.maxTries) break;
		if (seenIds.has(row.instance_id)) continue;
		tries++;

		const cmds = buildTestCommands(row);
		if (!cmds) {
			console.warn(`[SKIP] ${row.instance_id}: could not construct F2P/P2P test commands`);
			continue;
		}
		const files = (row.patch.match(/^diff --git a\/(.+?) b\//gm) || []).map((l) =>
			l.replace(/^diff --git a\//, "").replace(/ b\/.*$/, ""),
		);

		const dir = mkdtempSync(join(tmpdir(), "swe-py-preflight-"));
		try {
			const cacheRoot = ensureCachedClone(row.repo, row.base_commit);
			execFileSync("git", ["clone", "-c", "core.longpaths=true", "--no-hardlinks", "-q", cacheRoot, dir], { env: gitEnv, timeout: 60_000 });
			const ins = runShell(plan.install, dir, 300_000);
			if (ins.status !== 0) {
				console.warn(`[SKIP] ${row.instance_id}: install failed (${ins.status}) :: ${String(ins.stderr || ins.stdout || "").slice(-250).replace(/\s+/g, " ")}`);
				continue;
			}
			spawnSync("git", ["-C", dir, "checkout", "--", "."], { windowsHide: true });

			execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn", "-"], { input: row.test_patch, stdio: ["pipe", "pipe", "pipe"] });
			const pre = runShell(cmds.f2pCmd, dir, 120_000);
			execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn", "-"], { input: row.patch, stdio: ["pipe", "pipe", "pipe"] });
			const post = runShell(cmds.f2pCmd, dir, 120_000);
			const p2pOk = cmds.p2pCmds.every((c) => runShell(c, dir, 120_000).status === 0);

			console.log(`[PREFLIGHT] ${row.instance_id} (files=${files.length}) | unpatched=${pre.status} | gold=${post.status} | p2p=${p2pOk ? "OK" : "FAIL"}`);
			if (pre.status === 0 || post.status !== 0 || !p2pOk) {
				if (post.status !== 0) {
					console.warn(`  f2p=${cmds.f2pCmd}`);
					console.warn(`  post tail: ${String(post.stderr || post.stdout || "").slice(-280).replace(/\s+/g, " ")}`);
				}
				continue;
			}

			manifest.push({
				dataset: "princeton-nlp/SWE-bench_Lite",
				language: "python",
				instance_id: row.instance_id,
				repo: row.repo,
				base_commit: row.base_commit,
				problem_statement: row.problem_statement,
				gold_patch: row.patch,
				test_patch: row.test_patch,
				expected_changed_files: files,
				fail_to_pass: [cmds.f2pCmd],
				pass_to_pass: cmds.p2pCmds,
				install_command: plan.install,
			});
			seenIds.add(row.instance_id);
			verifiedForRepo++;
			saveJson(PY_OUT_PATH, manifest);
		} catch (err) {
			console.warn(`[SKIP] ${row.instance_id}: error :: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			try { rmSync(dir, { recursive: true, force: true }); } catch {}
		}
	}
}

const pyRepos = new Map();
const pyTiers = { 1: 0, 2: 0, 3: 0 };
for (const m of manifest) {
	pyRepos.set(m.repo, (pyRepos.get(m.repo) ?? 0) + 1);
	const fc = m.expected_changed_files?.length ?? 1;
	pyTiers[fc <= 1 ? 1 : fc === 2 ? 2 : 3]++;
}

console.log(`\n=== Final Verified Python Manifest: ${manifest.length} instances ===`);
console.log(`Tiers: T1=${pyTiers[1]}, T2=${pyTiers[2]}, T3=${pyTiers[3]}`);
for (const [r, c] of [...pyRepos.entries()].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${r.padEnd(28)} ${c}`);
}

if (existsSync(JS_MANIFEST_PATH)) {
	const jsItems = JSON.parse(readFileSync(JS_MANIFEST_PATH, "utf8")).map((x) => ({
		...x,
		language: x.language ?? "js_ts",
	}));
	const merged = [...jsItems, ...manifest];
	saveJson(MERGED_OUT_PATH, merged);
	console.log(`Merged multi-language manifest saved: ${merged.length} total (${jsItems.length} JS/TS + ${manifest.length} Python) -> ${MERGED_OUT_PATH}`);
}
