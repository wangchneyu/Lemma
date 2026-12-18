// 外壳渲染：顶栏、侧栏、协作现场、团队面板与视图切换。
import { $, AGENT_LABEL, agentColor, esc, getJson, short } from "./util.js";
import { buildCollaboration, collaborationDispatchRows, renderCollaboration } from "./workspace-collaboration.js";
import { conversationSearchSnippet, filterConversations, highlightText, renderTaskBoard, renderTeamPanel } from "./workspace-studio.js";
import { CHANGE_STATUS_LABEL, MODE_HINTS, savePrefs, state, syncHash, ui } from "./workspace-state.js";
import { getCommentsFor, loadChangeDetail, loadDraft, renderDraft } from "./workspace-review.js";
import { renderFeed } from "./workspace-feed.js";
import { renderMarkdownLite } from "./workspace-render.js";
import { renderResources } from "./workspace-resources.js";
import { renderWorktrees } from "./workspace-worktrees.js";
import { renderOrchestrationHtml } from "./workspace-orchestration.js";
import { Sankey } from "./sankey.js";

export function codingMembers() {
	return (state.appState?.agents ?? []).filter((a) => a.available && a.workspace !== "none");
}

export function repoBaseName(dir) {
	if (!dir) return "未加载仓库";
	const clean = String(dir).replace(/[\\/]+$/, "");
	return clean.split(/[\\/]/).pop() || clean;
}

export function setCenterTab(tab) {
	if (state.centerTab === "feed") state.feedScrollTop = $("#wsFeed").scrollTop;
	state.centerTab = tab;
	for (const btn of $("#wsCenterTabs").querySelectorAll(".ws-seg")) {
		btn.classList.toggle("on", btn.dataset.centerTab === tab);
	}
	$("#wsFeed").hidden = tab !== "feed";
	$("#wsCollaboration").hidden = tab !== "collaboration";
	$("#wsTasksView").hidden = tab !== "tasks";
	$("#wsWorktreesView").hidden = tab !== "worktrees";
	$("#wsResourcesView").hidden = tab !== "resources";
	for (const btn of $("#wsCenterTabs").querySelectorAll(".ws-seg")) {
		const active = btn.dataset.centerTab === tab;
		btn.setAttribute("aria-selected", String(active));
		btn.tabIndex = active ? 0 : -1;
	}
	updateChatLayout();
	if (tab === "collaboration") renderScene();
	if (tab === "tasks") renderTasksView();
	if (tab === "worktrees") renderWorktrees();
	if (tab === "resources") renderResources();
	if (tab === "feed") requestAnimationFrame(() => { $("#wsFeed").scrollTop = state.feedScrollTop; });
	syncMobileNav();
	syncHash();
}

export function syncMobileNav() {
	const nav = $("#wsMobileNav");
	if (!nav) return;
	for (const btn of nav.querySelectorAll("[data-mobile-view]")) {
		const view = btn.dataset.mobileView;
		const active = view === "review" ? !state.reviewCollapsed : view === state.centerTab;
		btn.classList.toggle("on", active);
		btn.setAttribute("aria-pressed", String(active));
	}
}

export function updateChatLayout() {
	$("#wsCenter").classList.toggle("chat-empty", state.centerTab === "feed" && state.feedEmpty);
}

export function setReviewTab(tab) {
	state.reviewTab = tab;
	for (const btn of $("#wsReviewTabs").querySelectorAll(".ws-rtab")) {
		const active = btn.dataset.reviewTab === tab;
		btn.classList.toggle("on", active);
		btn.setAttribute("aria-selected", String(active));
		btn.tabIndex = active ? 0 : -1;
	}
	$("#wsDiffContainer").hidden = tab !== "diff";
	$("#wsDraftContainer").hidden = tab !== "draft";
	$("#wsFileJump").hidden = tab !== "diff" || !$("#wsFileJump").children.length;
	$("#wsDiffHint").hidden = tab !== "diff";
	if (tab === "draft" && state.selectedChangeId && !state.selectedDraft) {
		void loadDraft(state.selectedChangeId);
	} else if (tab === "draft") {
		renderDraft();
	}
}

