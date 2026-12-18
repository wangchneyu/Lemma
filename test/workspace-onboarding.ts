// @ts-nocheck
// First-run setup guide tests (happy-dom).
// Run: node --no-warnings test/workspace-onboarding.ts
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
	Node: window.Node,
	Event: window.Event,
});
globalThis.CSS = (window as unknown as { CSS?: { escape: (value: string) => string } }).CSS ?? { escape: (value: string) => value };

const { buildSetupGuide, renderSetupGuideHtml } = await import("../web/js/workspace-onboarding.js");

// 1. No key + local Claude login available
const needsKeyState = {
	canEditSettings: true,
	needsOnboarding: true,
	orchestrator: { describe: "未配置", modelId: "", currentModel: "", baseUrl: "" },
	agents: [
		{ kind: "claude", available: false, workspace: "code", reason: "缺少总控密钥" },
	],
	proxyStatus: {
		discoveredAccounts: [
			{ provider: "claude", kind: "cli", detected: true, authMode: "oauth", source: "~/.claude OAuth 登录态", keyCount: 0 },
			{ provider: "codex", kind: "cli", detected: false, authMode: "none", source: "未检测到凭据", keyCount: 0 },
		],
	},
};
const guide = buildSetupGuide(needsKeyState);
assert.equal(guide.needed, true);
assert.equal(guide.needsKey, true);
assert.equal(guide.noCoding, true);
assert.equal(guide.hasClaudeLogin, true);
assert.equal(guide.canEdit, true);
assert.equal(guide.detectedCount, 1);
assert.equal(guide.accountCount, 2);
assert.equal(guide.codingCount, 0);
assert(guide.title.includes("先接入一个模型资源"));
assert(guide.summary.includes("总控：未配置可用密钥"));
assert(guide.summary.includes("本机扫描：1/2"));

const html = renderSetupGuideHtml(needsKeyState);
assert(html.includes('data-setup-action="connect"'));
assert(html.includes('data-setup-action="use-native"'));
assert(html.includes('data-setup-action="resources"'));
assert(html.includes('data-setup-action="refresh"'));
assert(html.includes("本机资源 1/2"));
assert(html.includes("总控 待配置"));
assert(html.includes("编码成员 0"));
assert(html.includes("ws-setup-steps"));
assert(html.includes("确认合并"));
console.log("✓ setup guide appears when total control key is missing and offers local Claude login");

// 2. Healthy state -> no guide
const healthyState = {
	canEditSettings: true,
	needsOnboarding: false,
	orchestrator: { currentModel: "deepseek-chat", modelId: "deepseek-chat" },
	agents: [{ kind: "deepseek", available: true, workspace: "code" }],
	proxyStatus: { discoveredAccounts: [{ provider: "deepseek", detected: true, authMode: "api-key" }] },
};
const healthyGuide = buildSetupGuide(healthyState);
assert.equal(healthyGuide.needed, false);
assert.equal(renderSetupGuideHtml(healthyState), "");
assert.equal(buildSetupGuide(null), null);
assert.equal(renderSetupGuideHtml(null), "");
console.log("✓ setup guide stays hidden when controller and coding members are ready");

// 3. No coding members but controller ready
const noCodingState = {
	canEditSettings: true,
	needsOnboarding: false,
	orchestrator: { currentModel: "deepseek-chat", modelId: "deepseek-chat" },
	agents: [{ kind: "deepseek", available: false, workspace: "code", reason: "密钥失效" }],
	proxyStatus: { discoveredAccounts: [{ provider: "deepseek", detected: false, authMode: "none" }] },
};
const noCodingGuide = buildSetupGuide(noCodingState);
assert.equal(noCodingGuide.needed, true);
assert.equal(noCodingGuide.needsKey, false);
assert.equal(noCodingGuide.noCoding, true);
assert(noCodingGuide.title.includes("还没有可用的编码成员"));
assert(noCodingGuide.summary.includes("总控：deepseek-chat"));
const noCodingHtml = renderSetupGuideHtml(noCodingState);
assert(noCodingHtml.includes("总控 已就绪"));
assert(!noCodingHtml.includes('data-setup-action="use-native"'));
assert(noCodingHtml.includes("添加或启用至少一个编码成员"));
console.log("✓ guide surfaces missing coding members separately from controller key");

// 4. Read-only entry (canEdit false) hides edit actions and explains terminal onboarding
const readOnlyState = {
	...needsKeyState,
	canEditSettings: false,
	proxyStatus: { discoveredAccounts: [] },
};
const readOnlyHtml = renderSetupGuideHtml(readOnlyState);
assert(!readOnlyHtml.includes('data-setup-action="connect"'));
assert(!readOnlyHtml.includes('data-setup-action="use-native"'));
assert(readOnlyHtml.includes('data-setup-action="resources"'));
assert(readOnlyHtml.includes("/onboarding"));
console.log("✓ read-only entry explains terminal onboarding instead of dead buttons");

// 5. Hostile model/id strings are escaped in the summary
const hostileState = {
	...noCodingState,
	orchestrator: { currentModel: '<script>alert(1)</script>', modelId: "x" },
	proxyStatus: { discoveredAccounts: [{ provider: "<img src=x>", detected: true, authMode: "oauth" }] },
};
const hostileHtml = renderSetupGuideHtml(hostileState);
assert(!hostileHtml.includes("<script>"));
assert(!hostileHtml.includes("<img src=x>"));
assert(hostileHtml.includes("&lt;script&gt;"));
console.log("✓ setup guide escapes dynamic summary text");

console.log("\nonboarding setup guide tests passed ✅");
