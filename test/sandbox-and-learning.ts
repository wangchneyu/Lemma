// Phase 4 测试：可选 Docker 沙盒命令参数安全校验、运行时执行集成、盲审/对抗经验自动沉淀到 .pi-agent/RULES.md
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { Board, type BoardState } from "../src/board.ts";
import { memberProvider } from "../src/api-member.ts";
import { loadConfig } from "../src/config.ts";
import { promoteLessonsToRules } from "../src/conventions.ts";
import { distillReviewLessons, Learning } from "../src/learning.ts";
import { buildDockerRunArgs, runInDockerSandbox } from "../src/sandbox.ts";
import { check, fauxOrchestrator, testConfig, toolResults } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const workRoot = mkdtempSync(join(tmpdir(), "lemma-phase4-"));

try {
	// ---- 1. Docker 沙盒参数构造与安全隔离校验 ----
	const args = buildDockerRunArgs({
		cwd: join(workRoot, "wt"),
		command: "node --test test/unit.ts",
		memory: "512m",
		cpus: "1.5",
	});
	assert.equal(args[0], "run");
	assert(args.includes("--rm"));
	assert(args.includes("--cap-drop=ALL"));
	assert(args.includes("--security-opt=no-new-privileges"));
	const netIdx = args.indexOf("--network");
	assert.equal(args[netIdx + 1], "none", "默认严格断网 --network none");
	const wdIdx = args.indexOf("--workdir");
	assert.equal(args[wdIdx + 1], "/workspace");
	assert.equal(args[args.length - 3], "sh");
	assert.equal(args[args.length - 2], "-lc");
	assert.equal(args[args.length - 1], "node --test test/unit.ts");

	assert.throws(() => buildDockerRunArgs({ cwd: "relative/path", command: "npm test" }), /绝对路径/);
	assert.throws(() => buildDockerRunArgs({ cwd: workRoot, command: "npm test", image: "--privileged" }), /镜像名称无效/);
	assert.throws(() => buildDockerRunArgs({ cwd: workRoot, command: "echo hi\nrm -rf /" }), /非法换行/);

	const mockDocker = join(workRoot, "mock-docker.mjs");
	writeFileSync(
		mockDocker,
		`console.log(JSON.stringify({ argv: process.argv.slice(2) }));\n`,
		"utf8",
	);
	const mockRun = runInDockerSandbox({
		cwd: workRoot,
		command: "node --check app.js",
		sandbox: { enabled: true, image: "node:22-alpine", network: "none" },
		dockerBin: mockDocker,
	});
	assert.equal(mockRun.ok, true);
	const parsedDocker = JSON.parse(mockRun.stdout) as { argv: string[] };
	assert(parsedDocker.argv.includes("node:22-alpine") && parsedDocker.argv.includes("--network"));

	const missingDocker = runInDockerSandbox({
		cwd: workRoot,
		command: "node --check app.js",
		dockerBin: join(workRoot, "nonexistent-docker-bin"),
	});
	assert.equal(missingDocker.ok, false);
	assert.equal(missingDocker.missingRuntime, true);

	// 校验 config.ts 对 sandbox 非法参数的校验
	const badCfgDir = join(workRoot, "cfg-bad");
	mkdirSync(badCfgDir, { recursive: true });
	writeFileSync(
		join(badCfgDir, "pi-agent.config.json"),
		JSON.stringify({ isolation: { enabled: true, linkDirs: [], sandbox: { enabled: true, network: "host" } } }),
		"utf8",
	);
	assert.throws(() => loadConfig(join(badCfgDir, "pi-agent.config.json")), /network/);
	check(true, "Docker 沙盒参数隔离、注入拦截、缺失运行时优雅降级与配置校验通过");

	// ---- 2. 当 sandbox.enabled=true 时，API 成员 bash 工具仍先过安全白名单拦截（禁止逃逸命令进入沙盒） ----
	process.env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || "test-placeholder-not-a-real-key";
	const sbCfg = testConfig(join(workRoot, "sb-repo"));
	sbCfg.isolation.sandbox = { enabled: true, network: "none" };
	sbCfg.agents.deepseek.models = [{ id: "faux-ds", tier: "economy", note: "测试", price: { input: 1, output: 2 } }];
	sbCfg.agents.deepseek.defaultModel = "faux-ds";
	const sbRepo = sbCfg.workdir;
	mkdirSync(sbRepo, { recursive: true });
	writeFileSync(join(sbRepo, ".gitignore"), "*.sqlite*\nworktrees/\n.pi-agent/\n");
	writeFileSync(join(sbRepo, "app.ts"), "export const ok = true;\n");
	execFileSync("git", ["-C", sbRepo, "init", "-q"], { windowsHide: true });
	execFileSync("git", ["-C", sbRepo, "add", "-A"], { windowsHide: true });
	execFileSync("git", ["-C", sbRepo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { windowsHide: true });

	const orch = fauxOrchestrator();
	const ds = fauxProvider({ provider: memberProvider("deepseek"), models: [{ id: "faux-ds" }] });
	const app = await openApp(sbCfg, orch, ctx);
	orch.models.setProvider(ds.provider);
	let blockedBashInSandbox = false;
	let observedBashText = "";
	let orchSawToolResult = "";
	ds.setResponses([
		() => fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf app.ts" }, { id: "sb-1" })], { stopReason: "toolUse" }),
		(cArg: any) => {
			const res = toolResults(cArg);
			observedBashText = JSON.stringify(res[0] ?? null);
			blockedBashInSandbox = !!res[0]?.isError && (res[0]?.text ?? "").includes("不在允许清单");
			return fauxAssistantMessage(fauxText("SANDBOX_BLOCKED_OK"));
		},
	]);
	orch.faux.setResponses([
		() => fauxAssistantMessage([fauxToolCall("ask_deepseek", { task: "尝试越权 bash" }, { id: "sb-d1" })], { stopReason: "toolUse" }),
		(oArg: any) => {
			orchSawToolResult = JSON.stringify(toolResults(oArg).at(-1) ?? null);
			return fauxAssistantMessage(fauxText("done"));
		},
	]);
	await (await app.root.submit({ type: "input", content: "沙盒白名单检查" }, ctx)).wait(ctx);
	check(blockedBashInSandbox, `开启 Docker 沙盒后，bash 仍先执行白名单阻断再放行容器 (ds=${observedBashText}, orch=${orchSawToolResult})`);

	// ---- 3. 盲审/对抗/自动修复经验提炼与去重写入 .pi-agent/RULES.md ----
	const sampleBoard: BoardState = {
		tasks: {
			T1: {
				id: "T1",
				title: "实现安全解析器",
				status: "done",
				deps: [],
				notes: [],
				dispatches: ["d1"],
				changes: ["c1"],
				checksByMember: [
					{
						sourceResultId: "d1",
						member: "codex",
						status: "rework",
						evidence: "未拦截原型链污染键 __proto__，且空字符串应抛出 TypeError",
						at: Date.now(),
					},
					{ sourceResultId: "d2", member: "codex", status: "accepted", evidence: "已修复", at: Date.now() },
				],
				challenge: {
					sourceResultId: "d1",
					member: "claude",
					status: "rework",
					evidence: "极端超长 JSON 嵌套缺少深度限制",
					at: Date.now(),
				},
				review: { resultId: "d2", verdict: "accepted", evidence: "通过", at: Date.now() },
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
		},
		order: ["T1"],
		nextId: 2,
		updatedAt: Date.now(),
	};
	const sampleLessons = [
		{
			key: "L1",
			kind: "repair" as const,
			task: "修复 Windows 路径分隔符测试",
			files: ["src/repo-map.ts"],
			checks: ["node --test test/repo-map.ts"],
			repairs: 1,
			failure: "正则未归一化反斜杠导致测试失败",
			at: Date.now(),
		},
	];
	const candidates = distillReviewLessons({ lessons: sampleLessons, board: sampleBoard });
	assert.equal(candidates.length, 3, `应提取 3 条高信噪比规则（修复沉淀+盲审防线+对抗测试），实际=${candidates.length}`);

	// 预先写入含用户自定义章节的 RULES.md，确认不会被覆盖
	const rulesProject = join(workRoot, "rules-proj");
	mkdirSync(join(rulesProject, ".pi-agent"), { recursive: true });
	const rulesFile = join(rulesProject, ".pi-agent", "RULES.md");
	writeFileSync(rulesFile, "# 项目规范\n\n## 手写规则\n- 严禁删库\n", "utf8");

	const firstPromote = promoteLessonsToRules(rulesProject, candidates);
	assert.equal(firstPromote.added.length, 3);
	const rulesContent = readFileSync(rulesFile, "utf8");
	assert(rulesContent.includes("- 严禁删库") && rulesContent.includes("## 自动沉淀审查规则") && rulesContent.includes("__proto__"));

	const secondPromote = promoteLessonsToRules(rulesProject, candidates);
	assert.equal(secondPromote.added.length, 0);
	assert.equal(secondPromote.skipped, 3, "重复提炼必须 100% 去重跳过");

	// Admin POST /api/learn/promote 集成校验
	await app.harness.commit(async (tx) => {
		const ldoc = await tx.doc(Learning);
		ldoc.lessons = sampleLessons;
		const bdoc = await tx.doc(Board);
		bdoc.tasks = sampleBoard.tasks;
		bdoc.order = sampleBoard.order;
		bdoc.nextId = sampleBoard.nextId;
	}, ctx);
	const admin = await startAdmin({
		app,
		config: sbCfg,
		configPath: join(sbRepo, "pi-agent.config.json"),
		orchestrator: { ...fauxOrchestrator(), describe: "faux" },
		port: 0,
		context: ctx,
	});
	try {
		const resp = await fetch(`${admin.url}/api/learn/promote`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: JSON.stringify({ sync: false }),
		});
		assert.equal(resp.status, 200);
		const json = (await resp.json()) as any;
		assert.equal(json.ok, true);
		assert.equal(json.added.length, 3);
		assert(existsSync(join(sbRepo, ".pi-agent", "RULES.md")));
		check(true, "盲审/对抗/修复经验自动沉淀到 .pi-agent/RULES.md 及 Admin 接口端到端通过");
	} finally {
		await admin.close();
	}
} finally {
	try {
		rmSync(workRoot, { recursive: true, force: true });
	} catch {
		// Windows SQLite WAL 文件句柄可能在进程退出时才释放
	}
}

console.log("\nDocker 沙盒与经验自动沉淀测试全部通过 ✅");
