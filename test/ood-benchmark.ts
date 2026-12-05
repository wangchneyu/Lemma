// OOD 外部基准抽样与评测引擎离线回归测试（基于真实本地临时 Git 仓库 + Faux 模型，零 API 花费）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { memberProvider } from "../src/api-member.ts";
import {
	buildOodTaskPrompt,
	extractPatchFilesAndLines,
	formatOodMarkdownReport,
	loadOodManifest,
	mapOodTier,
	runOodBenchmark,
	sampleOodInstances,
	writeOodReport,
	type OodBenchmarkInstance,
} from "../src/ood-benchmark.ts";
import { check, testConfig } from "./helpers.ts";

function gitExec(cwd: string, args: string[]) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
	return r.stdout;
}

const work = mkdtempSync(join(tmpdir(), "lemma-ood-test-"));
try {
	// 1. 清单加载（JSONL）、Tier 映射与可复现分层抽样测试
	const sampleGold1 = [
		"diff --git a/src/a.js b/src/a.js",
		"--- a/src/a.js",
		"+++ b/src/a.js",
		"@@ -1,1 +1,2 @@",
		"-return 1;",
		"+return 2;",
	].join("\n");
	const sampleGold2 = [
		"diff --git a/src/a.js b/src/a.js",
		"--- a/src/a.js",
		"+++ b/src/a.js",
		"+a",
		"diff --git a/src/b.js b/src/b.js",
		"--- a/src/b.js",
		"+++ b/src/b.js",
		"+b",
	].join("\n");
	const sampleGold3 = [
		"diff --git a/src/a.js b/src/a.js",
		"+++ b/src/a.js",
		"+a",
		"diff --git a/src/b.js b/src/b.js",
		"+++ b/src/b.js",
		"+b",
		"diff --git a/src/c.js b/src/c.js",
		"+++ b/src/c.js",
		"+c",
	].join("\n");

	assert.equal(mapOodTier({ gold_patch: sampleGold1 }), 1);
	assert.equal(mapOodTier({ gold_patch: sampleGold2 }), 2);
	assert.equal(mapOodTier({ gold_patch: sampleGold3 }), 3);
	assert.equal(extractPatchFilesAndLines(sampleGold1).lines, 2);

	const syntheticList: OodBenchmarkInstance[] = [];
	for (let i = 0; i < 60; i++) {
		const tier = (i % 3) + 1;
		syntheticList.push({
			instance_id: `ext__repo-${i}`,
			problem_statement: `Fix issue #${i}`,
			gold_patch: tier === 1 ? sampleGold1 : tier === 2 ? sampleGold2 : sampleGold3,
		});
	}
	const manifestPath = join(work, "manifest.jsonl");
	writeFileSync(manifestPath, syntheticList.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
	const loaded = loadOodManifest(manifestPath);
	assert.equal(loaded.length, 60);

	const sampleA = sampleOodInstances(loaded, { count: 30, seed: 42 });
	const sampleB = sampleOodInstances(loaded, { count: 30, seed: 42 });
	assert.equal(sampleA.length, 30);
	assert.deepEqual(
		sampleA.map((x) => x.instance_id),
		sampleB.map((x) => x.instance_id),
		"同 seed 抽样必须完全可复现",
	);
	const tierCounts = { 1: 0, 2: 0, 3: 0 };
	for (const s of sampleA) tierCounts[mapOodTier(s)] += 1;
	assert.deepEqual(tierCounts, { 1: 10, 2: 10, 3: 10 }, "30 题分层抽样严格均分 Tier 1/2/3");
	check(true, "OOD 清单加载、Unified Diff Tier 映射与确定性分层抽样通过");

	// 2. 构建真实本地 Git OOD 样本（含隐藏 test_patch + pass_to_pass 回归套件）
	const oodRepo = join(work, "ext-math-repo");
	mkdirSync(join(oodRepo, "src"), { recursive: true });
	mkdirSync(join(oodRepo, "test"), { recursive: true });
	gitExec(oodRepo, ["init", "-b", "main"]);
	gitExec(oodRepo, ["config", "user.name", "test"]);
	gitExec(oodRepo, ["config", "user.email", "test@example.com"]);
	writeFileSync(
		join(oodRepo, "src", "calc.js"),
		"export function clamp(n, min, max) {\n\tif (n < min) return min;\n\treturn n;\n}\n",
		"utf8",
	);
	writeFileSync(
		join(oodRepo, "test", "existing.test.js"),
		`import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/calc.js";\ntest("lower bound", () => { assert.equal(clamp(-5, 0, 10), 0); assert.equal(clamp(5, 0, 10), 5); });\n`,
		"utf8",
	);
	gitExec(oodRepo, ["add", "-A"]);
	gitExec(oodRepo, ["commit", "-m", "base"]);
	const baseCommit = gitExec(oodRepo, ["rev-parse", "HEAD"]).trim();

	// 预先计算一份标准 test_patch（隐藏测试用例在执行前不落在工作区）
	const hiddenTestCode = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/calc.js";\ntest("upper bound", () => { assert.equal(clamp(42, 0, 10), 10); });\n`;
	writeFileSync(join(oodRepo, "test", "hidden_upper.test.js"), hiddenTestCode, "utf8");
	gitExec(oodRepo, ["add", "test/hidden_upper.test.js"]);
	const testPatch = gitExec(oodRepo, ["diff", "--cached", "--no-color"]);
	gitExec(oodRepo, ["reset", "HEAD", "--quiet"]);
	rmSync(join(oodRepo, "test", "hidden_upper.test.js"));

	const goldPatch = [
		"diff --git a/src/calc.js b/src/calc.js",
		"--- a/src/calc.js",
		"+++ b/src/calc.js",
		"@@ -1,4 +1,5 @@",
		" export function clamp(n, min, max) {",
		" \tif (n < min) return min;",
		"+\tif (n > max) return max;",
		" \treturn n;",
		" }",
	].join("\n") + "\n";

	const rawProblem = "Bug: clamp(n, min, max) ignores the upper bound `max` when n > max. Return max without breaking existing lower-bound checks.";
	const realInstance: OodBenchmarkInstance = {
		instance_id: "ext__calc-001",
		repo: "local/ext-calc",
		repo_path: oodRepo,
		base_commit: baseCommit,
		problem_statement: `  ${rawProblem}  `,
		gold_patch: goldPatch,
		test_patch: testPatch,
		expected_changed_files: ["src/calc.js"],
		fail_to_pass: ["node --test test/hidden_upper.test.js"],
		pass_to_pass: [
			"node --test test/existing.test.js",
			'node -e "import(\'node:fs\').then(fs=>{if(fs.existsSync(\'worktrees\'))process.exit(1)})"',
		],
	};
	assert.equal(buildOodTaskPrompt(realInstance), rawProblem, "Prompt 策略严格冻结为原题文本，无额外微调指令");

	const cfg = testConfig();
	const report = await runOodBenchmark({
		base: cfg,
		instances: [realInstance],
		arms: ["single", "lemma-adaptive"],
		simulated: true,
		seed: 42,
		runtime: (_inst, arm) => {
			if (arm === "single") {
				// 模拟单 Agent：破坏了 pass_to_pass 下界分支，验证 Regression Rate 与失败归因精准捕获
				const models = createModels();
				const orch = fauxProvider({ provider: "bench-orch", models: [{ id: "fixture" }], tokensPerSecond: 100_000 });
				orch.setResponses([
					fauxAssistantMessage([fauxToolCall("write", {
						path: "src/calc.js",
						content: "export function clamp(n, min, max) {\n\tif (n > max) return max;\n\treturn n;\n}\n",
					})], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("done")]),
				]);
				models.setProvider(orch.provider);
				return { models, ref: { provider: "bench-orch", modelId: "fixture" } };
			}
			// 模拟 lemma-adaptive：走 Tier 1 fastDispatch 直通，最小净修 1 行通过 fail_to_pass + pass_to_pass
			const models = createModels();
			const orch = fauxProvider({ provider: "bench-orch", models: [{ id: "fixture" }], tokensPerSecond: 100_000 });
			const coder = fauxProvider({ provider: memberProvider("coder"), models: [{ id: "fixture" }], tokensPerSecond: 100_000 });
			coder.setResponses([
				fauxAssistantMessage([fauxToolCall("write", {
					path: "src/calc.js",
					content: "export function clamp(n, min, max) {\n\tif (n < min) return min;\n\tif (n > max) return max;\n\treturn n;\n}\n",
				})], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("fixed upper bound cleanly")]),
			]);
			models.setProvider(orch.provider);
			models.setProvider(coder.provider);
			return { models, ref: { provider: "bench-orch", modelId: "fixture" } };
		},
	});

	const singleRun = report.runs.find((r) => r.arm === "single")!;
	const lemmaRun = report.runs.find((r) => r.arm === "lemma-adaptive")!;
	assert.equal(singleRun.resolved, false, "single 破坏既有下界测试后判定未解决");
	assert.equal(singleRun.passToPassFailed, 1, "single 回归破坏 pass_to_pass 计数为 1");
	assert.equal(singleRun.regressionRate, 0.5, "single Regression Rate = 0.5 (1/2)");
	assert.ok(singleRun.failureAttribution, "未通过样本生成标准七维失败归因");

	assert.equal(lemmaRun.resolved, true, "lemma-adaptive 同时通过 fail_to_pass 与 pass_to_pass");
	assert.equal(lemmaRun.regressionRate, 0, "lemma-adaptive 零回归破坏");
	assert.equal(lemmaRun.diffMinimalism.actualLines, 1, "实际 Diff 恰好 1 行新增");
	assert.equal(lemmaRun.diffMinimalism.goldLines, 1, "Gold Patch 为 1 行");
	assert.equal(lemmaRun.diffMinimalism.minimalismRatio, 1, "Diff Minimalism 比值为 1.0");
	assert.equal(report.netGainVsSingle, 1, "等预算相对 single 净增益 +100%");
	assert.equal(report.frozenPromptPolicy, "verbatim-no-tuning");

	const md = formatOodMarkdownReport(report);
	assert.ok(md.includes("OOD 外部基准评测报告") && md.includes("lemma-adaptive") && md.includes("Regression Rate"));
	const jsonOut = join(work, "ood-report.json");
	writeOodReport(jsonOut, report);
	assert.equal(JSON.parse(readFileSync(jsonOut, "utf8")).sampleCount, 1);

	check(true, "OOD 外部仓隔离运行、隐藏 test_patch 注入、Regression Rate 与 Diff Minimalism 全流程通过");
} finally {
	rmSync(work, { recursive: true, force: true });
}
