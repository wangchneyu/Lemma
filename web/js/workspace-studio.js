import { esc, short, AGENT_LABEL } from "./util.js";
import { buildCollaboration } from "./workspace-collaboration.js";

const names = { running: "执行中", open: "执行中", doing: "执行中", review: "审查中", done: "完成", pending: "待审阅", accepted: "通过", passed: "通过", applied: "已合入", failed: "失败", error: "失败", blocked: "受阻", interrupted: "已中断", todo: "待执行", conflict: "冲突", idle: "就绪", aborted: "已停止", cancelled: "已停止", rework: "返工中", dropped: "已丢弃" };
const tone = (status) => ["running", "open", "doing", "review", "rework"].includes(status) ? "active" : ["failed", "error", "blocked", "conflict", "interrupted"].includes(status) ? "error" : ["done", "passed", "accepted", "applied"].includes(status) ? "done" : "idle";
const memberName = (id) => AGENT_LABEL[id] || id;

export function renderTeamPanel(state) {
	const view = buildCollaboration(state);
	const completed = view.tasks.filter((task) => task.status === "done").length;
	return `<div class="ws-team-summary"><span class="ws-team-indicator" data-tone="${view.failed ? "error" : view.busy ? "active" : "idle"}"></span><strong>${view.failed ? "有任务需要处理" : view.busy ? "团队正在推进" : view.nodes.length ? "本轮执行记录" : "团队已就绪"}</strong><span>${view.tasks.length ? `${completed}/${view.tasks.length}` : `${view.available.length} 位成员`}</span></div>
		${view.tasks.length ? `<div class="ws-team-progress" role="progressbar" aria-label="已完成任务" aria-valuemin="0" aria-valuemax="${view.tasks.length}" aria-valuenow="${completed}"><i style="width:${completed / view.tasks.length * 100}%"></i></div>` : ""}
		${view.nodes.length ? `<div class="ws-team-section-label">执行与审查 <span>${view.nodes.length}</span></div><div class="ws-team-nodes">${view.nodes.map((node) => `<button type="button" class="ws-team-node ${state.selectedNode === node.key ? "selected" : ""}" data-scene-node="${esc(node.key)}" data-tone="${tone(node.status)}"><span class="ws-team-node-avatar">${esc(String(memberName(node.member)).slice(0, 1).toUpperCase())}</span><span class="ws-team-node-info"><span><strong>${esc(memberName(node.member))}</strong><em>${esc(names[node.status] || node.status)}</em></span><small>${esc(node.role)}${node.session ? ` · ${esc(short(node.session, 14))}` : ""}</small><p>${esc(short(node.task || "查看执行记录", 85))}</p></span><span class="ws-team-node-arrow">↗</span></button>`).join("")}</div>` : `<div class="ws-team-idle"><span class="ws-team-idle-icon">⑂</span><p>任务开始后，分工和执行过程会出现在这里。</p><div>${view.available.map((member) => `<span><i></i>${esc(memberName(member.kind))}</span>`).join("")}</div></div>`}
		${view.tasks.length ? `<div class="ws-team-section-label">任务交接 <button type="button" data-scene-tab="tasks">全部任务 ↗</button></div><ol class="ws-team-tasks">${view.tasks.map((task) => `<li data-tone="${tone(task.status)}"><span class="ws-task-state">${task.status === "done" ? "✓" : task.status === "blocked" ? "!" : "·"}</span><div><strong>${esc(task.title)}</strong><small>${esc(task.id)} · ${esc(memberName(task.owner || "待分配"))}${task.deps?.length ? (task.deps.some((id) => view.tasks.find((item) => item.id === id)?.status !== "done") ? ` · 等待 ${esc(task.deps.join("、"))}` : " · 前置已完成") : ""}</small>${task.status === "blocked" ? `<form data-recover-task="${esc(task.id)}"><input name="note" aria-label="${esc(task.id)} 恢复说明" placeholder="补充资料或恢复说明…" required /><button type="submit">恢复</button></form>` : ""}</div><em>${esc(names[task.status] || task.status)}</em></li>`).join("")}</ol>` : ""}
		${view.latestIntegration ? `<div class="ws-team-section-label">联合检查</div><div class="ws-team-check" data-tone="${tone(view.latestIntegration.status)}"><span>${esc(names[view.latestIntegration.status] || view.latestIntegration.status)}</span><button type="button" data-open-change="${esc(view.latestIntegration.id)}">查看检查与 Diff ↗</button></div>` : ""}
		${view.readyChanges.length ? `<div class="ws-team-delivery"><span class="ws-team-delivery-icon">✓</span><div><strong>交付等待你审阅</strong><p>${view.readyChanges.length} 个改动已准备好</p></div><button type="button" data-open-change="${esc(view.readyChanges[0].id)}">审阅 →</button></div>` : ""}`;
}

