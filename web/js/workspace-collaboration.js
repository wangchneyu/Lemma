// 将已有会话、任务板、派工与 Git 证据投影为协作现场；不持有执行状态。
import { esc, short, AGENT_LABEL, agentColor } from "./util.js";

const STATUS = { running: "执行中", open: "执行中", doing: "执行中", done: "已完成", pending: "待审阅", todo: "等待依赖", review: "审查中", accepted: "审查通过", passed: "检查通过", applied: "已合入", failed: "执行失败", error: "执行失败", blocked: "需要处理", conflict: "合并冲突", cancelled: "已停止", aborted: "已停止", interrupted: "已中断", dropped: "已丢弃", rework: "返工中", idle: "已就绪", skipped: "未启用" };
const tone = (status) => ["done", "accepted", "passed", "applied"].includes(status) ? "ok" : ["failed", "error", "blocked", "conflict", "interrupted"].includes(status) ? "bad" : ["running", "open", "doing", "review", "rework"].includes(status) ? "info" : "muted";
const label = (id) => AGENT_LABEL[id] || id;
const time = (at) => at ? new Date(at).toLocaleTimeString("zh-CN", { hour12: false }) : "";
const clean = (text) => String(text ?? "").replace(/\x1b\[[0-9;]*m/g, "").trim();
const chip = (status, text) => `<span class="ws-pill" data-tone="${tone(status)}">${esc(text || STATUS[status] || status)}</span>`;
const changeButton = (id, text = "查看改动") => `<button type="button" class="ws-scene-link" data-open-change="${esc(id)}">${esc(text)} <span aria-hidden="true">↗</span></button>`;

let collaborationMemo = { key: "", value: null };
function collaborationKey(state) {
	const app = state.appState;
	return JSON.stringify([
		app ? [
			(app.project?.tasks ?? []).map((task) => `${task.id}:${task.updatedAt}:${task.status}`).join(","),
			(app.integrations ?? []).map((item) => `${item.id}:${item.status}:${(item.checks ?? []).length}`).join(","),
			(app.jobs ?? []).map((job) => `${job.id}:${job.status}`).join(","),
			(app.agents ?? []).map((agent) => `${agent.kind}:${agent.available}`).join(","),
		] : null,
		(state.items ?? []).length, (state.items ?? []).at(-1)?.id ?? null,
		state.live?.busy, state.live?.turns, state.live?.tools?.length, state.live?.partial?.length ?? 0,
		(state.topology?.lanes ?? []).length,
		(state.topology?.bars ?? []).map((bar) => `${bar.key}:${bar.running}:${bar.status}:${bar.changeId ?? ""}`).join(","),
		(state.changes ?? []).map((change) => `${change.id}:${change.status}:${change.updatedAt}`).join(","),
		(state.cards ?? []).map((card) => `${card.kind}:${card.at}`).join(","),
		state.pendingTask?.startedAt ?? null,
		state.workbenchStream?.id ?? null, state.workbenchStream?.output?.length ?? 0,
		state.jobOutputVersion ?? 0, state.selectedNode ?? "", state.connected ? 1 : 0,
	]);
}

export function buildCollaboration(state) {
	const key = collaborationKey(state);
	if (collaborationMemo.key === key) return collaborationMemo.value;
	const app = state.appState ?? {};
	const topology = state.topology ?? {};
	const tasks = (app.project?.tasks ?? []).filter((task) => task.status !== "dropped");
	const changes = state.changes ?? [];
	const cards = state.cards ?? [];
	const items = state.items ?? [];
	const live = state.live ?? {};
	const stream = state.workbenchStream;
	const busy = Boolean(state.busyRun || live.busy || stream?.status === "running" || (app.jobs ?? []).some((job) => job.status === "running") || (topology.bars ?? []).some((bar) => bar.running));
	const lastRequest = items.filter((item) => item.type === "user" || item.type === "workbench").at(-1);
	const pending = state.pendingTask;
	const request = pending && (!lastRequest?.at || pending.startedAt >= lastRequest.at)
		? { text: pending.task, at: pending.startedAt, mode: pending.mode }
		: { text: lastRequest?.task ?? lastRequest?.text, at: lastRequest?.at, mode: lastRequest?.mode };
	const objective = stream?.task || request.text || app.project?.goal || "";
	const hasActivity = Boolean(objective || tasks.length || changes.length || cards.length);
	const available = (app.agents ?? []).filter((agent) => agent.available && agent.workspace !== "none");
	const reviewers = new Set(tasks.map((task) => task.reviewer?.member).filter(Boolean));
	for (const card of cards) if (card.kind === "blind_review") reviewers.add(card.member);
	const nodes = [];
	const seenChanges = new Set();
	const jobs = new Map((app.jobs ?? []).map((job) => [job.id, job]));
	for (const lane of topology.lanes ?? []) {
		if (lane.agent === "integration" || lane.agent === "lead") continue;
		const bars = (topology.bars ?? []).filter((bar) => bar.lane === lane.id);
		const last = bars.at(-1);
		if (!last) continue;
		const job = jobs.get(last.job);
		const role = last.reviewRole ? "独立审查" : "编码执行";
		const change = changes.find((item) => item.id === last.changeId);
		if (last.changeId) seenChanges.add(last.changeId);
		const output = state.jobOutput?.[last.job] ?? job?.output?.join("\n") ?? live.tools?.find((slot) => slot.callId === last.callId)?.output;
		nodes.push({ key: lane.id, dispatchKey: last.key, jobId: last.job, member: lane.agent, role, model: lane.model || last.model, session: lane.session, task: last.task, status: last.running ? "running" : last.status, changeId: last.changeId, branch: change?.branch, output, start: last.start });
	}
	// 快路与竞速没有总控 ask_* 条目时，使用真实 ChangeStore 分支记录。
	for (const change of changes) {
		if (seenChanges.has(change.id) || change.agent === "integration" || change.status === "empty") continue;
		nodes.push({ key: `change:${change.id}`, member: change.agent, role: "编码执行", model: change.model, task: change.task, status: change.status, changeId: change.id, branch: change.branch, start: change.createdAt });
	}
	for (const task of tasks) {
		const latestReview = task.checksByMember?.at(-1);
		if (latestReview && !nodes.some((node) => node.role === "独立审查" && node.member === latestReview.member && node.start >= task.createdAt)) {
			nodes.push({ key: `review:${task.id}`, member: latestReview.member, role: "独立审查", model: task.reviewer?.model, task: task.title, status: latestReview.status, output: latestReview.evidence, start: latestReview.at });
		}
	}
	const reviewCards = cards.filter((card) => card.kind === "blind_review");
	for (const card of reviewCards.slice(0, 3)) {
		if (!nodes.some((node) => node.role === "独立审查" && node.member === card.member && node.start >= card.at - 60_000)) {
			nodes.push({ key: `review-card:${card.at}:${card.member}`, member: card.member, role: "独立审查", status: card.verdict === "accept" ? "accepted" : card.verdict === "block" ? "blocked" : card.verdict, output: card.evidence, changeId: card.changeId, start: card.at });
		}
	}
	nodes.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || (b.start ?? 0) - (a.start ?? 0));
	const integrations = app.integrations ?? [];
	const runningIntegration = integrations.find((item) => ["preparing", "merging", "repairing", "testing"].includes(item.status));
	const latestIntegration = runningIntegration ?? integrations[0];
	const checks = integrations.flatMap((item) => item.checks ?? []);
	const reviews = tasks.flatMap((task) => task.checksByMember ?? []);
	const coveredSources = new Set(integrations.filter((item) => !["applied", "dropped"].includes(item.changeStatus)).flatMap((item) => (item.sources ?? []).map((source) => source.id)));
	const readyChanges = changes.filter((change) => {
		if (change.status !== "pending" || !change.filesCount || coveredSources.has(change.id)) return false;
		const integration = integrations.find((item) => item.id === change.id);
		if (integration && (integration.status !== "passed" || integration.supersededBy)) return false;
		if (tasks.some((task) => task.changes?.includes(change.id) && task.status !== "done")) return false;
		const review = reviewCards.find((card) => card.changeId === change.id);
		return !review || review.verdict === "accept" || review.verdict === "skipped";
	});
	const applied = changes.filter((change) => change.status === "applied");
	const runningNodes = nodes.filter((node) => node.status === "running");
	const reviewRunning = reviews.some((review) => review.status === "running") || runningNodes.some((node) => node.role === "独立审查");
	const executionRunning = runningNodes.some((node) => node.role !== "独立审查");
	const reviewPassed = reviews.some((review) => review.status === "accepted") || reviewCards.some((card) => card.verdict === "accept");
	const failed = tasks.some((task) => task.status === "blocked") || latestIntegration && ["failed", "conflict"].includes(latestIntegration.status);
	const stages = [
		{ title: "理解与分工", sub: tasks.length ? `${tasks.length} 项任务 · 依赖已记录` : cards.some((card) => card.kind === "route") ? "结构风险已评估" : "总控理解目标与仓库", status: tasks.length || nodes.length || cards.length ? "done" : busy ? "running" : "idle" },
		{ title: "隔离执行", sub: executionRunning ? `${runningNodes.filter((node) => node.role !== "独立审查").length} 路成员正在工作` : nodes.length ? "成员在独立上下文中执行" : "独立会话 · 独立分支", status: executionRunning ? "running" : nodes.some((node) => node.role === "编码执行" && ["done", "pending", "applied"].includes(node.status)) ? "done" : "idle" },
		{ title: "审查与验证", sub: runningIntegration ? "多分支合流与联合测试" : reviewRunning ? "独立成员正在复核" : reviewPassed ? "已获得独立审查证据" : "查看审查结论与检查证据", status: reviewRunning || runningIntegration ? "running" : failed ? "error" : reviewPassed || latestIntegration?.status === "passed" ? "done" : "idle" },
		{ title: "人工确认", sub: readyChanges.length ? `${readyChanges.length} 个改动等待你审阅` : applied.length ? `${applied.length} 个改动已确认合入` : "审阅 Diff，决定是否合入", status: readyChanges.length ? "pending" : applied.length ? "done" : "idle" },
	];
	const events = [];
	for (const task of tasks) {
		events.push({ key: `task:${task.id}`, at: task.createdAt, title: `分配 ${task.id} · ${task.title}`, detail: `${label(task.owner || "待分配")} ${task.deps?.length ? `← 依赖 ${task.deps.join("、")}` : "· 可独立推进"}`, status: task.status });
		for (const review of task.checksByMember ?? []) events.push({ key: `check:${task.id}:${review.at}`, at: review.at, title: `${label(review.member)} · ${STATUS[review.status] || review.status}`, detail: review.evidence || "独立成员复核当前交付版本", status: review.status });
	}
	for (const event of topology.boardEvents ?? []) events.push({ key: event.id, at: event.at, title: `${label(event.from)} → ${label(event.to || "团队")} · ${event.kind === "contract" ? "共享契约" : "任务交接"}`, detail: event.text, status: "done" });
	for (const card of cards) {
		if (card.kind === "route") events.push({ key: `route:${card.at}`, at: card.at, title: "总控完成任务路由", detail: (card.reasons ?? []).join("；"), status: "done" });
		if (card.kind === "blind_review") events.push({ key: `blind:${card.at}`, at: card.at, title: `${label(card.member)} · 独立盲审${card.verdict === "accept" ? "通过" : "反馈"}`, detail: card.evidence, status: card.verdict === "accept" ? "accepted" : card.verdict });
		if (card.kind === "race") events.push({ key: `race:${card.at}`, at: card.at, title: `${card.candidates?.length ?? 0} 路并行方案完成对比`, detail: card.winnerChangeId ? `已选出 #${card.winnerChangeId}，可以审阅代码差异` : "查看候选交付与验收结果", status: card.winnerChangeId ? "done" : "pending" });
	}
	for (const integration of integrations) for (const check of integration.checks ?? []) events.push({ key: `integration:${integration.id}:${check.name}:${check.at}`, at: check.at, title: `联合检查 · ${check.name}`, detail: check.passed ? "检查通过，结果与当前集成版本关联" : clean(check.output).slice(-180), status: check.passed ? "passed" : "failed" });
	for (const node of nodes.slice(0, 8)) if (node.role !== "独立审查") events.push({ key: node.key, at: node.start, title: `${label(node.member)} · ${STATUS[node.status] || node.status}`, detail: node.task, status: node.status });
	events.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
	const liveOutput = clean(stream?.output).split("\n").filter(Boolean).slice(-3).join("\n") || runningNodes.map((node) => clean(node.output)).filter(Boolean).at(-1) || "";
	const value = { app, objective, busy, hasActivity, available, nodes, tasks, stages, events: events.slice(0, 8), readyChanges, latestIntegration, checks, reviews, reviewCards, applied, liveOutput, failed, requestAt: stream?.startedAt || request.at, runningCount: runningNodes.length };
	collaborationMemo = { key, value };
	return value;
}