export function setMode(nextMode) {
	state.mode = nextMode;
	for (const el of $("#wsModes").querySelectorAll(".ws-mode")) el.classList.toggle("on", el.dataset.mode === nextMode);
	$("#wsReviewWrap").hidden = nextMode === "race" || nextMode === "orchestrate";
	$("#wsMemberSelect").hidden = nextMode === "race" || nextMode === "orchestrate";
	$("#wsMemberSetting").hidden = nextMode === "race" || nextMode === "orchestrate";
	const modelSetting = $("#wsModelSetting");
	if (modelSetting) modelSetting.hidden = nextMode === "race" || nextMode === "orchestrate" || !$("#wsMemberSelect")?.value;
	$("#wsModeHint").textContent = MODE_HINTS[nextMode] || "";
	$("#wsModes").title = MODE_HINTS[nextMode] || "";
	$("#wsSettingsNote").textContent = nextMode === "orchestrate" ? "总控会根据任务安排成员与独立审查。" : nextMode === "race" ? "候选成员在独立分支并行探索，完成后对比交付。" : "指定执行成员，或让 Lemma 自动选择。";
	renderRacePicks();
	savePrefs();
}

export function toggleReviewCollapsed(force) {
	const next = force !== undefined ? force : !state.reviewCollapsed;
	if (!next && state.teamOpen) setTeamOpen(false);
	// 打开审阅时自动补全选中项与详情，避免空白页（不重新展开视图）。
	if (!next) {
		if (!state.selectedChangeId) {
			const pending = state.changes.find((change) => (change.status === "pending" || change.status === "conflict") && change.filesCount > 0)
				?? state.changes.find((change) => change.status !== "dropped" && change.filesCount > 0);
			if (pending) { state.selectedChangeId = pending.id; state.selectedDetail = null; renderSide(); }
		}
		if (state.selectedChangeId && !state.selectedDetail) void loadChangeDetail(state.selectedChangeId);
	}
	state.reviewCollapsed = next;
	if (state.reviewCollapsed) {
		state.reviewFocused = false;
		$("#wsShell").classList.remove("review-focused");
		$("#wsFocusReviewBtn").textContent = "专注";
	}
	$("#wsShell").classList.toggle("review-collapsed", state.reviewCollapsed);
	const openReview = $("#wsOpenReviewBtn");
	if (openReview) openReview.hidden = !state.reviewCollapsed;
	syncMobileNav();
}

// 移动端左栏抽屉：会话、待审分支与成员。
export function setRailOpen(open) {
	$("#wsShell").classList.toggle("rail-open", open);
	$("#wsRailBackdrop").hidden = !open;
	$("#wsRailToggle")?.setAttribute("aria-expanded", String(open));
	if (open) $("#wsRail")?.focus?.();
}
export function closeRail() {
	if ($("#wsShell").classList.contains("rail-open")) setRailOpen(false);
}

export function toggleReviewFocused(force) {
	state.reviewFocused = force !== undefined ? force : !state.reviewFocused;
	if (state.reviewFocused) {
		if (state.teamOpen) setTeamOpen(false);
		state.reviewCollapsed = false;
		$("#wsShell").classList.remove("review-collapsed");
	}
	$("#wsShell").classList.toggle("review-focused", state.reviewFocused);
	$("#wsFocusReviewBtn").textContent = state.reviewFocused ? "还原" : "专注";
}

export function renderRacePicks() {
	const box = $("#wsRacePicks");
	const members = codingMembers();
	if (state.mode !== "race" || !members.length) {
		box.hidden = true;
		box.innerHTML = "";
		return;
	}
	if (!state.raceSelected.size) {
		for (const m of members.slice(0, 2)) state.raceSelected.add(m.kind);
	}
	for (const id of [...state.raceSelected]) if (!members.some((m) => m.kind === id)) state.raceSelected.delete(id);
	box.hidden = false;
	box.innerHTML = `<span>竞速成员（2~3 路）：</span>${members.map((m) => `
		<label class="ws-pick-chip">
			<input type="checkbox" data-race-member="${esc(m.kind)}" ${state.raceSelected.has(m.kind) ? "checked" : ""} />
			<span>${esc(AGENT_LABEL[m.kind] ?? m.label ?? m.kind)}</span>
		</label>`).join("")}`;
	const hint = $("#wsModeHint");
	if (hint) hint.textContent = state.raceSelected.size >= 2
		? `并行候选：${[...state.raceSelected].map((id) => AGENT_LABEL[id] ?? id).join(" 路 + ")} 路，按验收与最小 Diff 择优`
		: `并行竞速需选择至少 2 位成员（当前 ${state.raceSelected.size} 位）`;
}