// 只替换内容发生变化的消息，保留其余消息的展开状态、选区与滚动位置。
export function reconcileFeed(container, entries) {
	const existing = new Map([...container.children].map((node) => [node.dataset.entryKey, node]));
	const keys = new Map();
	let cursor = container.firstElementChild;
	for (const entry of entries) {
		const base = String(entry.key);
		const count = keys.get(base) || 0;
		keys.set(base, count + 1);
		const key = `${base}:${count}`;
		let node = existing.get(key);
		existing.delete(key);
		if (!node || node._entryHtml !== entry.html) {
			const template = document.createElement("template");
			template.innerHTML = entry.html.trim();
			const next = template.content.firstElementChild;
			if (!next) continue;
			if (node) {
				const open = new Map([...node.querySelectorAll("details[data-tool-key]")].map((detail) => [detail.dataset.toolKey, detail.open]));
				if (node.matches("details[data-tool-key]")) open.set(node.dataset.toolKey, node.open);
				for (const detail of [next, ...next.querySelectorAll("details[data-tool-key]")]) if (open.has(detail.dataset.toolKey)) detail.open = open.get(detail.dataset.toolKey);
				const scrolls = [...node.querySelectorAll("pre")].map((pre) => ({ top: pre.scrollTop, left: pre.scrollLeft, end: pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24 }));
				node.replaceWith(next);
				if (cursor === node) cursor = next;
				[...next.querySelectorAll("pre")].forEach((pre, index) => { const pos = scrolls[index]; if (pos) { pre.scrollTop = pos.end ? pre.scrollHeight : pos.top; pre.scrollLeft = pos.left; } });
			}
			node = next;
			node.dataset.entryKey = key;
			node._entryHtml = entry.html;
		}
		if (node !== cursor) container.insertBefore(node, cursor);
		cursor = node.nextElementSibling;
	}
	for (const node of existing.values()) node.remove();
}

// 任务板：真实任务状态 + 内联恢复/解锁入口（不臆造未发生的验收与复核）。
// 任务依赖图：按最长路径分层，只画真实依赖；没有依赖时不占空间。
export function buildTaskGraph(tasks) {
	const list = (tasks ?? []).filter((task) => task.status !== "dropped");
	const byId = new Map(list.map((task) => [task.id, task]));
	const depth = new Map();
	const visiting = new Set();
	const resolve = (id) => {
		if (depth.has(id)) return depth.get(id);
		const task = byId.get(id);
		if (!task || visiting.has(id)) return 0;
		visiting.add(id);
		const deps = (task.deps ?? []).filter((dep) => byId.has(dep));
		const value = deps.length ? Math.max(...deps.map((dep) => resolve(dep) + 1)) : 0;
		visiting.delete(id);
		depth.set(id, value);
		return value;
	};
	for (const task of list) resolve(task.id);
	const rows = new Map();
	const nodes = list.map((task) => {
		const col = depth.get(task.id) ?? 0;
		const row = rows.get(col) ?? 0;
		rows.set(col, row + 1);
		return { id: task.id, title: task.title, status: task.status, col, row };
	});
	const edges = [];
	for (const task of list) for (const dep of task.deps ?? []) if (byId.has(dep)) edges.push({ from: dep, to: task.id });
	return { nodes, edges, cols: nodes.length ? Math.max(...nodes.map((node) => node.col)) + 1 : 0, rows: nodes.length ? Math.max(...nodes.map((node) => node.row)) + 1 : 0 };
}

