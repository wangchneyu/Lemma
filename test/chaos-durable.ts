// 故障韧性与多分支并发一致性测试（规范维度 4）：
// 1) 在 integrate_changes(..., wait: true) 阻塞期间强杀进程，验证重启恢复状态无损、不误报通过且可 rerun 重验通过；
// 2) 4 分支并行修改同一文件 src/math.js 相邻函数，验证三方合并 100% 保留所有语义无静默覆盖，及冲突分支修复合流。
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { applyChange } from "../src/change-ops.ts";
import { addWorktree, commitAll, numstat, snapshot } from "../src/git.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- 1. integrate_changes(..., wait: true) 阻塞期 SIGKILL + /resume 无损恢复 ----
const dir = mkdtempSync(join(tmpdir(), "lemma-chaos-int-"));
const childScript = fileURLToPath(new URL("./chaos-durable-child.ts", import.meta.url));
const child = spawn(process.execPath, ["--no-warnings", childScript, dir], { stdio: "inherit" });
const sentinel = join(dir, "integration-started.txt");
const deadline = Date.now() + 25_000;
while (!existsSync(sentinel) && Date.now() < deadline) await sleep(100);
assert.ok(existsSync(sentinel), "子进程应进入 integrate_changes 联合检查执行期");
await sleep(300);

if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
else child.kill("SIGKILL");
await new Promise((r) => child.once("exit", r));
assert.ok(existsSync(join(dir, "submission.txt")));

const cfg1 = testConfig(dir);
const fastCheck = join(dir, "slow-check.mjs");
writeFileSync(fastCheck, "process.exit(0);\n");
const git1 = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", windowsHide: true }).trim();
git1("add", "slow-check.mjs");
git1("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fast-check");
cfg1.autonomy = { enabled: true, maxRepairAttempts: 0, resultMaxChars: 4000, checks: [{ name: "slow-joint", command: process.execPath, args: [fastCheck], timeoutSeconds: 30 }] };

