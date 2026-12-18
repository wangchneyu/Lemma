// Workspace 视觉基线：本地静态服务 + Edge headless + 固定夹具，截图到 output/visual-<时间戳>/。
// 用法：npm run visual:workspace [-- --out <dir>]
// 说明：只生成基线截图（不自动判定像素差异），确认后用 git/文件对比人工审查。
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { extname, join, normalize, resolve } from "node:path";
import { homedir } from "node:os";

const WEB = resolve("web");
const PORT = 8901;
const DEBUG_PORT = 9611;
const EDGE = process.env.EDGE_PATH
	?? (process.platform === "win32" ? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" : "msedge");
const outArg = process.argv.indexOf("--out");
const OUT = outArg >= 0 && process.argv[outArg + 1] ? resolve(process.argv[outArg + 1]) : resolve("output", `visual-${Date.now()}`);
const at = Date.now() - 3_600_000;

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp" };
const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (url.pathname.startsWith("/api/")) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
	const file = normalize(join(WEB, url.pathname === "/" ? "index.html" : url.pathname));
	if (!file.startsWith(normalize(WEB))) { res.writeHead(403); res.end(); return; }
	try {
		const body = await readFile(file);
		res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
		res.end(body);
	} catch { res.writeHead(404); res.end("not found"); }
});
await new Promise((done) => server.listen(PORT, "127.0.0.1", done));

