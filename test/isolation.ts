// 工作区隔离 + 改动追踪 + 选模型 + 预算：用一个临时 git 仓库和模拟 CLI 走完整流程。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { applyChange, dropChange } from "../src/change-ops.ts";
import { ChangeStore } from "../src/changes.ts";
import { codexWorktreeArgs, resolveDepBasedOn } from "../src/dispatch.ts";
import { addWorktree, commitAll, linkIgnoredDirs, removeWorktree, snapshot } from "../src/git.ts";
import { check, fakeCalls, fauxOrchestrator, testConfig, toolResults } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;
const config = testConfig();
process.env.FAKE_AGENT_WRITE = "1"; // 让模拟 CLI 在临时仓库的 worktree 里真的写文件
const repo = config.workdir;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();

// 一个小仓库：已提交的文件 + 一个还没提交的改动 + 被忽略的依赖目录
writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.sqlite*\ncalls.jsonl\nworktrees/\n");
git("init", "-q");
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
writeFileSync(join(repo, "app.ts"), "export const a = 2; // 未提交的改动\n");
writeFileSync(join(repo, "new-module.ts"), "export const untracked = true;\n");
const originalIndex = git("diff", "--cached", "--name-only");
writeFileSync(join(repo, "CLAUDE.md"), "# 刚写、还没提交的项目说明\n");
mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");

config.agents.claude.models = [
	{ id: "cheap-model", tier: "economy" },
	{ id: "good-model", tier: "standard" },
];
config.agents.claude.defaultModel = "good-model";
config.agents.codex.models = [{ id: "codex-model", tier: "standard", price: { input: 1, output: 10 } }];
config.agents.codex.defaultModel = "codex-model";
config.budget.perRunUsd = 0.02;

const orch = fauxOrchestrator();
const app = await openApp(config, orch, context);
const { harness, root, changes } = app;

let results: ReturnType<typeof toolResults> = [];
const capture = (ctx: any) => {
	results = toolResults(ctx);
	return fauxAssistantMessage(fauxText("ok"));
};
const ask = async (text: string) => (await root.submit({ type: "input", content: text }, context)).wait(context);

// ---- 1. 模型白名单 + 隔离：Claude 在 worktree 里写文件 ----
orch.faux.setResponses([
	fauxAssistantMessage(
		[
			fauxToolCall("ask_claude", { task: "写设计", model: "cheap-model" }, { id: "a1" }),
			fauxToolCall("ask_claude", { task: "用不存在的模型", model: "gpt-x" }, { id: "a2" }),
		],
		{ stopReason: "toolUse" },
	),
	capture,
]);
await ask("第一轮");
const ok = results.find((r) => r.text.includes("CLAUDE_OK"));
const bad = results.find((r) => r.text.includes("没有配置模型"));
check(ok && !ok.isError, "Claude 派工成功");
check(bad?.isError && bad.text.includes("cheap-model"), "清单外的模型被拒绝，并列出可选模型");
const call = fakeCalls(config).find((c) => c.kind === "claude")!;
check(call.args.includes("--model") && call.args[call.args.indexOf("--model") + 1] === "cheap-model", "选的模型通过 --model 传给了 CLI");
check(ok!.text.includes("模型: cheap-model"), "结果里写明了实际用的模型");

