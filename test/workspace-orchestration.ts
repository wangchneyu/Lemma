// @ts-nocheck
// Orchestration / decision gates view tests (happy-dom).
// Run: node --no-warnings test/workspace-orchestration.ts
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

const { buildRunOverview, buildDecisionGates, renderOrchestrationHtml } = await import("../web/js/workspace-orchestration.js");

const fixture = {
	live: { busy: true, turns: 3, inbox: [{ mode: "steer", text: "补充说明" }] },
	changes: [
		{ id: "C1", agent: "claude", model: "claude-s", status: "pending", filesCount: 2, add: 10, del: 2, task: "实现结算模块", branch: "lemma/C1" },
		{ id: "C2", agent: "codex", status: "conflict", filesCount: 1, add: 2, del: 1, task: "冲突修复", branch: "lemma/C2" },
		{ id: "C3", agent: "codex", status: "applied", filesCount: 1, add: 2, del: 1, task: "已合入", branch: "lemma/C3" },
		{ id: "C4", agent: "codex", status: "pending", filesCount: 0, add: 0, del: 0, task: "空改动", branch: "lemma/C4" },
	],
	appState: {
		profile: "strict",
		budget: { spent: 0.42, perRunUsd: 3 },
		workflow: { paused: false },
		jobs: [
			{ id: "J1", status: "running", agent: "claude" },
			{ id: "J2", status: "queued", agent: "deepseek" },
		],
		project: {
			goal: "拆分结算模块并对账",
			tasks: [
				{ id: "T1", title: "实现结算", status: "blocked", checksByMember: [{ member: "reviewer", status: "failed", evidence: "缺少边界校验" }] },
				{ id: "T2", title: "补充测试", status: "done" },
				{ id: "T3", title: "已丢弃任务", status: "dropped" },
			],
		},
		readyTasks: [{ id: "T1", ready: false }, { id: "T4", ready: true }],
		workflowStalls: [{ kind: "loop", taskId: "T1", title: "实现结算", detail: "连续两次复核同一版本未通过" }],
		integrations: [
			{ id: "I1", status: "failed", message: "检查未通过", checks: [{ name: "tsc", passed: false }], conflicts: [] },
			{ id: "I2", status: "passed", checks: [] },
			{ id: "I3", status: "conflict", conflicts: ["src/a.ts"] },
		],
		gitWorkbench: {
			requireHumanPush: false,
			pendingGates: [{ id: "g1", repo: "main", action: "push", branch: "feature/x", remote: "origin", reason: "需要人工确认推送", details: ["3 commits ahead"], status: "pending", createdAt: 1 }],
		},
		operations: [
			{ id: "op1", member: "deepseek", tool: "submit_pr", method: "POST", status: "unknown", failure: { message: "timeout" } },
			{ id: "op2", member: "deepseek", tool: "list", method: "GET", status: "succeeded" },
			{ id: "op3", member: "deepseek", tool: "submit_pr", method: "POST", status: "unknown", resolution: { outcome: "succeeded" } },
		],
	},
};

// 1. Run overview
const run = buildRunOverview(fixture);
assert.equal(run.busy, true);
assert.equal(run.statusLabel, "执行中");
assert.equal(run.turns, 3);
assert.equal(run.inboxCount, 1);
assert.equal(run.runningJobCount, 1);
assert.equal(run.queuedJobCount, 1);
assert.deepEqual(run.activeAgents, ["Claude"]);
assert.equal(run.taskCount, 2, "dropped tasks excluded");
assert.equal(run.blockedCount, 1);
assert.equal(run.readyCount, 1);
assert.equal(run.stallCount, 1);
assert.equal(run.objective, "拆分结算模块并对账");
assert.equal(run.spent, 0.42);
assert.equal(run.limit, 3);
assert.equal(run.profile, "strict");
console.log("✓ run overview aggregates live thread, jobs, tasks, stalls and budget");

