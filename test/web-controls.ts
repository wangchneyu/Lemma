// Web 控制与配置接口测试：成员增改（密钥只写不漏）、并发/总控配置、workflow/apply/clean/operations/recover 与拓扑任务图数据。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { Board } from "../src/board.ts";
import { loadConfig } from "../src/config.ts";
import { readCredential } from "../src/credentials.ts";
import { addWorktree, commitAll, numstat, snapshot } from "../src/git.ts";
import { createOrchestratorModel } from "../src/models.ts";
import { Operations } from "../src/operations.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "lemma-web-ctrl-"));
const oldCredFile = process.env.LEMMA_CREDENTIALS_FILE;
process.env.LEMMA_CREDENTIALS_FILE = join(dir, "secrets/credentials.json");

const configPath = join(dir, "config.json");
const baseSeed = testConfig(dir);
writeFileSync(configPath, JSON.stringify({
	workdir: dir,
	storage: join(dir, "session.sqlite"),
	agents: {
		claude: { enabled: true, command: baseSeed.agents.claude.command, extraArgs: [], models: [{ id: "claude-s", tier: "standard" }, { id: "claude-p", tier: "premium" }], defaultModel: "claude-s" },
		codex: { enabled: false, command: baseSeed.agents.codex.command, extraArgs: [] },
		gemini: { enabled: false, command: baseSeed.agents.gemini.command, extraArgs: [] },
		deepseek: { enabled: false },
	},
	orchestrator: { type: "openai-compatible", baseUrl: "https://orch.invalid/v1", modelId: "orch-one" },
}));

const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true }).trim();
writeFileSync(join(dir, ".gitignore"), "*.sqlite*\nsecrets/\nworktrees/\nconfig.json\n");
writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
git("init", "-q");
git("config", "core.autocrlf", "false");
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");

let config = loadConfig(configPath);
const orchestrator = fauxOrchestrator();
const twoModelProvider = fauxProvider({ provider: "faux", models: [{ id: "faux-orchestrator" }, { id: "faux-two" }] });
orchestrator.models.setProvider(twoModelProvider.provider);
let app = await openApp(config, orchestrator, BACKGROUND_CONTEXT);
let busy = false;
const notes: string[] = [];

const makeAdminOptions = () => ({
	app,
	config,
	configPath,
	orchestrator: { ...orchestrator, describe: "faux" },
	port: 0,
	context: BACKGROUND_CONTEXT,
	session: { id: "s1", title: "测试会话", controllerId: String(app.root.id) },
	notify: (line: string) => notes.push(line),
	settings: {
		path: configPath,
		config: () => config,
		assertIdle: async () => { if (busy) throw new Error("有会话正在执行任务，请先等待完成或 /abort all，再修改团队配置。"); },
		commit: async (draft: any, next: any, controller: boolean) => {
			const apply = app.prepareMembers(next);
			draft.save();
			apply();
			Object.assign(config, next);
			if (controller) assert(createOrchestratorModel(next.orchestrator).models.getModel("orchestrator", next.orchestrator.modelId));
			await admin.rebind({ ...makeAdminOptions(), port: Number(new URL(admin.url).port) });
		},
	},
});

const admin = await startAdmin(makeAdminOptions());

async function call(path: string, body?: unknown, headers: Record<string, string> = {}) {
	return new Promise<{ status: number; data: any; raw: string; headers?: Record<string, string | string[] | undefined> }>((resolve, reject) => {
		const req = request(admin.url + path, {
			method: body === undefined ? "GET" : "POST",
			headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
		}, (res) => {
			let text = "";
			res.on("data", (chunk) => { text += chunk; });
			res.on("end", () => {
				let parsed: any;
				try { parsed = JSON.parse(text); } catch { parsed = null; }
				resolve({ status: res.statusCode!, data: parsed, raw: text, headers: res.headers as Record<string, string | string[] | undefined> });
			});
		});
		req.on("error", reject);
		req.end(body === undefined ? undefined : JSON.stringify(body));
	});
}