const first = changes.list()[0]!;
check(first && first.status === "pending" && first.files.some((f) => f.path.startsWith("docs/notes-")), "改动被提交到独立分支，状态是待合并");
check(call.cwd.toLowerCase().startsWith(first.path.toLowerCase()), "CLI 在 worktree 里运行，而不是主目录");
check(!existsSync(join(repo, "docs")), "主目录没有被改动");
check(readFileSync(join(first.path, "app.ts"), "utf8").includes("未提交的改动"), "worktree 以快照开工，包含主目录里还没提交的改动");
check(readFileSync(join(first.path, "new-module.ts"), "utf8").includes("untracked"), "快照包含未跟踪的新模块，成员不会因为漏文件反复修复");
check(git("diff", "--cached", "--name-only") === originalIndex, "创建快照不修改用户暂存区");
check(existsSync(join(first.path, "node_modules", "dep", "index.js")), "被忽略的依赖目录挂进了 worktree");
check(readFileSync(join(first.path, "CLAUDE.md"), "utf8").includes("还没提交的项目说明"), "还没提交的规范文件（CLAUDE.md）也带进了 worktree");
check(git("branch", "--list", first.branch).includes(first.branch), `分支 ${first.branch} 已创建`);
check(ok!.text.includes(`改动 #${first.id}`), "结果里告诉总调度改动编号和合并方式");
check(git("log", "-1", "--format=%s", first.branch) === "pi-agent(claude): 写设计", "worktree 的提交标题是「成员 + 任务首句」");

// ---- 2. based_on：Codex 在 Claude 的改动基础上开工；估算花费计入预算 ----
orch.faux.setResponses([
	fauxAssistantMessage([fauxToolCall("ask_codex", { task: "接着实现", based_on: first.id }, { id: "b1" })], { stopReason: "toolUse" }),
	capture,
]);
await ask("第二轮");
const second = changes.list().find((c) => c.basedOn === first.id)!;
check(second && readdirSync(join(second.path, "docs")).some((f) => f.startsWith("notes-")), "based_on：新 worktree 里能看到上一次改动的文件");
check(second.files.every((f) => !f.path.startsWith("docs/")), "based_on 的改动只统计它自己新增的部分");
const codexResult = results.filter((r) => r.name === "ask_codex").at(-1)!;
check(/花费: \$0\.\d+（估算）/.test(codexResult.text), "Codex 不自报花费时按单价估算");

// ---- 3. 预算：同一次运行里串行派工，超过上限后被拒绝 ----
orch.faux.setResponses([
	fauxAssistantMessage([fauxToolCall("ask_codex", { task: "第一步" }, { id: "c1" })], { stopReason: "toolUse" }),
	fauxAssistantMessage([fauxToolCall("ask_codex", { task: "第二步" }, { id: "c2" })], { stopReason: "toolUse" }),
	capture,
]);
await ask("第三轮");
const blocked = results.find((r) => r.text.includes("花费已达上限"));
check(blocked?.isError, "同一次运行花费超过上限后，后续派工被拒绝");

// ---- 4. 合并与丢弃 ----
const applied = await applyChange(changes, first.id);
check(applied.ok && readdirSync(join(repo, "docs")).some((f) => f.startsWith("notes-")), "/apply 把改动应用到主目录");
check(readFileSync(join(repo, "app.ts"), "utf8").includes("未提交的改动"), "合并没有冲掉主目录里原有的未提交改动");
check(changes.get(first.id)!.status === "applied", "改动状态变成已合并");
const again = await applyChange(changes, first.id);
check(!again.ok, "已合并的改动不会重复合并");
const dropped = await dropChange(changes, second.id);
check(dropped.ok && !existsSync(second.path) && !git("branch", "--list", second.branch), "/drop 删除了 worktree 和分支");
check(existsSync(join(repo, "node_modules", "dep", "index.js")), "/drop 删除 worktree 后主仓库 node_modules 内容完好无损（不会顺着 junction 误删）");

// ---- 5. request_apply：交互确认合并（先校验验收，再由用户弹窗同意或拒批）----
const third = changes.list().find((c) => c.status === "pending")!;
check(!!third, "存在第三轮生成的待合并改动");
config.autonomy = { enabled: true, maxRepairAttempts: 0, resultMaxChars: 4000, checks: [{ name: "未验不可弹合并", command: "node", args: ["-v"] }] };
let promptCalled = false;
app.confirmApply = async () => { promptCalled = true; return { approvedIds: [third.id] }; };
orch.faux.setResponses([fauxAssistantMessage([fauxToolCall("request_apply", { changes: [third.id] }, { id: "ra1" })], { stopReason: "toolUse" }), capture]);
await ask("第四轮");
check(results.find((r) => r.name === "request_apply")?.isError && !promptCalled, "验收未通过时 request_apply 提前拒绝，不会弹出确认");

