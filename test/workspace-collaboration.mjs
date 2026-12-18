import assert from "node:assert/strict";
import { EVIDENCE_FILTERS, buildCollaboration, buildReviewEvidence, collaborationDispatchRows, filterReviewEvidence, filterReviewEvidenceByText, renderCollaboration, renderCollaborationBrief, renderReviewEvidence, renderReviewEvidenceMarkdown, summarizeReviewEvidence } from "../web/js/workspace-collaboration.js";
import { parallel, delivered } from "./workspace-collaboration-fixture.mjs";
import { buildTaskGraph, conversationSearchSnippet, feedFingerprint, feedWindowSlice, filterConversations, highlightText, nextConversationCursor, renderTaskBoard, renderTeamPanel } from "../web/js/workspace-studio.js";
import { parseWorkspaceRoute, workspaceHash } from "../web/js/workspace-route.js";

const empty = buildCollaboration({ appState: {}, items: [], changes: [], cards: [] });
assert.equal(empty.busy, false);
assert.equal(empty.nodes.length, 0);
assert(empty.stages.every((stage) => stage.status === "idle"));
assert.equal(empty.readyChanges.length, 0);
console.log("✓ 空会话不生成虚构派工、检查通过或交付记录");

const running = buildCollaboration(parallel);
assert.equal(running.runningCount, 2);
assert.equal(running.nodes.length, 2, "分支与拓扑不得重复计算执行成员");
assert.notEqual(running.nodes[0].session, running.nodes[1].session);
assert.equal(running.stages[1].status, "running");
assert.equal(running.stages[2].status, "idle", "仅配置了 reviewer 不代表独立审查已执行");
assert.equal(running.readyChanges.length, 0);
assert(running.events.some((event) => event.detail.includes("T1、T2")));
console.log("✓ 两个并行会话、任务依赖与真实共享契约同步投影，未执行审查不冒充通过");

assert.equal(collaborationDispatchRows(parallel).length, 2);
assert(collaborationDispatchRows(parallel).every((row) => row.status === "running"));
const resumed = structuredClone(parallel);
resumed.topology.bars.unshift({ ...resumed.topology.bars[0], key: "previous-round", running: false, status: "done", changeId: null, start: 100, end: 250, cost: 0.01 });
const resumedRows = collaborationDispatchRows(resumed);
assert.equal(resumedRows.length, 3, "续接同一会话的多次派工都应计入流量");
assert.equal(resumedRows[0].durationMs, 150);
assert.equal(resumedRows[0].cost, 0.01);
assert.equal(collaborationDispatchRows({ appState: {} }).length, 0, "空会话不能生成虚构流量");
const failedDispatch = structuredClone(parallel);
failedDispatch.topology.bars[0].running = false;
failedDispatch.topology.bars[0].status = "error";
assert.equal(collaborationDispatchRows(failedDispatch)[0].status, "error");
console.log("✓ 桑基图按真实派工计数，保留续接轮次、耗时与失败状态");

const success = delivered();
const result = buildCollaboration(success);
assert.equal(result.busy, false);
assert.deepEqual(result.readyChanges.map((change) => change.id), ["I1"], "整包待审时隐藏被包含的来源改动");
assert.equal(result.stages[2].status, "done");
assert.equal(result.stages[3].status, "pending");
assert.equal(result.checks.filter((check) => check.passed).length, 1);
const failure = structuredClone(success);
failure.appState.integrations[0].status = "failed";
failure.appState.integrations[0].checks[0].passed = false;
assert.equal(buildCollaboration(failure).readyChanges.length, 0);
assert.equal(buildCollaboration(failure).stages[2].status, "error");
console.log("✓ 联合测试证据决定审查与待合入状态，失败集成和被包含来源不会显示为交付就绪");