try {
	assert.equal((await call("/js/dag.js")).status, 200);
	assert.equal((await call("/js/editors.js")).status, 200);
	const asset = await call("/workspace.html");
	assert.equal(asset.status, 200);
	assert(asset.headers?.etag, "静态资源需要 ETag");
	assert.equal(asset.headers?.["x-content-type-options"], "nosniff");
	assert(String(asset.headers?.["content-security-policy"] ?? "").includes("script-src 'self'"), "需要 CSP");
	assert.equal((await call("/workspace.html", undefined, { "if-none-match": String(asset.headers?.etag) })).status, 304, "ETag 命中应返回 304");
	assert.equal((await call("/api/message", { text: "hi" })).status, 404);
	assert.equal((await call("/api/workbench/message", { expectedSession: "s1", text: "" , intent: "steer" })).status, 400);
	assert.equal((await call("/api/workbench/message", { expectedSession: "s1", text: "说明", intent: "invalid" })).status, 400);
	assert.equal((await call("/api/workbench/message", { expectedSession: "stale", text: "说明", intent: "steer" })).status, 409);
	assert.equal((await call("/api/workbench/message", { expectedSession: "s1", text: "说明", intent: "steer" }, { origin: "https://evil.example" })).status, 403);
	assert.equal((await call("/api/agents", { id: "x" }, { origin: "https://evil.example" })).status, 403);
	assert.equal((await call("/api/workflow", { action: "pause" }, { origin: "https://evil.example" })).status, 403);
	check(true, "静态资源、任务只走终端(404)与跨站控制拒止(403)正常");

	// 1. 新增 API 成员（含本机加密凭据，永不回显）
	const addRes = await call("/api/agents", {
		expectedSession: "s1",
		id: "reviewer_web",
		name: "Web 盲审员",
		description: "只读盲审代码",
		instructions: "仅看 git_diff 提问题",
		type: "openai-compatible",
		baseUrl: "https://api.example.invalid/v1",
		defaultModel: "r-model-1",
		workspace: "code",
		tools: ["read"],
		secret: "WEB_SECRET_FIXTURE_999",
	});
	assert.equal(addRes.status, 200);
	assert.equal(addRes.data.id, "reviewer_web");

	const st1 = (await call("/api/state")).data;
	assert.equal(st1.canEditSettings, true);
	const added = st1.agents.find((a: any) => a.kind === "reviewer_web");
	assert.ok(added, "新增成员出现在 /api/state");
	assert.equal(added.api.baseUrl, "https://api.example.invalid/v1");
	assert.equal(added.api.hasCredential, true);
	assert.deepEqual(added.api.builtinTools, ["read"]);
	assert(!JSON.stringify(st1).includes("WEB_SECRET_FIXTURE_999"), "状态接口绝不泄漏明文密钥");
	assert(!readFileSync(configPath, "utf8").includes("WEB_SECRET_FIXTURE_999"), "config.json 不存明文密钥");
	assert.equal(readCredential(config.agents.reviewer_web!.api!.credential), "WEB_SECRET_FIXTURE_999");
	assert((await app.root.agent(BACKGROUND_CONTEXT)).tools.some((t) => t.name === "ask_reviewer_web"));
	check(true, "网页端新增 API 成员：立即进入运行态、密钥加密落盘且全程零明文回显");

	// 2. 编辑与快捷启停/切模型
	const quickRes = await call("/api/agents/claude", { expectedSession: "s1", quick: true, enabled: false, defaultModel: "claude-p" });
	assert.equal(quickRes.status, 200);
	assert.equal(config.agents.claude.enabled, false);
	assert.equal(config.agents.claude.defaultModel, "claude-p");
	assert.equal((await call("/api/agents/claude", { expectedSession: "s1", quick: true, secret: "nope" })).status, 400);

	const editRes = await call("/api/agents/reviewer_web", {
		expectedSession: "s1",
		name: "Web 盲审员 v2",
		description: "升级版只读盲审",
		instructions: "补充规范检查",
		type: "openai-compatible",
		baseUrl: "https://api.example.invalid/v2",
		defaultModel: "r-model-2",
		workspace: "code",
		tools: ["read"],
		enabled: true,
	});
	assert.equal(editRes.status, 200);
	assert.equal(config.agents.reviewer_web!.description, "升级版只读盲审");
	assert.equal(readCredential(config.agents.reviewer_web!.api!.credential), "WEB_SECRET_FIXTURE_999", "留空密钥保留原凭据");

	busy = true;
	assert.equal((await call("/api/limits", { expectedSession: "s1", maxConcurrent: 4 })).status, 409);
	busy = false;

	assert.equal((await call("/api/limits", { expectedSession: "s1", maxConcurrent: 6, perMember: 2, perService: 3, perRunUsd: 1.5, reservePerDispatchUsd: 0.05 })).status, 200);
	assert.equal(config.execution?.maxConcurrent, 6);
	assert.equal(config.budget.perRunUsd, 1.5);

	assert.equal((await call("/api/orchestrator", { expectedSession: "s1", type: "openai-compatible", baseUrl: "https://orch.invalid/v2", modelId: "orch-two", secret: "ORCH_WEB_KEY_888" })).status, 200);
	assert.equal(config.orchestrator.modelId, "orch-two");
	assert.equal(readCredential(config.orchestrator.credential), "ORCH_WEB_KEY_888");
	assert(!JSON.stringify((await call("/api/state")).data).includes("ORCH_WEB_KEY_888"));

	busy = true;
	assert.equal((await call("/api/autonomy", { expectedSession: "s1", enabled: false })).status, 409);
	busy = false;
	assert.equal((await call("/api/autonomy", { expectedSession: "s1", maxRepairAttempts: 9 })).status, 400);
	const autoRes = await call("/api/autonomy", {
		expectedSession: "s1",
		enabled: true,
		maxRepairAttempts: 1,
		resultMaxChars: 6000,
		checks: [{ name: "smoke", command: "node", args: ["-v"], timeoutSeconds: 15 }],
	});
	assert.equal(autoRes.status, 200);
	assert.equal(config.autonomy.enabled, true);
	assert.equal(config.autonomy.maxRepairAttempts, 1);
	assert.equal(config.autonomy.resultMaxChars, 6000);
	assert.deepEqual(config.autonomy.checks, [{ name: "smoke", command: "node", args: ["-v"], timeoutSeconds: 15 }]);
	const stAuto = (await call("/api/state")).data.autonomy;
	assert.equal(stAuto.enabled, true);
	assert.deepEqual(stAuto.checks, [{ name: "smoke", command: "node", args: ["-v"], timeoutSeconds: 15 }]);
	assert.equal((await call("/api/autonomy", { expectedSession: "s1", checks: [] })).status, 200);
	assert.deepEqual(config.autonomy.checks, []);
	check(true, "网页端快捷启停、API 成员编辑、并发预算、自动验收与总控修改生效且忙碌保护 (409) 正常");

	// 2.4 总控模型目录与线程内切换（只写 Durable 模型选择，历史保留）
	const modelState = (await call("/api/state")).data.orchestrator;
	assert.deepEqual([...modelState.models].sort(), ["faux-orchestrator", "faux-two"], "状态接口暴露当前提供商的模型目录");
	assert.equal(modelState.currentModel, "faux-orchestrator");
	const switchRes = await call("/api/model", { expectedSession: "s1", modelId: "faux-two" });
	assert.equal(switchRes.status, 200);
	assert.equal(switchRes.data.modelId, "faux-two");
	assert.equal((await app.root.agent(BACKGROUND_CONTEXT)).model?.modelId, "faux-two");
	assert.equal((await call("/api/state")).data.orchestrator.currentModel, "faux-two");
	assert.equal((await call("/api/model", { expectedSession: "s1", modelId: "missing-model" })).status, 404);
	assert.equal((await call("/api/model", { expectedSession: "s1", modelId: "" })).status, 400);
	assert.equal((await call("/api/model", { expectedSession: "s1", modelId: "faux-orchestrator" })).status, 200, "可切回原模型");
	check(true, "总控模型目录下发、线程内切换与非法模型拒绝正常");

	// 2.5 本地网关偏好（资源中心）与多 Key API 成员
	const proxyOn = await call("/api/proxy", { expectedSession: "s1", enabled: true, captureCli: { claude: true, gemini: false }, redactAction: "block" });
	assert.equal(proxyOn.status, 200);
	assert.equal(config.proxy?.enabled, true);
	assert.equal(config.proxy?.captureCli.claude, true);
	assert.equal(config.proxy?.captureCli.gemini, false);
	assert.equal(config.proxy?.redact.action, "block");
	assert.equal((await call("/api/proxy", { expectedSession: "s1", enabled: "yes" })).status, 400);
	assert.equal((await call("/api/proxy", { expectedSession: "s1", captureCli: { codex: 1 } })).status, 400);
	const stateAfterProxy = (await call("/api/state")).data;
	assert.equal(stateAfterProxy.proxyStatus.enabled, true);
	assert.equal(stateAfterProxy.proxyStatus.captureCli.gemini, false);
	assert.equal(stateAfterProxy.proxyStatus.redactAction, "block");
	assert.ok(stateAfterProxy.proxyStatus.upstreams?.openai, "状态接口提供上游与 Key 数量概览");

	const multiKeyRes = await call("/api/agents", {
		expectedSession: "s1",
		id: "relay_coder",
		name: "中转编码",
		description: "中转站编码成员",
		type: "openai-compatible",
		baseUrl: "https://relay.invalid/v1",
		defaultModel: "relay-model",
		workspace: "code",
		tools: ["read", "write"],
		secret: "RELAY_KEY_ONE\nRELAY_KEY_TWO",
	});
	assert.equal(multiKeyRes.status, 200);
	const relayCreds = config.agents.relay_coder!.api!.credentials ?? [];
	assert.equal(relayCreds.length, 2, "多把 Key 落盘为本机凭据池");
	assert.equal(readCredential(relayCreds[0]), "RELAY_KEY_ONE");
	assert.equal(readCredential(relayCreds[1]), "RELAY_KEY_TWO");
	const relayState = (await call("/api/state")).data;
	assert.equal(relayState.agents.find((a: any) => a.kind === "relay_coder").api.keyCount, 2);
	assert(!JSON.stringify(relayState).includes("RELAY_KEY_ONE"), "多 Key 同样不泄漏明文");
	check(true, "网关偏好启停/接管/脱敏与多 Key API 成员资源接入生效且零明文泄漏");

	// 2.6 上游分组/中转目标编辑 + 连通性探测（本地假服务，不请求外网）
	const probeHits: string[] = [];
	const probeServer = createServer((req, res) => {
		probeHits.push(`${req.url}|${String(req.headers.authorization ?? "")}`);
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "probe-model-1" }, { id: "probe-model-2" }] }));
			return;
		}
		if (req.url === "/unauth/v1/models") {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("not found");
	});
	await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
	const probePort = (probeServer.address() as { port: number }).port;
	try {
		const addRoute = await call("/api/proxy/routes", {
			expectedSession: "s1",
			action: "save-target",
			protocol: "openai",
			target: { name: "local-relay", baseUrl: `http://127.0.0.1:${probePort}/v1`, model: "probe-model-1", secret: "PROBE_KEY_ONE\nPROBE_KEY_TWO" },
		});
		assert.equal(addRoute.status, 200);
		const groupTarget = config.proxy?.groups?.openai?.targets[0];
		assert.equal(groupTarget?.name, "local-relay");
		assert.equal(groupTarget?.baseUrl, `http://127.0.0.1:${probePort}/v1`);
		assert.equal(config.proxy?.groups?.openai?.strategy, "rotate");
		assert.equal(groupTarget?.credentials?.length, 2);
		assert(!readFileSync(configPath, "utf8").includes("PROBE_KEY_ONE"), "路由目标密钥不入配置文件");
		const stateWithGroup = (await call("/api/state")).data;
		const stateTarget = stateWithGroup.proxyStatus.groups.openai.targets[0];
		assert.equal(stateTarget.baseUrl, `http://127.0.0.1:${probePort}/v1`);
		assert.equal(stateTarget.keyCount, 2);
		assert(!JSON.stringify(stateWithGroup).includes("PROBE_KEY_ONE"), "状态接口不泄漏路由目标密钥");
		const probeOk = await call("/api/proxy/probe", { expectedSession: "s1", kind: "group", protocol: "openai", index: 0 });
		assert.equal(probeOk.status, 200);
		assert.equal(probeOk.data.ok, true);
		assert.equal(probeOk.data.modelCount, 2);
		assert.deepEqual(probeOk.data.models, ["probe-model-1", "probe-model-2"]);
		assert(probeHits.some((hit) => hit === "/v1/models|Bearer PROBE_KEY_ONE"), "探测只请求模型列表，并使用首个 Key");
		const strategyRes = await call("/api/proxy/routes", { expectedSession: "s1", action: "set-strategy", protocol: "openai", strategy: "order" });
		assert.equal(strategyRes.status, 200);
		assert.equal(config.proxy?.groups?.openai?.strategy, "order");
		const editRoute = await call("/api/proxy/routes", { expectedSession: "s1", action: "save-target", protocol: "openai", index: 0, target: { name: "local-relay-2", baseUrl: `http://127.0.0.1:${probePort}/unauth/v1` } });
		assert.equal(editRoute.status, 200);
		assert.equal(config.proxy?.groups?.openai?.targets[0]?.name, "local-relay-2");
		assert.equal(config.proxy?.groups?.openai?.targets[0]?.credentials?.length, 2, "留空密钥保留 Key 池");
		const probeDenied = await call("/api/proxy/probe", { expectedSession: "s1", kind: "group", protocol: "openai", index: 0 });
		assert.equal(probeDenied.status, 200);
		assert.equal(probeDenied.data.ok, false);
		assert.equal(probeDenied.data.status, 401);
		assert(String(probeDenied.data.detail).includes("鉴权失败"));
		assert.equal((await call("/api/proxy/routes", { expectedSession: "s1", action: "save-target", protocol: "openai", target: { baseUrl: "ftp://bad" } })).status, 400);
		assert.equal((await call("/api/proxy/routes", { expectedSession: "s1", action: "save-target", protocol: "bad", target: { baseUrl: "https://x" } })).status, 400);
		assert.equal((await call("/api/proxy/routes", { expectedSession: "s1", action: "remove-target", protocol: "openai", index: 9 })).status, 400);
		const removeRoute = await call("/api/proxy/routes", { expectedSession: "s1", action: "remove-target", protocol: "openai", index: 0 });
		assert.equal(removeRoute.status, 200);
		assert.equal(config.proxy?.groups?.openai, undefined, "删除最后一个目标后分组自动移除");
		const probeMissing = await call("/api/proxy/probe", { expectedSession: "s1", kind: "group", protocol: "openai", index: 0 });
		assert.equal(probeMissing.status, 200);
		assert.equal(probeMissing.data.ok, false);
		check(true, "中转分组/目标编辑、多 Key 凭据池与连通性探测（仅模型列表 GET）正常");
	} finally {
		await new Promise<void>((resolve) => { probeServer.close(() => resolve()); probeServer.closeAllConnections(); });
	}

	// 3. workflow pause/resume + /api/topology 任务图字段
	assert.equal((await call("/api/workflow", { expectedSession: "s1", action: "pause" })).data.paused, true);
	assert.equal((await call("/api/state")).data.workflow.paused, true);
	assert.equal((await call("/api/workflow", { expectedSession: "s1", action: "resume" })).data.paused, false);
	assert.equal((await call("/api/state")).data.workflow.paused, false);

	await app.harness.commit(async (tx) => {
		const b = await tx.doc(Board);
		const now = Date.now();
		b.order = ["T1", "T2"];
		b.tasks.T1 = {
			id: "T1", title: "冻结契约与实现", status: "done", deps: [], changes: [], notes: [], dispatches: [],
			scope: { allow: ["src/"], forbid: ["test/"] },
			reviewer: { member: "reviewer_web", blind: true },
			checksByMember: [{ status: "accepted", member: "reviewer_web", sourceResultId: "res-1", evidence: "通过", at: now }],
			createdAt: now, updatedAt: now,
		};
		b.tasks.T2 = {
			id: "T2", title: "编写独立测试", status: "blocked", deps: ["T1"], changes: [], notes: [], dispatches: [],
			scope: { allow: ["test/"], forbid: ["src/"] },
			controllerId: String(app.root.id),
			lastAttempt: { callId: "c-last", controllerId: String(app.root.id), dispatchTaskId: "1", member: "claude", task: "x" },
			recoveries: [{ id: "rec-1", controllerId: String(app.root.id), action: "supply", member: "claude", note: "补充背景", fromResult: null, originalTask: "x", status: "prepared", at: now, previousStatus: "blocked" }],
			createdAt: now, updatedAt: now,
		};
	}, BACKGROUND_CONTEXT);

	const topo = (await call("/api/topology")).data;
	assert.equal(topo.tasks.length, 2);
	assert.equal(topo.tasks[0].reviewer.blind, true);
	assert.deepEqual(topo.tasks[0].scope.allow, ["src/"]);
	const cancelRec = await call("/api/tasks/T2/recover", { expectedSession: "s1", action: "cancel", note: "撤销恢复计划" });
	assert.equal(cancelRec.status, 200);
	assert.equal((await app.harness.snapshot(Board, BACKGROUND_CONTEXT))!.tasks.T2!.recoveries![0]!.status, "cancelled");
	check(true, "workflow 开关、topology DAG 数据下发与任务恢复取消接口正常");

	// 4. 外部操作核对与改动 Apply / Clean
	await app.harness.commit(async (tx) => {
		const ops = await tx.doc(Operations);
		ops.operations["op-1"] = {
			id: "op-1", member: "reviewer_web", tool: "submit_pr", method: "POST", endpoint: "https://api.example.invalid/pr",
			argumentsHash: "abc", taskId: "999999", conversationId: "s1", status: "unknown", createdAt: Date.now(), updatedAt: Date.now(),
		};
	}, BACKGROUND_CONTEXT);
	const opRes = await call("/api/operations/op-1/resolve", { expectedSession: "s1", outcome: "succeeded", evidence: "控制台确认编号 #42" });
	assert.equal(opRes.status, 200);
	assert.equal((await call("/api/state")).data.operations[0].resolution.outcome, "succeeded");

	const base = await snapshot(dir);
	const wtPath = join(dir, "worktrees", "web-test");
	const branch = "lemma/web-test";
	await addWorktree(dir, wtPath, branch, base);
	writeFileSync(join(wtPath, "app.ts"), "export const v = 2;\n");
	const head = (await commitAll(wtPath, "apply from web"))!;
	const files = await numstat(dir, base, head);
	app.changes.upsert({
		id: "c1", agent: "claude", callId: "call-1", task: "更新版本号", root: dir, subdir: ".", path: wtPath, branch,
		base, head, files, add: files.reduce((s, f) => s + f.add, 0), del: files.reduce((s, f) => s + f.del, 0), status: "pending", createdAt: Date.now(), updatedAt: Date.now(),
	});
	const snapBeforeApply = (await call("/api/workbench/snapshot")).data;
	const wtSummary = snapBeforeApply.changes.find((ch: any) => ch.id === "c1");
	assert.equal(wtSummary.path, wtPath, "工作树快照包含 worktree 路径供工作树视图使用");
	assert.equal(wtSummary.branch, branch);
	assert.equal(wtSummary.base, base);
	assert.equal(wtSummary.head, head);
	const applyRes = await call("/api/changes/c1/apply", { expectedSession: "s1" });
	assert.equal(applyRes.status, 200);
	assert.equal(readFileSync(join(dir, "app.ts"), "utf8").trim(), "export const v = 2;");
	const cleanRes = await call("/api/changes/clean", { expectedSession: "s1" });
	assert.equal(cleanRes.status, 200);
	assert(notes.some((n) => n.includes("已新增成员")));
	check(true, "外部操作人工核对、改动 Apply 到主目录、Clean worktree 与终端通知均通过");

	console.log("\n网页配置与协作控制测试全部通过 ✅");
} finally {
	await admin.close();
	if (oldCredFile === undefined) delete process.env.LEMMA_CREDENTIALS_FILE;
	else process.env.LEMMA_CREDENTIALS_FILE = oldCredFile;
	try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
