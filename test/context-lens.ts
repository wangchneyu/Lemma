import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { startAdmin } from "../src/admin.ts";
import { CONTEXT_LENS_SCHEMA, formatContextLens, resolveForkEntryId } from "../src/context-lens.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

// 1. 纯函数单元测试：resolveForkEntryId（最新 / 指定条目 / 回退 N 轮 / 越界保护）
{
	const fakeEntries = [
		{ id: 1 as any, kind: "pi.user", model: [{ role: "user", content: "第一轮需求" }] },
		{ id: 2 as any, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "第一轮回答" }] }] },
		{ id: 3 as any, kind: "pi.user", model: [{ role: "user", content: "第二轮需求" }] },
		{ id: 4 as any, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "第二轮回答" }] }] },
	] as any[];

	const latest = resolveForkEntryId(fakeEntries);
	assert.equal(latest?.entryNum, 4);
	const byId = resolveForkEntryId(fakeEntries, { atEntryId: 2 });
	assert.equal(byId?.entryNum, 2);
	const rewind1 = resolveForkEntryId(fakeEntries, { rewindTurns: 1 });
	assert.equal(rewind1?.entryNum, 2, "回退 1 轮应落点在倒数第 1 条用户消息之前的最后一条条目");
	const rewindTooFar = resolveForkEntryId(fakeEntries, { rewindTurns: 2 });
	assert.equal(rewindTooFar, undefined, "回退超出第一轮时应返回 undefined 提示使用 /new");
	check(true, "resolveForkEntryId 准确解析最新节点、指定条目与无损回退 N 轮锚点");
}

// 2. 端到端集成测试：inspectContext (/context)、forkConversation (/fork & /rewind)、Workbench API 与跨站保护
{
	const config = testConfig();
	config.isolation.enabled = false;
	config.autonomy.enabled = false;
	const orch = fauxOrchestrator();
	const app = await openApp(config, orch, ctx);
	const admin = await startAdmin({ app, config, configPath: config.workdir, orchestrator: { ...orch, describe: "faux/test" }, port: 0, context: ctx });
	try {
		const originalRoot = app.root;
		orch.faux.setResponses([
			fauxAssistantMessage(fauxText("TURN_ONE_REPLY")),
			fauxAssistantMessage(fauxText("TURN_TWO_REPLY")),
		]);

		await (await app.root.submit({ type: "input", content: "TURN_ONE_PROMPT" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(10000), ctx));
		await (await app.root.submit({ type: "input", content: "TURN_TWO_PROMPT" }, ctx)).wait(withAbortSignal(AbortSignal.timeout(10000), ctx));

		const snap = await app.inspectContext(ctx);
		assert.equal(snap.schema, CONTEXT_LENS_SCHEMA);
		assert.equal(snap.conversationId, String(originalRoot.id));
		assert(snap.tools.activeCount > 0 && snap.tools.deferredCount > 0, "应同时报告常驻与延迟工具数");
		assert.equal(snap.transcript.userTurns, 2);
		assert.equal(snap.transcript.assistantTurns, 2);
		assert(snap.transcript.estimatedTokens > 0);
		const rendered = formatContextLens(snap, { plain: true });
		assert(rendered.includes("[上下文透视 /context]") && rendered.includes("常驻") && rendered.includes("延迟待载"));
		check(true, "app.inspectContext() 与 formatContextLens() 完整透视模型、工具前缀、对话轮次与估算 token");

		// GET /api/workbench/context
		const ctxRes = await fetch(`${admin.url}/api/workbench/context`);
		const ctxJson = (await ctxRes.json()) as any;
		assert.equal(ctxRes.status, 200);
		assert.equal(ctxJson.schema, CONTEXT_LENS_SCHEMA);
		assert.equal(ctxJson.transcript.userTurns, 2);
		check(true, "GET /api/workbench/context 返回标准 lemma.context.v1 快照");

		// POST /api/workbench/fork 跨站拦截
		const badOrigin = await fetch(`${admin.url}/api/workbench/fork`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://evil.example" },
			body: JSON.stringify({}),
		});
		assert.equal(badOrigin.status, 403);

		// POST /api/workbench/fork 正常分叉（不切换当前 root）
		const forkApiRes = await fetch(`${admin.url}/api/workbench/fork`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ switchToFork: false }),
		});
		const forkApiJson = (await forkApiRes.json()) as any;
		assert.equal(forkApiRes.status, 200);
		assert.equal(forkApiJson.ok, true);
		assert.notEqual(forkApiJson.toId, String(originalRoot.id));
		assert.equal(String(app.root.id), String(originalRoot.id), "switchToFork=false 时不切换当前主对话");
		check(true, "POST /api/workbench/fork 支持安全分叉且拦截跨站 Origin");

		// 无损回退 1 轮并切换到分支对话
		const rewound = await app.forkConversation({ rewindTurns: 1, switchToFork: true }, ctx);
		assert.notEqual(rewound.toId, String(originalRoot.id));
		assert.equal(String(app.root.id), rewound.toId);
		const rewoundCtx = await app.root.context(ctx);
		const rewoundText = JSON.stringify(rewoundCtx.messages);
		assert(rewoundText.includes("TURN_ONE_PROMPT") && rewoundText.includes("TURN_ONE_REPLY"));
		assert(!rewoundText.includes("TURN_TWO_PROMPT") && !rewoundText.includes("TURN_TWO_REPLY"), "回退 1 轮后第二轮对话已移出新分支上下文");

		// 原对话历史必须 100% 保留
		const origCtx = await originalRoot.context(ctx);
		const origText = JSON.stringify(origCtx.messages);
		assert(origText.includes("TURN_TWO_PROMPT") && origText.includes("TURN_TWO_REPLY"), "原对话历史完整保留不受回退影响");
		check(true, "app.forkConversation({ rewindTurns: 1 }) 无损回退并切换至干净分支，原对话完整保留");
	} finally {
		await admin.close();
		await app.harness.close(ctx);
	}
}

console.log("\n玻璃箱上下文透视与会话分叉测试全部通过 ✅");