const blocked = structuredClone(parallel);
blocked.changes[0].status = "pending";
blocked.changes[0].filesCount = 1;
blocked.appState.project.tasks[0].status = "blocked";
assert.equal(buildCollaboration(blocked).readyChanges.length, 0);
const malicious = structuredClone(success);
malicious.items[0].text = '<img src=x onerror="window.attacked=true">';
malicious.topology.bars[0].task = "<script>alert(1)</script>";
const html = renderCollaboration(malicious);
assert(!html.includes("<script>"));
assert(!html.includes("<img src=x"));
assert(html.includes("&lt;img"));
console.log("✓ 未验收任务不提前提示合入，目标和成员输出均按文本转义");

const restored = structuredClone(parallel);
restored.topology = null;
restored.appState.jobs = [];
restored.live.busy = false;
restored.workbenchStream = { id: "restored", task: "重连前发起的真实任务", status: "running", output: "已读取相关文件，正在实现", startedAt: Date.now() };
assert.equal(buildCollaboration(restored).busy, true);
assert.equal(buildCollaboration(restored).objective, restored.workbenchStream.task);
assert(buildCollaboration(restored).liveOutput.includes("正在实现"));
console.log("✓ 快路/竞速重连后沿用运行中目标和输出，既有状态可直接重新渲染");

assert.equal(renderCollaborationBrief({ appState: {}, items: [] }), "", "空对话不占用空间展示静态团队或流程");
const brief = renderCollaborationBrief(parallel);
assert(brief.includes('data-scene-node="session-codex"'));
assert(brief.includes('data-scene-node="session-deepseek"'));
assert(brief.includes("2 路成员执行中"));
assert(!brief.includes("审阅改动"), "执行中的变更不能当作待交付");
assert(renderCollaborationBrief(success).includes('data-open-change="I1"'));
assert(!renderCollaborationBrief(failure).includes("审阅改动"));
assert(!renderCollaborationBrief(malicious).includes("<script>"));
console.log("✓ 主对话按实际执行显示紧凑进度，保留成员过程与交付入口，失败不提示审阅交付");

const team = renderTeamPanel(parallel);
assert(team.includes('data-scene-node="session-codex"'));
assert(team.includes('aria-valuenow="0"'));
assert(team.includes("等待 T1、T2"));
assert(!team.includes("交付等待你审阅"));
assert(renderTeamPanel(blocked).includes('data-recover-task="T1"'));
assert(renderTeamPanel(success).includes('data-open-change="I1"'));
assert(!renderTeamPanel(failure).includes("交付等待你审阅"));
assert(!renderTeamPanel(malicious).includes("<script>"));
console.log("✓ 协作侧栏保留真实依赖、受阻恢复入口与联合交付，失败状态和文本转义正确");

// ---- 工作区深链（视图与选中的改动可分享、刷新保持） ----
assert.deepEqual(parseWorkspaceRoute(""), { tab: "feed", changeId: null });
assert.deepEqual(parseWorkspaceRoute("#/collaboration"), { tab: "collaboration", changeId: null });
assert.deepEqual(parseWorkspaceRoute("#/tasks/change/C12"), { tab: "tasks", changeId: "C12" });
assert.deepEqual(parseWorkspaceRoute("#/resources"), { tab: "resources", changeId: null });
assert.equal(workspaceHash("resources", null), "#/resources");
assert.deepEqual(parseWorkspaceRoute("#/worktrees"), { tab: "worktrees", changeId: null });
assert.equal(workspaceHash("worktrees", null), "#/worktrees");
assert.deepEqual(parseWorkspaceRoute("#/change/C1"), { tab: "feed", changeId: "C1" });
assert.deepEqual(parseWorkspaceRoute("#/change/a%2Fb"), { tab: "feed", changeId: "a/b" });
assert.deepEqual(parseWorkspaceRoute("#/unknown/segments"), { tab: "feed", changeId: null }, "未知片段不能把界面打到空视图");
assert.deepEqual(parseWorkspaceRoute("#/tasks/task/T3"), { tab: "tasks", changeId: null, taskId: "T3" });
assert.deepEqual(parseWorkspaceRoute("#/task/T3"), { tab: "feed", changeId: null, taskId: "T3" });
assert.deepEqual(parseWorkspaceRoute("#/log/J12"), { tab: "feed", changeId: null, logJobId: "J12" });
assert.deepEqual(parseWorkspaceRoute("#/evidence"), { tab: "feed", changeId: null, evidence: true });
assert.deepEqual(parseWorkspaceRoute("#/evidence/task/T1"), { tab: "feed", changeId: null, evidence: true, taskId: "T1" });
assert.deepEqual(parseWorkspaceRoute("#/tasks/task/%E4%B8%AD%E6%96%87"), { tab: "tasks", changeId: null, taskId: "中文" });
assert.equal(workspaceHash("collaboration", null), "#/collaboration");
assert.equal(workspaceHash("bogus", ""), "#/feed");
assert.equal(workspaceHash("tasks", "I1"), "#/tasks/change/I1");
for (const [tab, id] of [["feed", null], ["collaboration", "C1"], ["tasks", "集成 #2"], ["worktrees", null], ["resources", null]]) {
	const route = parseWorkspaceRoute(workspaceHash(tab, id));
	assert.equal(route.tab, tab);
	assert.equal(route.changeId, id ?? null);
}
console.log("✓ 工作区深链可往返解析：视图、改动编号与未知片段都有确定行为");

