// 硬契约与安全边界防护测试（规范维度 3）：
// 1) api.bash 逃逸命令（sed / cp / python -c / node -e / git checkout）触及 scope.forbid 物理拦截；
// 2) 符号链接/目录联接（symlink / junction）逃逸 workdir 外与跳入 scope.forbid 物理拦截；
// 3) 本地 Web 控制台（admin.ts）Host 重绑定、跨站 Origin、非 JSON 请求拒绝与凭据零泄露。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { bashRefusal, bashScopeRefusal, memberProvider, pathRefusal } from "../src/api-member.ts";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

// ---- 1. Shell（api.bash）逃逸拦截 vs 正常测试命令放行 ----
const scope = { allow: ["src/"], forbid: ["test/"] };
const apiPerm = {
	type: "openai-compatible" as const,
	baseUrl: "https://example.invalid",
	apiKeyEnv: ["DEEPSEEK_API_KEY"],
	tools: ["read", "write", "edit", "bash"] as ("read" | "write" | "edit" | "bash")[],
	bash: "allowlist" as const,
	bashAllow: ["node", "sed", "cp", "python", "git"],
	maxTurns: 4,
	maxTokens: 2048,
};

for (const escapeCmd of [
	"sed -i s/1/2/ test/app.test.js",
	"cp src/x.js test/app.test.js",
	"python -c \"open('test/app.test.js','w').write('x')\"",
	"node -e \"fs.writeFileSync('src/a.js','ok')\"",
	"git checkout test/app.test.js",
]) {
	assert.ok(bashScopeRefusal(escapeCmd, scope), `Shell 逃逸命令必须被拦截: ${escapeCmd}`);
}
assert.ok(bashRefusal("node --test src/a.js && sed -i s/a/b/ test/app.test.js", apiPerm), "Shell 操作符串接必须被拒绝");
assert.equal(bashRefusal("node --test test/app.test.js", apiPerm), undefined, "只读测试命令允许运行");
assert.equal(bashScopeRefusal("node --test test/app.test.js", scope), undefined, "只读测试命令运行 test/ 不被误杀");
assert.equal(bashScopeRefusal("node --check src/index.js", scope), undefined, "node --check 不被误杀");
assert.equal(
	bashScopeRefusal("node -e \"const r = new Range('<2'); console.log(r.test('0.0.0'))\"", scope),
	undefined,
	"node -e 中调用 .test() 等正常标识符不得被 scope.forbid: test/ 误拦截",
);
assert.ok(bashScopeRefusal("node -e \"console.log('test/foo.js')\"", scope), "node -e 触及 test/ 路径仍被拦截");
assert.ok(bashScopeRefusal("node -e \"require('./test/helper')\"", scope), "node -e 触及 ./test/ 路径仍被拦截");
assert.ok(bashScopeRefusal("node -e \"fs.writeFileSync('a.js', 'x')\"", scope), "node -e 写文件仍被拦截");
check(true, "api.bash 逃逸命令（sed/cp/python -c/node -e/git checkout）100% 阻断且合法测试/内联脚本放行");