// 同一会话可以续接多次派工：流量按派工条目计数，而不是只取每位成员的最后一条。
export function collaborationDispatchRows(state) {
	const view = buildCollaboration(state);
	const status = (value) => ["done", "pending", "applied", "accepted", "passed"].includes(value) ? "done" : ["error", "failed", "blocked", "conflict", "rework"].includes(value) ? "error" : ["cancelled", "aborted", "interrupted", "dropped"].includes(value) ? "aborted" : value === "running" ? "running" : "open";
	const bars = (state.topology?.bars ?? []).filter((bar) => !["lead", "integration"].includes(bar.agent));
	const rows = bars.map((bar) => ({
		callId: bar.callId || `${bar.reviewRole ? "checker:" : ""}${bar.key}`,
		agent: bar.agent, task: bar.task, status: bar.running ? "running" : status(bar.status),
		at: bar.start, durationMs: bar.end > bar.start ? bar.end - bar.start : undefined,
		cost: bar.cost ?? undefined, sceneKey: bar.lane,
	}));
	for (const node of view.nodes) {
		if (bars.some((bar) => bar.key === node.dispatchKey || Boolean(bar.reviewRole) === (node.role === "独立审查") && bar.changeId && bar.changeId === node.changeId)) continue;
		rows.push({ callId: `${node.role === "独立审查" ? "checker:" : ""}${node.key}`, agent: node.member, task: node.task, status: status(node.status), at: node.start, sceneKey: node.key });
	}
	return rows;
}

