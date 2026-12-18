// 编排操作面板：本轮运行概览 + 决策闸门（审阅/集成/受阻任务/Git 人工确认/未知外部操作）。
import { $, AGENT_LABEL, esc, money, short } from "./util.js";
import { state } from "./workspace-state.js";

export const ORCH_GIT_ACTION_LABEL = { commit: "提交", push: "推送", pull: "拉取", force_push: "强制推送" };
export const ORCH_STALL_LABEL = { loop: "返工循环", stale_lock: "占用锁过期", idle_wait: "长时间等待" };

/** 汇总当前会话的本轮运行状态（纯函数）。 */
export function buildRunOverview(source) {
	const appState = source?.appState ?? {};
	const live = source?.live ?? {};
	const jobs = Array.isArray(appState.jobs) ? appState.jobs : [];
	const runningJobs = jobs.filter((job) => job?.status === "running");
	const queuedJobs = jobs.filter((job) => job?.status === "queued" || job?.status === "pending");
	const tasks = Array.isArray(appState.project?.tasks) ? appState.project.tasks.filter((task) => task && task.status !== "dropped") : [];
	const readyTasks = Array.isArray(appState.readyTasks) ? appState.readyTasks.filter((item) => item?.ready) : [];
	const stalls = Array.isArray(appState.workflowStalls) ? appState.workflowStalls : [];
	const paused = Boolean(appState.workflow?.paused);
	const busy = Boolean(live.busy || source?.busyRun || source?.workbenchStream);
	const inbox = Array.isArray(live.inbox) ? live.inbox : [];
	const activeAgents = [...new Set(runningJobs.map((job) => job.agent).filter(Boolean))];
	const objective = appState.project?.goal || source?.workbenchStream?.task || source?.pendingTask?.task || "";
	const budget = appState.budget ?? {};
	return {
		busy,
		paused,
		statusLabel: busy ? "执行中" : paused ? "自动协作已暂停" : "待命",
		statusTone: busy ? "info" : paused ? "warn" : "ok",
		turns: Number(live.turns ?? 0),
		inboxCount: inbox.length,
		runningJobCount: runningJobs.length,
		queuedJobCount: queuedJobs.length,
		activeAgents: activeAgents.map((id) => AGENT_LABEL[id] ?? id),
		taskCount: tasks.length,
		readyCount: readyTasks.length,
		stallCount: stalls.length,
		blockedCount: tasks.filter((task) => task.status === "blocked").length,
		objective: objective ? short(objective, 160) : "",
		profile: appState.profile || "economy",
		spent: Number(budget.spent ?? 0),
		limit: budget.perRunUsd ?? null,
	};
}