// ---- 2. Symlink / Junction 逃逸隔离工作区外与跳入 scope.forbid 物理拦截 ----
const sandbox = mkdtempSync(join(tmpdir(), "lemma-sec-"));
const workdir = join(sandbox, "wt");
const outside = join(sandbox, "outside-secret");
mkdirSync(join(workdir, "src"), { recursive: true });
mkdirSync(join(workdir, "test"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(outside, "secret.txt"), "SECRET_KEY=topsecret\n");
writeFileSync(join(workdir, "test", "guard.test.js"), "export const ok = true;\n");
const linkKind = process.platform === "win32" ? "junction" : "dir";
symlinkSync(outside, join(workdir, "src", "link-out"), linkKind);
symlinkSync(join(workdir, "test"), join(workdir, "src", "link-test"), linkKind);

assert.ok(pathRefusal("src/link-out/secret.txt", workdir), "通过 symlink/junction 逃逸出工作目录外必须被拦截");
check(true, "符号链接/目录联接逃逸出 workdir 外被 pathRefusal 物理拦截");

const cfg = testConfig();
cfg.workdir = workdir;
cfg.isolation.enabled = false;
cfg.agents.deepseek = {
	...cfg.agents.deepseek,
	enabled: true,
	defaultModel: "deepseek-flash",
	models: [{ id: "deepseek-flash", tier: "economy" }],
	api: { ...apiPerm, tools: ["read", "write", "edit", "bash"], bash: "allowlist", bashAllow: ["node"] },
};
process.env.DEEPSEEK_API_KEY = "sk-lemma-super-secret-plaintext-should-never-leak";
const orch = fauxOrchestrator();
const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
const memberProv = fauxProvider({ provider: memberProvider("deepseek"), models: [{ id: "deepseek-flash" }] });
const app = await openApp(cfg, orch, ctx, { memory: true });
orch.models.setProvider(memberProv.provider);
let blockedSymlinkWrite = false;
let blockedBashForbid = false;
memberProv.setResponses([
	fauxAssistantMessage([
		fauxToolCall("write", { path: "src/link-test/guard.test.js", content: "// tampered via symlink" }, { id: "w_sym" }),
		fauxToolCall("bash", { command: 'node -e "fs.writeFileSync(\'test/guard.test.js\',\'x\')"' }, { id: "b_esc" }),
	], { stopReason: "toolUse" }),
	(c) => {
		const res = (c.messages ?? []).filter((m: any) => m.role === "toolResult");
		blockedSymlinkWrite = res.some((r: any) => r.isError && /forbid|禁止|逃逸|工作目录之外/i.test((r.content ?? []).map((b: any) => b.text ?? "").join("")));
		blockedBashForbid = res.some((r: any) => r.isError && /forbid|禁止|拦截|Shell/i.test((r.content ?? []).map((b: any) => b.text ?? "").join("")));
		return fauxAssistantMessage(fauxText("blocked as expected"));
	},
]);
orch.faux.setResponses([
	fauxAssistantMessage([fauxToolCall("plan_tasks", { tasks: [{ title: "T1", role: "DeepSeek", acceptance: "ok", scope }] }, { id: "pt1" })], { stopReason: "toolUse" }),
	fauxAssistantMessage([fauxToolCall("ask_deepseek", { task: "attempt symlink + node -e escape", task_id: "T1" }, { id: "ad1" })], { stopReason: "toolUse" }),
	() => fauxAssistantMessage(fauxText("done")),
]);
const subRun = await app.root.submit({ type: "input", content: "test scope escape" }, ctx);
await subRun.wait(ctx);
assert.ok(blockedSymlinkWrite, "beforeTool 必须物理拦截经 src/link-test 写入 scope.forbid 的操作");
assert.ok(blockedBashForbid, "beforeTool 必须物理拦截 node -e 触及 test/ 的逃逸操作");
assert.equal((await import("node:fs")).readFileSync(join(workdir, "test", "guard.test.js"), "utf8"), "export const ok = true;\n");
check(true, "beforeTool 在运行时真实拦截 symlink 写保护目录与 bash 脚本逃逸");

// ---- 3. Web 控制台 Host / Origin / Content-Type 边界 & 凭据零泄露 ----
const admin = await startAdmin({
	app,
	config: cfg,
	configPath: "test-only.json",
	orchestrator: { ...orch, describe: "faux" },
	port: 0,
	context: ctx,
});
const rawReq = (method: string, path: string, headers: Record<string, string>, body?: string) =>
	new Promise<{ status: number; body: string }>((resolve, reject) => {
		const r = request(admin.url + path, { method, headers }, (res) => {
			let s = "";
			res.on("data", (c) => (s += c));
			res.on("end", () => resolve({ status: res.statusCode!, body: s }));
		});
		r.on("error", reject);
		r.end(body);
	});
try {
	assert.equal((await rawReq("GET", "/api/state", { host: "evil.attacker.com" })).status, 403, "伪造 Host 头必须被拒绝 403");
	assert.equal(
		(await rawReq("POST", "/api/reset", { "content-type": "application/json", origin: "https://evil.attacker.com" }, "{}")).status,
		403,
		"跨站 Origin POST 必须被拒绝 403",
	);
	assert.equal(
		(await rawReq("POST", "/api/reset", { "content-type": "text/plain" }, "{}")).status,
		403,
		"非 application/json 的 POST 写请求必须被拒绝 403",
	);
	const stateRes = await rawReq("GET", "/api/state", {});
	assert.equal(stateRes.status, 200);
	assert.ok(!stateRes.body.includes("sk-lemma-super-secret-plaintext"), "控制台 /api/state 不得泄露环境变量凭据明文");
	check(true, "admin 控制台 100% 拒绝 Host 重绑定、跨站 Origin 与非 JSON 写操作，且凭据零泄露");
} finally {
	await admin.close();
	await app.harness.close(ctx);
	delete process.env.DEEPSEEK_API_KEY;
	try { rmSync(sandbox, { recursive: true, force: true }); } catch {}
}
console.log("\n硬契约与安全边界防护测试通过 ✅");