// ---- 审查证据抽屉：只列真实记录，可聚焦单任务，文本全程转义 ----
assert.equal(buildReviewEvidence({ appState: {} }).total, 0);
assert.equal(buildReviewEvidence(parallel).total, 0, "执行中的任务不能伪造验收或复核证据");
const evidence = buildReviewEvidence(success);
assert.equal(evidence.integrations.length, 1);
assert.equal(evidence.totalChecks, 1);
assert.equal(evidence.passedChecks, 1);
assert.equal(evidence.tasks.length, 1, "只有真实记录过复核的任务才进入证据列表");
assert.equal(evidence.tasks[0].reviews[0].status, "accepted");
const evidenceHtml = renderReviewEvidence(success);
assert(evidenceHtml.includes("复核通过"));
assert(evidenceHtml.includes("联合检查通过 1/1"));
assert(evidenceHtml.includes('data-open-change="I1"'));
assert(evidenceHtml.includes("T1"));
assert(!renderReviewEvidence(success, { taskId: "I1" }).includes("联合集成"));
assert(renderReviewEvidence(success, { taskId: "T9" }).includes("还没有机器验收"));
assert(renderReviewEvidence(failure).includes("✗"), "失败检查必须显示未通过标记");
const evidenceMalicious = structuredClone(success);
evidenceMalicious.appState.project.tasks[0].checksByMember[0].evidence = '<img src=x onerror="window.attacked=true">';
evidenceMalicious.appState.integrations[0].checks[0].output = "<script>alert(1)</script>";
const evidenceSafe = renderReviewEvidence(evidenceMalicious);
assert(!evidenceSafe.includes("<img src=x"));
assert(!evidenceSafe.includes("<script>"));
assert(evidenceSafe.includes("&lt;img"));
console.log("✓ 审查证据抽屉只投影真实验收与复核记录，支持单任务聚焦且全程转义");