export function visibleConversations() {
	const all = state.conversations.length
		? [...state.conversations].sort((a, b) => Number(b.id === state.conversation) - Number(a.id === state.conversation) || (b.digest?.lastAt || 0) - (a.digest?.lastAt || 0))
		: [{ id: state.conversation, title: "默认会话" }];
	return filterConversations(all, state.convQuery);
}

export function renderSide() {
	const convs = visibleConversations();
	if (state.convCursor >= convs.length) state.convCursor = convs.length - 1;
	$("#wsConvList").innerHTML = convs.length ? convs.map((c, index) => `
		<div class="ws-conv-row ${index === state.convCursor ? "cursor" : ""}" data-conv-index="${index}">
			<button type="button" class="ws-list-item ${c.id === state.conversation ? "active" : ""}" data-conv="${esc(c.id)}">
				<span class="ws-conv-icon" aria-hidden="true">⌁</span><span class="ws-conv-info"><strong>${state.convQuery ? highlightText(c.title || c.id, state.convQuery) : esc(c.title || c.id)}</strong>${c.digest?.lastAt ? `<small>${esc(new Date(c.digest.lastAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" }))} · ${Number(c.digest.messageCount || 0)} 条消息</small>` : ""}${(() => { const hit = conversationSearchSnippet(c, state.convQuery); return hit ? `<small class="ws-conv-hit">${hit}</small>` : ""; })()}</span>
			</button>
			<button type="button" class="ws-conv-rename" data-rename-conv="${esc(c.id)}" title="重命名对话" aria-label="重命名对话 ${esc(c.title || c.id)}">✎</button>
		</div>`).join("") : `<div class="ws-muted" style="padding:4px;">${state.convQuery ? "没有匹配的对话" : "暂无历史对话"}</div>`;

	const members = codingMembers();
	$("#wsMemberCount").textContent = String(members.length);
	const nodes = buildCollaboration(state).nodes;
	$("#wsMembers").innerHTML = members.length
		? members.map((m) => {
			const node = nodes.find((node) => node.member === m.kind && node.status === "running");
			const name = AGENT_LABEL[m.kind] ?? m.label ?? m.kind;
			const shortName = { claude: "Claude", codex: "Codex", gemini: "Gemini", deepseek: "DeepSeek" }[m.kind] ?? name;
			return `<button type="button" class="ws-member-row" data-team-member="${esc(m.kind)}" title="查看 ${esc(name)} 的协作记录"><span class="ws-member-avatar" style="--member-color:${agentColor(m.kind)}">${esc(name.slice(0, 1))}</span><span class="ws-member-info"><strong>${esc(shortName)}</strong><small>${node ? "执行中" : "可用"}</small></span><i data-busy="${Boolean(node)}"></i></button>`;
		}).join("")
		: `<span class="ws-muted">暂无成员</span>`;

	const sel = $("#wsMemberSelect");
	const prevVal = sel.value;
	sel.innerHTML = `<option value="">自动选成员</option>${members.map((m) => `<option value="${esc(m.kind)}">${esc(AGENT_LABEL[m.kind] ?? m.label ?? m.kind)}</option>`).join("")}`;
	if (members.some((m) => m.kind === prevVal)) sel.value = prevVal;
	else if (state.pendingMember && members.some((m) => m.kind === state.pendingMember)) { sel.value = state.pendingMember; state.pendingMember = ""; }
	const modelSel = $("#wsModelSelect");
	const modelSetting = $("#wsModelSetting");
	if (modelSel) {
		const selectedAgent = (state.appState?.agents ?? []).find((agent) => agent.kind === sel.value);
		const modelIds = [];
		if (selectedAgent?.defaultModel) modelIds.push(selectedAgent.defaultModel);
		for (const item of selectedAgent?.models ?? []) {
			const id = typeof item === "string" ? item : item?.id;
			if (id && !modelIds.includes(id)) modelIds.push(id);
		}
		const prevModel = modelSel.value;
		modelSel.innerHTML = `<option value="">成员默认${selectedAgent?.defaultModel ? `（${esc(selectedAgent.defaultModel)}）` : ""}</option>${modelIds.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join("")}`;
		const pendingModel = state.pendingModel;
		state.pendingModel = "";
		const desired = pendingModel || prevModel;
		if (desired && modelIds.includes(desired)) modelSel.value = desired;
		modelSel.disabled = !selectedAgent;
		if (modelSetting) modelSetting.hidden = state.mode === "race" || state.mode === "orchestrate" || !selectedAgent;
	}
	renderRacePicks();

	const visibleChanges = state.changes.filter((c) => (c.status !== "dropped" && c.status !== "empty") || (c.id === state.selectedChangeId && c.filesCount > 0));
	const pendingCount = visibleChanges.filter((c) => c.status === "pending" || c.status === "conflict").length;
	$("#wsChangeCount").textContent = String(pendingCount);
	$("#wsChanges").innerHTML = visibleChanges.length
		? visibleChanges.slice(0, 20).map((ch) => {
			const commentCount = getCommentsFor(ch.id).length;
			return `
			<button type="button" class="ws-list-item ${ch.id === state.selectedChangeId ? "active" : ""}" data-change="${esc(ch.id)}">
				<span class="ws-list-row">
					<strong class="mono">#${esc(ch.id)}</strong>
					<span class="ws-pill" data-s="${esc(ch.status)}">${esc(CHANGE_STATUS_LABEL[ch.status] ?? ch.status)}</span>
				</span>
				<span class="ws-muted mono">${esc(ch.agent)} · ${ch.filesCount}f <span class="ws-stat-add">+${ch.add}</span>/<span class="ws-stat-del">-${ch.del}</span>${commentCount ? ` · 💬${commentCount}` : ""}</span>
			</button>`;
		}).join("")
		: `<div class="ws-muted" style="padding:4px;">暂无隔离改动</div>`;
}

let lastRunBusy = null;
export function renderTopbar() {
	const dir = state.appState?.workdir || "";
	const base = repoBaseName(dir);
	const projName = $("#wsProjectName");
	const projPath = $("#wsProjectPath");
	if (projName) projName.textContent = base;
	if (projPath) { projPath.textContent = dir || "点击选择本机目录"; projPath.title = dir; }
	const prof = state.appState?.profile || "economy";
	$("#wsConversationTitle").textContent = state.conversations.find((c) => c.id === state.conversation)?.title || "新对话";
	$("#wsConversationTitle").title = `${state.conversation} · 点击右侧 ✎ 重命名`;
	if ($("#wsProfileSelect").value !== prof) $("#wsProfileSelect").value = prof;
	const controllerSel = $("#wsControllerModel");
	if (controllerSel) {
		const orch = state.appState?.orchestrator ?? {};
		const current = orch.currentModel || orch.modelId || "";
		const modelIds = Array.isArray(orch.models) && orch.models.length ? orch.models : (current ? [current] : []);
		const signature = `${modelIds.join("|")}#${current}`;
		if (controllerSel._sig !== signature) {
			controllerSel._sig = signature;
			controllerSel.innerHTML = modelIds.length
				? modelIds.map((id) => `<option value="${esc(id)}"${id === current ? " selected" : ""}>${esc(id)}${id === current ? "（当前）" : ""}</option>`).join("")
				: `<option value="">无可用模型</option>`;
			controllerSel.value = current || modelIds[0] || "";
		}
		controllerSel.disabled = modelIds.length < 2;
		controllerSel.title = modelIds.length < 2 ? "当前提供商目录只有这一个模型；可在资源中心接入更多模型或中转" : "切换当前会话的总控模型（历史保留，不影响后台任务）";
	}

	const spent = Number(state.appState?.budget?.spent ?? 0);
	const limit = state.appState?.budget?.perRunUsd;
	$("#wsCostMeter").textContent = limit ? `$${spent.toFixed(2)}/$${Number(limit).toFixed(0)}` : `$${spent.toFixed(2)}`;

	const usageRows = state.appState?.usage ?? [];
	const totalIn = usageRows.reduce((s, u) => s + Number(u.input ?? 0), 0);
	const totalCacheRead = usageRows.reduce((s, u) => s + Number(u.cacheRead ?? 0), 0);
	const cacheEl = $("#wsCacheMeter");
	if (cacheEl) {
		if (totalCacheRead > 0 && totalIn + totalCacheRead > 0) {
			const pct = Math.round((totalCacheRead / (totalIn + totalCacheRead)) * 100);
			cacheEl.textContent = `Cache ${pct}%`;
		} else {
			cacheEl.textContent = "上下文";
		}
	}

	const view = buildCollaboration(state);
	const running = view.busy;
	$("#wsStatus").dataset.state = running ? "busy" : state.connected ? "idle" : "lost";
	$("#wsStatusText").textContent = running ? `执行中${state.live?.turns ? ` · T${state.live.turns + 1}` : ""}` : state.connected ? "待命" : "连接断开";
	const announcer = $("#wsLiveAnnouncer");
	if (announcer && lastRunBusy !== running) {
		if (running) announcer.textContent = "开始执行本轮任务";
		else if (lastRunBusy === true) announcer.textContent = "本轮执行结束";
		lastRunBusy = running;
	}
	$("#wsStopBtn").hidden = !state.live?.busy;
	const directRun = Boolean(state.busyRun || state.workbenchStream);
	$("#wsRunBtn").disabled = directRun || state.sendingMessage || !$("#wsInput").value.trim();
	$("#wsRunBtn").textContent = state.sendingMessage ? "…" : running && !directRun ? "+" : "↑";
	$("#wsRunBtn").title = running && !directRun ? "向总控补充说明" : "发送消息 (Enter)";
	$("#wsComposerContext").hidden = !running;
	$("#wsComposerContextText").textContent = directRun ? "成员正在执行，你可以先撰写下一条消息" : "团队正在执行，可向总控补充说明";
	$("#wsMessageIntent").hidden = directRun;
	$("#wsTeamBadge").textContent = String(view.runningCount || view.nodes.length || codingMembers().length);

	// 审阅栏收起时保留一个入口，并在有待交付改动时高亮提醒。
	const openReview = $("#wsOpenReviewBtn");
	if (openReview) {
		const waiting = state.changes.filter((change) => change.status === "pending" || change.status === "conflict").length;
		openReview.hidden = !state.reviewCollapsed;
		openReview.dataset.waiting = waiting ? "true" : "false";
		openReview.title = waiting ? `${waiting} 个改动等待审阅` : "打开改动审阅栏";
		const count = $("#wsReviewOpenCount");
		if (count) { count.textContent = String(waiting); count.hidden = !waiting; }
		const mobileCount = $("#wsMobileReviewCount");
		if (mobileCount) { mobileCount.textContent = String(waiting); mobileCount.hidden = !waiting; }
	}

	// 移动端底部导航与当前视图保持一致。
	syncMobileNav();
	const moreBtn = $("#wsMoreBtn");
	if (moreBtn) moreBtn.setAttribute("aria-expanded", String(!$("#wsMoreMenu").hidden));
	const railToggle = $("#wsRailToggle");
	if (railToggle) railToggle.setAttribute("aria-expanded", String($("#wsShell").classList.contains("rail-open")));

	const tasks = (state.appState?.project?.tasks ?? []).filter((t) => t.status !== "dropped");
	const badge = $("#wsTasksBadge");
	badge.hidden = !tasks.length;
	badge.textContent = String(tasks.length);

	const conn = $("#wsConn");
	conn.dataset.state = state.connected ? "open" : "lost";
	conn.title = state.connected ? "内核已连接" : "正在重连内核";
	const connBanner = $("#wsConnBanner");
	if (connBanner) connBanner.hidden = !(state.appState && !state.connected);
}

let collaborationSankey;
export function renderScene() {
	renderTeam();
	renderMemberProcess();
	const scene = $("#wsCollaboration");
	if (!scene || state.centerTab !== "collaboration") return;
	const html = renderCollaboration(state);
	if (scene._lastHtml !== html) {
		scene._lastHtml = html;
		scene.innerHTML = html;
	}
	// 流向图默认折叠：摘要在 summary 里始终可见，图表只在展开时渲染，避免首屏被大图占满。
	const flowRows = collaborationDispatchRows(state);
	const runningRows = flowRows.filter((row) => row.status === "running").length;
	const flowSummary = $("#wsFlowSummary");
	if (flowSummary) flowSummary.textContent = flowRows.length ? `${flowRows.length} 次派工${runningRows ? ` · ${runningRows} 次执行中` : ""}` : "尚无派工";
	const flowDetails = $("#wsFlowDetails");
	if (flowDetails && !flowDetails._bound) {
		flowDetails._bound = true;
		flowDetails.addEventListener("toggle", () => {
			if (!flowDetails.open) return;
			renderScene();
			// 展开后把图表滚进视口，避免只露出标题栏。
			requestAnimationFrame(() => flowDetails.scrollIntoView({ block: "nearest", behavior: "smooth" }));
		});
	}
	const host = $("#wsSankeyHost");
	if (!host || !$("#wsFlowDetails")?.open) return;
	if (!collaborationSankey) {
		collaborationSankey = new Sankey();
		collaborationSankey.minHeight = 220;
		collaborationSankey.getRows = () => collaborationDispatchRows(state);
		collaborationSankey.emptyMessage = `<strong>等待第一条派工</strong><span>总控派出任务后，这里会实时显示成员分流与执行结果。</span>`;
		collaborationSankey.onSelect = (rows) => {
			const latest = [...rows].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || (b.at ?? 0) - (a.at ?? 0))[0];
			if (latest?.sceneKey) void openMemberProcess(latest.sceneKey);
		};
	}
	if (collaborationSankey.node.parentElement !== host) host.append(collaborationSankey.node);
	for (const button of scene.querySelectorAll("[data-flow-mode]")) button.setAttribute("aria-pressed", String(button.dataset.flowMode === collaborationSankey.mode));
	collaborationSankey.height = Math.max(180, Math.min(240, window.innerHeight - 700));
	collaborationSankey.render();
}

export function setTeamOpen(open) {
	state.teamOpen = open;
	$("#wsTeamPanel").hidden = !open;
	$("#wsShell").classList.toggle("team-open", open);
	$("#wsTeamToggle").setAttribute("aria-expanded", String(open));
	$("#wsTeamToggle").classList.toggle("on", open);
	if (open) {
		closeRail();
		$("#wsShell").classList.add("review-collapsed");
		state.reviewCollapsed = true;
		state.reviewFocused = false;
		$("#wsShell").classList.remove("review-focused");
	}
	renderTeam();
	renderFeed();
	renderTopbar();
}
export function renderTeam() {
	const view = buildCollaboration(state);
	if (!state.teamAutoOpened && view.busy && view.nodes.length && state.centerTab !== "collaboration") {
		state.teamAutoOpened = true;
		if (window.innerWidth >= 1180 && state.reviewCollapsed) setTeamOpen(true);
	}
	if (!state.teamOpen) return;
	const box = $("#wsTeamBody");
	const html = renderTeamPanel(state);
	const editing = box.contains(document.activeElement) && document.activeElement.matches("input, textarea, select");
	if (box._lastHtml !== html && !editing) { box.innerHTML = html; box._lastHtml = html; }
}

let nodeDetailCache = null;
export function renderMemberProcess() {
	if (!state.teamOpen || !state.selectedNode) return;
	const node = buildCollaboration(state).nodes.find((item) => item.key === state.selectedNode);
	if (!node) { $("#wsTeamInspector").hidden = true; return; }
	$("#wsInspectorTitle").textContent = `${AGENT_LABEL[node.member] || node.member} · ${node.role}`;
	const stamp = `${node.dispatchKey}:${node.status}`;
	if (node.dispatchKey && (nodeDetailCache?.key !== node.key || nodeDetailCache?.stamp !== stamp)) {
		const previous = nodeDetailCache?.key === node.key && nodeDetailCache?.dispatchKey === node.dispatchKey ? nodeDetailCache.data : null;
		nodeDetailCache = { key: node.key, stamp, dispatchKey: node.dispatchKey, data: previous };
		void getJson(`/api/dispatches/${encodeURIComponent(node.dispatchKey)}`).then((data) => {
			if (state.selectedNode === node.key && nodeDetailCache?.stamp === stamp) { nodeDetailCache.data = data; renderMemberProcess(); }
		}).catch(() => {});
	}
	const detail = nodeDetailCache?.key === node.key ? nodeDetailCache.data : null;
	const output = (node.status === "running" ? node.output || detail?.output?.join("\n") || detail?.result : detail?.result || node.output || detail?.output?.join("\n")) || (node.role === "编码执行" ? state.workbenchStream?.output : "");
	const html = `<div class="ws-process-meta"><span>模型 <b>${esc(node.model || detail?.model || "成员默认模型")}</b></span>${node.session || detail?.sessionId ? `<span>会话 <b class="mono">${esc(node.session || detail.sessionId)}</b></span>` : ""}${node.branch ? `<span>分支 <b class="mono">${esc(node.branch)}</b></span>` : ""}</div><h4>接到的任务</h4><div class="ws-md">${renderMarkdownLite(detail?.task || node.task || "独立审查当前交付")}</div><h4>${node.status === "running" ? "实时执行输出" : "结果与执行证据"}</h4><pre>${esc(output || (node.status === "running" ? "成员正在执行，输出到达后自动更新…" : "暂无独立输出，可查看关联 Diff 或完整对话。"))}</pre><div class="ws-inspector-actions">${node.changeId ? `<button type="button" class="ws-btn" data-open-change="${esc(node.changeId)}">审阅代码 Diff ↗</button>` : ""}${node.jobId && node.status === "running" ? `<button type="button" class="ws-btn" data-stop-job="${esc(node.jobId)}">停止此成员</button>` : ""}</div>`;
	const body = $("#wsInspectorBody");
	$("#wsTeamInspector").hidden = false;
	if (body._lastHtml !== html) {
		const pre = body.querySelector("pre");
		const top = pre?.scrollTop || 0;
		const following = !pre || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
		body._lastHtml = html; body.innerHTML = html;
		const next = body.querySelector("pre");
		if (next) next.scrollTop = following ? next.scrollHeight : top;
	}
}
export async function openMemberProcess(key) {
	state.selectedNode = key;
	nodeDetailCache = null;
	const node = buildCollaboration(state).nodes.find((item) => item.key === key);
	if (!node) return;
	setTeamOpen(true);
	renderMemberProcess();
	$("#wsTeamInspector").scrollIntoView({ block: "nearest" });
}


// SSE 合批：100ms 窗口内只渲染一次；页面隐藏或正在滚动时顺延。

export function renderTasksView() {
	const board = renderTaskBoard(state.appState?.project?.tasks ?? [], state.appState?.project?.goal, state.appState?.agents ?? [], state.appState?.jobs ?? []);
	$("#wsTasksView").innerHTML = `<div class="ws-orch-wrap">${renderOrchestrationHtml(state)}${board}</div>`;
}

export function setFlowMode(mode) { if (collaborationSankey) collaborationSankey.mode = mode; }

// 注册外壳能力，供拆分模块回调。
ui.renderScene = renderScene;
ui.updateChatLayout = updateChatLayout;
ui.renderSide = renderSide;
ui.renderTopbar = renderTopbar;
ui.toggleReviewCollapsed = toggleReviewCollapsed;
ui.setTeamOpen = setTeamOpen;
ui.closeRail = closeRail;
ui.setCenterTab = setCenterTab;
ui.setMode = setMode;
ui.toggleReviewFocused = toggleReviewFocused;
