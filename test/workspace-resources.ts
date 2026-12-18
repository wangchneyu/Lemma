// @ts-nocheck
// Resource Center component/model tests (happy-dom): local subscriptions/relays/members/gateway rendering.
// Run: node --no-warnings test/workspace-resources.ts
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost/workspace.html" });
const document = window.document;
Object.assign(globalThis, {
	window,
	document,
	location: window.location,
	history: window.history,
	localStorage: window.localStorage,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLSelectElement: window.HTMLSelectElement,
	Node: window.Node,
	Event: window.Event,
	KeyboardEvent: window.KeyboardEvent,
	MouseEvent: window.MouseEvent,
});
globalThis.CSS = (window as unknown as { CSS?: { escape: (value: string) => string } }).CSS ?? { escape: (value: string) => value };

const { buildResourceOverview, renderResourcesHtml, buildResourceRequest, probeRequest, buildProxyTargetRequest } = await import("../web/js/workspace-resources.js");

const baseState: any = {
	canEditSettings: true,
	needsOnboarding: false,
	workdir: "D:/repo",
	budget: { perRunUsd: 3, spent: 0.42 },
	resources: { reservedUsd: 0.05 },
	orchestrator: {
		describe: "deepseek/deepseek-chat",
		type: "openai-compatible",
		modelId: "deepseek-chat",
		baseUrl: "https://api.deepseek.com",
		keySource: "本机凭据文件",
		hasCredential: true,
		maxTurns: 40,
		price: { input: 0.27, output: 1.1 },
	},
	proxyStatus: {
		enabled: true,
		mode: "byok",
		listenUrl: "http://127.0.0.1:8787/proxy",
		bridgeEnabled: true,
		redactEnabled: true,
		redactAction: "mask",
		captureCli: { claude: true, codex: false, gemini: true },
		compactModel: "deepseek-chat",
		modelMapCount: 2,
		modelMap: { "claude-sonnet-5-5": "deepseek-chat" },
		totals: { requests: 12, retries: 1, blocked: 0, redacted: 2 },
		pool: {
			activeStickyCount: 2,
			channels: [
				{ poolId: "openai:0", label: "deepseek", protocol: "openai", healthy: true, remainingSec: 0, successes: 5, failures: 1, failovers: 1 },
				{ poolId: "openai:1", label: "deepseek-backup", protocol: "openai", healthy: false, remainingSec: 42, successes: 0, failures: 2, failovers: 0 },
			],
			cooledKeys: [{ poolId: "openai:1", label: "deepseek-backup", remainingSec: 42 }],
		},
		groups: {
			openai: { strategy: "rotate", targets: [{ name: "deepseek", protocol: "openai", host: "api.deepseek.com", model: "deepseek-chat", keyCount: 2 }] },
		},
		upstreams: {
			anthropic: { baseUrl: "https://api.anthropic.com", keyCount: 0 },
			openai: { baseUrl: "https://api.deepseek.com", keyCount: 2 },
			gemini: { baseUrl: "https://generativelanguage.googleapis.com", keyCount: 0 },
		},
		discoveredAccounts: [
			{ provider: "claude", kind: "cli", detected: true, authMode: "oauth", source: "~/.claude OAuth 登录态", keyCount: 0 },
			{ provider: "codex", kind: "cli", detected: true, authMode: "api-key", source: "~/.codex/auth.json", keyCount: 1 },
			{ provider: "deepseek", kind: "api", detected: true, authMode: "key-pool", source: "多 Key 池 (2)", keyCount: 2, baseUrl: "https://api.deepseek.com" },
		],
	},
	agents: [
		{ kind: "claude", label: "Claude Code", transport: "cli", workspace: "code", available: true, enabled: true, defaultModel: null, models: [], modelCount: 0, price: null, api: null },
		{
			kind: "deepseek", label: "DeepSeek", transport: "api", workspace: "code", available: true, enabled: true,
			defaultModel: "deepseek-chat", models: [{ id: "deepseek-chat" }], modelCount: 1, price: { input: 0.27, output: 1.1 },
			api: { type: "openai-compatible", baseUrl: "https://api.deepseek.com", host: "api.deepseek.com", keySource: "多 Key 凭据池", keyCount: 2, hasCredential: true },
		},
	],
	agentStats: {
		deepseek: { total: 2, done: 1, error: 0, cost: 0.12 },
		claude: { total: 1, done: 1, error: 0, cost: 0 },
	},
	costLedger: [
		{ member: "deepseek", category: "member", costUsd: 0.12, at: 1 },
		{ member: "claude", category: "member", costUsd: null, at: 2 },
	],
	onboardingPresets: [
		{ id: "deepseek", label: "DeepSeek", type: "openai-compatible", protocol: "openai", baseUrl: "https://api.deepseek.com", defaultModel: "deepseek-chat" },
		{ id: "custom", label: "自定义中转", type: "openai-compatible", protocol: "openai", baseUrl: "", defaultModel: "" },
	],
};