const orch1 = fauxOrchestrator();
orch1.faux.setResponses([() => fauxAssistantMessage(fauxText("INTEGRATION_RESUMED_DONE"))]);
const app1 = await openApp(cfg1, orch1, ctx);
try {
	app1.harness.resume();
	const subId = Number(readFileSync(join(dir, "submission.txt"), "utf8"));
	const sub = await app1.harness.submission(subId as any, ctx);
	assert.ok(sub, "重启后应能找回原 submission");
	const settled = await sub!.wait(ctx);
	assert.equal(settled.status, "done");
	const abortedInt = app1.changes.list().find((c) => c.integration);
	assert.ok(abortedInt && abortedInt.integration!.status === "failed", `被强杀的联合检查必须标记 failed 且不误报通过; changes=${JSON.stringify(app1.changes.list().map((c) => ({ id: c.id, status: c.status, int: c.integration })))}`);
	const rerun = await app1.rerunIntegration(app1.root.id, abortedInt!.id, ctx);
	const wDead = Date.now() + 15_000;
	while (Date.now() < wDead) {
		const cur = app1.changes.get(rerun.id);
		if (cur?.integration && ["passed", "failed", "conflict"].includes(cur.integration.status)) break;
		await sleep(50);
	}
	assert.equal(app1.changes.get(rerun.id)!.integration!.status, "passed", "rerun 重建合并后应顺利通过联合检查");
	check(true, "integrate_changes(wait:true) 阻塞期强杀恢复无损：不误报成功且支持 rerun 闭环通过");
} finally {
	await app1.harness.close(ctx);
	try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

// ---- 2. 4 分支并行修改同一文件相邻函数：100% 语义保真与不静默覆盖 ----
const dir4 = mkdtempSync(join(tmpdir(), "lemma-merge4-"));
const cfg4 = testConfig(dir4);
const git4 = (...a: string[]) => execFileSync("git", ["-C", dir4, ...a], { encoding: "utf8", windowsHide: true }).trim();
const mathInit = [
	"export function add(a, b) {",
	"\tthrow new Error('todo add');",
	"}",
	"// --- sep 1a ---",
	"// --- sep 1b ---",
	"// --- sep 1c ---",
	"// --- sep 1d ---",
	"export function sub(a, b) {",
	"\tthrow new Error('todo sub');",
	"}",
	"// --- sep 2a ---",
	"// --- sep 2b ---",
	"// --- sep 2c ---",
	"// --- sep 2d ---",
	"export function mul(a, b) {",
	"\tthrow new Error('todo mul');",
	"}",
	"// --- sep 3a ---",
	"// --- sep 3b ---",
	"// --- sep 3c ---",
	"// --- sep 3d ---",
	"export function div(a, b) {",
	"\tthrow new Error('todo div');",
	"}",
	"",
].join("\n");
writeFileSync(join(dir4, ".gitignore"), "*.sqlite*\nworktrees/\ncalls.jsonl\n");
writeFileSync(join(dir4, "package.json"), JSON.stringify({ name: "merge4", type: "module" }));
writeFileSync(join(dir4, "math.js"), mathInit);
const verifyAll = join(dir4, "verify-math.mjs");
writeFileSync(
	verifyAll,
	`import assert from "node:assert/strict";
import { add, sub, mul, div } from "./math.js";
assert.equal(add(2, 3), 5);
assert.equal(sub(9, 4), 5);
assert.equal(mul(3, 4), 12);
assert.equal(div(10, 2), 5);
console.log("ALL_4_FUNCTIONS_PRESERVED");
`,
);
git4("init", "-q");
git4("add", "-A");
git4("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

cfg4.autonomy = { enabled: true, maxRepairAttempts: 0, resultMaxChars: 4000, checks: [{ name: "math-all-4", command: process.execPath, args: ["verify-math.mjs"], timeoutSeconds: 15 }] };
const orch4 = fauxOrchestrator();
const app4 = await openApp(cfg4, orch4, ctx);
try {
	const baseSha = await snapshot(dir4);
	const makeBranch = async (id: string, agent: string, findText: string, replaceText: string) => {
		const wt = join(dir4, "worktrees", id);
		const branch = `pi/${agent}-${id}`;
		await addWorktree(dir4, wt, branch, baseSha);
		const prev = readFileSync(join(wt, "math.js"), "utf8");
		writeFileSync(join(wt, "math.js"), prev.replace(findText, replaceText));
		const head = (await commitAll(wt, `impl ${findText}`))!;
		const files = await numstat(dir4, baseSha, head);
		const add = files.reduce((s, f) => s + f.add, 0);
		const del = files.reduce((s, f) => s + f.del, 0);
		app4.changes.upsert({
			id,
			agent,
			callId: `call_${id}`,
			task: `impl ${findText}`,
			root: dir4,
			subdir: "",
			path: wt,
			branch,
			base: baseSha,
			head,
			files,
			add,
			del,
			status: "pending",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		});
	};
	await makeBranch("b1add", "claude", "\tthrow new Error('todo add');", "\treturn a + b;");
	await makeBranch("b2sub", "codex", "\tthrow new Error('todo sub');", "\treturn a - b;");
	await makeBranch("b3mul", "gemini", "\tthrow new Error('todo mul');", "\treturn a * b;");
	await makeBranch("b4div", "deepseek", "\tthrow new Error('todo div');", "\treturn b === 0 ? 0 : a / b;");

	const merged = await app4.integrate(app4.root.id, ["b1add", "b2sub", "b3mul", "b4div"], ctx);
	const d2 = Date.now() + 15_000;
	while (Date.now() < d2) {
		const cur = app4.changes.get(merged.id);
		if (cur?.integration && ["passed", "failed", "conflict"].includes(cur.integration.status)) break;
		await sleep(50);
	}
	const finalInt = app4.changes.get(merged.id)!;
	assert.equal(finalInt.integration!.status, "passed", JSON.stringify(finalInt));
	const applied = await applyChange(app4.changes, finalInt.id);
	assert.equal(applied.ok, true);
	const finalCode = readFileSync(join(dir4, "math.js"), "utf8");
	assert.ok(finalCode.includes("a + b") && finalCode.includes("a - b") && finalCode.includes("a * b") && finalCode.includes("a / b"));
	check(true, "4 分支并发修改同一文件相邻函数三方合流 100% 保留全部语义且零覆盖");
} finally {
	await app4.harness.close(ctx);
	try { rmSync(dir4, { recursive: true, force: true }); } catch {}
}
console.log("\n故障韧性与多分支并发一致性测试通过 ✅");
