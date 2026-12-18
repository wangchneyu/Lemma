// 数据同步：刷新、SSE 连接与断线状态。
import { $, getJson, setAgentLabels, setConversationScope } from "./util.js";
import { state, ui } from "./workspace-state.js";
import { renderFeed, scheduleFeedFlush } from "./workspace-feed.js";
import { openChange, renderRaceSwitcher, renderReview } from "./workspace-review.js";
import { renderEvidenceDialog, renderTaskDetailDialog, renderTaskLogDialog } from "./workspace-dialogs.js";
import { renderScene, renderSide, renderTasksView, renderTopbar, toggleReviewCollapsed } from "./workspace-shell.js";
import { renderResources } from "./workspace-resources.js";
import { renderWorktrees } from "./workspace-worktrees.js";

let refreshInFlight = null;
let refreshAgain = false;
let refreshTimer;
export function scheduleRefresh() {
	if (refreshTimer) return;
	refreshTimer = setTimeout(() => { refreshTimer = null; void refreshAll(); }, 350);
}
export async function refreshAll() {
	if (refreshInFlight) { refreshAgain = true; return refreshInFlight; }
	refreshInFlight = refreshWorkspace();
	try { await refreshInFlight; } finally {
		refreshInFlight = null;
		if (refreshAgain) { refreshAgain = false; scheduleRefresh(); }
	}
}
export async function refreshWorkspace() {
	const [st, wb, conv, topology] = await Promise.all([
		getJson("/api/state").catch(() => null),
		getJson("/api/workbench/snapshot").catch(() => null),
		getJson("/api/conversations").catch(() => null),
		getJson("/api/topology?limit=40").catch(() => null),
	]);
	if (topology) state.topology = topology;
	if (st) {
		state.appState = st;
		setAgentLabels(st.agents);
	}
	if (wb) {
		state.changes = wb.changes ?? [];
		state.cards = wb.cards ?? [];
		// 选中的改动被其他终端/成员丢弃或清理后，及时清空审阅栏，避免继续展示过期证据。
		if (state.selectedChangeId && !state.changes.some((change) => change.id === state.selectedChangeId)) {
			state.selectedChangeId = null;
			state.selectedDetail = null;
			state.selectedDraft = null;
			state.draftingComment = null;
			renderReview();
		}
		const currentObj = state.changes.find((c) => c.id === state.selectedChangeId);
		if (!state.selectedChangeId || !currentObj || currentObj.status === "empty") {
			const best =
				state.changes.find((c) => (c.status === "pending" || c.status === "conflict") && c.filesCount > 0) ??
				state.changes.find((c) => c.status !== "dropped" && c.filesCount > 0);
			if (best) { state.selectedChangeId = best.id; state.selectedDetail = null; }
		} else {
			// 自动刷新只更新证据；保留用户正在阅读或批注的 Diff 视图。
			if (!state.reviewCollapsed && currentObj.updatedAt !== state.selectedDetail?.change?.updatedAt && !state.draftingComment && !$("#wsReviseBox").contains(document.activeElement)) void openChange(state.selectedChangeId);
		}
		if (!state.selectedChangeId && !state.changes.some((change) => change.filesCount > 0)) toggleReviewCollapsed(true);
	}
	if (conv) {
		state.conversation = conv.current || "default";
		state.conversations = conv.conversations ?? [];
		setConversationScope(state.conversation);
	}
	renderSide();
	renderTopbar();
	renderFeed();
	if (state.centerTab === "tasks") renderTasksView();
	if (state.centerTab === "worktrees") renderWorktrees();
	if (state.centerTab === "resources") renderResources();
	if ($("#wsEvidenceDialog")?.open) renderEvidenceDialog();
	if ($("#wsTaskDialog")?.open && state.taskDetailId) renderTaskDetailDialog();
	if (state.taskLog && $("#wsMemberDialog")?.open) renderTaskLogDialog();
}

export function connectSSE() {
	const es = new EventSource("/api/events");
	es.addEventListener("open", () => { state.connected = true; renderTopbar(); });
	es.addEventListener("error", () => { state.connected = false; renderTopbar(); });
	es.addEventListener("snapshot", (e) => {
		const snap = JSON.parse(e.data);
		state.items = snap.items ?? [];
		state.hasMore = Boolean(snap.hasMore);
		state.live = snap.live ?? state.live;
		state.workbenchStream = snap.workbenchStream ?? null;
		if (snap.conversation?.id) setConversationScope(snap.conversation.id);
		void refreshAll();
	});
	es.addEventListener("items", (e) => {
		const fresh = JSON.parse(e.data);
		const known = new Set(state.items.map((x) => x.id));
		for (const item of fresh) if (!known.has(item.id)) state.items.push(item);
		scheduleFeedFlush();
		scheduleRefresh();
	});
	es.addEventListener("live", (e) => {
		state.live = JSON.parse(e.data);
		renderTopbar();
		scheduleFeedFlush();
		scheduleRefresh();
	});
	for (const name of ["change", "project", "jobs", "lead", "resources"]) es.addEventListener(name, scheduleRefresh);
	es.addEventListener("job-output", (e) => {
		const output = JSON.parse(e.data);
		state.jobOutput[output.id] = `${state.jobOutput[output.id] || ""}${state.jobOutput[output.id] ? "\n" : ""}${String(output.line ?? "")}`.slice(-12000);
		renderScene();
		if (state.taskLog?.jobId === output.id && $("#wsMemberDialog")?.open) renderTaskLogDialog();
	});
	es.addEventListener("workbench_card", (e) => {
		const card = JSON.parse(e.data);
		state.cards = [card, ...state.cards].slice(0, 40);
		renderTopbar();
		scheduleFeedFlush();
		scheduleRefresh();
		if (state.selectedChangeId) renderRaceSwitcher(state.selectedChangeId);
	});
	es.addEventListener("workbench_stream", (e) => {
		const ev = JSON.parse(e.data);
		if (ev.status === "running") {
			if (!state.workbenchStream || state.workbenchStream.id !== ev.id) {
				state.workbenchStream = { id: ev.id, mode: ev.mode || state.mode, task: ev.task || "", output: ev.delta || "", startedAt: ev.startedAt || Date.now(), status: "running" };
			} else if (ev.delta) {
				state.workbenchStream.output = `${state.workbenchStream.output}${ev.delta}`.slice(-12000);
			}
		} else {
			state.workbenchStream = null;
			scheduleRefresh();
		}
		renderTopbar();
		scheduleFeedFlush();
	});
}

ui.refreshAll = refreshAll;