// 1. Overview model reflects subscription/relay/member/gateway facts
const view = buildResourceOverview(baseState);
assert.equal(view.accounts.length, 3);
assert.equal(view.accounts.filter((a: any) => a.detected).length, 3);
assert.equal(view.accounts[0].authLabel, "订阅登录");
assert.equal(view.members.length, 2);
assert.equal(view.members.find((m: any) => m.kind === "claude").throughGateway, true, "gateway enabled + claude captured => through gateway");
assert.equal(view.members.find((m: any) => m.kind === "deepseek").throughGateway, true, "API members run through configured gateway");
assert.equal(view.members.find((m: any) => m.kind === "deepseek").keyCount, 2);
assert.equal(view.gateway.capturedCount, 2);
assert.equal(view.gateway.groups.length, 1);
assert.equal(view.gateway.groups[0].targets[0].host, "api.deepseek.com");
assert.equal(view.gateway.upstreams.find((u: any) => u.protocol === "openai").keyCount, 2);
assert.equal(view.gateway.pool.activeStickyCount, 2);
assert.equal(view.gateway.pool.channels.length, 2);
assert.equal(view.gateway.pool.channels[1].healthy, false);
assert.equal(view.gateway.pool.channels[1].remainingSec, 42);
assert.equal(view.gateway.pool.cooledKeys.length, 1);
assert.equal(view.usage.ledgerKnown, 0.12);
assert.equal(view.usage.ledgerUnknown, 1);
assert.equal(view.usage.budgetLimit, 3);
assert.equal(view.diagnostics.length, 0, "healthy state has no diagnostics");
console.log("✓ resource overview normalizes accounts/members/gateway/usage");

// 2. Rendering shows measured facts, capture toggles and actions
const html = renderResourcesHtml(baseState);
assert(html.includes("资源中心"));
assert(html.includes("Claude Code") && html.includes("~/.claude OAuth 登录态"));
assert(html.includes("deepseek-chat") && html.includes("多 Key 凭据池"));
assert(html.includes("经本地网关"));
assert(html.includes('data-resource-action="connect"'));
assert(html.includes('data-resource-action="toggle-proxy"'));
assert(html.includes('data-resource-action="use-native"'));
assert(html.includes('data-resource-capture="claude" checked'), "claude capture is checked");
assert(html.includes('data-resource-capture="codex" />'), "codex capture is unchecked");
assert(html.includes("api.deepseek.com"));
assert(html.includes("费用未知") && html.includes("1 次"));
assert(html.includes("通道健康") && html.includes("冷却 42s") && html.includes("成功 5"));
assert(html.includes('data-resource-probe="orchestrator"'));
assert(html.includes('data-resource-probe="member:deepseek"'));
assert(html.includes('data-resource-probe="upstream:openai"'));
assert(html.includes('data-resource-probe="group:openai:0"'));
assert(html.includes('data-resource-target-edit="openai:0"'));
assert(html.includes('data-resource-target-remove="openai:0"'));
assert(html.includes('data-resource-target-add="openai"'));
assert(html.includes('data-resource-group-strategy="openai"'));
assert(!html.toLowerCase().includes(">script<"));
console.log("✓ resources view renders accounts, members, gateway and usage");

