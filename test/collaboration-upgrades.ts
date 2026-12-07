import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { startAdmin } from "../src/admin.ts";
import { appendBoardMessage, Board, buildMilestoneHandoff, taskBrief, type BoardState } from "../src/board.ts";
import { detectDiagnosticChecks, detectRepoToolingHint } from "../src/code-tools.ts";
import type { JobsState } from "../src/jobs.ts";
import { completionRefusal } from "../src/task-lifecycle.ts";
import { collectReadOnlyTestSnapshot, detectReadOnlyTestCommand, detectWorkflowStalls } from "../src/task-workflow.ts";
import { check, fakeCalls, fauxOrchestrator, testConfig, toolResults } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

// 1. 纯单元验证：detectWorkflowStalls (loop / stale_lock / idle_wait) & strict completionRefusal & handoff 文档生成
{
	const now = 1_700_000_000_000;
	const board: BoardState = {
		tasks: {
			T1: {
				id: "T1",
				controllerId: "1",
				title: "死循环返工任务",
				status: "review",
				deps: [],
				notes: [],
				dispatches: ["c1"],
				changes: [],
				createdAt: now - 60_000,
				updatedAt: now,
				checksByMember: [
					{ sourceResultId: "r1", sourceHead: "deadbeef1234", member: "gemini", status: "rework", evidence: "缺少空值保护", at: now - 20_000 },
					{ sourceResultId: "r2", sourceHead: "deadbeef1234", member: "gemini", status: "rework", evidence: "依然缺少空值保护", at: now - 10_000 },
				],
			},
			T2: {
				id: "T2",
				controllerId: "1",
				title: "过时锁任务",
				status: "doing",
				activeDispatch: "call-stale-1",
				workflowJobs: [{ jobId: "J1", kind: "execute" }],
				deps: [],
				notes: [],
				dispatches: ["call-stale-1"],
				changes: [],
				createdAt: now - 60_000,
				updatedAt: now,
			},
			T3: {
				id: "T3",
				controllerId: "1",
				title: "长时静默任务",
				status: "doing",
				activeDispatch: "call-long-1",
				workflowJobs: [{ jobId: "J2", kind: "execute" }],
				deps: [],
				notes: [],
				dispatches: ["call-long-1"],
				changes: [],
				createdAt: now - 1_000_000,
				updatedAt: now,
			},
		},
		order: ["T1", "T2", "T3"],
		nextId: 4,
		updatedAt: now,
	};
	const jobs: JobsState = {
		jobs: {
			J1: {
				id: "J1",
				piTask: "p1",
				callId: "call-stale-1",
				agent: "claude",
				task: "stale",
				status: "done",
				startedAt: now - 50_000,
				endedAt: now - 10_000,
			},
			J2: {
				id: "J2",
				piTask: "p2",
				callId: "call-long-1",
				agent: "codex",
				task: "long",
				status: "running",
				startedAt: now - 20 * 60_000,
			},
		},
		byCall: {},
		nextId: 3,
	};
	const stalls = detectWorkflowStalls(board, jobs, "1", now, 10 * 60_000);
	check(
		stalls.some((s) => s.kind === "loop" && s.taskId === "T1") &&
			stalls.some((s) => s.kind === "stale_lock" && s.taskId === "T2") &&
			stalls.some((s) => s.kind === "idle_wait" && s.taskId === "T3"),
		"detectWorkflowStalls 精确识别重复返工死循环（loop）、过时锁（stale_lock）与长时静默（idle_wait）",
	);

	const md = buildMilestoneHandoff("# 目标\n重构核心", board, "1", "Phase 1 完毕");
	check(md.includes("Phase 1 完毕") && md.includes("T1") && md.includes("ready_tasks"), "buildMilestoneHandoff 输出完整结构化阶段接力简报");

	const enrichedMd = buildMilestoneHandoff("# 目标\n重构核心", board, "1", "Phase 2 接力", {
		modifiedChanges: [
			{
				id: "chg-auth",
				agent: "codex",
				model: "gpt-5.4",
				branch: "pi-agent/chg-auth",
				status: "pending",
				add: 42,
				del: 7,
				verificationPassed: true,
				files: [{ path: "src/auth.ts", add: 42, del: 7 }],
			},
		],
		recentDecisions: [
			"[竞速] 胜出 #chg-auth（共 2 路，已淘汰 #chg-b） · 登录幂等改造",
			"[盲审] claude -> accept (#chg-auth) · 边界与重试测试均通过",
		],
		verbatimTail: [
			{ role: "user", text: "请优先保证幂等性，不要改动数据库表结构。" },
			{ role: "assistant", text: "收到，已在 src/auth.ts 采用请求幂等键实现。" },
			{ role: "user", text: "超长上下文压力测试：" + "细节约束".repeat(400) },
		],
	});
	check(
		enrichedMd.includes("隔离分支与修改文件账本") &&
			enrichedMd.includes("src/auth.ts") &&
			enrichedMd.includes("[竞速]") &&
			enrichedMd.includes("请优先保证幂等性") &&
			enrichedMd.includes("ready_tasks") &&
			enrichedMd.length <= 6000,
		"buildMilestoneHandoff 保留修改文件账本、决策摘要与对话原文尾部并严格守住 6000 字符上限",
	);
}