const GRAPH_TONES = { done: "ok", blocked: "bad", doing: "info", review: "info" };

export function renderTaskGraph(tasks) {
	const graph = buildTaskGraph(tasks);
	if (graph.nodes.length < 2 || !graph.edges.length) return "";
	const w = 78;
	const h = 24;
	const colGap = 118;
	const rowGap = 34;
	const pad = 12;
	const width = pad * 2 + (graph.cols - 1) * colGap + w;
	const height = pad * 2 + (graph.rows - 1) * rowGap + h;
	const pos = new Map(graph.nodes.map((node) => [node.id, { x: pad + node.col * colGap, y: pad + node.row * rowGap }]));
	const edges = graph.edges.map((edge) => {
		const from = pos.get(edge.from);
		const to = pos.get(edge.to);
		const x1 = from.x + w;
		const y1 = from.y + h / 2;
		const x2 = to.x;
		const y2 = to.y + h / 2;
		const cx = (x1 + x2) / 2;
		return `<path class="ws-graph-edge" d="M${x1} ${y1}C${cx} ${y1} ${cx} ${y2} ${x2} ${y2}" marker-end="url(#ws-graph-arrow)"/>`;
	}).join("");
	const nodes = graph.nodes.map((node) => {
		const point = pos.get(node.id);
		const tone = GRAPH_TONES[node.status] ?? "warn";
		return `<g class="ws-graph-node" data-goto-task="${esc(node.id)}" data-tone="${tone}" tabindex="0" role="button" aria-label="定位任务 ${esc(node.id)} ${esc(node.title)}"><rect x="${point.x}" y="${point.y}" width="${w}" height="${h}" rx="6"/><circle cx="${point.x + 11}" cy="${point.y + h / 2}" r="3"/><text x="${point.x + 20}" y="${point.y + h / 2}" dominant-baseline="central">${esc(node.id)}</text></g>`;
	}).join("");
	return `<div class="ws-task-graph" role="group" aria-label="任务依赖图">
		<div class="ws-task-graph-head"><span>依赖关系</span><span class="mono">${graph.nodes.length} 项任务 · ${graph.edges.length} 条依赖</span><button type="button" class="ws-scene-link" data-scene-tab="collaboration">协作详情 ↗</button></div>
		<div class="ws-graph-scroll"><svg class="ws-graph-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-label="任务依赖图"><defs><marker id="ws-graph-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8z"/></marker></defs>${edges}${nodes}</svg></div>
	</div>`;
}