// ---- 任务板内联操作：恢复 / 取消恢复 / 解锁 / 机器验收与复核摘要 ----
assert(renderTaskBoard([]).includes("当前没有活跃的分工任务"));
const boardState = structuredClone(parallel.appState.project.tasks);
assert(renderTaskBoard(boardState).includes("任务分工板 (3)"));
const blockedBoard = structuredClone(boardState);
blockedBoard[0].status = "blocked";
blockedBoard[0].lastAttempt = { callId: "call-1", controllerId: "c", dispatchTaskId: "task-1", member: "codex", task: "t" };
const blockedHtml = renderTaskBoard(blockedBoard);
assert(blockedHtml.includes('data-recover-task="T1"'));
assert(blockedHtml.includes("恢复"));
const lockedBoard = structuredClone(boardState);
lockedBoard[1].activeDispatch = "call-locked";
lockedBoard[1].verification = { resultId: "dispatch:1", contract: "c", passed: false, at: 1, checks: [{ name: "单测", passed: false, evidence: "1 failing" }] };
const lockedHtml = renderTaskBoard(lockedBoard);
assert(lockedHtml.includes('data-unlock-task="T2"'));
assert(lockedHtml.includes("机器验收 未通过"));
const recoveryBoard = structuredClone(blockedBoard);
recoveryBoard[0].recoveries = [{ id: "R1", controllerId: "c", action: "resume", member: "codex", note: "补齐资料", fromResult: null, status: "prepared", at: 2, previousStatus: "blocked", originalTask: "t" }];
const recoveryHtml = renderTaskBoard(recoveryBoard);
assert(recoveryHtml.includes('data-cancel-recovery="T1"'));
assert(!recoveryHtml.includes('form class="ws-task-recover"'));
const boardMalicious = structuredClone(boardState);
boardMalicious[0].title = '<script>alert(1)</script>';
boardMalicious[0].acceptance = '<img src=x onerror="x">';
const boardSafe = renderTaskBoard(boardMalicious);
assert(!boardSafe.includes("<script>"));
assert(!boardSafe.includes("<img src=x"));
assert(boardSafe.includes("&lt;script"));
console.log("✓ 任务板内联恢复与解锁按真实状态出现，验收摘要与文本转义正确");

// ---- 审查证据 Markdown 导出 ----
const md = renderReviewEvidenceMarkdown(success, { now: 1796729460000 });
assert(md.startsWith("# Lemma 审查证据"));
assert(md.includes(`- 生成时间：${new Date(1796729460000).toISOString()}`));
assert(md.includes("## 任务 T1"));
assert(md.includes("### 独立复核"));
assert(md.includes("复核通过"));
assert(md.includes("- [x] 购物车全量回归"));
assert(md.includes("## 联合集成 I1"));
const mdFiltered = renderReviewEvidenceMarkdown(success, { now: 1, taskId: "T1" });
assert(mdFiltered.includes("范围：任务 T1"));
assert(!mdFiltered.includes("## 联合集成"));
assert(renderReviewEvidenceMarkdown({ appState: {} }, { now: 1 }).includes("还没有可审计的审查证据"));
const mdMalicious = renderReviewEvidenceMarkdown(evidenceMalicious, { now: 1 });
assert(!mdMalicious.includes("<script>"));
assert(mdMalicious.includes("&lt;script"));
console.log("✓ 审查证据可导出 Markdown 审计报告：含验收与检查标记，单任务可聚焦且转义");

// ---- 侧栏对话搜索 ----
const conversations = [
	{ id: "default", title: "结算流程攻坚", digest: { text: "优惠码校验与金额舍入" } },
	{ id: "c-1", title: "Frontend polish", digest: { text: "样式与布局" } },
];
assert.equal(filterConversations(conversations, "").length, 2);
assert.deepEqual(filterConversations(conversations, "  ").map((c) => c.id), ["default", "c-1"]);
assert.deepEqual(filterConversations(conversations, "金额").map((c) => c.id), ["default"]);
assert.deepEqual(filterConversations(conversations, "FRONTEND").map((c) => c.id), ["c-1"]);
assert.deepEqual(filterConversations(conversations, "c-1").map((c) => c.id), ["c-1"]);
assert.equal(filterConversations(conversations, "不存在").length, 0);
assert.equal(filterConversations(undefined, "x").length, 0);
console.log("✓ 侧栏对话搜索按标题/内容/编号匹配，忽略大小写与空白，空结果不报错");

