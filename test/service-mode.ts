// 应用模式冒烟：startService 起服务 → /api/ping、/api/state、/workspace、/home 可达；
// /api/batch 参数校验返回 400；stop() 干净收尾。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startService, type ServiceReadyInfo } from "../src/service.ts";

const dir = mkdtempSync(join(tmpdir(), "lemma-service-"));
const oldConfig = process.env.PI_AGENT_CONFIG;
const oldPort = process.env.PI_AGENT_PORT;
process.env.PI_AGENT_CONFIG = join(dir, "config.json");
process.env.PI_AGENT_PORT = "0";
writeFileSync(process.env.PI_AGENT_CONFIG, JSON.stringify({
	workdir: dir,
	storage: join(dir, "session.sqlite"),
	web: { enabled: true, port: 0 },
	agents: { claude: { enabled: true, command: "claude", extraArgs: [] } },
	orchestrator: { type: "openai-compatible", baseUrl: "https://orch.invalid/v1", modelId: "orch-one" },
}));

let readyInfo: ServiceReadyInfo | undefined;
const stopped = startService({
	argv: [],
	autoExit: false,
	onReady: (info) => { readyInfo = info; },
});

try {
	// 等服务就绪（onReady 在驻留前触发）
	for (let i = 0; i < 100 && !readyInfo; i++) await new Promise((r) => setTimeout(r, 50));
	assert.ok(readyInfo, "服务应就绪");
	assert.ok(readyInfo!.url.startsWith("http://127.0.0.1:"), `url 应为本地地址：${readyInfo!.url}`);
	assert.ok(readyInfo!.port > 0, "端口应已分配");
	assert.equal(readyInfo!.sessionId.length > 0, true);

	const base = readyInfo!.url;
	const get = async (p: string) => {
		const res = await fetch(`${base}${p}`);
		return { status: res.status, body: await res.text() };
	};

	const ping = await get("/api/ping");
	assert.equal(ping.status, 200);
	assert.equal(JSON.parse(ping.body).name, "lemma");

	const state = await get("/api/state");
	assert.equal(state.status, 200);
	assert.equal(JSON.parse(state.body).canEditSettings, true, "应用模式必须允许网页修改配置");

	const ws = await get("/workspace");
	assert.equal(ws.status, 200);
	assert.ok(ws.body.includes("workspace"), "/workspace 应返回工作区页面");

	const home = await get("/home");
	assert.equal(home.status, 200, "/home 应可达");

	const batchBad = await fetch(`${base}/api/batch`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ kind: "nope" }),
	});
	assert.equal(batchBad.status, 400);
	assert.ok((await batchBad.text()).includes("kind"));
} finally {
	// 无论断言成败都干净收尾，避免 Windows 上句柄未关的 libuv 断言
	await readyInfo?.stop();
	await stopped;
}

process.env.PI_AGENT_CONFIG = oldConfig;
process.env.PI_AGENT_PORT = oldPort;
rmSync(dir, { recursive: true, force: true });
console.log("service-mode smoke: ok");