export function renderTaskBoard(tasks, goal, agents = [], jobs = []) {
	const list = (tasks ?? []).filter((task) => task.status !== "dropped");
	if (!list.length) {
		return `<div class="ws-empty">
			<div class="ws-hero-kicker mono">DAG ORCHESTRATION</div>
			<h2>当前没有活跃的分工任务</h2>
			<p>简单与中等改动会自动走快路或并行竞速，无需建表；跨模块复杂需求请切换「全量编排」。</p>
		</div>`;
	}
	const cards = list.map((task) => {
		const recovery = (task.recoveries ?? []).at(-1);
		const recoveryPending = Boolean(recovery && (recovery.status === "prepared" || recovery.status === "running"));
		const locked = Boolean(task.activeDispatch);
		const canRecover = task.status === "blocked" || (task.status !== "done" && Boolean(task.lastAttempt));
		const canReassign = Boolean(task.lastAttempt) && ["todo", "blocked"].includes(task.status) && !recoveryPending;
		const canSupply = canReassign && Boolean(task.latestResult);
		const runningJob = task.activeDispatch ? (jobs ?? []).find((job) => job && job.status === "running" && job.callId === task.activeDispatch) : undefined;
		const targets = (agents ?? []).filter((agent) => agent && agent.available && agent.workspace !== "none" && agent.enabled !== false && agent.kind !== task.reviewer?.member);
		const targetOptions = targets.flatMap((agent) => {
			const name = AGENT_LABEL[agent.kind] || agent.label || agent.kind;
			const models = (agent.models ?? []).filter((model) => model && model.id);
			return [
				`<option value="${esc(agent.kind)}">${esc(name)} · 默认模型${agent.defaultModel ? ` (${esc(agent.defaultModel)})` : ""}</option>`,
				...models.map((model) => `<option value="${esc(agent.kind)}|${esc(model.id)}">${esc(name)} · ${esc(model.id)}</option>`),
			];
		});
		const verification = task.verification;
		const latestReview = (task.checksByMember ?? []).at(-1);
		const challenge = task.challenge;
		const statusTone = task.status === "done" ? "ok" : task.status === "blocked" ? "bad" : task.status === "doing" || task.status === "review" ? "info" : "warn";
		const deps = (task.deps ?? []).filter(Boolean);
		const depsHtml = deps.length
			? `<span class="ws-task-deps-label">依赖</span>${deps.map((dep) => `<button type="button" class="ws-dep-chip mono" data-goto-task="${esc(dep)}" title="定位 ${esc(dep)}">${esc(dep)}</button>`).join("")}`
			: `<span class="ws-task-deps-label">无前置依赖</span>`;
		const evidenceLines = [
			verification ? `<span data-tone="${verification.passed ? "ok" : "bad"}">机器验收 ${verification.passed ? "通过" : "未通过"}${verification.checks?.length ? ` · ${verification.checks.length} 项检查` : ""}</span>` : "",
			latestReview ? `<span data-tone="${latestReview.status === "accepted" ? "ok" : latestReview.status === "failed" || latestReview.status === "blocked" ? "bad" : "info"}">独立复核 · ${esc(AGENT_LABEL[latestReview.member] || latestReview.member)}：${esc(short(latestReview.evidence || latestReview.status, 90))}</span>` : "",
			challenge ? `<span data-tone="${challenge.status === "passed" ? "ok" : challenge.status === "failed" || challenge.status === "blocked" ? "bad" : "info"}">对抗测试 · ${esc(AGENT_LABEL[challenge.member] || challenge.member)}：${esc(short(challenge.evidence || challenge.status, 70))}</span>` : "",
		].filter(Boolean);
		const moreItems = [
			runningJob ? `<button type="button" class="ws-mini-btn" data-task-log="${esc(runningJob.id)}" data-task-log-task="${esc(task.id)}">查看日志</button>` : "",
			runningJob ? `<button type="button" class="ws-mini-btn ws-mini-danger" data-cancel-job="${esc(runningJob.id)}" data-cancel-task="${esc(task.id)}">取消派工 ${esc(runningJob.id)}</button>` : "",
			locked ? `<button type="button" class="ws-mini-btn" data-unlock-task="${esc(task.id)}">解锁占用</button>` : "",
			recoveryPending ? `<button type="button" class="ws-mini-btn" data-cancel-recovery="${esc(task.id)}">取消恢复计划</button>` : "",
			canRecover && !recoveryPending ? `<form class="ws-task-recover" data-recover-task="${esc(task.id)}"><input name="note" aria-label="${esc(task.id)} 恢复说明" placeholder="补充资料或恢复说明…" required /><button type="submit">恢复</button></form>` : "",
			canSupply ? `<details class="ws-task-supply"><summary>补资料</summary><form data-supply-task="${esc(task.id)}"><input name="note" aria-label="${esc(task.id)} 补充资料" placeholder="补充的资料、约束或处理依据（1–6000 字）…" required /><select name="resultId" aria-label="引用结果"><option value="">不引用结果</option><option value="${esc(task.latestResult)}">引用最新结果 ${esc(task.latestResult)}</option></select><button type="submit">补资料后续跑</button></form></details>` : "",
			canReassign && targetOptions.length ? `<details class="ws-task-reassign"><summary>重派 / 换模型</summary><form data-reassign-task="${esc(task.id)}"><select name="target" aria-label="${esc(task.id)} 接手成员与模型" required><option value="">选择接手成员…</option>${targetOptions.join("")}</select><input name="note" aria-label="${esc(task.id)} 交接说明" placeholder="交接说明：保留哪些失败证据、为何换人…" required /><button type="submit">重派</button></form></details>` : "",
		].filter(Boolean);
		return `<article class="ws-task-card" data-task="${esc(task.id)}">
			<header class="ws-task-head">
				<span class="ws-task-id mono">#${esc(task.id)}</span>
				${locked ? `<span class="ws-pill" data-tone="warn" title="派工占用锁尚未释放">占用中</span>` : ""}
				${recoveryPending ? `<span class="ws-pill" data-tone="info">恢复计划</span>` : ""}
				<span class="ws-pill" data-tone="${statusTone}">${esc(names[task.status] || task.status)}</span>
			</header>
			<button type="button" class="ws-task-title" data-open-task="${esc(task.id)}" title="查看任务详情">${esc(task.title)}</button>
			<div class="ws-task-people">
				<span>负责 <b>${esc(AGENT_LABEL[task.owner] || task.owner || "待分配")}</b></span>
				${task.reviewer ? `<span>复核 <b>${esc(AGENT_LABEL[task.reviewer.member] || task.reviewer.member)}</b>${task.reviewer.blind ? " · 盲审" : ""}</span>` : ""}
				${challenge ? `<span>对抗 <b>${esc(AGENT_LABEL[challenge.member] || challenge.member)}</b></span>` : ""}
			</div>
			<div class="ws-task-deps">${depsHtml}</div>
			<p class="ws-task-acceptance">验收：${task.acceptance ? esc(short(task.acceptance, 150)) : "未填写验收标准"}</p>
			${evidenceLines.length ? `<div class="ws-task-evidence">${evidenceLines.map((line) => `<p>${line}</p>`).join("")}</div>` : ""}
			${task.changes?.length ? `<div class="ws-task-changes">${task.changes.map((cid) => `<button type="button" class="ws-change-btn" data-open-change="${esc(cid)}">#${esc(cid)}</button>`).join("")}</div>` : ""}
			<footer class="ws-task-actions">
				<button type="button" class="ws-mini-btn" data-open-evidence data-evidence-task="${esc(task.id)}">审查证据 ↗</button>
				${moreItems.length ? `<details class="ws-task-more"><summary aria-label="${esc(task.id)} 更多操作" title="更多操作">⋯</summary><div class="ws-task-more-menu">${moreItems.join("")}</div></details>` : `<span class="ws-task-actions-hint">无待处理操作</span>`}
			</footer>
		</article>`;
	}).join("");
	return `<div class="ws-view-head"><div><h2>任务分工板 (${list.length})</h2><p>${goal ? esc(short(goal, 120)) : "结构化任务 DAG 与独立验收状态"}</p></div></div>${renderTaskGraph(list)}<div class="ws-tasks-grid">${cards}</div>`;
}