// ---- 任务卡重派 / 换模型入口 ----
const recoveryAgents = [
	{ kind: "claude", label: "Claude", available: true, workspace: "code", models: [{ id: "sonnet", tier: "standard" }], defaultModel: "sonnet" },
	{ kind: "codex", label: "Codex", available: true, workspace: "code", models: [{ id: "codex-fast", tier: "standard" }] },
	{ kind: "gemini", label: "Gemini", available: false, workspace: "code", models: [{ id: "gemini-pro", tier: "premium" }] },
];
const reassignHtml = renderTaskBoard(blockedBoard, null, recoveryAgents);
assert(reassignHtml.includes('data-reassign-task="T1"'));
assert(reassignHtml.includes('value="codex"'));
assert(reassignHtml.includes('value="codex|codex-fast"'));
assert(!reassignHtml.includes('value="claude'), "独立复核成员不能作为接手人");
assert(!reassignHtml.includes('value="gemini'), "不可用成员不能作为接手人");
assert(!recoveryHtml.includes('data-reassign-task="T1"'), "已有恢复计划时不能再重派");
console.log("✓ 任务卡重派表单按可用成员与模型生成选项，排除复核成员且不与恢复计划冲突");

// ---- 审查证据批量导出：目录 + 机器可读附录 ----
const bundle = renderReviewEvidenceMarkdown(success, { now: 1, includeIndex: true, includeJson: true });
assert(bundle.includes("## 目录"));
assert(bundle.includes("- 任务 T1 ·"));
assert(bundle.includes("- 联合集成 I1"));
assert(bundle.includes("## 机器可读附录"));
const payloadText = bundle.split("```json")[1].split("```")[0];
const payload = JSON.parse(payloadText);
assert.equal(payload.schema, "lemma.review-evidence.v1");
assert.equal(payload.tasks.length, 1);
assert.equal(payload.integrations.length, 1);
assert.equal(payload.checks.total, 1);
assert.equal(payload.checks.passed, 1);
assert(!payloadText.includes("undefined"), "机器可读附录不能出现 undefined");
assert(!renderReviewEvidenceMarkdown(success, { now: 1 }).includes("## 目录"), "单次导出默认不带批量目录");
console.log("✓ 审查证据可批量导出：带目录与 lemma.review-evidence.v1 JSON 附录，字段无 undefined");

// ---- 任务卡「补资料」结构化输入 ----
const supplyBoard = structuredClone(blockedBoard);
supplyBoard[0].latestResult = "dispatch:42";
const supplyHtml = renderTaskBoard(supplyBoard, null, recoveryAgents);
assert(supplyHtml.includes('data-supply-task="T1"'));
assert(supplyHtml.includes('value="dispatch:42"'));
assert(supplyHtml.includes("引用最新结果 dispatch:42"));
assert(!renderTaskBoard(blockedBoard, null, recoveryAgents).includes("data-supply-task"), "没有成功结果时不能补资料");
assert(!recoveryHtml.includes("data-supply-task"), "已有恢复计划时不能重复补资料");
console.log("✓ 任务卡补资料表单只在有最新结果且无恢复计划时出现，并带上任务对应的结果编号");

// ---- 对话搜索命中高亮与摘要片段 ----
assert.equal(highlightText("<b>金额</b>校验", "金额"), "&lt;b&gt;<mark>金额</mark>&lt;/b&gt;校验");
assert.equal(highlightText("abc", "  "), "abc");
assert.equal(highlightText("abc", "zzz"), "abc");
assert.equal(highlightText("A-a-A", "a"), "<mark>A</mark>-<mark>a</mark>-<mark>A</mark>");
const snippet = conversationSearchSnippet({ digest: { text: "先做接口，再做优惠码校验与金额舍入。" } }, "金额");
assert(snippet.includes("<mark>金额</mark>"));
assert(!snippet.startsWith("…"));
const longSnippet = conversationSearchSnippet({ digest: { text: `${"x".repeat(80)}命中词${"y".repeat(80)}` } }, "命中词");
assert(longSnippet.startsWith("…") && longSnippet.endsWith("…"));
assert.equal(conversationSearchSnippet({ digest: { text: "abc" } }, "zzz"), "");
assert.equal(conversationSearchSnippet({}, "x"), "");
console.log("✓ 对话搜索高亮先转义再包 mark，摘要片段带上下文窗口且无命中时留空");

