// @ts-nocheck
// Worktrees view tests (happy-dom): worktree/branch/evidence summary and rendering.
// Run: node --no-warnings test/workspace-worktrees.ts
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

const { buildWorktreeOverview, renderWorktreesHtml } = await import("../web/js/workspace-worktrees.js");

const fixture = {
	appState: {
		workdir: "D:/repos/settlement-service",
		profile: "economy",
		conversations: [],
	},
	conversation: "c-abc123",
	conversations: [
		{ id: "c-abc123", title: "订单对账修复" },
		{ id: "c-other", title: "其他线程" },
	],
	changes: [
		{
			id: "C1", agent: "claude", model: "claude-sonnet-5-5", branch: "lemma/C1", path: "D:/repos/settlement-service/worktrees/C1",
			base: "1111111111111111111111111111111111111111", head: "2222222222222222222222222222222222222222",
			status: "pending", filesCount: 3, add: 42, del: 7, task: "拆分结算与对账模块并补充单测",
			basedOn: "C0", verification: { head: "2222222", passed: true, at: 100, checks: ["tsc"] },
			createdAt: 10, updatedAt: 300,
		},
		{
			id: "C2", agent: "deepseek", branch: "lemma/C2", path: "D:/repos/settlement-service/worktrees/C2",
			base: "1111111111111111111111111111111111111111", head: "3333333333333333333333333333333333333333",
			status: "applied", filesCount: 1, add: 5, del: 1, task: "修复日期边界", createdAt: 20, updatedAt: 250,
		},
		{
			id: "C3", agent: "codex", branch: "lemma/C3", path: "D:/repos/settlement-service/worktrees/C3",
			base: "1111111111111111111111111111111111111111", head: "4444444444444444444444444444444444444444",
			status: "conflict", filesCount: 2, add: 10, del: 3, task: "并发修改契约文件", createdAt: 30, updatedAt: 150,
		},
		{
			id: "C4", agent: "gemini", branch: "lemma/C4", path: "D:/repos/settlement-service/worktrees/C4",
			base: "1111111111111111111111111111111111111111", head: "5555555555555555555555555555555555555555",
			status: "running", filesCount: 0, add: 0, del: 0, task: "探索另一套实现", createdAt: 40, updatedAt: 100,
		},
	],
	cards: [
		{ kind: "blind_review", at: 12, member: "reviewer", verdict: "accept", reworks: 0, evidence: "通过", changeId: "C1" },
		{ kind: "race", at: 13, winnerChangeId: "C3", droppedIds: ["C4"], candidates: [{ changeId: "C3", member: "codex" }, { changeId: "C4", member: "gemini", dropped: true }] },
	],
};

// 1. Overview: counts, ordering, sha short, labels
const view = buildWorktreeOverview(fixture);
assert.equal(view.projectName, "settlement-service");
assert.equal(view.conversationTitle, "订单对账修复");
assert.equal(view.profileLabel, "经济");
assert.equal(view.counts.total, 4);
assert.equal(view.counts.pending, 1);
assert.equal(view.counts.conflict, 1);
assert.equal(view.counts.running, 1);
assert.equal(view.counts.applied, 1);
assert.equal(view.counts.actionable, 2);
assert.equal(view.totals.files, 6);
assert.equal(view.totals.add, 57);
assert.equal(view.totals.del, 11);
assert.deepEqual(view.changes.map((ch) => ch.id), ["C4", "C1", "C3", "C2"], "running -> pending/conflict -> applied priority");
assert.equal(view.changes.find((ch) => ch.id === "C1").shortHead, "2222222");
assert.equal(view.changes.find((ch) => ch.id === "C1").statusLabel, "待审阅");
assert.equal(view.changes.find((ch) => ch.id === "C1").reviewLabel, "盲审通过");
assert.equal(view.changes.find((ch) => ch.id === "C1").verificationLabel, "验收通过");
assert.equal(view.changes.find((ch) => ch.id === "C1").basedOn, "C0");
assert.equal(view.changes.find((ch) => ch.id === "C3").raceLabel, "竞速胜出");
assert.equal(view.changes.find((ch) => ch.id === "C4").raceLabel, "竞速落选");
assert.equal(view.changes.find((ch) => ch.id === "C2").raceLabel, "");
console.log("✓ worktree overview aggregates branch/path/evidence/race/verification");

// 2. Rendering: actions, copy attributes, facts
const html = renderWorktreesHtml(fixture);
assert(html.includes("线程与工作树"));
assert(html.includes("订单对账修复") && html.includes("c-abc123"));
assert(html.includes("settlement-service"));
assert(html.includes("lemma/C1"));
assert(html.includes("D:/repos/settlement-service/worktrees/C1"));
assert(html.includes("盲审通过") && html.includes("验收通过") && html.includes("竞速胜出") && html.includes("竞速落选"));
assert(html.includes("基于 #C0"));
assert(html.includes('data-open-change="C1"'));
assert(html.includes('data-copy-path="D:/repos/settlement-service/worktrees/C1"'));
assert(html.includes('data-copy-path="lemma/C1"'));
assert(html.includes('data-worktree-action="new-thread"'));
assert(html.includes('data-wt-id="C4" data-wt-status="running"'));
console.log("✓ worktrees view renders branch, path, evidence and review/copy actions");

// 3. Escaping hostile task/path/model/cards
const hostile = structuredClone(fixture);
hostile.changes[0].task = '<img src=x onerror="window.attacked=true">';
hostile.changes[0].path = '"><script>alert(1)</script>';
hostile.changes[0].branch = "<svg onload=alert(1)>";
hostile.conversations[0].title = "<iframe src=x>";
const hostileHtml = renderWorktreesHtml(hostile);
assert(!hostileHtml.includes("<img src=x"));
assert(!hostileHtml.includes("<script>"));
assert(!hostileHtml.includes("<svg"));
assert(!hostileHtml.includes("<iframe"));
assert(hostileHtml.includes("&lt;script&gt;"));
console.log("✓ worktrees view escapes task/path/branch/title");

// 4. Empty state
const emptyHtml = renderWorktreesHtml({
	appState: { workdir: "D:/repo", profile: "strict" },
	conversation: "default",
	conversations: [],
	changes: [],
	cards: [],
});
assert(emptyHtml.includes("当前线程还没有隔离工作树"));
assert(emptyHtml.includes("新建线程"));
assert(emptyHtml.includes("严格"));
assert(!emptyHtml.includes('class="ws-wt-card"'));
const noState = renderWorktreesHtml({});
assert(noState.includes("正在读取线程与工作树"));
console.log("✓ worktrees empty/loading states are explicit");

console.log("\nworktrees view tests passed ✅");