config.autonomy.enabled = false;
app.confirmApply = undefined;
orch.faux.setResponses([fauxAssistantMessage([fauxToolCall("request_apply", { changes: [third.id] }, { id: "ra2" })], { stopReason: "toolUse" }), capture]);
await ask("第五轮");
check(JSON.parse(results.findLast((r) => r.name === "request_apply")!.text).status === "deferred" && changes.get(third.id)!.status === "pending", "无交互终端时 request_apply 返回 deferred，不私自合并");

app.confirmApply = async () => ({ approvedIds: [] });
orch.faux.setResponses([fauxAssistantMessage([fauxToolCall("request_apply", { changes: [third.id] }, { id: "ra3" })], { stopReason: "toolUse" }), capture]);
await ask("第六轮");
check(JSON.parse(results.findLast((r) => r.name === "request_apply")!.text).status === "rejected" && changes.get(third.id)!.status === "pending", "用户在确认框暂不合并时保留改动");

app.confirmApply = async (req) => {
	check(req.summary === "仅保留有效实现" && req.items.length === 1 && req.items[0]!.id === third.id, "确认框收到精确的改动摘要与清单");
	return { approvedIds: [third.id] };
};
orch.faux.setResponses([fauxAssistantMessage([fauxToolCall("request_apply", { changes: [third.id], summary: "仅保留有效实现" }, { id: "ra4" })], { stopReason: "toolUse" }), capture]);
await ask("第七轮");
const raOk = JSON.parse(results.findLast((r) => r.name === "request_apply")!.text);
check(raOk.status === "applied" && raOk.results[0].ok && changes.get(third.id)!.status === "applied", "用户同意合并后 request_apply 立即应用到工作区并标为已合并");

await harness.close(context);