// ---- 搜索键盘光标 ----
assert.equal(nextConversationCursor(0, -1, 1), -1);
assert.equal(nextConversationCursor(3, -1, 1), 0);
assert.equal(nextConversationCursor(3, -1, -1), 2);
assert.equal(nextConversationCursor(3, 2, 1), 2);
assert.equal(nextConversationCursor(3, 0, -1), 0);
assert.equal(nextConversationCursor(3, 1, 1), 2);
assert.equal(nextConversationCursor(3, 9, 1), 0, "越界光标视为未选中");
console.log("✓ 搜索键盘光标两端停住不回绕，空列表与越界索引都有确定结果");

// ---- 审查证据状态筛选 ----
assert.equal(EVIDENCE_FILTERS.length, 4);
const okEvidence = buildReviewEvidence(success);
assert.equal(okEvidence.tasks[0].tone, "ok");
assert.equal(okEvidence.integrations[0].tone, "ok");
const badEvidence = buildReviewEvidence(failure);
assert.equal(badEvidence.integrations[0].tone, "bad");
assert.equal(filterReviewEvidence(okEvidence, "failed").total, 0);
assert.equal(filterReviewEvidence(badEvidence, "failed").total, 1);
assert.equal(filterReviewEvidence(badEvidence, "passed").total, 1);
assert.equal(filterReviewEvidence(okEvidence, "all").total, okEvidence.total);
const filterToolbar = renderReviewEvidence(success, { filter: "passed" });
assert(filterToolbar.includes('data-evidence-filter="all"'));
assert(/data-evidence-filter="passed" aria-pressed="true"/.test(filterToolbar));
assert(filterToolbar.includes("联合集成 I1"));
const emptyFilter = renderReviewEvidence(success, { filter: "failed" });
assert(emptyFilter.includes("当前筛选（未通过）下没有匹配的审查证据"));
assert(renderReviewEvidence(success, { taskId: "T1", filter: "failed" }).includes("当前筛选（未通过）下没有审查证据"));
console.log("✓ 审查证据可按未通过/通过/进行中筛选，空结果给出可操作提示且计数来自真实记录");

// ---- 任务卡取消当前派工 ----
const runningJobs = [{ id: "J7", status: "running", callId: "call-locked", taskId: "T2", agent: "codex" }];
const cancelHtml = renderTaskBoard(lockedBoard, null, recoveryAgents, runningJobs);
assert(cancelHtml.includes('data-cancel-job="J7"'));
assert(cancelHtml.includes('data-cancel-task="T2"'));
assert(!renderTaskBoard(lockedBoard, null, recoveryAgents, [{ id: "J7", status: "done", callId: "call-locked" }]).includes("data-cancel-job"));
assert(!renderTaskBoard(blockedBoard, null, recoveryAgents, runningJobs).includes("data-cancel-job"), "没有占用锁的任务不显示取消派工");
console.log("✓ 任务卡只在占用锁对应真实运行作业时提供取消派工入口");

// ---- 证据筛选与导出联动 ----
const mdAll = renderReviewEvidenceMarkdown(failure, { now: 1 });
assert(mdAll.includes("筛选：全部"));
assert(mdAll.includes("## 任务 T1"));
const mdFailed = renderReviewEvidenceMarkdown(failure, { now: 1, filter: "failed" });
assert(mdFailed.includes("筛选：未通过"));
assert(mdFailed.includes("## 联合集成 I1"));
assert(!mdFailed.includes("## 任务 T1"), "筛选未通过时不应导出已通过的任务证据");
const mdPassed = renderReviewEvidenceMarkdown(failure, { now: 1, filter: "passed" });
assert(mdPassed.includes("## 任务 T1"));
assert(!mdPassed.includes("## 联合集成"));
const mdFilteredJson = renderReviewEvidenceMarkdown(failure, { now: 1, filter: "failed", includeJson: true });
const filteredPayload = JSON.parse(mdFilteredJson.split("```json")[1].split("```")[0]);
assert.equal(filteredPayload.filter, "failed");
assert.equal(filteredPayload.tasks.length, 0);
assert.equal(filteredPayload.integrations.length, 1);
console.log("✓ 证据导出跟随当前筛选：页码头声明筛选、JSON 附表同步过滤，全部导出不受影响");