// 3. Escaping: hostile account/member strings never become HTML
const hostile = structuredClone(baseState);
hostile.proxyStatus.discoveredAccounts[0].source = '<img src=x onerror="window.attacked=true">';
hostile.proxyStatus.discoveredAccounts[0].provider = "<script>alert(1)</script>";
hostile.proxyStatus.discoveredAccounts[0].baseUrl = "https://evil.invalid/<svg onload=alert(1)>";
hostile.agents[1].label = '<script>alert(2)</script>';
hostile.agents[1].api.baseUrl = '"><iframe src=x>';
hostile.proxyStatus.groups.openai.targets[0].name = "<img src=x>";
const hostileHtml = renderResourcesHtml(hostile);
assert(!hostileHtml.includes("<script>"));
assert(!hostileHtml.includes("<img src=x"));
assert(!hostileHtml.includes("<iframe"));
assert(!hostileHtml.includes("<svg"));
assert(hostileHtml.includes("&lt;script&gt;"));
console.log("✓ resource rendering escapes every external string");

// 4. Diagnostics: disabled gateway, missing onboarding, no detected resources
const disabled = structuredClone(baseState);
disabled.proxyStatus.enabled = false;
disabled.needsOnboarding = true;
disabled.costLedger = [];
for (const item of disabled.proxyStatus.discoveredAccounts) item.detected = false;
const disabledView = buildResourceOverview(disabled);
assert(disabledView.diagnostics.some((d: any) => d.action === "connect"));
assert(disabledView.diagnostics.some((d: any) => d.action === "toggle-proxy"));
assert.equal(disabledView.members.find((m: any) => m.kind === "claude").gatewayLabel, "网关未启用");
const disabledHtml = renderResourcesHtml(disabled);
assert(disabledHtml.includes("启用网关"));
assert(disabledHtml.includes("总控还没有可用密钥"));
console.log("✓ diagnostics point to concrete actions when setup is incomplete");

// 5. Budget warning & coding member availability
const noBudget = structuredClone(baseState);
noBudget.budget.perRunUsd = null;
noBudget.agents[0].available = false;
noBudget.agents[0].reason = "未检测到 Claude 登录态";
noBudget.agents[1].available = false;
noBudget.agents[1].reason = "未找到密钥";
const warnView = buildResourceOverview(noBudget);
assert(warnView.diagnostics.some((d: any) => d.text.includes("预算上限")));
assert(warnView.diagnostics.some((d: any) => d.text.includes("没有可用编码成员")));
assert(renderResourcesHtml(noBudget).includes("未找到密钥"));
console.log("✓ budget and unavailable-member warnings surface");

// 6. buildResourceRequest: orchestrator preset request
const orchReq = buildResourceRequest({
	target: "orchestrator",
	preset: "deepseek",
	presetLabel: "DeepSeek",
	type: "openai-compatible",
	baseUrl: "https://api.deepseek.com///",
	modelId: "deepseek-chat",
	secret: "sk-one\nsk-two",
	strategy: "order",
	enableBridge: true,
});
assert.equal(orchReq.path, "/api/onboarding");
assert.equal(orchReq.body.mode, "byok");
assert.equal(orchReq.body.baseUrl, "https://api.deepseek.com");
assert.equal(orchReq.body.modelId, "deepseek-chat");
assert.equal(orchReq.body.secret, "sk-one\nsk-two");
assert.equal(orchReq.body.enableProxy, true);
assert.equal(orchReq.body.enableBridge, true);
assert.equal(orchReq.body.strategy, "order");
assert.equal(orchReq.body.type, "openai-compatible");
console.log("✓ orchestrator request maps to onboarding API with proxy enabled");