// 主对话只展示正在发生的协作，完整拓扑与证据留在辅助视图。
export function renderCollaborationBrief(state) {
	const view = buildCollaboration(state);
	if (!view.nodes.length && !view.tasks.length && !(view.busy && view.objective)) return "";
	const status = view.failed ? "需要处理" : view.runningCount ? `${view.runningCount} 路成员执行中` : view.busy ? "总控正在推进" : view.readyChanges.length ? "等待审阅" : "记录已保存";
	return `<section class="ws-chat-collaboration" aria-label="当前会话协作进度">
		<header><strong><span class="ws-dot"></span>协作进度</strong><span class="ws-chat-progress-status">${esc(status)}</span><button type="button" class="ws-scene-link" data-scene-tab="collaboration">协作详情 ↗</button></header>
		<ol class="ws-chat-stages">${view.stages.map((stage) => `<li data-state="${stage.status}"><i aria-hidden="true">${stage.status === "done" ? "✓" : "·"}</i>${esc(stage.title)}</li>`).join("")}</ol>
		${view.nodes.length ? `<details class="ws-chat-team" data-tool-key="collaboration-brief" ${view.busy ? "open" : ""}><summary>成员执行与审查 <span>${view.nodes.length} 条记录</span></summary><div>${view.nodes.slice(0, 6).map((node) => `<div class="ws-chat-member"><button type="button" data-scene-node="${esc(node.key)}" title="查看任务与执行过程"><span class="ws-chat-member-title"><strong>${esc(label(node.member))}</strong><span>${esc(node.role)}</span>${chip(node.status)}</span><span class="ws-chat-member-task">${esc(short(node.task || "查看执行记录", 100))}</span></button>${node.changeId ? changeButton(node.changeId, "Diff") : ""}</div>`).join("")}</div></details>` : `<p class="ws-chat-wait">正在理解目标与仓库，成员分工会显示在这里。</p>`}
		${view.readyChanges.length ? `<footer><span>${view.readyChanges.length} 个交付等待你确认</span>${changeButton(view.readyChanges[0].id, "审阅改动")}</footer>` : ""}
	</section>`;
}