// ---- 任务卡查看日志入口 ----
const logHtml = renderTaskBoard(lockedBoard, null, recoveryAgents, runningJobs);
assert(logHtml.includes('data-task-log="J7"'));
assert(logHtml.includes('data-task-log-task="T2"'));
assert(!renderTaskBoard(lockedBoard, null, recoveryAgents, [{ id: "J7", status: "done", callId: "call-locked" }]).includes("data-task-log"));
assert(!renderTaskBoard(blockedBoard, null, recoveryAgents, runningJobs).includes("data-task-log"));
console.log("✓ 任务卡查看日志只在对应作业真实运行时出现，并与取消派工使用同一作业来源");

// ---- W2：协作详情首屏四块与折叠面板 ----
const scene = renderCollaboration(parallel);
assert(scene.includes('class="ws-stage-bar"'));
assert(scene.includes('data-state="running"'), "阶段条要反映真实执行状态");
assert(scene.includes('class="ws-current-row"'));
assert(scene.includes("data-open-evidence"), "首屏交付区应可直达审查证据");
assert(scene.includes('id="wsFlowDetails"'));
assert(!/ws-flow-panel[^>]*\sopen\b/.test(scene), "派工流向默认折叠，避免首屏被图表占满");
assert(scene.includes('id="wsFlowSummary"'));
assert(scene.includes('class="ws-activity-fold"'));
assert(scene.indexOf("ws-human-gate") < scene.indexOf("ws-activity-fold"), "人类闸门应排在活动流之前");
assert(scene.indexOf("ws-stage-bar") < scene.indexOf("ws-scene-grid"));
assert(scene.indexOf("wsSankeyHost") > scene.indexOf("ws-human-gate"), "图表在交付闸门之后且默认收起");
const emptyScene = renderCollaboration({ appState: {}, items: [], changes: [], cards: [] });
assert(emptyScene.includes("ws-scene-starts"));
assert(!emptyScene.includes("ws-stage-bar"));
assert(!emptyScene.includes("wsSankeyHost"));
console.log("✓ 协作详情首屏优先呈现进度与交付闸门，图表与动态默认折叠，空会话只留起步引导");

// ---- W3：任务板固定结构 + 依赖图 ----
const structured = renderTaskBoard(blockedBoard, "结算模块目标", recoveryAgents, runningJobs);
assert(structured.includes("任务分工板 (3)"));
for (const cls of ["ws-task-head", "ws-task-title", "ws-task-people", "ws-task-deps", "ws-task-acceptance", "ws-task-actions", "ws-task-more"]) {
	assert(structured.includes(`class="${cls}"`), `任务卡缺少 ${cls}`);
}
assert(structured.includes("依赖关系"));
assert(structured.includes('<svg class="ws-graph-svg"'));
assert(structured.includes('data-goto-task="T1"'));
assert(structured.includes('data-goto-task="T3"'));
assert(structured.includes("ws-graph-edge"));
assert(structured.includes("无前置依赖"), "无依赖任务要显式标注");
const graph = buildTaskGraph(boardState);
assert.equal(graph.edges.length, 2);
assert.equal(graph.cols, 2);
assert.equal(graph.nodes.find((node) => node.id === "T3").col, 1);
const cyclic = buildTaskGraph([
	{ id: "A", title: "a", status: "todo", deps: ["B"] },
	{ id: "B", title: "b", status: "todo", deps: ["A"] },
]);
assert.equal(cyclic.nodes.length, 2, "循环依赖不能死循环");
const noDepsBoard = [{ id: "T1", title: "单任务", status: "todo", deps: [], notes: [], dispatches: [], changes: [], createdAt: 1, updatedAt: 1 }];
assert(!renderTaskBoard(noDepsBoard, null, [], []).includes("ws-graph-svg"), "没有依赖时不渲染依赖图");
assert(renderTaskBoard(noDepsBoard, null, [], []).includes("无待处理操作"));
console.log("✓ 任务板固定四段结构与依赖图：分层正确、循环安全、无依赖不占空间");

