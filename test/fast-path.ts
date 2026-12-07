// 自适应快慢路径测试：干净工作区免 snapshot、总调度只读直查、readonly 免建 worktree、/fast 单跳快路与自动升级。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { startAdmin } from "../src/admin.ts";
import { memberProvider } from "../src/api-member.ts";
import { snapshot } from "../src/git.ts";
import { check, fauxOrchestrator, testConfig, toolResults } from "./helpers.ts";
import { getWorkflowGuide, WORKFLOW_GUIDES, type WorkflowGuideTopic } from "../src/workflow-guides.ts";
import { detectModelFamily, isSameModelFamily, runAdversarialProbe, verifyCheckerVerdictWithProbe } from "../src/task-workflow.ts";
import { rankRaceCandidates } from "../src/tools.ts";
import { formatBlindReviewCard, formatRaceCard, formatRouteCard } from "../src/workbench-cards.ts";

const context = BACKGROUND_CONTEXT;
const toolNames = (ctx: any): string[] =>
	ctx.messages.filter((m: any) => m.role === "system").flatMap((m: any) => (m.toolsAdded ?? []).map((t: any) => t.name));

const config = testConfig();
const repo = config.workdir;
const runGit = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();
writeFileSync(join(repo, "app.ts"), "export const version = 1;\nexport function greet(name: string) { return `hi ${name}`; }\n");
writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.sqlite*\ncalls.jsonl\nworktrees/\n");
runGit("init", "-q");
runGit("add", "-A");
runGit("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
const head = runGit("rev-parse", "HEAD");

// 1. 干净工作区 snapshot() 直接返回 HEAD；脏工作区仍生成独立快照提交
const cleanSnap = await snapshot(repo);
check(cleanSnap === head, "干净工作区 snapshot() 直接复用 HEAD，跳过临时索引扫描");

writeFileSync(join(repo, "dirty.txt"), "uncommitted\n", "utf8");
const dirtySnap = await snapshot(repo);
check(dirtySnap !== head, "存在未跟踪文件时 snapshot() 仍生成独立快照提交");
rmSync(join(repo, "dirty.txt"));

// 2. 配置 DeepSeek API 成员 + faux 总控
config.agents.deepseek.models = [{ id: "faux-ds", tier: "economy", note: "编码", price: { input: 0.1, output: 0.2 } }];
config.agents.deepseek.defaultModel = "faux-ds";
process.env.DEEPSEEK_API_KEY = "test-placeholder-not-a-real-key";

const orch = fauxOrchestrator();
const app = await openApp(config, orch, context);
const ds = fauxProvider({ provider: memberProvider("deepseek"), models: [{ id: "faux-ds" }] });
orch.models.setProvider(ds.provider);
config.agents.codex.models = [{ id: "faux-codex", tier: "standard", note: "盲审" }];
config.agents.codex.defaultModel = "faux-codex";
config.agents.codex.enabled = true;
const cx = fauxProvider({ provider: memberProvider("codex"), models: [{ id: "faux-codex" }] });
orch.models.setProvider(cx.provider);

try {
	// 3. 总调度具备 5 个只读代码感知工具（无 write/edit/bash），0 派工直接回答仓库问题
	let orchTools: string[] = [];
	let seenSystemText = "";
	orch.faux.setResponses([
		(ctx: any) => {
			orchTools = toolNames(ctx);
			seenSystemText = (ctx.messages ?? [])
				.filter((m: any) => m.role === "system")
				.map((m: any) => {
					const { toolsAdded: _ta, ...rest } = m;
					return JSON.stringify(rest);
				})
				.join("\n");
			return fauxAssistantMessage([fauxToolCall("outline_file", { path: "app.ts" }, { id: "ro-1" })], { stopReason: "toolUse" });
		},
		() => fauxAssistantMessage(fauxText("app.ts 定义了 version 和 greet 函数（只读直查完成）。")),
	]);
	const beforeChanges = app.changes.list().length;
	await (await app.root.submit({ type: "input", content: "app.ts 里定义了什么？" }, context)).wait(context);
	check(["list_files", "search_code", "git_diff", "outline_file", "find_symbol", "route_coding_task"].every((t) => orchTools.includes(t)), "总调度具备 5 个只读代码感知工具与 route_coding_task 路由器");
	check(!orchTools.includes("write") && !orchTools.includes("edit") && !orchTools.includes("bash"), "总调度仍严格禁止 write/edit/bash 写入工具");
	check(app.changes.list().length === beforeChanges, "总调度只读直查 0 派工、0 worktree 创建");

	// 4. ask_deepseek({ readonly: true }) 免建 worktree 且物理拦截 write 操作
	let blockedWriteText = "";
	orch.faux.setResponses([
		() => fauxAssistantMessage([fauxToolCall("ask_deepseek", { task: "只读检查 app.ts", readonly: true }, { id: "ro-ask-1" })], { stopReason: "toolUse" }),
		() => fauxAssistantMessage(fauxText("只读审查完成。")),
	]);
	ds.setResponses([
		() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "hacked" }, { id: "mw-1" })], { stopReason: "toolUse" }),
		(ctx: any) => {
			const last = ctx.messages.at(-1);
			blockedWriteText = Array.isArray(last?.content) ? last.content.map((b: any) => b.text ?? "").join("") : String(last?.content ?? "");
			return fauxAssistantMessage(fauxText("已只读查看 app.ts。"));
		},
	]);
	await (await app.root.submit({ type: "input", content: "让 DeepSeek 只读看一下 app.ts" }, context)).wait(context);
	check(blockedWriteText.includes("只读模式"), "readonly:true 派工在工具层物理拦截 API 成员的 write 操作");
	check(app.changes.list().length === beforeChanges, "readonly:true 派工未创建新 worktree 或改动分支");

	// 5. app.fastDispatch：零总调度往返直通成员，单文件改动直接弹窗 confirmApply 并一键合并
	let confirmPrompts = 0;
	app.confirmApply = async (req) => {
		confirmPrompts++;
		return { approvedIds: req.items.map((item) => item.id) };
	};
	let fastPromptSawPreload = false;
	ds.setResponses([
		(ctx: any) => {
			const msgText = (ctx.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")).join("\n");
			fastPromptSawPreload = msgText.includes("【快路预读取目标文件") && msgText.includes("export const version = 1");
			return fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 2;\nexport function greet(name: string) { return `hello ${name}`; }\n" }, { id: "fp-1" })], { stopReason: "toolUse" });
		},
		() => fauxAssistantMessage(fauxText("已将 version 升级到 2。")),
	]);
	const fast1 = await app.fastDispatch(app.root.id, "把 app.ts 的 version 改成 2", { member: "deepseek" });
	check(fast1.member === "deepseek" && !fast1.escalated && fast1.filesCount === 1, "fastDispatch 单文件改动不触发升级（filesCount=1）");
	check(fastPromptSawPreload, "fastDispatch 自动预读取并内联任务提及的目标文件，省略首轮 read/list_files");
	check(confirmPrompts === 1 && fast1.applied === true, "fastDispatch 单文件改动直接弹出 confirmApply 并一键合并到主目录");
	check(readFileSync(join(repo, "app.ts"), "utf8").includes("version = 2"), "主目录 app.ts 已反映快路合并结果");

	// 6. app.fastDispatch：修改超过 2 个文件时自动升级（escalated=true），不自动弹窗合并，保留在隔离分支
	ds.setResponses([
		() => fauxAssistantMessage([
			fauxToolCall("write", { path: "f1.ts", content: "export const a = 1;\n" }, { id: "fp-e1" }),
			fauxToolCall("write", { path: "f2.ts", content: "export const b = 2;\n" }, { id: "fp-e2" }),
			fauxToolCall("write", { path: "f3.ts", content: "export const c = 3;\n" }, { id: "fp-e3" }),
		], { stopReason: "toolUse" }),
		() => fauxAssistantMessage(fauxText("新建了 3 个文件。")),
	]);
	const fast2 = await app.fastDispatch(app.root.id, "新增 f1/f2/f3 三个模块", { member: "deepseek" });
	check(fast2.filesCount === 3 && fast2.escalated === true, "fastDispatch 改动超过 2 个文件时自动升级（escalated=true）");
	check(confirmPrompts === 1 && fast2.applied === undefined, "自动升级后不跳过审查直接弹合并，改动安全保留在独立分支");
	check(fast2.result.text.includes("快路自动升级"), "返回文本包含明确的快路自动升级提示");

	// 7. Progressive Disclosure：瘦身后系统提示 + 延迟工具加载（首轮隐藏高阶工具 + 尾部追加保前缀缓存）
	let loadedGuideText = "";
	let turn1Tools: string[] = [];
	let turn2Tools: string[] = [];
	orch.faux.setResponses([
		(ctx: any) => {
			turn1Tools = toolNames(ctx);
			return fauxAssistantMessage([fauxToolCall("get_workflow_guide", { topic: "git" }, { id: "gd-1" })], { stopReason: "toolUse" });
		},
		(ctx: any) => {
			turn2Tools = toolNames(ctx);
			loadedGuideText = String(toolResults(ctx).at(-1)?.text ?? "");
			return fauxAssistantMessage(fauxText("已按需获取 Git 细则并加载 repo_git。"));
		},
	]);
	await (await app.root.submit({ type: "input", content: "查一下 Git 规范和分支推送规则" }, context)).wait(context);
	check(seenSystemText.includes("get_workflow_guide") && !seenSystemText.includes("5g.") && seenSystemText.length < 4800, `总控常驻系统提示文本已瘦身至 ${seenSystemText.length} 字符（Progressive Disclosure）`);
	check(
		!turn1Tools.includes("repo_git") &&
			!turn1Tools.includes("recover_task") &&
			!turn1Tools.includes("repair_integration") &&
			!turn1Tools.includes("list_jobs") &&
			!turn1Tools.includes("cancel_job") &&
			!turn1Tools.includes("post_board_message") &&
			!turn1Tools.includes("save_handoff") &&
			!turn1Tools.includes("check_diagnostics") &&
			turn1Tools.length <= 24,
		`首轮工具集已延迟隐藏 9 个高阶工具（常驻 ${turn1Tools.length} 个），节省 Prompt Token`,
	);
	check(
		turn2Tools.at(-1) === "repo_git" && JSON.stringify(turn2Tools.slice(0, turn1Tools.length)) === JSON.stringify(turn1Tools),
		"get_workflow_guide(git) 尾部追加 repo_git 且原有工具前缀顺序 100% 不变（Prefix Cache 友好）",
	);
	check(loadedGuideText.includes("repo_git"), "get_workflow_guide 按需加载 Git 细则");
	for (const topic of Object.keys(WORKFLOW_GUIDES) as WorkflowGuideTopic[]) {
		const g = getWorkflowGuide(topic);
		check(g.includes(WORKFLOW_GUIDES[topic].title), `工作流指南主题 ${topic} 可正常按需提取`);
	}

	// 7b. 零 Token route_coding_task 工具调用 + fastDispatch({ autoRoute: true }) 自动升级拦截
	let routeToolText = "";
	orch.faux.setResponses([
		() => fauxAssistantMessage([fauxToolCall("route_coding_task", { task: "把 app.ts 的 version 改成 9", budget_mode: "balanced" }, { id: "rt-1" })], { stopReason: "toolUse" }),
		(ctx: any) => {
			routeToolText = String(toolResults(ctx).at(-1)?.text ?? "");
			return fauxAssistantMessage(fauxText("已完成零 Token 路由评估。"));
		},
	]);
	await (await app.root.submit({ type: "input", content: "评估一下修改 app.ts 的路由策略" }, context)).wait(context);
	check(routeToolText.includes("[Ego-Graph Zero-Token Route]"), "route_coding_task 工具可在 0 成员调用下输出结构化路由建议");

	mkdirSync(join(repo, "src", "auth"), { recursive: true });
	mkdirSync(join(repo, "src", "db"), { recursive: true });
	mkdirSync(join(repo, "test"), { recursive: true });
	writeFileSync(join(repo, "src", "db", "users.ts"), "export const users = [];\n");
	writeFileSync(join(repo, "src", "auth", "session.ts"), "import { users } from '../db/users.ts'; export const s = users.length;\n");
	writeFileSync(join(repo, "test", "auth.test.ts"), "import { s } from '../src/auth/session.ts'; console.log(s);\n");
	ds.setResponses([]);
	const autoEsc = await app.fastDispatch(
		app.root.id,
		"跨模块重构 src/auth/session.ts 与 src/db/users.ts 的并发事务回滚，禁止破坏兼容性并补充 integration test",
		{ member: "deepseek", autoRoute: true, budgetMode: "quality" },
	);
	check(
		autoEsc.escalated === true && autoEsc.filesCount === 0 && autoEsc.routing?.route === "full_orchestration",
		`fastDispatch({ autoRoute: true }) 命中高风险跨模块任务时直接拦截升级且零成员开销 (got route=${autoEsc.routing?.route})`,
	);

	// 8. 轻量盲审快路（fastDispatch blindReview: true）：独立干净上下文防迎合 + 返工收敛 + block 阻断合并
	// 注：准备具备 coder(deepseek) + reviewer(codex) 的轻量配置
	const revCfg = testConfig(repo);
	revCfg.agents.deepseek = config.agents.deepseek;
	revCfg.agents.codex = {
		enabled: true,
		name: "Codex",
		description: "盲审成员",
		workspace: "code",
		extraArgs: [],
		models: [{ id: "faux-codex", tier: "standard" }],
		defaultModel: "faux-codex",
		timeoutMinutes: 1,
		maxOutputChars: 8000,
		api: { type: "openai-compatible", baseUrl: "http://fixture.invalid", apiKeyEnv: ["OPENAI_API_KEY"], tools: ["read"], bash: "off", bashAllow: [], maxTurns: 4, maxTokens: 4096 },
	};
	process.env.OPENAI_API_KEY = "test-placeholder-not-a-real-key";
	const revApp = await openApp(revCfg, orch, context);
	orch.models.setProvider(ds.provider);
	orch.models.setProvider(cx.provider);
	let revApplyPrompts = 0;
	revApp.confirmApply = async (req) => {
		revApplyPrompts++;
		return { approvedIds: req.items.map((x) => x.id) };
	};
	try {
		mkdirSync(join(repo, ".pi-agent"), { recursive: true });
		writeFileSync(join(repo, ".pi-agent", "review-rules.md"), "- CUSTOM_RULE_INVARIANT: 禁止删除公共导出函数 greet\n");
		const coderProseMarker = "CODER_SECRET_PROSE_NEVER_SHOWN_TO_BLIND_REVIEWER";
		let reviewerSawProse = false;
		let reviewerSawDiff = false;
		let reviewerSawProjectRules = false;
		ds.setResponses([
			() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 3;\n" }, { id: "br-c1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxText(`初稿完成（${coderProseMarker}）。`)),
			() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 4;\nexport function greet(name: string) { return `hi ${name}`; }\n" }, { id: "br-c2" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxText("已补回 greet 并升级 version=4。")),
		]);
		cx.setResponses([
			(ctx: any) => {
				const allText = (ctx.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")).join("\n");
				if (allText.includes(coderProseMarker)) reviewerSawProse = true;
				if (allText.includes("git_diff")) reviewerSawDiff = true;
				if (allText.includes("CUSTOM_RULE_INVARIANT")) reviewerSawProjectRules = true;
				const cidMatch = allText.match(/"result_id":"(fast:[^"]+)"/);
				return fauxAssistantMessage(fauxText(JSON.stringify({ verdict: "rework", result_id: cidMatch?.[1] ?? "fast:0", evidence: "遗漏了 greet 导出函数" })));
			},
			(ctx: any) => {
				const allText = (ctx.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")).join("\n");
				const cidMatch = allText.match(/"result_id":"(fast:[^"]+)"/);
				return fauxAssistantMessage(fauxText(JSON.stringify({ verdict: "accept", result_id: cidMatch?.[1] ?? "fast:0", evidence: "version=4 与 greet 已完整保留" })));
			},
		]);
		const brOk = await revApp.fastDispatch(revApp.root.id, "更新 app.ts version 到 4", {
			member: "deepseek",
			blindReview: true,
			reviewer: "codex",
			maxReworks: 1,
		});
		check(!reviewerSawProse && reviewerSawDiff, "轻量盲审快路仅传客观 git_diff，绝不透传执行者自述（消除迎合偏见）");
		check(reviewerSawProjectRules, "项目级 .pi-agent/review-rules.md 自动注入盲审员审查清单");
		check(brOk.blindReview?.verdict === "accept" && brOk.blindReview.reworks === 1, `轻量盲审快路支持驳回返工 1 次后复审通过 (got: ${JSON.stringify(brOk.blindReview)}, result=${brOk.result.text.slice(0, 120)})`);
		check(revApplyPrompts === 1 && brOk.applied === true && readFileSync(join(repo, "app.ts"), "utf8").includes("version = 4"), "轻量盲审通过后直接弹出 confirmApply 并合入最终修复版本");

		// 盲审 block 时绝不触发自动合并确认
		ds.setResponses([
			() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = -1;\n" }, { id: "br-b1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxText("改成了 -1。")),
		]);
		cx.setResponses([
			(ctx: any) => {
				const allText = (ctx.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")).join("\n");
				const cidMatch = allText.match(/"result_id":"(fast:[^"]+)"/);
				return fauxAssistantMessage(fauxText(JSON.stringify({ verdict: "block", result_id: cidMatch?.[1] ?? "fast:0", evidence: "非法负数版本号" })));
			},
		]);
		const brBlock = await revApp.fastDispatch(revApp.root.id, "改 version", {
			member: "deepseek",
			blindReview: true,
			reviewer: "codex",
			maxReworks: 0,
		});
		check(brBlock.blindReview?.verdict === "block" && brBlock.escalated === true && revApplyPrompts === 1 && brBlock.applied === undefined, "轻量盲审判定 block 时自动升级拦截，禁止跳过直接弹出合并");
	} finally {
		await revApp.harness.close(context);
		delete process.env.OPENAI_API_KEY;
	}

	// 9. 同源模型家族检测 + 可执行只读反例探针验证（单元 + 端到端集成）
	check(detectModelFamily("deepseek-chat") === "deepseek" && detectModelFamily("claude-sonnet-4-6") === "claude", "detectModelFamily 准确识别主流模型家族");
	check(isSameModelFamily("deepseek-chat", "deepseek-reasoner") === true && isSameModelFamily("deepseek-chat", "claude-sonnet-4-6") === false, "isSameModelFamily 准确识别同源与异构模型组合");

	const acceptWithFailProbe = verifyCheckerVerdictWithProbe(
		{
			verdict: "accept",
			result_id: "fast:test",
			evidence: "表面看似通过",
			probe: { lang: "node", code: "import assert from 'node:assert/strict'; import { version } from './app.ts'; function checkVer(v) { assert.equal(v, 999); } checkVer(version);" },
		},
		repo,
	);
	check(
		acceptWithFailProbe.verdict === "rework" && acceptWithFailProbe.evidence.includes("可执行反例推翻 accept"),
		`当 accept 裁决附带的可执行反例探针实际失败时，Harness 强制翻转为 rework (${acceptWithFailProbe.verdict})`,
	);

	const reworkWithPassProbe = verifyCheckerVerdictWithProbe(
		{
			verdict: "rework",
			result_id: "fast:test2",
			evidence: "怀疑返回值不是数字",
			probe: { lang: "node", code: "import assert from 'node:assert/strict'; import { version } from './app.ts'; assert.equal(typeof version, 'number');" },
		},
		repo,
	);
	check(reworkWithPassProbe.verdict === "rework" && reworkWithPassProbe.evidence.includes("反例探针退出码 0，未复现该假设缺陷"), "探针退出码 0 时如实标注未复现并保留其余意见");

	const unsafeProbe = runAdversarialProbe(repo, { lang: "node", code: "import { writeFileSync } from 'node:fs'; writeFileSync('pwned.txt', '1');" });
	check(unsafeProbe.status === "rejected_unsafe", "包含写入/删改/外联的探针被安全拦截（rejected_unsafe）");

	const sameFamCfg = testConfig(repo);
	sameFamCfg.agents.deepseek = {
		enabled: true,
		name: "DeepSeekCoder",
		description: "编码",
		workspace: "code",
		extraArgs: [],
		models: [{ id: "deepseek-chat", tier: "economy" }],
		defaultModel: "deepseek-chat",
		timeoutMinutes: 1,
		maxOutputChars: 8000,
		api: { type: "openai-compatible", baseUrl: "http://fixture.invalid", apiKeyEnv: ["DEEPSEEK_API_KEY"], tools: ["read", "write"], bash: "off", bashAllow: [], maxTurns: 4, maxTokens: 4096 },
	};
	sameFamCfg.agents.codex = {
		enabled: true,
		name: "DeepSeekAuditor",
		description: "同源审查",
		workspace: "code",
		extraArgs: [],
		models: [{ id: "deepseek-reasoner", tier: "standard" }],
		defaultModel: "deepseek-reasoner",
		timeoutMinutes: 1,
		maxOutputChars: 8000,
		api: { type: "openai-compatible", baseUrl: "http://fixture.invalid", apiKeyEnv: ["OPENAI_API_KEY"], tools: ["read"], bash: "off", bashAllow: [], maxTurns: 4, maxTokens: 4096 },
	};
	process.env.OPENAI_API_KEY = "test-placeholder-not-a-real-key";
	const dsChat = fauxProvider({ provider: memberProvider("deepseek"), models: [{ id: "deepseek-chat" }] });
	const dsAuditor = fauxProvider({ provider: memberProvider("codex"), models: [{ id: "deepseek-reasoner" }] });
	const sameFamApp = await openApp(sameFamCfg, orch, context);
	orch.models.setProvider(dsChat.provider);
	orch.models.setProvider(dsAuditor.provider);
	let sameFamApplyPrompts = 0;
	sameFamApp.confirmApply = async (req) => {
		sameFamApplyPrompts++;
		return { approvedIds: req.items.map((x) => x.id) };
	};
	try {
		let sawSameFamilyWarning = false;
		dsChat.setResponses([
			() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 5;\n" }, { id: "sf-c1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxText("已将 version 改为 5。")),
		]);
		dsAuditor.setResponses([
			(ctx: any) => {
				const allText = (ctx.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")).join("\n");
				sawSameFamilyWarning = allText.includes("同源对抗模式");
				const cidMatch = allText.match(/"result_id":"(fast:[^"]+)"/);
				return fauxAssistantMessage(
					fauxText(
						JSON.stringify({
							verdict: "accept",
							result_id: cidMatch?.[1] ?? "fast:0",
							evidence: "先尝试给通过但附带边界断言探针",
							probe: { lang: "node", code: "import assert from 'node:assert/strict'; import { version } from './app.ts'; assert.equal(version, 999);" },
						}),
					),
				);
			},
		]);
		const sfOutcome = await sameFamApp.fastDispatch(sameFamApp.root.id, "升级 app.ts version", {
			member: "deepseek",
			blindReview: true,
			reviewer: "codex",
			maxReworks: 0,
		});
		check(sawSameFamilyWarning, "检测到执行者与盲审同属 deepseek 家族时自动激活同源对抗模式提示");
		check(
			sfOutcome.blindReview?.verdict === "rework" && sfOutcome.blindReview.evidence.includes("可执行反例推翻 accept") && sfOutcome.escalated === true && sameFamApplyPrompts === 0,
			`同源盲审端到端触发可执行反例翻转为 rework 并拦截误合并 (verdict=${sfOutcome.blindReview?.verdict})`,
		);
	} finally {
		await sameFamApp.harness.close(context);
		delete process.env.OPENAI_API_KEY;
	}

	// 10. 并行 Best-of-N 隔离竞速（rankRaceCandidates 排序 + app.raceDispatch 端到端胜出与落选清理）
	{
		const rankedPass = rankRaceCandidates([
			{ index: 0, member: "claude", isError: false, changeId: "c-fail", filesCount: 1, add: 1, del: 0, checksConfigured: true, verificationPassed: false, summary: "fail" },
			{ index: 1, member: "codex", isError: false, changeId: "c-bloat", filesCount: 1, add: 40, del: 15, checksConfigured: true, verificationPassed: true, costUsd: 0.01, summary: "bloat" },
			{ index: 2, member: "gemini", isError: false, changeId: "c-min", filesCount: 1, add: 2, del: 1, checksConfigured: true, verificationPassed: true, costUsd: 0.02, summary: "minimal" },
		]);
		check(
			rankedPass.winner?.changeId === "c-min" && rankedPass.ranked[1]?.changeId === "c-bloat" && rankedPass.ranked[2]?.changeId === "c-fail",
			"rankRaceCandidates 优先选中验收通过且 Diff 最小的非空候选，淘汰大改与未通过候选",
		);
		const rankedNone = rankRaceCandidates([
			{ index: 0, member: "claude", isError: true, changeId: "c-err", filesCount: 1, add: 1, del: 0, checksConfigured: false, summary: "err" },
			{ index: 1, member: "codex", isError: false, filesCount: 0, add: 0, del: 0, checksConfigured: false, summary: "empty" },
		]);
		check(rankedNone.winner === undefined, "所有候选均报错或空改动时，rankRaceCandidates 不强行选出 winner");
	}

	const raceCfg = testConfig(repo);
	raceCfg.autonomy.enabled = true;
	raceCfg.autonomy.maxRepairAttempts = 0;
	raceCfg.autonomy.checks = [
		{
			name: "verify-app-fixed",
			command: "node",
			args: ["-e", "const fs=require('node:fs'); if(!fs.readFileSync('app.ts','utf8').includes('version = 9')) process.exit(1)"],
			timeoutSeconds: 15,
		},
	];
	raceCfg.agents.deepseek = {
		enabled: true,
		name: "CandidateA",
		description: "编码候选 A",
		workspace: "code",
		extraArgs: [],
		models: [{ id: "race-a", tier: "economy" }],
		defaultModel: "race-a",
		timeoutMinutes: 1,
		maxOutputChars: 8000,
		api: { type: "openai-compatible", baseUrl: "http://fixture.invalid", apiKeyEnv: ["DEEPSEEK_API_KEY"], tools: ["read", "write"], bash: "off", bashAllow: [], maxTurns: 4, maxTokens: 4096 },
	};
	raceCfg.agents.codex = {
		enabled: true,
		name: "CandidateB",
		description: "编码候选 B",
		workspace: "code",
		extraArgs: [],
		models: [{ id: "race-b", tier: "standard" }],
		defaultModel: "race-b",
		timeoutMinutes: 1,
		maxOutputChars: 8000,
		api: { type: "openai-compatible", baseUrl: "http://fixture.invalid", apiKeyEnv: ["OPENAI_API_KEY"], tools: ["read", "write"], bash: "off", bashAllow: [], maxTurns: 4, maxTokens: 4096 },
	};
	process.env.OPENAI_API_KEY = "test-placeholder-not-a-real-key";
	const raceProvA = fauxProvider({ provider: memberProvider("deepseek"), models: [{ id: "race-a" }] });
	const raceProvB = fauxProvider({ provider: memberProvider("codex"), models: [{ id: "race-b" }] });
	const raceApp = await openApp(raceCfg, orch, context);
	orch.models.setProvider(raceProvA.provider);
	orch.models.setProvider(raceProvB.provider);
	try {
		raceProvA.setResponses([
			() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 0;\nexport function broken() { return true; }\n" }, { id: "rc-a1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxText("候选 A 写入 version = 0。")),
		]);
		raceProvB.setResponses([
			() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 9;\nexport function greet(name: string) { return `hi ${name}`; }\n" }, { id: "rc-b1" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage(fauxText("候选 B 写入 version = 9。")),
		]);
		const mainBeforeRace = readFileSync(join(repo, "app.ts"), "utf8");
		const raceOut = await raceApp.raceDispatch(raceApp.root.id, "Update app.ts version to 9", {
			candidates: [
				{ member: "deepseek", hint: "approach A" },
				{ member: "codex", hint: "approach B" },
			],
			dropLosers: true,
		});
		const loser = raceOut.ranked.find((c) => c.member === "deepseek");
		const winnerChange = raceOut.winner?.changeId ? raceApp.changes.get(raceOut.winner.changeId) : undefined;
		const loserChange = loser?.changeId ? raceApp.changes.get(loser.changeId) : undefined;
		check(
			raceOut.winner?.member === "codex" && raceOut.winner?.verificationPassed === true,
			`raceDispatch 选中通过自动验收的候选 codex（winner=${raceOut.winner?.member}, verified=${raceOut.winner?.verificationPassed}）`,
		);
		check(
			raceOut.droppedIds.length === 1 && loserChange?.status === "dropped" && winnerChange?.status === "pending",
			`dropLosers 自动清理落选 worktree（dropped=${raceOut.droppedIds.length}, loserStatus=${loserChange?.status}）并保留胜者待 /apply（winnerStatus=${winnerChange?.status}）`,
		);
		check(
			readFileSync(join(repo, "app.ts"), "utf8") === mainBeforeRace,
			"并行竞速胜出后不绕过人工合并闸门，主工作区保持原状",
		);

		// 11. 终端结构化展示卡片 + 独立工作台标准只读数据接口（lemma.workbench.v1）
		const routeCardText = formatRouteCard({
			route: "fast_path_blind_review",
			complexityScore: 0.62,
			budgetMode: "balanced",
			reasons: ["涉及跨文件依赖"],
			riskSignals: ["cross_module"],
			astProbe: { cyclomaticDensity: 0.35, maxNestingNorm: 0.25 },
		}, { plain: true });
		check(routeCardText.includes("[V3 零 Token 路由]") && routeCardText.includes("[fast_path_blind_review]") && routeCardText.includes("score=0.620"), "formatRouteCard 渲染结构化路由框与关键指标");

		const reviewCardText = formatBlindReviewCard({
			member: "codex",
			verdict: "rework",
			reworks: 1,
			evidence: "同源对抗：可执行反例推翻 accept",
			sameModelFamily: true,
			probeTriggered: true,
			changeId: "abc123",
		}, { plain: true });
		check(reviewCardText.includes("[黑盒盲审]") && reviewCardText.includes("[REWORK]") && reviewCardText.includes("同源对抗") && reviewCardText.includes("可执行反例"), "formatBlindReviewCard 突出同源对抗、可执行反例与裁决状态");

		const raceCardText = formatRaceCard({
			winnerChangeId: raceOut.winner?.changeId ?? null,
			droppedIds: raceOut.droppedIds,
			candidates: raceOut.ranked,
		}, { plain: true });
		check(raceCardText.includes("[并行 Best-of-N 竞速]") && raceCardText.includes("WINNER") && raceCardText.includes("DROPPED") && raceCardText.includes("/apply"), "formatRaceCard 渲染对齐竞速对比表与审批指引");

		const cards = raceApp.jobs.recentCards();
		check(cards.some((c) => c.kind === "race" && c.winnerChangeId === raceOut.winner?.changeId), "JobHub 记录并行竞速结构化卡片事件");

		const wbAdmin = await startAdmin({
			app: raceApp,
			config: raceCfg,
			configPath: "test-only.json",
			orchestrator: { ...orch, describe: "faux" },
			port: 0,
			context,
		});
		try {
			const snapRes = await fetch(`${wbAdmin.url}/api/workbench/snapshot`);
			const snapJson = await snapRes.json() as any;
			check(
				snapRes.status === 200 && snapJson.schema === "lemma.workbench.v1" && snapJson.races.length >= 1 && snapJson.changes.length >= 1,
				`GET /api/workbench/snapshot 返回标准 lemma.workbench.v1 数据契约（races=${snapJson.races.length}, changes=${snapJson.changes.length}）`,
			);
			const winId = raceOut.winner!.changeId!;
			const chRes = await fetch(`${wbAdmin.url}/api/workbench/changes/${encodeURIComponent(winId)}`);
			const chJson = await chRes.json() as any;
			check(
				chRes.status === 200 && chJson.schema === "lemma.workbench.v1" && chJson.change?.id === winId && typeof chJson.diff?.text === "string" && chJson.diff.text.includes("version = 9"),
				"GET /api/workbench/changes/:id 返回完整改动详情、质量摘要与客观 Diff",
			);

			const wsRes = await fetch(`${wbAdmin.url}/workspace`);
			const wsHtml = await wsRes.text();
			check(
				wsRes.status === 200 && wsHtml.includes("Lemma Workspace") && wsHtml.includes("/js/workspace.js"),
				"GET /workspace 返回独立可视化研发外壳页面",
			);

			const evilRunRes = await fetch(`${wbAdmin.url}/api/workbench/run`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: "https://evil.example" },
				body: JSON.stringify({ mode: "auto", task: "x" }),
			});
			check(evilRunRes.status === 403, "POST /api/workbench/run 拒绝跨站 Origin 请求 (403)");

			const emptyRunRes = await fetch(`${wbAdmin.url}/api/workbench/run`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "auto", task: "   ", expectedSession: "default" }),
			});
			check(emptyRunRes.status === 400, "POST /api/workbench/run 拦截空任务提交 (400)");

			raceProvA.setResponses([
				() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 0;\n" }, { id: "rc-a2" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage(fauxText("A failed")),
			]);
			raceProvB.setResponses([
				() => fauxAssistantMessage([fauxToolCall("write", { path: "app.ts", content: "export const version = 9;\nexport function greet(name: string) { return `hi ${name}`; }\n" }, { id: "rc-b2" })], { stopReason: "toolUse" }),
				() => fauxAssistantMessage(fauxText("B passed")),
			]);
			const apiRaceRes = await fetch(`${wbAdmin.url}/api/workbench/run`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					mode: "race",
					task: "Update app.ts version to 9",
					candidates: [{ member: "deepseek" }, { member: "codex" }],
					expectedSession: "default",
				}),
			});
			const apiRaceJson = await apiRaceRes.json() as any;
			check(
				apiRaceRes.status === 200 && apiRaceJson.ok === true && apiRaceJson.outcome?.winner?.member === "codex",
				`POST /api/workbench/run(mode=race) 端到端完成竞速并选出 winner=${apiRaceJson.outcome?.winner?.member}`,
			);

			const expJsonRes = await fetch(`${wbAdmin.url}/api/workbench/export?format=json`);
			const expJson = await expJsonRes.json() as any;
			check(
				expJsonRes.status === 200 && expJson.schema === "lemma.session.v1" && expJson.cards?.races?.length >= 1 && expJson.changes?.length >= 1,
				`GET /api/workbench/export?format=json 返回可移植 lemma.session.v1（races=${expJson.cards?.races?.length}）`,
			);

			const expMdRes = await fetch(`${wbAdmin.url}/api/workbench/export?format=md`);
			const expMdText = await expMdRes.text();
			check(
				expMdRes.status === 200 && (expMdRes.headers.get("content-type") ?? "").includes("text/markdown") && expMdText.includes("# Lemma Session Export") && expMdText.includes("并行 Best-of-N 竞速"),
				"GET /api/workbench/export?format=md 返回完整可读 Markdown 会话报告",
			);
		} finally {
			await wbAdmin.close();
		}
	} finally {
		await raceApp.harness.close(context);
		delete process.env.OPENAI_API_KEY;
	}

	console.log("\n自适应快慢路径测试全部通过 ✅");
} finally {
	await app.harness.close(context);
	delete process.env.DEEPSEEK_API_KEY;
}