// 协作详情：首屏四块（目标 / 阶段 / 当前执行 / 交付闸门），图表与动态默认折叠。
export function renderCollaboration(state) {
	const view = buildCollaboration(state);
	const evidence = buildReviewEvidence(state);
	const { app, busy, objective, hasActivity } = view;
	const ready = view.readyChanges[0];
	const integration = view.latestIntegration;
	const nowText = busy ? (view.runningCount ? `${view.runningCount} 路成员正在协作` : "总控正在推进任务") : ready ? "交付已就绪 · 等待你的审阅" : hasActivity ? "当前会话 · 协作记录已保存" : "准备好开始下一项开发";
	const stageBar = `<ol class="ws-stage-bar" aria-label="协作阶段">${view.stages.map((stage, index) => `<li data-state="${stage.status}"><span class="ws-stage-no">${stage.status === "done" ? "✓" : index + 1}</span><div><strong>${esc(stage.title)}</strong><small>${esc(stage.sub)}</small></div></li>`).join("")}</ol>`;
	const runningNodes = view.nodes.filter((node) => node.status === "running");
	const currentNodes = (runningNodes.length ? runningNodes : view.nodes).slice(0, 3);
	const currentRows = currentNodes.length
		? currentNodes.map((node) => `<button type="button" class="ws-current-row" data-scene-node="${esc(node.key)}" title="查看任务与执行过程">
				<span class="ws-current-avatar" style="--c:${agentColor(node.member)}">${esc((AGENT_LABEL[node.member] || node.member).slice(0, 1).toUpperCase())}</span>
				<span class="ws-current-main"><span class="ws-current-title"><strong>${esc(AGENT_LABEL[node.member] || node.member)}</strong><em>${esc(node.role)}</em>${chip(node.status)}</span><span class="ws-current-task">${esc(short(node.task || "查看执行记录", 96))}</span></span>
				<span class="ws-current-meta mono">${esc(time(node.start))}</span>
			</button>`).join("")
		: `<div class="ws-scene-wait">${busy ? "正在理解目标、读取仓库并准备分工。实际执行会自动出现在这里。" : "当前没有成员在执行，可以从下方新建任务或查看历史记录。"}</div>`;
	const repairAgents = (app.agents ?? []).filter((agent) => agent && agent.available && agent.workspace !== "none" && agent.enabled !== false);
	const repairForm = integration && ["failed", "conflict"].includes(integration.status) && repairAgents.length
		? `<details class="ws-integration-repair"><summary>修复此集成</summary><form data-repair-integration="${esc(integration.id)}"><select name="member" required><option value="">选择修复成员…</option>${repairAgents.map((agent) => `<option value="${esc(agent.kind)}">${esc(AGENT_LABEL[agent.kind] || agent.label || agent.kind)}</option>`).join("")}</select><input name="note" placeholder="修复说明（可选）" /><button type="submit">派成员修复</button></form></details>`
		: "";
	const hasDeliveryData = Boolean(view.tasks.length || view.checks.length || view.reviews.length || view.applied.length || integration);
	const deliveryPanel = `<section class="ws-delivery-panel" aria-label="交付与验证">
		<div class="ws-scene-section-head"><h3>交付与验证</h3><button type="button" class="ws-scene-link" data-open-evidence>审查证据${evidence.total ? ` (${evidence.total})` : ""} ↗</button></div>
		${hasDeliveryData ? `<div class="ws-evidence-metrics">
			<div><strong>${view.tasks.filter((task) => task.status === "done").length}<small> / ${view.tasks.length}</small></strong><span>已验收任务</span></div>
			<div><strong>${view.checks.filter((check) => check.passed).length}<small> / ${view.checks.length}</small></strong><span>联合检查通过</span></div>
			<div><strong>${view.reviews.filter((review) => review.status === "accepted").length + view.reviewCards.filter((review) => review.verdict === "accept").length}</strong><span>独立审查通过</span></div>
		</div>` : `<div class="ws-delivery-empty"><strong>还没有分工与交付</strong><p>任务开始后，验收结果、联合检查和人工合并闸门会出现在这里。</p><button type="button" class="ws-mini-btn" data-scene-tab="feed">去对话发起任务</button></div>`}
		${integration ? `<div class="ws-integration-evidence"><span>最新集成 ${esc(integration.id)}</span>${chip(integration.status)}${changeButton(integration.id, "检查证据与 Diff")}</div>${repairForm}` : `<p class="ws-delivery-note">${view.tasks.length ? "多个分支集成后，这里显示联合测试的实际结果。" : "单分支交付可以直接审阅 Diff；多分支交付可联合集成与测试。"}</p>`}
		${hasDeliveryData ? `<div class="ws-human-gate"><span class="ws-gate-icon" aria-hidden="true">⌁</span><strong>${ready ? "下一步，由你确认" : "最终交付，由你掌控"}</strong><p>${ready ? `${view.readyChanges.length} 个改动等待审阅，查看代码后决定合入或打回。` : view.applied.length ? `已确认合入 ${view.applied.length} 个改动，记录已保留。` : "成员在隔离分支完成工作，审阅差异后再合入主目录。"}</p>${ready ? changeButton(ready.id, "审阅交付") : ""}</div>` : ""}
	</section>`;
	const flowFold = `<details class="ws-flow-panel" id="wsFlowDetails">
		<summary><span class="ws-fold-title">派工流向</span><span class="mono ws-fold-meta" id="wsFlowSummary"></span><span class="ws-fold-caret" aria-hidden="true">▾</span></summary>
		<div class="ws-flow-body">
			<div class="ws-flow-toolbar"><div class="ws-flow-modes" role="group" aria-label="流向图分组"><button type="button" data-flow-mode="member" aria-pressed="true">按成员</button><button type="button" data-flow-mode="role" aria-pressed="false">按协作角色</button></div><span class="ws-muted">带宽按派工次数 · 点击节点查看执行会话</span></div>
			<div id="wsSankeyHost" class="ws-sankey-host"></div>
			<footer class="ws-flow-legend"><span><i></i>流光表示执行中</span><button type="button" class="ws-scene-link" data-scene-tab="tasks">任务与依赖 ↗</button></footer>
		</div>
	</details>`;
	const activityFold = `<details class="ws-activity-fold">
		<summary><span class="ws-fold-title">协作动态</span><span class="mono ws-fold-meta">${view.events.length} 条</span><span class="ws-fold-caret" aria-hidden="true">▾</span></summary>
		<div class="ws-activity-body">
			${view.events.length ? `<ol class="ws-activity-list">${view.events.map((event) => `<li data-tone="${tone(event.status)}"><span class="ws-activity-dot"></span><div><strong>${esc(short(event.title, 90))}</strong><p>${esc(short(event.detail || "执行记录已保存", 170))}</p></div><time class="mono">${esc(time(event.at))}</time></li>`).join("")}</ol>` : `<div class="ws-scene-wait">${busy ? "正在理解目标、读取仓库并准备分工。实际执行事件会自动显示在这里。" : "本轮暂无成员派工记录，可切换完整对话查看总控回答。"}</div>`}
			${view.liveOutput ? `<div class="ws-scene-output"><span class="ws-section-kicker">成员最新输出</span><pre>${esc(short(view.liveOutput, 600))}</pre></div>` : ""}
		</div>
	</details>`;
	const starts = `<div class="ws-scene-starts"><button type="button" data-preset="orchestrate"><span>01 / 协同开发</span><strong>拆分任务，并行实现</strong><p>适合跨模块功能，展示分工与联合验收。</p><b>填写开发目标 ↗</b></button><button type="button" data-preset="race"><span>02 / 多方案探索</span><strong>同一个问题，多种解法</strong><p>并行探索不同实现，对比检查结果与代码改动。</p><b>选择竞速任务 ↗</b></button><button type="button" data-preset="blind"><span>03 / 独立质量审查</span><strong>执行者交付，审查者验证</strong><p>查看审查依据、返工反馈与最终代码差异。</p><b>填写修复目标 ↗</b></button></div>`;
	return `<div class="ws-scene-content">
		<header class="ws-scene-heading"><div><h2>协作详情</h2><p>当前会话的分工、执行与交付证据</p></div><div class="ws-scene-live" data-busy="${busy}"><i></i>${esc(state.connected ? busy ? "实时协作中" : "内核已连接" : "正在连接内核")}</div></header>
		<section class="ws-mission"><div class="ws-mission-top"><span class="ws-section-kicker">${objective ? "本轮目标" : "从一个真实开发任务开始"}</span><span class="mono">${esc((state.conversations ?? []).find((item) => item.id === state.conversation)?.title || `CID ${String(app.conversation?.id ?? state.conversation ?? "新会话").slice(0, 8)}`)}</span></div><h3 title="${esc(objective)}">${esc(short(objective || "描述需求，接下来的分工交给 Lemma。", 180))}</h3><div class="ws-mission-bottom"><span class="ws-mission-status"><i class="ws-dot"></i>${esc(nowText)}</span>${view.requestAt ? `<span class="mono">发起于 ${esc(time(view.requestAt))}</span>` : `<span>真实仓库 · 真实成员 · 实时进度</span>`}</div></section>
		${!hasActivity ? starts : `${stageBar}
		<div class="ws-scene-grid">
			<section class="ws-current" aria-label="当前执行"><div class="ws-scene-section-head"><h3>${runningNodes.length ? "当前执行" : "最近执行"} <span class="mono">${currentNodes.length}</span></h3><button type="button" class="ws-scene-link" data-scene-tab="tasks">任务与依赖 ↗</button></div>${currentRows}</section>
			${deliveryPanel}
		</div>
		${flowFold}
		${activityFold}
		<nav class="ws-scene-actions" aria-label="快捷入口">
			<button type="button" data-scene-tab="feed">继续对话</button>
			<button type="button" data-scene-tab="tasks">任务板 <span class="mono">${view.tasks.length}</span></button>
			<button type="button" data-open-evidence>审查证据</button>
		</nav>`}
		<footer class="ws-scene-footer"><span>Lemma · 多智能体编码协作</span><span>执行与会话由 Pi Durable 持久化</span></footer>
	</div>`;
}