// ---- B1：Feed 条目缓存指纹 ----
const baseItem = { type: "assistant", id: 7, text: "总结", toolCalls: [{ id: "c1", name: "ask_codex", args: { task: "t" } }] };
const matched = (call) => (call.id === "c1" ? { text: "已完成", isError: false } : undefined);
const fp1 = feedFingerprint(baseItem, matched);
assert.equal(fp1, feedFingerprint(structuredClone(baseItem), matched), "相同内容指纹稳定");
assert.notEqual(fp1, feedFingerprint({ ...baseItem, text: "总结2" }, matched), "正文变化要失效缓存");
assert.notEqual(fp1, feedFingerprint(baseItem, () => ({ text: "已完成但失败", isError: true })), "工具结果变化要失效缓存");
assert.notEqual(feedFingerprint({ type: "tool", name: "read", text: "a", isError: false }), feedFingerprint({ type: "tool", name: "read", text: "a", isError: true }));
assert.equal(feedFingerprint({ type: "user", text: "hi" }), feedFingerprint({ type: "user", text: "hi" }));
console.log("✓ Feed 条目指纹只在内容/工具结果变化时失效，重复渲染可复用 HTML");

// ---- B3：Feed 渲染窗口 ----
const many = Array.from({ length: 1000 }, (_, index) => ({ id: index }));
const windowed = feedWindowSlice(many, 150);
assert.equal(windowed.items.length, 150);
assert.equal(windowed.hidden, 850);
assert.equal(windowed.items[149].id, 999, "窗口应保留最近的条目");
assert.deepEqual(feedWindowSlice(many.slice(0, 10), 150), { items: many.slice(0, 10), hidden: 0 }, "条目不足时全部渲染");
assert.equal(feedWindowSlice([], 150).hidden, 0);
assert.equal(feedWindowSlice(many, 0).items.length, 1000, "窗口为 0 视为不裁剪");
console.log("✓ Feed 渲染窗口只保留最近 N 条，短会话与空会话不受影响");

// ---- C6：证据搜索与摘要 ----
const searchEvidence = buildReviewEvidence(success);
assert.equal(filterReviewEvidenceByText(searchEvidence, "").total, searchEvidence.total);
assert.equal(filterReviewEvidenceByText(searchEvidence, "T1").tasks.length, 1);
assert.equal(filterReviewEvidenceByText(searchEvidence, "不存在的关键字").total, 0);
const summary = summarizeReviewEvidence(success, { now: 1796729460000 });
assert(summary.includes("Lemma 审查证据摘要"));
assert(summary.includes("T1"));
assert(summary.includes("联合集成 I1"));
assert(!summarizeReviewEvidence({ appState: {} }, { now: 1 }).includes("联合集成"));
console.log("✓ 证据支持文本搜索与可复制摘要，空数据不生成虚构条目");

// ---- D3：集成修复入口 ----
const repairAgents = [{ kind: "claude", label: "Claude", available: true, workspace: "code", models: [] }];
const failedScene = renderCollaboration({ ...failure, appState: { ...failure.appState, agents: repairAgents } });
assert(failedScene.includes('data-repair-integration="I1"'));
assert(failedScene.includes('value="claude"'));
const passedScene = structuredClone(failure);
passedScene.appState.integrations[0].status = "passed";
assert(!renderCollaboration(passedScene).includes("data-repair-integration"));
console.log("✓ 联合集成失败/冲突时提供成员修复入口，通过后不再显示");

// ---- B4：协作视图 memo ----
const memoA = buildCollaboration(parallel);
const memoB = buildCollaboration(structuredClone(parallel));
assert.equal(memoA, memoB, "相同快照复用同一投影对象");
const changedView = structuredClone(parallel);
changedView.appState.project.tasks[0].status = "blocked";
assert.notEqual(buildCollaboration(changedView), memoA, "状态变化后必须重新计算");
console.log("✓ 协作视图按任务/派工/卡片版本记忆化，变化时正确失效");
