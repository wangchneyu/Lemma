// 网页插话与排队必须走 Durable 收件箱，并由真实执行上下文消费；测试不访问模型服务。
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { openApp } from "../src/app.ts";
import { startAdmin } from "../src/admin.ts";
import { fauxOrchestrator, testConfig } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;
const config = testConfig();
const previousDelay = process.env.FAKE_AGENT_DELAY_MS;
process.env.FAKE_AGENT_DELAY_MS = "1800";
const orchestrator = fauxOrchestrator();
const app = await openApp(config, orchestrator, context);
const admin = await startAdmin({ app, config, configPath: `${config.workdir}/config.json`, orchestrator: { ...orchestrator, describe: "测试模型" }, context, port: 0, session: { id: "messages-test", title: "网页消息测试", controllerId: String(app.root.id) } });
const base = new URL(admin.url).origin;
let sawSteer = false;
const texts = (messages: readonly any[]) => messages.filter((item) => item.role === "user").flatMap((item) => typeof item.content === "string" ? [item.content] : (item.content || []).map((block: any) => block.text || ""));
const post = async (text: string, intent: string) => fetch(`${base}/api/workbench/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedSession: "messages-test", text, intent }) });
try {
	orchestrator.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("ask_claude", { task: "只读理解项目结构", readonly: true }, { id: "inspect" })], { stopReason: "toolUse" }),
		(ctx: any) => { sawSteer = texts(ctx.messages).some((text: string) => text.includes("不要修改源码")); return fauxAssistantMessage(fauxText("本轮已收到补充，只读分析完成")); },
		fauxAssistantMessage(fauxText("下一轮整理说明完成")),
	]);
	const run = await app.root.submit({ type: "input", content: "分析项目" }, context);
	const deadline = Date.now() + 15000;
	while (!(await app.harness.snapshot(LiveDoc, app.root.id, context))?.tools?.some((tool: any) => tool.status === "running")) {
		assert(Date.now() < deadline, "等待成员执行超时");
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	assert.equal((await post("不要修改源码", "steer")).status, 200);
	assert.equal((await post("下一轮整理说明", "followUp")).status, 200);
	assert.equal((await app.harness.snapshot(InboxDoc, app.root.id, context))?.items?.length, 2);
	assert.equal((await run.wait(context)).status, "done");
	assert(sawSteer, "本轮必须在工具结束后读到网页补充说明");
	while ((await app.harness.snapshot(InboxDoc, app.root.id, context))?.items?.length || !((await (await fetch(`${base}/api/history`)).json() as any).items.some((item: any) => item.type === "assistant" && item.text.includes("下一轮整理说明完成")))) {
		assert(Date.now() < deadline, "等待队列处理超时");
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	const history = await (await fetch(`${base}/api/history`)).json() as any;
	assert(history.items.some((item: any) => item.type === "assistant" && item.text.includes("下一轮整理说明完成")));
	console.log("✓ 网页运行中补充进入同轮上下文，下一轮消息按 Durable 收件箱处理，历史记录完整保留");
} finally {
	await admin.close();
	await app.harness.close(context);
	if (previousDelay === undefined) delete process.env.FAKE_AGENT_DELAY_MS;
	else process.env.FAKE_AGENT_DELAY_MS = previousDelay;
}