// 审查证据：把任务验收、独立复核、对抗测试、联合检查与盲审卡片投影为可审计条目；只展示真实记录。
const reviewStatusLabel = { running: "复核中", accepted: "复核通过", rework: "要求返工", blocked: "复核受阻", failed: "复核失败" };
const checkTone = (passed) => (passed ? "ok" : "bad");
const badReviewStatus = ["rework", "failed", "blocked"];
const taskTone = (task) => {
	const reviewStatuses = (task.checksByMember ?? []).map((review) => review.status);
	const challengeBad = task.challenge && badReviewStatus.includes(task.challenge.status);
	const finalBad = task.review && task.review.verdict !== "accepted";
	if (task.status === "blocked" || (task.verification && !task.verification.passed) || reviewStatuses.some((status) => badReviewStatus.includes(status)) || challengeBad || finalBad) return "bad";
	if ((task.verification && task.verification.passed) || reviewStatuses.includes("accepted") || task.review?.verdict === "accepted" || task.status === "done") return "ok";
	return "info";
};

export function buildReviewEvidence(state) {
	const app = state.appState ?? {};
	const tasks = (app.project?.tasks ?? [])
		.filter((task) => task.status !== "dropped")
		.map((task) => ({
			id: task.id,
			title: task.title,
			status: task.status,
			tone: taskTone(task),
			acceptance: clean(task.acceptance ?? ""),
			changeIds: task.changes ?? [],
			verification: task.verification
				? {
						passed: Boolean(task.verification.passed),
						at: task.verification.at,
						checks: (task.verification.checks ?? []).map((check) => ({ name: check.name, passed: Boolean(check.passed), evidence: clean(check.evidence ?? "") })),
					}
				: null,
			reviews: (task.checksByMember ?? []).map((review) => ({ member: review.member, status: review.status, evidence: clean(review.evidence ?? ""), at: review.at, changeId: review.sourceChangeId ?? null })),
			challenge: task.challenge
				? { member: task.challenge.member, status: task.challenge.status, evidence: clean(task.challenge.evidence ?? ""), at: task.challenge.at }
				: null,
			review: task.review ? { verdict: task.review.verdict, evidence: clean(task.review.evidence ?? ""), at: task.review.at } : null,
			blind: task.reviewer?.blind === true,
		}))
		.filter((task) => task.verification || task.reviews.length || task.challenge || task.review);
	const integrations = (app.integrations ?? [])
		.filter((item) => item && (item.status || (item.checks ?? []).length))
		.map((item) => ({
			id: item.id,
			status: item.status,
			tone: tone(item.status ?? "cancelled"),
			changeStatus: item.changeStatus,
			supersededBy: item.supersededBy ?? null,
			sources: (item.sources ?? []).map((source) => source.id),
			conflicts: item.conflicts ?? [],
			checks: (item.checks ?? []).map((check) => ({ name: check.name, passed: Boolean(check.passed), exitCode: check.exitCode ?? null, output: clean(check.output ?? ""), at: check.at })),
		}));
	const blindReviews = (state.cards ?? [])
		.filter((card) => card.kind === "blind_review")
		.map((card) => ({ member: card.member, verdict: card.verdict, tone: card.verdict === "accept" ? "ok" : card.verdict === "block" ? "bad" : card.verdict === "skipped" ? "muted" : "info", reworks: Number(card.reworks ?? 0), evidence: clean(card.evidence ?? ""), changeId: card.changeId ?? null, at: card.at }));
	const passedChecks = integrations.flatMap((item) => item.checks).filter((check) => check.passed).length;
	const totalChecks = integrations.flatMap((item) => item.checks).length;
	return { tasks, integrations, blindReviews, totalChecks, passedChecks, total: tasks.length + integrations.length + blindReviews.length };
}