// 7. buildResourceRequest: API member request (coding workspace + tools + multi-key)
const memberReq = buildResourceRequest({
	target: "member",
	type: "anthropic-compatible",
	baseUrl: "https://relay.example.com/v1",
	modelId: "claude-relay",
	secret: "key-a,key-b",
	memberId: "relay_coder",
	memberName: "中转编码",
});
assert.equal(memberReq.path, "/api/agents");
assert.equal(memberReq.body.id, "relay_coder");
assert.equal(memberReq.body.workspace, "code");
assert.equal(memberReq.body.defaultModel, "claude-relay");
assert.equal(memberReq.body.type, "anthropic-compatible");
assert.deepEqual(memberReq.body.tools, ["read", "write", "edit", "bash"]);
assert(memberReq.body.bashAllow.includes("npm test"));
assert.equal(memberReq.body.secret, "key-a,key-b");
assert.equal(memberReq.body.name, "中转编码");
assert.throws(() => buildResourceRequest({ target: "member", memberId: "Bad ID", baseUrl: "https://x", modelId: "m" }), /成员 ID/);
assert.throws(() => buildResourceRequest({ target: "orchestrator", baseUrl: "", modelId: "m" }), /Base URL/);
assert.throws(() => buildResourceRequest({ target: "orchestrator", baseUrl: "https://x", modelId: "" }), /模型 ID/);
console.log("✓ member request maps to /api/agents with coding defaults and validates input");

// 8. Probe keys and proxy target requests
assert.deepEqual(probeRequest("orchestrator"), { kind: "orchestrator" });
assert.deepEqual(probeRequest("member:deepseek"), { kind: "member", member: "deepseek" });
assert.deepEqual(probeRequest("upstream:openai"), { kind: "upstream", protocol: "openai" });
assert.deepEqual(probeRequest("group:anthropic:2"), { kind: "group", protocol: "anthropic", index: 2 });
assert.throws(() => probeRequest("bogus"), /未知的探测目标/);

const strategyReq = buildProxyTargetRequest({ action: "set-strategy", protocol: "openai", strategy: "order" });
assert.deepEqual(strategyReq, { path: "/api/proxy/routes", body: { action: "set-strategy", protocol: "openai", strategy: "order" } });
const addTargetReq = buildProxyTargetRequest({ action: "save-target", protocol: "openai", name: "relay-main", baseUrl: "https://relay.example.com/v1/", model: "m1", secret: "k1\nk2" });
assert.equal(addTargetReq.path, "/api/proxy/routes");
assert.equal(addTargetReq.body.action, "save-target");
assert.equal(addTargetReq.body.protocol, "openai");
assert.equal(addTargetReq.body.index, undefined);
assert.deepEqual(addTargetReq.body.target, { baseUrl: "https://relay.example.com/v1", name: "relay-main", model: "m1", secret: "k1\nk2" });
const editTargetReq = buildProxyTargetRequest({ action: "save-target", protocol: "anthropic", index: 1, baseUrl: "https://relay.example.com", secret: "" });
assert.equal(editTargetReq.body.index, 1);
assert.equal("secret" in editTargetReq.body.target, false, "留空不回传密钥字段，保留原有 Key 池");
const removeReq = buildProxyTargetRequest({ action: "remove-target", protocol: "gemini", index: 0 });
assert.deepEqual(removeReq, { path: "/api/proxy/routes", body: { action: "remove-target", protocol: "gemini", index: 0 } });
assert.throws(() => buildProxyTargetRequest({ action: "save-target", protocol: "openai", baseUrl: "" }), /Base URL/);
assert.throws(() => buildProxyTargetRequest({ action: "save-target", protocol: "bogus", baseUrl: "https://x" }), /协议分组/);
assert.throws(() => buildProxyTargetRequest({ action: "remove-target", protocol: "openai", index: -1 }), /无效/);
console.log("✓ probe keys and proxy target request builders validate inputs");

console.log("\nresource center tests passed ✅");