// 2. 端到端集成测试：shards 分片、strict 严格度、post_board_message 协作公告、challenger 对抗返工闭环、/api/handoff
{
	const config = testConfig();
	config.isolation.enabled = false;
	const memberScript = join(config.workdir, "collab-member.mjs");
	// 让 Challenger 在首轮对 T3 的交付判 rework，二轮判 accept：用脚本外部计数文件决定
	const stateFile = join(config.workdir, "challenger-round.txt");
	writeFileSync(
		memberScript,
		`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const [kind, ...args] = process.argv.slice(2);
let prompt = "";
for await (const c of process.stdin) prompt += c;
if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ kind, args, prompt, cwd: process.cwd(), at: Date.now() }) + "\\n");
const flag = (n) => args[args.indexOf(n) + 1];
const resume = args.includes("--resume");
const id = resume ? flag("--resume") : args.includes("--session-id") ? flag("--session-id") : randomUUID();
const sourceId = prompt.match(/\\"result_id\\":\\"(dispatch:[^\\"]+)\\"/)?.[1];
let payload = "DELIVERY_OK:" + kind;
if (prompt.includes("对抗测试（Challenger）任务")) {
	const count = existsSync(${JSON.stringify(stateFile)}) ? Number(readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
	writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
	payload = JSON.stringify({
		verdict: count === 0 ? "rework" : "accept",
		result_id: sourceId,
		evidence: count === 0 ? "边界输入 x=-1 未校验" : "已验证边界输入 x=-1 抛错健壮",
	});
} else if (prompt.includes("独立复核任务")) {
	const escFail = prompt.includes("ESCALATE_CASE") && !prompt.includes("DELIVERY_OK:codex");
	payload = JSON.stringify({
		verdict: escFail ? "rework" : "accept",
		result_id: sourceId,
		evidence: escFail ? "原实现存在边界缺陷需升档修复" : "独立盲审确认通过",
	});
}
const out = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
if (kind === "claude") out({ type: "result", subtype: "success", is_error: false, session_id: id, total_cost_usd: 0.001, result: payload });
else if (kind === "gemini") out({ session_id: id, response: payload });
else { out({ type: "thread.started", thread_id: id }); out({ type: "item.completed", item: { type: "agent_message", text: payload } }); out({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 10 } }); }
`,
		"utf8",
	);
	for (const kind of ["claude", "codex", "gemini"]) {
		config.agents[kind]!.command = [process.execPath, memberScript, kind];
	}

	const orch = fauxOrchestrator();
	const app = await openApp(config, orch, ctx);
	const admin = await startAdmin({
		app,
		config,
		configPath: join(config.workdir, "pi-agent.config.json"),
		orchestrator: { ...orch, describe: "faux" },
		port: 0,
		context: ctx,
	});
	const run = async (responses: any[]) => {
		orch.faux.setResponses(responses);
		return (await app.root.submit({ type: "input", content: "collab upgrades" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(15_000), ctx));
	};

	try {
		// a) strict 校验拒绝空泛 acceptance
		let strictErrReply: any;
		await run([
			fauxAssistantMessage([fauxToolCall("plan_tasks", { tasks: [{ title: "vague strict", mode: "strict", acceptance: "ok" }] })], { stopReason: "toolUse" }),
			(req: any) => {
				strictErrReply = toolResults(req).at(-1);
				return fauxAssistantMessage(fauxText("ERR"));
			},
		]);
		check(strictErrReply?.isError === true, "strict 模式拒绝空泛/过短的 acceptance");

		// b) shards 一键分片批派 + strict 自动开启盲审 + post_board_message 团队公告传递 + ASSIGN.md 渲染
		await run([
			fauxAssistantMessage(
				[
					fauxToolCall("plan_tasks", {
						shards: {
							title_prefix: "迁移模块",
							mode: "strict",
							role: "编码",
							acceptance: "保持导出接口兼容并补全边界参数校验",
							reviewer: { member: "gemini" },
							slices: [
								{ label: "auth", allow: ["src/auth/"] },
								{ label: "billing", allow: ["src/billing/"] },
							],
						},
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("load_tools", { group: "handoff" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("post_board_message", { kind: "contract", to: "T2", task_id: "T1", text: "CONTRACT_BROADCAST: 统一返回 ErrorCode" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("ask_claude", { task: "执行计费分片", task_id: "T2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("SHARD_DONE")),
		]);

		const bAfterShard = (await app.harness.snapshot(Board, ctx))!;
		check(
			bAfterShard.tasks.T1?.title === "迁移模块：auth" &&
				bAfterShard.tasks.T1.mode === "strict" &&
				bAfterShard.tasks.T1.reviewer?.blind === true &&
				bAfterShard.tasks.T1.scope?.allow?.[0] === "src/auth/" &&
				bAfterShard.tasks.T2?.scope?.allow?.[0] === "src/billing/",
			"plan_tasks.shards 一键生成互不重叠的严格模式盲审分片任务",
		);
		const claudePrompt = fakeCalls(config).find((c) => c.kind === "claude")!.prompt;
		check(
			claudePrompt.includes("【协作公告板】") &&
				claudePrompt.includes("CONTRACT_BROADCAST: 统一返回 ErrorCode") &&
				claudePrompt.includes("验收严格度：strict"),
			"成员派工自动拿到【协作公告板】广播与 strict 验收严格度约束",
		);
		const assignText = readFileSync(app.project.assignPath, "utf8");
		check(assignText.includes("## 协作公告板") && assignText.includes("CONTRACT_BROADCAST"), "ASSIGN.md 持久化写出团队协作公告板");

		// c) 对抗测试（Challenger）：首轮打回 -> 自动 resume 返工 -> Challenger 二轮通过 -> Reviewer 盲审通过 -> done
		orch.faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("plan_tasks", {
						tasks: [
							{
								title: "CHALLENGE_TARGET 核心校验器",
								mode: "strict",
								acceptance: "覆盖负数与非法输入抛错并通过对抗测试",
								automation: { member: "claude", maxReworks: 1 },
								challenger: { member: "codex" },
								reviewer: { member: "gemini" },
							},
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			...Array.from({ length: 12 }, () => fauxAssistantMessage(fauxText("WORKFLOW_NOTIFIED"))),
		]);
		await (await app.root.submit({ type: "input", content: "run challenger loop" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(15_000), ctx));
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			const snap = (await app.harness.snapshot(Board, ctx))!;
			if (snap.tasks.T3?.status === "done") break;
			await new Promise((r) => setTimeout(r, 40));
		}
		const bCh = (await app.harness.snapshot(Board, ctx))!;
		assert.equal(bCh.tasks.T3?.status, "done", JSON.stringify(bCh.tasks.T3));
		assert.equal(bCh.tasks.T3?.challenge?.status, "passed");
		assert.equal(bCh.tasks.T3?.dispatches.length, 2);
		assert.equal(bCh.tasks.T3?.checksByMember?.[0]?.status, "accepted");
		check(
			(bCh.messages ?? []).some((m) => m.from === "challenger:codex" && m.kind === "review" && m.text.includes("边界输入 x=-1")),
			"Challenger 对抗测试自动拦截缺陷、发公告打回返工，修复后通过再进入盲审验收",
		);

		// completionRefusal 校验：不能绕过 challenger 且 strict 拒绝短 evidence
		const strictTask = structuredClone(bCh.tasks.T3!);
		const rep = { id: strictTask.latestResult!, member: "claude", conversationId: "c", submissionId: null, taskId: "p", status: "done" as const, text: "ok", createdAt: Date.now() };
		assert(completionRefusal(bCh, strictTask, rep, "好", config, app.changes)?.includes("strict"));
		strictTask.challenge!.status = "rework";
		assert(completionRefusal(bCh, strictTask, rep, "长一点的验收依据结论", config, app.changes)?.includes("Challenger"));
		check(true, "completionRefusal 强制校验 Challenger 通过状态与 strict 依据长度");

		// d) /api/state 与 POST /api/handoff Sentinel 阶段接力测试
		const stateRes = await fetch(`${admin.url}/api/state`);
		const stateJson = (await stateRes.json()) as any;
		check(Array.isArray(stateJson.boardMessages) && Array.isArray(stateJson.workflowStalls), "/api/state 下发 boardMessages 与 workflowStalls");

		app.jobs.recordCard({
			kind: "route",
			at: Date.now(),
			task: "核心分片与对抗验收",
			route: "fast_path_blind_review",
			complexityScore: 0.72,
			budgetMode: "balanced",
			reasons: ["跨文件改动"],
			riskSignals: ["auth"],
		});
		app.changes.upsert({
			id: "handoff-c1",
			agent: "codex",
			callId: "call-handoff-1",
			task: "实现支付幂等校验",
			root: config.workdir,
			subdir: ".",
			path: join(config.workdir, ".fake-wt-handoff-c1"),
			branch: "pi-agent/handoff-c1",
			base: "HEAD",
			head: "HEAD",
			files: [{ path: "src/payment-idempotency.ts", add: 18, del: 2 }],
			add: 18,
			del: 2,
			status: "pending",
			verification: { head: "HEAD", passed: true, at: Date.now(), checks: ["typecheck"] },
			createdAt: Date.now(),
			updatedAt: Date.now(),
		});
		const handoffRes = await fetch(`${admin.url}/api/handoff`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: "核心分片与对抗验收阶段完成", autoContinue: false }),
		});
		const handoffJson = (await handoffRes.json()) as any;
		const handoffMd = existsSync(app.project.handoffPath) ? readFileSync(app.project.handoffPath, "utf8") : "";
		check(
			handoffRes.status === 200 &&
				handoffJson.ok === true &&
				handoffMd.includes("核心分片与对抗验收阶段完成") &&
				handoffMd.includes("src/payment-idempotency.ts") &&
				handoffMd.includes("[路由]") &&
				handoffMd.includes("最近对话原文摘录"),
			"POST /api/handoff 固化 HANDOFF.md（含文件账本、决策摘要与对话原文尾部）、写入 sentinel 公告并保留 Board 状态",
		);
		const boardAfterHandoff = (await app.harness.snapshot(Board, ctx))!;
		check(
			boardAfterHandoff.tasks.T3?.status === "done" &&
				(boardAfterHandoff.messages ?? []).some((m) => m.from === "sentinel" && m.kind === "handoff"),
			"阶段接力重置总控上下文后完整保留任务板状态与成果引用",
		);

		// e) Phase 1：Monitor 自动升档接管 (escalateTo)
		orch.faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("plan_tasks", {
						tasks: [
							{
								title: "ESCALATE_CASE 难搞模块",
								acceptance: "通过独立复核且无边界漏洞",
								automation: { member: "claude", maxReworks: 0, escalateTo: { member: "codex" } },
								reviewer: { member: "gemini" },
							},
						],
					}),
				],
				{ stopReason: "toolUse" },
			),
			...Array.from({ length: 12 }, () => fauxAssistantMessage(fauxText("ESCALATE_NOTIFIED"))),
		]);
		await (await app.root.submit({ type: "input", content: "run auto escalate" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(15_000), ctx));
		const escDeadline = Date.now() + 20_000;
		while (Date.now() < escDeadline) {
			const snap = (await app.harness.snapshot(Board, ctx))!;
			if (snap.tasks.T4?.status === "done") break;
			await new Promise((r) => setTimeout(r, 40));
		}
		const bEsc = (await app.harness.snapshot(Board, ctx))!;
		assert.equal(bEsc.tasks.T4?.status, "done", JSON.stringify(bEsc.tasks.T4));
		check(
			bEsc.tasks.T4?.escalated?.from === "claude" &&
				bEsc.tasks.T4?.escalated?.to === "codex" &&
				(bEsc.messages ?? []).some((m) => m.from === "monitor" && m.kind === "handoff" && m.text.includes("claude → codex")),
			"Monitor 在返工上限触发时自动升档至 escalateTo 成员（claude → codex）并最终验收通过",
		);

		// f) Phase 1：POST /api/board/message 人工广播 + POST /api/tasks/:id/unlock 手动解锁 + app.checkAutoHandoff 阈值自动接力
		const msgRes = await fetch(`${admin.url}/api/board/message`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "contract", to: "all", text: "USER_CONTRACT: 端口统一改 9000" }),
		});
		const msgJson = (await msgRes.json()) as any;
		check(msgRes.status === 200 && msgJson.ok === true && readFileSync(app.project.assignPath, "utf8").includes("USER_CONTRACT: 端口统一改 9000"), "POST /api/board/message 成功广播用户公告并刷新 ASSIGN.md");

		await app.harness.commit(async (tx) => {
			const doc = await tx.doc(Board);
			doc.tasks.T1!.status = "doing";
			doc.tasks.T1!.activeDispatch = "orphan-call-999";
		}, ctx);
		const unlockRes = await fetch(`${admin.url}/api/tasks/T1/unlock`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		const bUnlocked = (await app.harness.snapshot(Board, ctx))!;
		check(unlockRes.status === 200 && bUnlocked.tasks.T1?.status === "blocked" && !bUnlocked.tasks.T1?.activeDispatch, "POST /api/tasks/:id/unlock 释放过时占用锁并转为受阻待恢复");

		const below = await app.checkAutoHandoff(5, { autoContinue: false }, ctx);
		const triggered = await app.checkAutoHandoff(35, { autoContinue: false }, ctx);
		const deduped = await app.checkAutoHandoff(36, { autoContinue: false }, ctx);
		check(!below.triggered && triggered.triggered && !deduped.triggered, "app.checkAutoHandoff 在低于阈值时不触发、达 75% 轮次自动阶段接力且冷却期内不重复触发");

		const topoRes = await fetch(`${admin.url}/api/topology?limit=50`);
		const topoJson = (await topoRes.json()) as any;
		check(
			Array.isArray(topoJson.boardEvents) &&
				topoJson.boardEvents.some((e: any) => e.kind === "contract") &&
				topoJson.boardEvents.some((e: any) => e.kind === "handoff"),
			"GET /api/topology 返回 boardEvents（含契约与阶段接力竖线事件）",
		);
	} finally {
		await admin.close();
		await app.harness.close(ctx);
	}
}

// 3. Phase 2：API 成员运行中公告板热同步（section board-live）+ post_contract_notice 工具 + 只读拦截
{
	const config = testConfig();
	config.isolation.enabled = false;
	config.autonomy.enabled = false;
	config.agents.deepseek = {
		...config.agents.deepseek!,
		enabled: true,
		workspace: "code",
		defaultModel: "fixture",
		models: [{ id: "fixture", tier: "standard" }],
		api: { ...config.agents.deepseek!.api!, apiKeyEnv: ["LEMMA_HOT_SYNC_KEY"], tools: ["read", "write", "edit"], bash: "off" },
	};
	process.env.LEMMA_HOT_SYNC_KEY = "fixture";
	const orch = fauxOrchestrator();
	const app = await openApp(config, orch, ctx);
	const member = fauxProvider({ provider: "member-deepseek", models: [{ id: "fixture" }], tokensPerSecond: 100000 });
	orch.models.setProvider(member.provider);

	try {
		// 先建任务 T1，再派给 API 成员 deepseek 执行两轮工具调用；在第一轮结束前向 Board 注入新契约公告，验证第二轮 systemPrompt 热同步拿到该公告
		let turn1Sys = "";
		let turn2Sys = "";
		member.setResponses([
			(req: any) => {
				turn1Sys = JSON.stringify(req);
				return fauxAssistantMessage([fauxToolCall("post_contract_notice", { text: "DEEPSEEK_API_SCHEMA_V2", to: "all" })], { stopReason: "toolUse" });
			},
			(req: any) => {
				turn2Sys = JSON.stringify(req);
				return fauxAssistantMessage(fauxText("HOT_SYNC_OK"));
			},
		]);

		orch.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("plan_tasks", { tasks: [{ title: "后端接口开发", role: "编码" }] })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("ask_deepseek", { task: "先广播契约再完成", task_id: "T1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("DONE")),
		]);
		// 在 T1 运行前先写入一条来自 user 的契约公告，确认第二轮能看到其他成员/用户的实时热同步公告
		await app.harness.commit(async (tx) => {
			const doc = await tx.doc(Board);
			appendBoardMessage(doc, { controllerId: String(app.root.id), from: "user", to: "all", kind: "contract", text: "HOT_SYNC_FROM_USER_V2", at: Date.now() });
		}, ctx);
		await (await app.root.submit({ type: "input", content: "run api hot sync" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(15_000), ctx));

		const board = (await app.harness.snapshot(Board, ctx))!;
		check(
			(board.messages ?? []).some((m) => m.from === "deepseek" && m.kind === "contract" && m.text === "DEEPSEEK_API_SCHEMA_V2"),
			"API 成员通过 post_contract_notice 主动广播接口契约并落盘 Board",
		);
		check(
			turn1Sys.includes("【实时协作公告板") && turn1Sys.includes("HOT_SYNC_FROM_USER_V2") && turn2Sys.includes("HOT_SYNC_FROM_USER_V2"),
			"API 成员每轮推理通过 board-live section 实时热同步外部契约公告（过滤自身避免回声）",
		);

		// 只读模式禁止调用 post_contract_notice
		let readonlyToolRes = "";
		member.setResponses([
			fauxAssistantMessage([fauxToolCall("post_contract_notice", { text: "SHOULD_BE_BLOCKED" })], { stopReason: "toolUse" }),
			(req: any) => {
				readonlyToolRes = JSON.stringify(toolResults(req));
				return fauxAssistantMessage(fauxText("READONLY_DONE"));
			},
		]);
		orch.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ask_deepseek", { task: "只读检查", task_id: "T1", readonly: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("DONE")),
		]);
		await (await app.root.submit({ type: "input", content: "readonly block check" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(15_000), ctx));
		const boardAfterRo = (await app.harness.snapshot(Board, ctx))!;
		check(
			readonlyToolRes.includes("只读模式") && !(boardAfterRo.messages ?? []).some((m) => m.text === "SHOULD_BE_BLOCKED"),
			"readonly:true 模式硬拦截 post_contract_notice，确保只读复核成员不能写公告板",
		);

		// Phase 3：API 成员通过 check_diagnostics 校验单文件语法 & 拦截越界路径
		writeFileSync(join(config.workdir, "bad.ts"), "export const x = (;\n", "utf8");
		writeFileSync(join(config.workdir, "good.ts"), "export const x: number = 42;\n", "utf8");
		let diagResults: any[] = [];
		member.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("check_diagnostics", { path: "good.ts" }, { id: "d1" }),
					fauxToolCall("check_diagnostics", { path: "bad.ts" }, { id: "d2" }),
					fauxToolCall("check_diagnostics", { path: "../escape.ts" }, { id: "d3" }),
				],
				{ stopReason: "toolUse" },
			),
			(req: any) => {
				diagResults = toolResults(req);
				return fauxAssistantMessage(fauxText("DIAG_DONE"));
			},
		]);
		orch.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ask_deepseek", { task: "跑只读诊断", readonly: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("DONE")),
		]);
		await (await app.root.submit({ type: "input", content: "run check_diagnostics" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(15_000), ctx));
		check(
			!diagResults[0]?.isError &&
				diagResults[0]?.text.includes("语法检查通过") &&
				!diagResults[1]?.isError &&
				diagResults[1]?.text.includes("语法检查未通过") &&
				diagResults[2]?.isError === true &&
				diagResults[2]?.text.includes("工作目录之外"),
			"check_diagnostics 支持只读单文件语法诊断并严格拦截越界路径",
		);
	} finally {
		delete process.env.LEMMA_HOT_SYNC_KEY;
		await app.harness.close(ctx);
	}
}