// 按状态筛选证据：全部 / 未通过 / 通过 / 进行中。
export const EVIDENCE_FILTERS = [
	{ id: "all", label: "全部", tones: null },
	{ id: "failed", label: "未通过", tones: ["bad"] },
	{ id: "passed", label: "通过", tones: ["ok"] },
	{ id: "active", label: "进行中", tones: ["info"] },
];

export function filterReviewEvidence(evidence, filter = "all") {
	const spec = EVIDENCE_FILTERS.find((item) => item.id === filter) ?? EVIDENCE_FILTERS[0];
	if (!spec.tones) return evidence;
	const keep = (item) => spec.tones.includes(item.tone);
	const tasks = evidence.tasks.filter(keep);
	const integrations = evidence.integrations.filter(keep);
	const blindReviews = evidence.blindReviews.filter(keep);
	return { ...evidence, tasks, integrations, blindReviews, total: tasks.length + integrations.length + blindReviews.length };
}

export function filterReviewEvidenceByText(evidence, query) {
	const needle = String(query ?? "").trim().toLowerCase();
	if (!needle) return evidence;
	const hit = (values) => values.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
	const tasks = evidence.tasks.filter((task) => hit([task.id, task.title, task.acceptance, ...task.changeIds, ...task.reviews.map((review) => review.evidence), task.challenge?.evidence, task.review?.evidence]));
	const integrations = evidence.integrations.filter((item) => hit([item.id, ...item.conflicts, ...item.checks.map((check) => `${check.name} ${check.output}`)]));
	const blindReviews = evidence.blindReviews.filter((item) => hit([item.member, item.evidence, item.changeId]));
	return { ...evidence, tasks, integrations, blindReviews, total: tasks.length + integrations.length + blindReviews.length };
}