// 侧栏对话搜索：按标题、编号和最近对话摘要匹配，忽略大小写与首尾空格。
export function filterConversations(conversations, query) {
	const list = conversations ?? [];
	const needle = String(query ?? "").trim().toLowerCase();
	if (!needle) return list;
	return list.filter((conv) => [conv?.id, conv?.title, conv?.digest?.text, conv?.digest?.first, conv?.digest?.last]
		.some((value) => typeof value === "string" && value.toLowerCase().includes(needle)));
}

// 搜索命中的文本高亮：先转义再包 <mark>，避免注入。
export function highlightText(text, query) {
	const raw = String(text ?? "");
	const needle = String(query ?? "").trim();
	if (!needle) return esc(raw);
	const lower = raw.toLowerCase();
	const target = needle.toLowerCase();
	const parts = [];
	let cursor = 0;
	for (;;) {
		const index = lower.indexOf(target, cursor);
		if (index < 0) { parts.push(esc(raw.slice(cursor))); break; }
		parts.push(esc(raw.slice(cursor, index)));
		parts.push(`<mark>${esc(raw.slice(index, index + needle.length))}</mark>`);
		cursor = index + needle.length;
	}
	return parts.join("");
}

// 对话摘要里的命中片段（带上下文窗口）；没有命中时返回空串。
export function conversationSearchSnippet(conv, query) {
	const needle = String(query ?? "").trim();
	const text = String(conv?.digest?.text ?? "").trim();
	if (!needle || !text) return "";
	const index = text.toLowerCase().indexOf(needle.toLowerCase());
	if (index < 0) return "";
	const start = Math.max(0, index - 24);
	const end = Math.min(text.length, index + needle.length + 30);
	return highlightText(`${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`, needle);
}