// 4. Phase 3：多语言只读测试探测与快照（Node / Go / Rust / Python）+ 跨语言诊断探测
{
	const root = mkdtempSync(join(tmpdir(), "lemma-multilang-"));
	try {
		const nodeDir = join(root, "node-repo");
		mkdirSync(join(nodeDir, "test"), { recursive: true });
		writeFileSync(join(nodeDir, "test/ok.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1 + 1, 2));\n');
		check(detectReadOnlyTestCommand(nodeDir)?.lang === "node", "识别 Node/TS 测试目录");
		const snapOk = collectReadOnlyTestSnapshot(nodeDir);
		check(Boolean(snapOk?.includes("[node]") && snapOk?.includes("全部通过")), "Node 只读测试快照实跑通过");

		const goDir = join(root, "go-repo");
		mkdirSync(goDir, { recursive: true });
		writeFileSync(join(goDir, "go.mod"), "module example.com/demo\ngo 1.22\n");
		check(detectReadOnlyTestCommand(goDir)?.lang === "go" && detectDiagnosticChecks(goDir).some((c) => c.lang === "go"), "识别 Go 仓库只读测试与 go vet 诊断");

		const rustDir = join(root, "rust-repo");
		mkdirSync(rustDir, { recursive: true });
		writeFileSync(join(rustDir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
		check(detectReadOnlyTestCommand(rustDir)?.lang === "rust" && detectDiagnosticChecks(rustDir).some((c) => c.lang === "rust"), "识别 Rust 仓库只读测试与 cargo check 诊断");

		const pyDir = join(root, "py-repo");
		mkdirSync(join(pyDir, "tests"), { recursive: true });
		writeFileSync(join(pyDir, "pyproject.toml"), '[project]\nname = "demo"\n');
		writeFileSync(join(pyDir, "tests/test_math.py"), "def test_add(): assert 1 + 1 == 2\n");
		check(detectReadOnlyTestCommand(pyDir)?.lang === "python" && detectDiagnosticChecks(pyDir).some((c) => c.lang === "python"), "识别 Python 仓库只读 pytest 与 pyright 诊断");

		// 5. detectRepoToolingHint + originPrompt 需求锚点 + TS tsc 只读探测
		const tsDir = join(root, "ts-pkg-repo");
		mkdirSync(join(tsDir, "node_modules", "typescript", "bin"), { recursive: true });
		writeFileSync(join(tsDir, "package.json"), JSON.stringify({ type: "module", scripts: { build: "tsc", test: "vitest run" } }));
		writeFileSync(join(tsDir, "tsconfig.json"), "{}");
		writeFileSync(join(tsDir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
		writeFileSync(join(tsDir, "node_modules", "typescript", "bin", "tsc"), "");
		const hint = detectRepoToolingHint(tsDir);
		check(Boolean(hint?.includes("ESM") && hint?.includes("npm run build") && hint?.includes("pnpm workspace") && hint?.includes("TypeScript")), "detectRepoToolingHint 精确提取仓库构建/模块/工作区提示");
		check(detectReadOnlyTestCommand(tsDir)?.label === "tsc --noEmit", "TS 无单测目录仓库自动回退识别 tsc --noEmit 只读类型检查");

		const anchorBoard: BoardState = {
			tasks: {
				T1: {
					id: "T1",
					title: "实现 EventBus",
					status: "todo",
					deps: [],
					notes: [],
					dispatches: [],
					changes: [],
					createdAt: 1,
					updatedAt: 1,
				},
			},
			order: ["T1"],
			nextId: 2,
			updatedAt: 1,
			originPrompt: "精确监听器 on 只传 (payload)，通配符 * 传 (event, payload)",
		};
		const briefWithAnchor = taskBrief(undefined, anchorBoard, "T1");
		check(briefWithAnchor.includes("原始需求核对锚点") && briefWithAnchor.includes("通配符 * 传 (event, payload)"), "无 GOAL.md 时 taskBrief 自动透传 originPrompt 防止转述失真");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

console.log("\n多智能体协同升级测试全部通过 ✅");