const tasks = [
	{ id: "T1", title: "实现优惠码规则与边界校验", status: "done", deps: [], owner: "codex", acceptance: "空值、大小写与过期时间边界均覆盖并通过单测", changes: ["C1"], createdAt: at, updatedAt: at + 30_000, notes: ["已通过盲审"], dispatches: ["d1"], reviewer: { member: "claude", blind: true }, latestResult: "dispatch:1",
		verification: { resultId: "dispatch:1", contract: "c", passed: true, at: at + 20_000, checks: [{ name: "单测", passed: true, evidence: "24 passing" }] },
		checksByMember: [{ member: "claude", status: "accepted", evidence: "边界用例完整，金额与单位一致。", at: at + 25_000 }] },
	{ id: "T2", title: "购物车金额与舍入规则", status: "review", deps: ["T1"], owner: "deepseek", acceptance: "折扣叠加与两位小数舍入与结算契约一致", changes: ["C2"], createdAt: at, updatedAt: at + 40_000, notes: [], dispatches: ["d2"], latestResult: "dispatch:2" },
	{ id: "T3", title: "联调结算全流程并回归", status: "blocked", deps: ["T1", "T2"], owner: "codex", acceptance: "端到端 3 条主路径通过", changes: [], createdAt: at, updatedAt: at + 50_000, notes: ["并发金额漂移"], dispatches: ["d3"],
		lastAttempt: { callId: "d3", controllerId: "42", dispatchTaskId: "t3", member: "codex", model: "gpt-5-codex", at: at + 45_000 } },
];
const state = {
	workdir: "D:/work/settlement-service", profile: "strict", budget: { spent: 1.84, perRunUsd: 5 }, usage: [{ input: 184000, cacheRead: 126000, output: 21000 }],
	conversation: { id: 42 }, operations: [], sessions: [],
	jobs: [{ id: "J12", status: "running", callId: "d3", taskId: "T3", agent: "codex", model: "gpt-5-codex", startedAt: at + 46_000, output: ["读取 src/cart.ts", "12 passing"] }],
	agents: [
		{ kind: "codex", label: "Codex", available: true, workspace: "code", models: [{ id: "gpt-5-codex", tier: "standard" }] },
		{ kind: "claude", label: "Claude", available: true, workspace: "code", models: [{ id: "claude-sonnet-4.6", tier: "standard" }] },
		{ kind: "deepseek", label: "DeepSeek", available: true, workspace: "code", models: [{ id: "deepseek-chat", tier: "economy" }] },
	],
	project: { goal: "让结算金额可被机器验证：优惠码、折扣叠加、舍入与并发一致性全部有测试证据。", tasks },
	integrations: [{ id: "I3", status: "failed", changeStatus: "pending", sources: [{ id: "C1" }, { id: "C2" }], checks: [{ name: "结算全量回归", passed: false, exitCode: 1, output: "1 failing: concurrent total drift", at: at + 55_000 }] }],
};
const changes = [
	{ id: "C4", agent: "codex", status: "pending", filesCount: 2, add: 18, del: 6, branch: "pi/codex-c4a1", task: "并发结算金额漂移修复", createdAt: at + 60_000, updatedAt: at + 61_000 },
	{ id: "C1", agent: "codex", status: "pending", filesCount: 2, add: 86, del: 12, branch: "pi/codex-4f8a1c", task: "优惠码规则与边界校验", createdAt: at, updatedAt: at + 30_000 },
];
const cards = [{ kind: "blind_review", at: at + 25_000, member: "claude", verdict: "accept", reworks: 1, evidence: "边界用例完整，金额单位统一为分。", changeId: "C1" }];
const topology = {
	lanes: [
		{ id: "session-codex", agent: "codex", session: "session-codex-1", model: "gpt-5-codex" },
		{ id: "session-deepseek", agent: "deepseek", session: "session-deepseek-1", model: "deepseek-chat" },
		{ id: "session-claude", agent: "claude", session: "session-claude-1", model: "claude-sonnet-4.6" },
	],
	bars: [
		{ key: "d1", lane: "session-codex", agent: "codex", task: "实现优惠码规则与边界校验", running: false, status: "done", changeId: "C1", start: at, end: at + 30_000, job: "J10" },
		{ key: "d2", lane: "session-deepseek", agent: "deepseek", task: "实现购物车金额与舍入规则", running: false, status: "done", changeId: "C2", start: at + 1000, end: at + 40_000, job: "J11" },
		{ key: "d3", lane: "session-codex", agent: "codex", task: "联调结算全流程并回归", running: true, status: "open", changeId: null, start: at + 46_000, job: "J12" },
		{ key: "d4", lane: "session-claude", agent: "claude", task: "独立复核优惠码边界", running: false, status: "done", reviewRole: true, changeId: "C1", start: at + 25_000, end: at + 26_000, job: "J13" },
	],
	boardEvents: [{ id: "M1", from: "controller", to: "all", kind: "contract", text: "金额统一以分为单位；折扣按顺序叠加。", at: at + 500 }],
};
const items = [
	{ id: 1, type: "user", text: "实现结算模块：优惠码校验 + 购物车金额舍入，要求并发下金额不漂移，最后联合回归。", at },
	{ id: 2, type: "assistant", text: "我把目标拆成三个任务，让两位成员并行实现；T3 负责联调回归。", toolCalls: [{ id: "c1", name: "plan_tasks", args: { tasks: [{ title: "实现优惠码规则与边界校验" }] } }], at: at + 1000 },
	{ id: 3, type: "assistant", text: "两个实现分支已交付，T1 独立复核通过；T3 因并发金额漂移受阻。", at: at + 50_000 },
];
const live = { busy: true, turns: 8, partial: "正在补前端空状态：空购物车提示与网络失败重试入口……", tools: [], inbox: [] };
const diffText = [
	"diff --git a/src/cart.ts b/src/cart.ts",
	"--- a/src/cart.ts",
	"+++ b/src/cart.ts",
	"@@ -41,4 +41,6 @@ export function settle(items: Item[], coupon?: Coupon): Money {",
	" const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);",
	"-const total = Math.round(subtotal);",
	"+// 统一按分计算并校验溢出",
	"+const total = normalizeCents(subtotal);",
	"+if (!Number.isSafeInteger(total)) throw new Error(\"amount_overflow\");",
	" return { cents: total };",
].join("\n");