/** 汇总需要人工拍板的决策闸门（纯函数）。 */
export function buildDecisionGates(source) {
	const appState = source?.appState ?? {};
	const changes = Array.isArray(source?.changes) ? source.changes : [];
	const tasks = Array.isArray(appState.project?.tasks) ? appState.project.tasks.filter((task) => task && task.status !== "dropped") : [];
	const gates = [];

	for (const ch of changes) {
		if ((ch?.status === "pending" || ch?.status === "conflict") && Number(ch.filesCount ?? 0) > 0) {
			gates.push({
				id: `change:${ch.id}`,
				kind: "change",
				tone: ch.status === "conflict" ? "warn" : "info",
				title: `${ch.status === "conflict" ? "解决冲突并审阅" : "审阅待合入改动"} #${ch.id}`,
				detail: `${short(ch.task || "（无任务说明）", 110)} · ${AGENT_LABEL[ch.agent] ?? ch.agent}${ch.model ? ` · ${ch.model}` : ""} · ${ch.filesCount} 文件 +${ch.add}/-${ch.del}`,
				meta: ch.branch ? `分支 ${ch.branch}` : "",
				actions: [{ type: "open-change", label: "审阅 Diff", primary: true, payload: { changeId: ch.id } }],
			});
		}
	}

	for (const integration of Array.isArray(appState.integrations) ? appState.integrations : []) {
		const status = integration?.status;
		if (status !== "failed" && status !== "conflict") continue;
		const failedChecks = Array.isArray(integration.checks) ? integration.checks.filter((check) => check && check.passed === false).map((check) => `${check.name} 失败`).join("、") : "";
		gates.push({
			id: `integration:${integration.id}`,
			kind: "integration",
			tone: status === "conflict" ? "warn" : "bad",
			title: `联合集成 #${integration.id} ${status === "conflict" ? "存在冲突" : "检查未通过"}`,
			detail: short(integration.message || failedChecks || (Array.isArray(integration.conflicts) && integration.conflicts.length ? `冲突：${integration.conflicts.join("、")}` : "") || integration.next || "需要成员在集成副本中修复后重跑全量检查", 140),
			actions: [
				{ type: "open-collaboration", label: "查看并派修", primary: true },
				...(integration.id ? [{ type: "open-change", label: "审阅 Diff", payload: { changeId: integration.id } }] : []),
			],
		});
	}

	for (const task of tasks) {
		if (task.status === "blocked") {
			const lastCheck = Array.isArray(task.checksByMember) ? task.checksByMember.at(-1) : null;
			gates.push({
				id: `task:${task.id}`,
				kind: "task",
				tone: "bad",
				title: `任务 #${task.id} 受阻：${short(task.title || "", 60)}`,
				detail: short(lastCheck?.evidence || "查看任务详情可恢复原会话、补充资料或换人重派。", 140),
				actions: [{ type: "open-task", label: "处理任务", primary: true, payload: { taskId: task.id } }],
			});
		}
	}

	for (const stall of Array.isArray(appState.workflowStalls) ? appState.workflowStalls : []) {
		if (!stall) continue;
		gates.push({
			id: `stall:${stall.kind}:${stall.taskId}`,
			kind: "stall",
			tone: "warn",
			title: `任务 #${stall.taskId} ${ORCH_STALL_LABEL[stall.kind] ?? "进展停滞"}：${short(stall.title || "", 50)}`,
			detail: short(stall.detail || "", 140),
			actions: [{ type: "open-task", label: "查看任务", primary: true, payload: { taskId: stall.taskId } }],
		});
	}

	for (const gate of Array.isArray(appState.gitWorkbench?.pendingGates) ? appState.gitWorkbench.pendingGates : []) {
		if (!gate) continue;
		gates.push({
			id: `git:${gate.id}`,
			kind: "git",
			tone: gate.action === "force_push" ? "bad" : "warn",
			title: `Git 人工确认：${ORCH_GIT_ACTION_LABEL[gate.action] ?? gate.action} ${gate.branch || ""}`.trim(),
			detail: `${short(gate.reason || "", 80)}${gate.remote ? ` · 远端 ${gate.remote}` : ""}${gate.repo ? ` · ${gate.repo}` : ""}`.trim(),
			meta: Array.isArray(gate.details) && gate.details.length ? short(gate.details.join("；"), 140) : (gate.message ? short(gate.message, 80) : ""),
			actions: [
				{ type: "git-approve", label: "批准并执行", primary: true, payload: { gateId: gate.id } },
				{ type: "git-reject", label: "拒绝", danger: true, payload: { gateId: gate.id } },
			],
		});
	}

	if (appState.workflow?.paused) {
		gates.push({
			id: "workflow:paused",
			kind: "workflow",
			tone: "info",
			title: "自动协作已暂停",
			detail: "自动推进（自动派工、恢复、集成）已暂停；已有作业继续运行。",
			actions: [{ type: "workflow-resume", label: "恢复自动协作", primary: true }],
		});
	}

	for (const op of Array.isArray(appState.operations) ? appState.operations : []) {
		if (!op || op.status !== "unknown" || op.resolution) continue;
		gates.push({
			id: `operation:${op.id}`,
			kind: "operation",
			tone: "warn",
			title: `${op.method || "POST"} 外部操作待人工核对：${op.tool || op.id}`,
			detail: `${op.member ? `成员 ${AGENT_LABEL[op.member] ?? op.member}` : ""}${op.failure?.message ? ` · ${short(op.failure.message, 100)}` : " · 结果未知，需查询远端状态后到运维后台核对"}`,
			actions: [{ type: "open-ops", label: "去运维后台", primary: true }],
		});
	}
	return gates;
}

function gateActionHtml(action) {
	const cls = `ws-btn${action.primary ? " ws-btn-primary" : ""}${action.danger ? " ws-btn-danger" : ""}`;
	if (action.type === "open-change") return `<button type="button" class="${cls}" data-open-change="${esc(action.payload?.changeId ?? "")}">${esc(action.label)}</button>`;
	if (action.type === "open-task") return `<button type="button" class="${cls}" data-open-task="${esc(action.payload?.taskId ?? "")}">${esc(action.label)}</button>`;
	const attrs = [
		`data-gate-action="${esc(action.type)}"`,
		action.payload?.gateId ? `data-gate-id="${esc(action.payload.gateId)}"` : "",
	].filter(Boolean).join(" ");
	return `<button type="button" class="${cls}" ${attrs}>${esc(action.label)}</button>`;
}