// 搜索键盘光标：两端停住不回绕，空列表返回 -1。
export function nextConversationCursor(length, current, delta) {
	const size = Math.max(0, Number(length) || 0);
	if (!size) return -1;
	const base = Number.isInteger(current) && current >= 0 && current < size ? current : (delta > 0 ? -1 : size);
	return Math.max(0, Math.min(size - 1, base + delta));
}

// Feed 条目指纹：只包含会改变 HTML 的字段，用于条目级 HTML 缓存。
export function feedFingerprint(item, matchedTool) {
	if (!item) return "";
	switch (item.type) {
		case "user":
			return `u:${item.text ?? ""}`;
		case "assistant": {
			const calls = (item.toolCalls ?? []).map((call) => {
				const matched = matchedTool?.(call);
				return `${call.id}:${call.name}:${JSON.stringify(call.args ?? {})}:${matched?.text ?? ""}:${matched?.isError ? 1 : 0}`;
			}).join(";");
			return `a:${item.text ?? ""}|${item.error ?? ""}|${calls}`;
		}
		case "tool":
			return `t:${item.name ?? ""}|${item.isError ? 1 : 0}|${item.text ?? ""}`;
		case "job":
			return `j:${item.job}|${item.agent}|${item.status}|${item.text ?? ""}`;
		default:
			return `o:${JSON.stringify(item)}`;
	}
}

// Feed 渲染窗口：只返回最近 windowSize 条，附带被隐藏的数量。
export function feedWindowSlice(items, windowSize) {
	const list = items ?? [];
	if (!windowSize || list.length <= windowSize) return { items: list, hidden: 0 };
	return { items: list.slice(-windowSize), hidden: list.length - windowSize };
}