const stub = `
window.__wsPerfLog = [];
const json=(data)=>new Response(JSON.stringify(data),{status:200,headers:{"content-type":"application/json"}});
window.fetch=(input)=>{const u=typeof input==="string"?input:input.url;
 if(u.includes("/api/state")) return Promise.resolve(json(${JSON.stringify(state)}));
 if(u.includes("/api/workbench/snapshot")) return Promise.resolve(json({changes:${JSON.stringify(changes)},cards:${JSON.stringify(cards)},workbenchStream:null}));
if(u.includes("/api/conversations")) return Promise.resolve(json(Object.assign({"current":"visual","conversations":[{"id":"visual","title":"结算模块攻坚","digest":{"lastAt":0,"messageCount":18,"text":"优惠码、金额舍入、并发一致性"}},{"id":"c-ui","title":"结算页空状态与错误提示","digest":{"lastAt":0,"messageCount":6,"text":"空购物车、网络失败重试"}},{"id":"c-infra","title":"CI 缓存与构建提速","digest":{"lastAt":0,"messageCount":11,"text":"pnpm store cache"}},{"id":"c-docs","title":"接口文档与示例补全","digest":{"lastAt":0,"messageCount":9,"text":"README 与 API 示例"}},{"id":"c-perf","title":"长列表性能排查","digest":{"lastAt":0,"messageCount":14,"text":"虚拟化与渲染批次"}},{"id":"c-test","title":"回归测试补齐","digest":{"lastAt":0,"messageCount":4,"text":"边界与并发用例"}}]}, { conversations: {"current":"visual","conversations":[{"id":"visual","title":"结算模块攻坚","digest":{"lastAt":0,"messageCount":18,"text":"优惠码、金额舍入、并发一致性"}},{"id":"c-ui","title":"结算页空状态与错误提示","digest":{"lastAt":0,"messageCount":6,"text":"空购物车、网络失败重试"}},{"id":"c-infra","title":"CI 缓存与构建提速","digest":{"lastAt":0,"messageCount":11,"text":"pnpm store cache"}},{"id":"c-docs","title":"接口文档与示例补全","digest":{"lastAt":0,"messageCount":9,"text":"README 与 API 示例"}},{"id":"c-perf","title":"长列表性能排查","digest":{"lastAt":0,"messageCount":14,"text":"虚拟化与渲染批次"}},{"id":"c-test","title":"回归测试补齐","digest":{"lastAt":0,"messageCount":4,"text":"边界与并发用例"}}]}.conversations.map((item, i) => ({ ...item, digest: { ...item.digest, lastAt: Date.now() - [60000,3600000,7200000,10800000,14400000,18000000][i] } })) })));
 if(u.includes("/api/topology")) return Promise.resolve(json(${JSON.stringify(topology)}));
 if(u.includes("/api/workbench/changes/")) return Promise.resolve(json({change:${JSON.stringify(changes[0])},diff:{text:${JSON.stringify(diffText)}}}));
 return Promise.resolve(json({}));};
window.EventSource=class{constructor(){this.l={};setTimeout(()=>{this.emit("open",{});this.emit("snapshot",{items:${JSON.stringify(items)},hasMore:false,live:${JSON.stringify(live)},workbenchStream:null,conversation:{id:"visual"}});},40);}addEventListener(n,f){(this.l[n]||=[]).push(f);}emit(n,p){for(const f of this.l[n]||[])f({data:JSON.stringify(p)});}close(){}};
`;

const browser = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--remote-debugging-port=${DEBUG_PORT}`, "--remote-allow-origins=*", `--user-data-dir=${join(homedir(), ".lemma-visual-profile")}`, "about:blank"], { stdio: "ignore" });
let target;
for (let attempt = 0; attempt < 60 && !target; attempt++) {
	await sleep(250);
	try {
		const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
		target = list.find((item) => item.type === "page");
	} catch {}
}
if (!target) { browser.kill(); server.close(); throw new Error("无法连接 Edge headless（可用 EDGE_PATH 指定浏览器路径）"); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.addEventListener("message", (event) => { const message = JSON.parse(event.data); if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); } });
await new Promise((done) => ws.addEventListener("open", done));
const send = (method, params = {}) => new Promise((done) => { const next = ++id; pending.set(next, done); ws.send(JSON.stringify({ id: next, method, params })); });
await send("Page.enable");
await send("Runtime.enable");
await send("Page.addScriptToEvaluateOnNewDocument", { source: stub });
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await mkdir(OUT, { recursive: true });

async function shot(name, hash, steps) {
	await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/workspace.html?visual=${Date.now()}${hash}` });
	await sleep(2200);
	if (steps) { await send("Runtime.evaluate", { expression: steps, awaitPromise: true }); await sleep(700); }
	const result = await send("Page.captureScreenshot", { format: "png" });
	await writeFile(join(OUT, `${name}.png`), Buffer.from(result.result.data, "base64"));
	console.log("captured", join(OUT, `${name}.png`));
}

await shot("feed", "");
await shot("collaboration", "", "document.querySelector('#wsTabCollaboration').click()");
await shot("tasks", "", "document.querySelector('#wsTabTasks').click()");
await shot("review", "#/feed/change/C4");
await shot("review-split", "#/feed/change/C4", "document.querySelector('#wsSplitToggle')?.click()");
ws.close();
browser.kill();
server.close();
console.log(`视觉基线已写入 ${OUT}`);