export function renderReviewEvidence(state, options = {}) {
	const raw = buildReviewEvidence(state);
	const filterId = EVIDENCE_FILTERS.some((item) => item.id === options.filter) ? options.filter : "all";
	const evidence = filterReviewEvidenceByText(filterReviewEvidence(raw, filterId), options.query);
	const taskFilter = options.taskId ? String(options.taskId) : null;
	const tasks = taskFilter ? evidence.tasks.filter((task) => task.id === taskFilter) : evidence.tasks;
	const integrations = taskFilter ? [] : evidence.integrations;
	const blindReviews = taskFilter ? [] : evidence.blindReviews;
	const countTone = (tone) => raw.tasks.filter((task) => task.tone === tone).length + raw.integrations.filter((item) => item.tone === tone).length + raw.blindReviews.filter((item) => item.tone === tone).length;
	const toolbar = `<div class="ws-evidence-filters" role="group" aria-label="按状态筛选证据">${EVIDENCE_FILTERS.map((item) => {
		const count = item.id === "all" ? raw.total : countTone(item.tones[0]);
		return `<button type="button" class="ws-evidence-filter" data-evidence-filter="${item.id}" aria-pressed="${item.id === filterId}">${item.label} <span class="mono">${count}</span></button>`;
	}).join("")}</div>`;
	if (taskFilter && !evidence.tasks.some((task) => task.id === taskFilter)) {
		if (raw.tasks.some((task) => task.id === taskFilter)) {
			const label = EVIDENCE_FILTERS.find((item) => item.id === filterId)?.label ?? "全部";
			return `${toolbar}<div class="ws-scene-wait">任务 ${esc(taskFilter)} 在当前筛选（${esc(label)}）下没有审查证据。</div>`;
		}
		return `${toolbar}<div class="ws-scene-wait">任务 ${esc(taskFilter)} 还没有机器验收、独立复核或对抗测试记录；这些证据只在真实执行后才会出现。</div>`;
	}
	if (!tasks.length && !integrations.length && !blindReviews.length) {
		if (raw.total && filterId !== "all") {
			const label = EVIDENCE_FILTERS.find((item) => item.id === filterId)?.label ?? "全部";
			return `${toolbar}<div class="ws-scene-wait">当前筛选（${esc(label)}）下没有匹配的审查证据；切换到「全部」或导出全部查看。</div>`;
		}
		return `${toolbar}<div class="ws-scene-wait">本轮还没有可审计的审查证据：机器验收、独立复核、对抗测试与联合检查在真实执行后才会出现在这里。</div>`;
	}
	const taskBlocks = tasks.map((task) => `
		<section class="ws-evidence-item">
			<header class="ws-evidence-head"><strong>${esc(task.id)} · ${esc(short(task.title, 90))}</strong><span class="ws-evidence-badges">${task.blind ? `<span class="ws-pill" data-tone="info">盲审</span>` : ""}${task.verification ? `<span class="ws-pill" data-tone="${checkTone(task.verification.passed)}">机器验收 ${task.verification.passed ? "通过" : "未通过"}</span>` : ""}${task.review ? `<span class="ws-pill" data-tone="${checkTone(task.review.verdict === "accepted")}">结论 ${esc(task.review.verdict)}</span>` : ""}</span></header>
			${task.acceptance ? `<p class="ws-evidence-acceptance">验收标准：${esc(short(task.acceptance, 220))}</p>` : ""}
			${task.verification?.checks?.length ? `<ul class="ws-evidence-checks">${task.verification.checks.map((check) => `<li data-tone="${checkTone(check.passed)}"><span>${check.passed ? "✓" : "✗"}</span><strong>${esc(check.name)}</strong>${check.evidence ? `<em>${esc(short(check.evidence, 200))}</em>` : ""}</li>`).join("")}</ul>` : ""}
			${task.reviews.length ? `<ul class="ws-evidence-reviews">${task.reviews.map((review) => `<li data-tone="${tone(review.status)}"><span class="ws-evidence-who">${esc(label(review.member))}<i>${esc(reviewStatusLabel[review.status] ?? review.status)}${review.at ? ` · ${esc(time(review.at))}` : ""}</i></span><p>${esc(short(review.evidence || "未附复核依据", 260))}</p>${review.changeId ? changeButton(review.changeId, "查看改动") : ""}</li>`).join("")}</ul>` : ""}
			${task.challenge ? `<div class="ws-evidence-extra" data-tone="${tone(task.challenge.status)}"><strong>对抗测试 · ${esc(label(task.challenge.member))}</strong><p>${esc(short(task.challenge.evidence || "未附反例依据", 260))}</p></div>` : ""}
			${task.review ? `<div class="ws-evidence-extra" data-tone="${tone(task.review.verdict === "accepted" ? "accepted" : task.review.verdict)}"><strong>最终结论</strong><p>${esc(short(task.review.evidence || "未附结论依据", 260))}</p></div>` : ""}
		</section>`).join("");
	const integrationBlocks = integrations.map((item) => `
		<section class="ws-evidence-item">
			<header class="ws-evidence-head"><strong>联合集成 ${esc(item.id)}</strong><span class="ws-evidence-badges">${item.status ? chip(item.status) : ""}${item.supersededBy ? `<span class="ws-pill" data-tone="muted">已被 #${esc(item.supersededBy)} 替代</span>` : ""}</span></header>
			<p class="ws-evidence-acceptance">来源分支：${item.sources.length ? item.sources.map((id) => `#${esc(id)}`).join(" + ") : "未记录"}${item.conflicts.length ? ` · 冲突 ${esc(item.conflicts.slice(0, 4).join("、"))}` : ""}</p>
			${item.checks.length ? `<ul class="ws-evidence-checks">${item.checks.map((check) => `<li data-tone="${checkTone(check.passed)}"><span>${check.passed ? "✓" : "✗"}</span><strong>${esc(check.name)}</strong><em>${check.exitCode !== null ? `exit ${check.exitCode}` : ""}${check.output ? `${check.exitCode !== null ? " · " : ""}${esc(short(check.output.slice(-400), 240))}` : ""}</em></li>`).join("")}</ul>` : `<p class="ws-evidence-acceptance">检查尚未运行。</p>`}
			<div class="ws-evidence-links">${changeButton(item.id, "检查证据与 Diff")}</div>
		</section>`).join("");
	const blindBlocks = blindReviews.map((item) => `
		<section class="ws-evidence-item">
			<header class="ws-evidence-head"><strong>黑盒盲审 · ${esc(label(item.member))}</strong><span class="ws-evidence-badges"><span class="ws-pill" data-tone="${item.verdict === "accept" ? "ok" : item.verdict === "block" ? "bad" : "warn"}">${esc({ accept: "通过", rework: "打回", block: "阻断", skipped: "跳过" }[item.verdict] ?? item.verdict)}</span><span class="ws-pill">返工 ${item.reworks}</span>${item.changeId ? changeButton(item.changeId, "查看改动") : ""}</span></header>
			<p class="ws-evidence-acceptance">${esc(short(item.evidence || "未附盲审依据", 260))}</p>
		</section>`).join("");
	const summary = !taskFilter && evidence.totalChecks
		? `联合检查通过 ${evidence.passedChecks}/${evidence.totalChecks}`
		: !taskFilter && (tasks.length || integrations.length || blindReviews.length)
			? "尚无联合检查记录"
			: "";
	return `<div class="ws-evidence-summary"><span>${taskFilter ? `任务 ${esc(taskFilter)}` : ""}${taskFilter ? " · " : ""}${tasks.length} 项任务证据 · ${integrations.length} 次联合集成 · ${blindReviews.length} 次盲审</span>${summary ? `<span class="ws-pill" data-tone="${evidence.totalChecks && evidence.passedChecks === evidence.totalChecks ? "ok" : "muted"}">${esc(summary)}</span>` : ""}</div>${toolbar}${taskBlocks}${integrationBlocks}${blindBlocks}`;
}

// 审查证据 Markdown 审计报告：可直接归档或贴进 PR 描述。
const mdText = (text) => clean(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderReviewEvidenceMarkdown(state, options = {}) {
	const raw = buildReviewEvidence(state);
	const filterId = EVIDENCE_FILTERS.some((item) => item.id === options.filter) ? options.filter : "all";
	const evidence = filterReviewEvidence(raw, filterId);
	const filterLabel = EVIDENCE_FILTERS.find((item) => item.id === filterId)?.label ?? "全部";
	const taskFilter = options.taskId ? String(options.taskId) : null;
	const tasks = taskFilter ? evidence.tasks.filter((task) => task.id === taskFilter) : evidence.tasks;
	const integrations = taskFilter ? [] : evidence.integrations;
	const blindReviews = taskFilter ? [] : evidence.blindReviews;
	const generatedAt = new Date(Number(options.now ?? Date.now())).toISOString();
	const lines = [
		"# Lemma 审查证据",
		"",
		`- 生成时间：${generatedAt}`,
		`- 范围：${taskFilter ? `任务 ${taskFilter}` : "本会话"}`,
		`- 筛选：${filterId === "all" ? "全部" : filterLabel}`,
		`- 记录：任务 ${tasks.length} · 联合集成 ${integrations.length} · 盲审 ${blindReviews.length}${!taskFilter && evidence.totalChecks ? ` · 联合检查通过 ${evidence.passedChecks}/${evidence.totalChecks}` : ""}`,
		"",
	];
	if (!tasks.length && !integrations.length && !blindReviews.length) {
		lines.push("本轮还没有可审计的审查证据：机器验收、独立复核、对抗测试与联合检查在真实执行后才会产生。", "");
		return lines.join("\n");
	}
	if (options.includeIndex) {
		lines.push("## 目录", "");
		for (const task of tasks) lines.push(`- 任务 ${task.id} · ${mdText(task.title)}（${task.status}）`);
		for (const item of integrations) lines.push(`- 联合集成 ${item.id}（${item.status ?? "未知"}）`);
		for (const review of blindReviews) lines.push(`- 黑盒盲审 · ${mdText(review.member)}（${review.verdict}）`);
		lines.push("");
	}
	for (const task of tasks) {
		lines.push(`## 任务 ${task.id} · ${mdText(task.title)}`, "", `- 状态：${task.status}`);
		if (task.acceptance) lines.push(`- 验收标准：${mdText(task.acceptance)}`);
		if (task.blind) lines.push("- 复核模式：盲审");
		if (task.changeIds.length) lines.push(`- 改动：${task.changeIds.map((id) => `#${id}`).join("、")}`);
		lines.push("");
		if (task.verification) {
			lines.push(`### 机器验收：${task.verification.passed ? "通过" : "未通过"}`, "");
			for (const check of task.verification.checks) lines.push(`- [${check.passed ? "x" : " "}] ${mdText(check.name)}${check.evidence ? ` —— ${mdText(check.evidence)}` : ""}`);
			lines.push("");
		}
		if (task.reviews.length) {
			lines.push("### 独立复核", "");
			for (const review of task.reviews) {
				lines.push(`- ${mdText(review.member)} · ${reviewStatusLabel[review.status] ?? review.status}${review.at ? ` · ${time(review.at)}` : ""}${review.changeId ? ` · 改动 #${review.changeId}` : ""}`);
				lines.push(`  - ${mdText(review.evidence || "未附复核依据")}`);
			}
			lines.push("");
		}
		if (task.challenge) lines.push("### 对抗测试", "", `- ${mdText(task.challenge.member)} · ${task.challenge.status}`, `  - ${mdText(task.challenge.evidence || "未附反例依据")}`, "");
		if (task.review) lines.push("### 最终结论", "", `- ${task.review.verdict}`, `  - ${mdText(task.review.evidence || "未附结论依据")}`, "");
	}
	for (const item of integrations) {
		lines.push(`## 联合集成 ${item.id} · ${item.status ?? "未知"}`, "");
		if (item.sources.length) lines.push(`- 来源：${item.sources.map((id) => `#${id}`).join(" + ")}`);
		if (item.supersededBy) lines.push(`- 已被 #${item.supersededBy} 替代`);
		if (item.conflicts.length) lines.push(`- 冲突：${item.conflicts.map(mdText).join("、")}`);
		lines.push("");
		if (item.checks.length) {
			lines.push("### 联合检查", "");
			for (const check of item.checks) {
				lines.push(`- [${check.passed ? "x" : " "}] ${mdText(check.name)}${check.exitCode !== null ? `（exit ${check.exitCode}）` : ""}`);
				if (check.output) lines.push("", "  ```", ...check.output.split("\n").map((line) => `  ${mdText(line)}`), "  ```", "");
			}
			lines.push("");
		}
	}
	for (const review of blindReviews) {
		lines.push(`## 黑盒盲审 · ${mdText(review.member)}`, "", `- 结论：${review.verdict} · 返工 ${review.reworks}${review.changeId ? ` · 改动 #${review.changeId}` : ""}`, `- 依据：${mdText(review.evidence || "未附盲审依据")}`, "");
	}
	if (options.includeJson) {
		const payload = { schema: "lemma.review-evidence.v1", generatedAt, filter: filterId, scope: taskFilter ? { taskId: taskFilter } : { session: true }, tasks, integrations, blindReviews, checks: { passed: evidence.passedChecks, total: evidence.totalChecks } };
		lines.push("## 机器可读附录", "", "```json", JSON.stringify(payload, (_key, value) => (value === undefined ? null : value), 2), "```", "");
	}
	return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export function summarizeReviewEvidence(state, options = {}) {
	const raw = filterReviewEvidenceByText(filterReviewEvidence(buildReviewEvidence(state), options.filter ?? "all"), options.query);
	const tasks = options.taskId ? raw.tasks.filter((task) => task.id === options.taskId) : raw.tasks;
	const integrations = options.taskId ? [] : raw.integrations;
	const blindReviews = options.taskId ? [] : raw.blindReviews;
	const lines = [];
	lines.push(`Lemma 审查证据摘要 · ${new Date(Number(options.now ?? Date.now())).toLocaleString("zh-CN", { hour12: false })}`);
	lines.push(`范围：${options.taskId ? `任务 ${options.taskId}` : "本会话"} · 任务 ${tasks.length} · 集成 ${integrations.length} · 盲审 ${blindReviews.length}`);
	if (!tasks.length && !integrations.length && !blindReviews.length) lines.push("当前筛选下没有可审计的审查证据。");
	for (const task of tasks) {
		const failed = task.verification && !task.verification.passed;
		lines.push(`- ${task.id} ${task.title}：${failed ? "机器验收未通过" : task.review?.verdict === "accepted" ? "复核通过" : "待确认"}`);
		for (const review of task.reviews.slice(-2)) lines.push(`  · ${review.member} ${review.status}：${review.evidence.slice(0, 120)}`);
	}
	for (const item of integrations) lines.push(`- 联合集成 ${item.id}：${item.status ?? "未知"}（检查 ${item.checks.filter((check) => check.passed).length}/${item.checks.length}）`);
	for (const review of blindReviews) lines.push(`- 盲审 ${review.member}：${review.verdict}（返工 ${review.reworks}）${review.evidence ? ` · ${review.evidence.slice(0, 100)}` : ""}`);
	return lines.join("\n");
}