// 任务详情：只读投影 + 与任务卡一致的恢复/重派入口（数据全部来自 /api/state）。
export function renderTaskDetail(task, agents = [], jobs = []) {
	if (!task) return `<div class="ws-scene-wait">找不到该任务。</div>`;
	const recovery = (task.recoveries ?? []).at(-1);
	const recoveryPending = Boolean(recovery && (recovery.status === "prepared" || recovery.status === "running"));
	const locked = Boolean(task.activeDispatch);
	const runningJob = task.activeDispatch ? (jobs ?? []).find((job) => job && job.status === "running" && job.callId === task.activeDispatch) : undefined;
	const canRecover = task.status === "blocked" || (task.status !== "done" && Boolean(task.lastAttempt));
	const canReassign = Boolean(task.lastAttempt) && ["todo", "blocked"].includes(task.status) && !recoveryPending;
	const canSupply = canReassign && Boolean(task.latestResult);
	const targets = (agents ?? []).filter((agent) => agent && agent.available && agent.workspace !== "none" && agent.enabled !== false && agent.kind !== task.reviewer?.member);
	const targetOptions = targets.flatMap((agent) => {
		const name = AGENT_LABEL[agent.kind] || agent.label || agent.kind;
		const models = (agent.models ?? []).filter((model) => model && model.id);
		return [
			`<option value="${esc(agent.kind)}">${esc(name)} · 默认模型${agent.defaultModel ? ` (${esc(agent.defaultModel)})` : ""}</option>`,
			...models.map((model) => `<option value="${esc(agent.kind)}|${esc(model.id)}">${esc(name)} · ${esc(model.id)}</option>`),
		];
	});
	const tone = task.status === "done" ? "ok" : task.status === "blocked" ? "bad" : task.status === "doing" || task.status === "review" ? "info" : "warn";
	const checks = task.verification?.checks ?? [];
	const timeline = [];
	if (task.lastAttempt) timeline.push({ at: task.lastAttempt.at ?? task.updatedAt, title: `上次派工 · ${AGENT_LABEL[task.lastAttempt.member] || task.lastAttempt.member}`, detail: `${task.lastAttempt.model ?? "默认模型"}${task.lastAttempt.sessionId ? ` · 会话 ${task.lastAttempt.sessionId}` : ""}${task.lastAttempt.changeId ? ` · 改动 #${task.lastAttempt.changeId}` : ""}` });
	for (const job of task.workflowJobs ?? []) timeline.push({ at: task.updatedAt, title: `协作作业 ${job.jobId}`, detail: job.kind === "review" ? "独立复核" : "执行" });
	for (const plan of task.recoveries ?? []) timeline.push({ at: plan.at, title: `恢复计划 ${plan.action} · ${AGENT_LABEL[plan.member] || plan.member}`, detail: `${plan.status} · ${plan.note}` });
	for (const note of [...(task.notes ?? [])].slice(-6)) timeline.push({ at: null, title: "记录", detail: note });
	timeline.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
	const scope = task.scope && (task.scope.allow?.length || task.scope.forbid?.length)
		? `<div class="ws-task-detail-scope">${task.scope.allow?.length ? `<span>允许：${task.scope.allow.map((item) => `<code>${esc(item)}</code>`).join("")}</span>` : ""}${task.scope.forbid?.length ? `<span>禁止：${task.scope.forbid.map((item) => `<code>${esc(item)}</code>`).join("")}</span>` : ""}</div>`
		: "";
	return `<div class="ws-task-detail-head">
		<div class="ws-task-detail-title"><span class="ws-task-id mono">#${esc(task.id)}</span><span class="ws-pill" data-tone="${tone}">${esc(names[task.status] || task.status)}</span>${locked ? `<span class="ws-pill" data-tone="warn">占用中</span>` : ""}${recoveryPending ? `<span class="ws-pill" data-tone="info">恢复计划</span>` : ""}</div>
		<h3>${esc(task.title)}</h3>
		<div class="ws-task-people"><span>负责 <b>${esc(AGENT_LABEL[task.owner] || task.owner || "待分配")}</b></span>${task.reviewer ? `<span>复核 <b>${esc(AGENT_LABEL[task.reviewer.member] || task.reviewer.member)}</b>${task.reviewer.blind ? " · 盲审" : ""}</span>` : ""}${task.challenger ? `<span>对抗 <b>${esc(AGENT_LABEL[task.challenger.member] || task.challenger.member)}</b></span>` : ""}${task.mode ? `<span>模式 <b>${esc(task.mode)}</b></span>` : ""}</div>
		<div class="ws-task-deps">${task.deps?.length ? `<span class="ws-task-deps-label">依赖</span>${task.deps.map((dep) => `<span class="ws-dep-chip mono">${esc(dep)}</span>`).join("")}` : `<span class="ws-task-deps-label">无前置依赖</span>`}</div>
	</div>
	<div class="ws-task-detail-grid">
		<section><h4>验收标准</h4><p>${task.acceptance ? esc(short(task.acceptance, 400)) : "未填写"}</p>${scope}</section>
		<section><h4>机器验收</h4>${checks.length ? `<ul class="ws-task-detail-checks">${checks.map((check) => `<li data-tone="${check.passed ? "ok" : "bad"}">${check.passed ? "✓" : "✗"} ${esc(check.name)}${check.evidence ? `<em>${esc(short(check.evidence, 160))}</em>` : ""}</li>`).join("")}</ul>` : `<p>${task.verification ? (task.verification.passed ? "通过" : "未通过") : "未配置机器验收"}</p>`}</section>
		<section><h4>独立复核</h4>${task.review ? `<p><span class="ws-pill" data-tone="${task.review.verdict === "accepted" ? "ok" : "bad"}">${esc(task.review.verdict)}</span> ${esc(short(task.review.evidence, 200))}</p>` : (task.checksByMember ?? []).length ? `<p>${esc(short((task.checksByMember ?? []).at(-1).evidence ?? "", 200))}</p>` : "<p>尚未复核</p>"}</section>
		<section><h4>对抗测试</h4>${task.challenge ? `<p><span class="ws-pill" data-tone="${task.challenge.status === "passed" ? "ok" : task.challenge.status === "failed" || task.challenge.status === "blocked" ? "bad" : "info"}">${esc(task.challenge.status)}</span> ${esc(short(task.challenge.evidence ?? "", 200))}</p>` : "<p>未启用</p>"}</section>
	</div>
	<section class="ws-task-detail-timeline"><h4>派工与交接</h4>${timeline.length ? `<ol>${timeline.map((item) => `<li><span class="mono">${item.at ? esc(new Date(item.at).toLocaleString("zh-CN", { hour12: false })) : ""}</span><strong>${esc(item.title)}</strong><p>${esc(short(item.detail ?? "", 240))}</p></li>`).join("")}</ol>` : "<p>暂无派工记录。</p>"}</section>
	${task.changes?.length ? `<section class="ws-task-detail-changes"><h4>关联改动</h4><div class="ws-badges">${task.changes.map((cid) => `<button type="button" class="ws-change-btn" data-open-change="${esc(cid)}">#${esc(cid)}</button>`).join("")}</div></section>` : ""}
	<footer class="ws-task-detail-actions">
		<button type="button" class="ws-mini-btn" data-open-evidence data-evidence-task="${esc(task.id)}">审查证据 ↗</button>
		${runningJob ? `<button type="button" class="ws-mini-btn" data-task-log="${esc(runningJob.id)}" data-task-log-task="${esc(task.id)}">查看日志</button>` : ""}
		${runningJob ? `<button type="button" class="ws-mini-btn ws-mini-danger" data-cancel-job="${esc(runningJob.id)}" data-cancel-task="${esc(task.id)}">取消派工</button>` : ""}
		${locked ? `<button type="button" class="ws-mini-btn" data-unlock-task="${esc(task.id)}">解锁占用</button>` : ""}
		${recoveryPending ? `<button type="button" class="ws-mini-btn" data-cancel-recovery="${esc(task.id)}">取消恢复计划</button>` : ""}
		${canRecover && !recoveryPending ? `<form class="ws-task-recover" data-recover-task="${esc(task.id)}"><input name="note" aria-label="${esc(task.id)} 恢复说明" placeholder="补充资料或恢复说明…" required /><button type="submit">恢复</button></form>` : ""}
		${canSupply ? `<details class="ws-task-supply"><summary>补资料</summary><form data-supply-task="${esc(task.id)}"><input name="note" aria-label="${esc(task.id)} 补充资料" placeholder="补充的资料或处理依据…" required /><select name="resultId" aria-label="引用结果"><option value="">不引用结果</option><option value="${esc(task.latestResult)}">引用最新结果 ${esc(task.latestResult)}</option></select><button type="submit">补资料后续跑</button></form></details>` : ""}
		${canReassign && targetOptions.length ? `<details class="ws-task-reassign"><summary>重派 / 换模型</summary><form data-reassign-task="${esc(task.id)}"><select name="target" aria-label="${esc(task.id)} 接手成员与模型" required><option value="">选择接手成员…</option>${targetOptions.join("")}</select><input name="note" aria-label="${esc(task.id)} 交接说明" placeholder="交接说明：保留哪些失败证据、为何换人…" required /><button type="submit">重派</button></form></details>` : ""}
	</footer>`;
}