// 2. Decision gates
const gates = buildDecisionGates(fixture);
const kinds = gates.map((gate) => gate.kind);
assert.deepEqual(kinds.filter((kind) => kind === "change").length, 2, "pending/conflict with files only; applied/empty excluded");
assert.equal(kinds.filter((kind) => kind === "integration").length, 2, "failed/conflict integrations only");
assert.equal(kinds.filter((kind) => kind === "task").length, 1);
assert.equal(kinds.filter((kind) => kind === "stall").length, 1);
assert.equal(kinds.filter((kind) => kind === "git").length, 1);
assert.equal(kinds.filter((kind) => kind === "operation").length, 1, "only unresolved unknown operations");
assert.equal(gates.length, 8);
assert.equal(gates.some((gate) => gate.id === "workflow:paused"), false);
const changeGate = gates.find((gate) => gate.id === "change:C2");
assert.equal(changeGate.tone, "warn");
assert.equal(changeGate.actions[0].type, "open-change");
const gitGate = gates.find((gate) => gate.kind === "git");
assert.deepEqual(gitGate.actions.map((action) => action.type), ["git-approve", "git-reject"]);
assert.equal(gitGate.actions[0].payload.gateId, "g1");
console.log("✓ decision gates collect review/integration/task/stall/git/unknown-operation items only");

// 3. Rendering and action hooks
const html = renderOrchestrationHtml(fixture);
assert(html.includes("本轮运行与决策闸门"));
assert(html.includes("决策闸门"));
assert(html.includes("8 项待你处理"));
assert(html.includes('data-open-change="C1"'));
assert(html.includes('data-open-change="C2"'));
assert(html.includes('data-open-task="T1"'));
assert(html.includes('data-gate-action="open-collaboration"'));
assert(html.includes('data-gate-action="git-approve"'));
assert(html.includes('data-gate-action="git-reject"'));
assert(html.includes('data-gate-id="g1"'));
assert(html.includes('data-gate-action="open-ops"'));
assert(html.includes('data-gate-action="workflow-pause"'));
assert(html.includes("T3 · 收件箱 1"));
assert(html.includes("1 运行 · 1 排队"));
assert(html.includes("档位 strict"));
console.log("✓ orchestration view renders run cards, gates, and actionable hooks");

// 4. Escaping hostile strings in gates/meta
const hostile = structuredClone(fixture);
hostile.changes[0].task = '<img src=x onerror="window.attacked=true">';
hostile.appState.gitWorkbench.pendingGates[0].reason = "<script>alert(1)</script>";
hostile.appState.project.tasks[0].title = "<svg onload=alert(1)>";
hostile.appState.integrations[0].message = '"><iframe src=x>';
const hostileHtml = renderOrchestrationHtml(hostile);
assert(!hostileHtml.includes("<img src=x"));
assert(!hostileHtml.includes("<script>"));
assert(!hostileHtml.includes("<svg"));
assert(!hostileHtml.includes("<iframe"));
assert(hostileHtml.includes("&lt;script&gt;"));
console.log("✓ orchestration view escapes every external string");

// 5. Paused workflow gate and resume action
const paused = structuredClone(fixture);
paused.appState.workflow = { paused: true };
paused.live = { busy: false, turns: 3, inbox: [] };
const pausedRun = buildRunOverview(paused);
assert.equal(pausedRun.paused, true);
assert.equal(pausedRun.statusLabel, "自动协作已暂停");
const pausedGates = buildDecisionGates(paused);
assert(pausedGates.some((gate) => gate.id === "workflow:paused"));
const pausedHtml = renderOrchestrationHtml(paused);
assert(pausedHtml.includes("自动协作已暂停"));
assert(pausedHtml.includes('data-gate-action="workflow-resume"'));
console.log("✓ paused workflow surfaces run status and resume gate");

// 6. Empty state
const idle = {
	live: { busy: false, turns: 0, inbox: [] },
	changes: [],
	appState: {
		profile: "economy",
		budget: { spent: 0, perRunUsd: null },
		workflow: { paused: false },
		jobs: [],
		project: { tasks: [] },
		readyTasks: [],
		workflowStalls: [],
		integrations: [],
		gitWorkbench: { pendingGates: [] },
		operations: [],
	},
};
assert.equal(buildDecisionGates(idle).length, 0);
const idleRun = buildRunOverview(idle);
assert.equal(idleRun.statusLabel, "待命");
assert.equal(idleRun.paused, false);
const idleHtml = renderOrchestrationHtml(idle);
assert(idleHtml.includes("当前没有需要你决定的事项"));
assert(idleHtml.includes("无待处理"));
assert(idleHtml.includes('data-gate-action="workflow-pause"'));
assert(idleHtml.includes("尚未设置本轮目标"));
console.log("✓ empty orchestration state is explicit and offers workflow pause");

console.log("\norchestration tests passed ✅");