function gateHtml(gate) {
	return `<article class="ws-orch-gate" data-gate-kind="${esc(gate.kind)}" data-tone="${esc(gate.tone)}">
		<span class="ws-orch-gate-dot" aria-hidden="true"></span>
		<div class="ws-orch-gate-main">
			<strong class="ws-orch-gate-title">${esc(gate.title)}</strong>
			<p class="ws-orch-gate-detail">${esc(gate.detail)}</p>
			${gate.meta ? `<p class="ws-orch-gate-meta mono">${esc(gate.meta)}</p>` : ""}
		</div>
		<div class="ws-orch-gate-actions">${gate.actions.map(gateActionHtml).join("")}</div>
	</article>`;
}

/** 渲染“本轮运行 + 决策闸门”HTML（纯函数）。 */
export function renderOrchestrationHtml(source) {
	const run = buildRunOverview(source);
	const gates = buildDecisionGates(source);
	return `<div class="ws-orch-wrap">
		<section class="ws-orch-run" aria-label="本轮运行">
			<header class="ws-orch-head">
				<div>
					<div class="ws-section-kicker">RUN · ORCHESTRATION</div>
					<h2>本轮运行与决策闸门</h2>
					<p>${run.objective ? `当前目标：${esc(run.objective)}` : "尚未设置本轮目标；在对话中下发任务后，这里汇总运行状态与所有需要你拍板的事项。"}</p>
				</div>
				<div class="ws-orch-head-actions">
					<span class="ws-res-chip" data-tone="${esc(run.statusTone)}">${esc(run.statusLabel)}</span>
					${run.paused
						? `<button type="button" class="ws-btn" data-gate-action="workflow-resume">恢复自动协作</button>`
						: `<button type="button" class="ws-btn" data-gate-action="workflow-pause" title="暂停自动派工/恢复/集成，已有作业继续运行">暂停自动协作</button>`}
				</div>
			</header>
			<div class="ws-orch-cards">
				<article class="ws-res-card"><span class="ws-res-card-label">总控轮次</span><strong class="ws-res-card-value">T${run.turns} · 收件箱 ${run.inboxCount}</strong><span class="ws-res-card-sub">${run.busy ? "总控正在执行本轮" : "等待下一条输入"}</span></article>
				<article class="ws-res-card"><span class="ws-res-card-label">并发作业</span><strong class="ws-res-card-value">${run.runningJobCount} 运行 · ${run.queuedJobCount} 排队</strong><span class="ws-res-card-sub">${esc(run.activeAgents.join(" / ") || "暂无运行中成员")}</span></article>
				<article class="ws-res-card"><span class="ws-res-card-label">任务与就绪</span><strong class="ws-res-card-value">${run.taskCount} 任务 · ${run.readyCount} 就绪</strong><span class="ws-res-card-sub">受阻 ${run.blockedCount} · 停滞告警 ${run.stallCount}</span></article>
				<article class="ws-res-card"><span class="ws-res-card-label">预算与本轮花费</span><strong class="ws-res-card-value">${money(run.spent)}${run.limit != null ? ` / ${money(run.limit)}` : ""}</strong><span class="ws-res-card-sub">档位 ${esc(run.profile)}</span></article>
			</div>
		</section>
		<section class="ws-orch-gates" aria-label="决策闸门">
			<header class="ws-orch-head">
				<div>
					<h3>决策闸门 <span class="ws-orch-gate-count" data-tone="${gates.length ? "warn" : "ok"}">${gates.length ? `${gates.length} 项待你处理` : "无待处理"}</span></h3>
					<p>需要人工确认的改动、失败的联合集成、受阻任务、Git 人工确认与未知外部操作，都集中在这里。</p>
				</div>
			</header>
			${gates.length
				? `<div class="ws-orch-gate-list">${gates.map(gateHtml).join("")}</div>`
				: `<div class="ws-orch-gate-empty">当前没有需要你决定的事项。新改动会在右侧「审阅」等你确认合入。</div>`}
		</section>
	</div>`;
}

/** 仅当内容变化时重绘决策面板所在的任务视图会由外壳统一处理。 */
export function renderOrchestrationTasksView() {
	return renderOrchestrationHtml(state);
}