// ---- 6. .pi-agent/ 运行目录绝不能混入 snapshot() 或 commitAll() 提交（避免多 worktree 合并 ASSIGN.md 冲突）----
{
	const cleanDir = `${repo}-pi-agent-exclude`;
	mkdirSync(cleanDir, { recursive: true });
	const runGit = (...args: string[]) => execFileSync("git", ["-C", cleanDir, ...args], { encoding: "utf8", windowsHide: true }).trim();
	writeFileSync(join(cleanDir, "index.js"), "export const x = 1;\n");
	runGit("init", "-q");
	runGit("add", "-A");
	runGit("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
	const headSha = runGit("rev-parse", "HEAD");
	mkdirSync(join(cleanDir, ".pi-agent"), { recursive: true });
	writeFileSync(join(cleanDir, ".pi-agent", "ASSIGN.md"), "# internal board\n");
	writeFileSync(join(cleanDir, ".pi-agent", "GOAL.md"), "# goal\n");
	mkdirSync(join(cleanDir, ".nyc_output"), { recursive: true });
	writeFileSync(join(cleanDir, ".nyc_output", "run.json"), "{}\n");
	mkdirSync(join(cleanDir, "coverage"), { recursive: true });
	writeFileSync(join(cleanDir, "coverage", "index.html"), "<html/>\n");
	const snapHead = await snapshot(cleanDir);
	check(snapHead === headSha, "仅有 .pi-agent / .nyc_output / coverage 未跟踪文件时 snapshot() 直接复用 HEAD");
	writeFileSync(join(cleanDir, "index.js"), "export const x = 2;\n");
	const commitSha = await commitAll(cleanDir, "code change without internal caches");
	const committedFiles = runGit("diff-tree", "--no-commit-id", "--name-only", "-r", commitSha!).split(/\r?\n/);
	check(
		committedFiles.includes("index.js") && !committedFiles.some((f) => /^\.(pi-agent|nyc_output)|^coverage/.test(f)),
		"commitAll() 自动排除 .pi-agent/、.nyc_output/ 与 coverage/，只提交业务改动",
	);
}

// ---- 7. removeWorktree() 不顺着 junction 误删主仓库依赖，且 addWorktree() 自动签出已初始化子模块 ----
{
	const subUpstream = `${repo}-sub-upstream`;
	const subParent = `${repo}-sub-parent`;
	mkdirSync(subUpstream, { recursive: true });
	mkdirSync(subParent, { recursive: true });
	const gitSub = (...args: string[]) => execFileSync("git", ["-C", subUpstream, ...args], { encoding: "utf8", windowsHide: true }).trim();
	const gitParent = (...args: string[]) => execFileSync("git", ["-C", subParent, ...args], { encoding: "utf8", windowsHide: true }).trim();

	writeFileSync(join(subUpstream, "fixture.json"), "{\"ok\":true}\n");
	gitSub("init", "-q");
	gitSub("add", "-A");
	gitSub("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "sub init");

	writeFileSync(join(subParent, ".gitignore"), "node_modules/\n");
	mkdirSync(join(subParent, "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(subParent, "node_modules", "pkg", "index.js"), "module.exports = 42;\n");
	gitParent("init", "-q");
	gitParent("add", "-A");
	gitParent("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "parent init");
	gitParent("-c", "protocol.file.allow=always", "-c", "user.name=t", "-c", "user.email=t@t", "submodule", "add", "-q", subUpstream, "sub");
	gitParent("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add submodule");

	const head = gitParent("rev-parse", "HEAD");
	const wtPath = `${repo}-sub-wt`;
	await addWorktree(subParent, wtPath, "wt-sub-branch", head);
	await linkIgnoredDirs(subParent, wtPath, "", ["node_modules"]);
	check(existsSync(join(wtPath, "node_modules", "pkg", "index.js")), "addWorktree + linkIgnoredDirs 成功挂载 node_modules");
	check(readFileSync(join(wtPath, "sub", "fixture.json"), "utf8").includes("\"ok\":true"), "addWorktree 自动签出主仓库已初始化的子模块文件");
	const wtStatus = execFileSync("git", ["-C", wtPath, "status", "--porcelain"], { encoding: "utf8", windowsHide: true }).trim();
	check(wtStatus === "", `worktree 内签出子模块后 git status 保持干净（实际：${wtStatus || "<empty>"}）`);

	await removeWorktree(subParent, wtPath, "wt-sub-branch");
	check(!existsSync(wtPath) && !gitParent("branch", "--list", "wt-sub-branch"), "removeWorktree 成功删掉 worktree 与分支");
	check(existsSync(join(subParent, "node_modules", "pkg", "index.js")), "removeWorktree 后主仓库 node_modules 仍完好");
	check(existsSync(join(subParent, "sub", "fixture.json")), "removeWorktree 后主仓库子模块目录仍完好");

	// ---- 8. Windows pnpm linkMode=auto 跳过根 node_modules junction，且 Codex 自动补充 --add-dir ----
	writeFileSync(join(subParent, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
	const pnpmWt = `${repo}-pnpm-wt`;
	await addWorktree(subParent, pnpmWt, "wt-pnpm-branch", head);
	const autoLinked = await linkIgnoredDirs(subParent, pnpmWt, "", ["node_modules"], { linkMode: "auto", platform: "win32" });
	check(autoLinked.length === 0 && !existsSync(join(pnpmWt, "node_modules")), "Windows + pnpm + auto 跳过根 node_modules junction（防 ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH）");
	const offLinked = await linkIgnoredDirs(subParent, pnpmWt, "", ["node_modules"], { linkMode: "off", platform: "win32" });
	check(offLinked.length === 0, "linkMode=off 不挂载任何忽略目录");
	const forcedLinked = await linkIgnoredDirs(subParent, pnpmWt, "", ["node_modules"], { linkMode: "junction", platform: "win32" });
	check(forcedLinked.includes("node_modules") && existsSync(join(pnpmWt, "node_modules", "pkg", "index.js")), "linkMode=junction 可显式强制挂载");
	await removeWorktree(subParent, pnpmWt, "wt-pnpm-branch");
	check(existsSync(join(subParent, "node_modules", "pkg", "index.js")), "清理 forced junction worktree 后主仓库 node_modules 仍完好");

	const codexWithDir = codexWorktreeArgs("codex", ["-c", 'sandbox_mode="workspace-write"'], ["node_modules"], subParent, "win32");
	check(codexWithDir.includes("--add-dir") && codexWithDir.includes(join(subParent, "node_modules")), "Windows Codex 沙盒自动追加 --add-dir 授权主仓库 node_modules");
	const codexLinux = codexWorktreeArgs("codex", [], ["node_modules"], subParent, "linux");
	check(codexLinux.length === 0, "非 Windows 平台不注入 --add-dir");

	// ---- 9. resolveDepBasedOn：线性依赖与多分支已集成依赖自动继承 based_on ----
	const depStore = new ChangeStore(join(subParent, ".dep-changes.json"));
	depStore.upsert({ id: "c1", agent: "deepseek", callId: "1", task: "t1", root: subParent, subdir: "", path: subParent, branch: "b1", base: "h0", head: "h1", files: [], add: 1, del: 0, status: "pending", createdAt: 1, updatedAt: 1 });
	depStore.upsert({ id: "c2", agent: "deepseek", callId: "2", task: "t2", root: subParent, subdir: "", path: subParent, branch: "b2", base: "h1", basedOn: "c1", head: "h2", files: [], add: 1, del: 0, status: "pending", createdAt: 2, updatedAt: 2 });
	depStore.upsert({ id: "c3", agent: "deepseek", callId: "3", task: "t3", root: subParent, subdir: "", path: subParent, branch: "b3", base: "h0", head: "h3", files: [], add: 1, del: 0, status: "pending", createdAt: 3, updatedAt: 3 });
	const fakeBoard: any = {
		version: 1,
		order: ["T1", "T2", "T3", "T4"],
		tasks: {
			T1: { id: "T1", status: "done", deps: [], changes: ["c1"] },
			T2: { id: "T2", status: "done", deps: ["T1"], changes: ["c1", "c2"] },
			T3: { id: "T3", status: "todo", deps: ["T2"], changes: [] },
			T4: { id: "T4", status: "done", deps: [], changes: ["c3"] },
			T5: { id: "T5", status: "todo", deps: ["T1", "T4"], changes: [] },
		},
	};
	check(resolveDepBasedOn(depStore, fakeBoard, "T3") === "c2", "resolveDepBasedOn 在线性链 T1->T2->T3 自动选中末端最新改动 c2");
	check(resolveDepBasedOn(depStore, fakeBoard, "T5") === undefined, "双并行分支尚未联合集成时返回 undefined（不盲选单侧分支）");
	depStore.upsert({
		id: "I_ok",
		agent: "integration",
		callId: "i1",
		task: "int",
		root: subParent,
		subdir: "",
		path: subParent,
		branch: "int-1",
		base: "",
		head: "hi1",
		files: [],
		add: 0,
		del: 0,
		status: "pending",
		integration: { id: "I_ok", controllerId: "1", taskId: "1", sources: [{ id: "c1", base: "h0", head: "h1" }, { id: "c3", base: "h0", head: "h3" }], baselineTree: "t0", checks: [], status: "passed", reports: [] },
		createdAt: 4,
		updatedAt: 4,
	});
	check(resolveDepBasedOn(depStore, fakeBoard, "T5") === "I_ok", "resolveDepBasedOn 在双并行分支已有 passed 联合集成时自动继承集成改动 I_ok");
}

console.log("\n工作区隔离测试通过 ✅");
