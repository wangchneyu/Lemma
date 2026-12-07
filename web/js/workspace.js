// Lemma Workspace：独立可视化研发外壳（对接内核 /api/workbench/* 与 /api/events）。
import { $, AGENT_LABEL, agentColor, confirmDialog, copy, esc, getJson, post, setAgentLabels, setConversationScope, short, toast } from "./util.js";

const THEME_KEY = "pi-agent-theme";
const emptyEl = $("#wsEmpty");
const MODE_HINTS = {
	auto: "V3 零 Token 图与 AST 风险评估后执行，默认启用黑盒盲审，高风险自动升级全量编排",
	fast: "单跳直通所选编码成员（跳过总控首尾往返），独立 Worktree 分支待你审阅合入",
	race: "并行启动多个独立 Worktree 成员探索同一任务，按自动验收通过与最小 Diff 择优保留",
	orchestrate: "交由总调度做完整 DAG 任务拆解、路径契约、独立复核与多分支联合集成测试",
};
const PRESETS = {
	auto: { mode: "auto", blind: true, prompt: "检查 src/ 中当前模块边界并完成最小安全修复，确保现有单测通过。" },
	race: { mode: "race", blind: false, prompt: "针对关键路径缺陷给出两种独立实现方案并用单测验证，保留最简且通过验收的分支。" },
	blind: { mode: "fast", blind: true, prompt: "修改目标函数并强化参数校验；完成后触发黑盒盲审与只读反例校验。" },
	orchestrate: { mode: "orchestrate", blind: false, prompt: "拆解跨模块功能改动：先定义接口契约，再并行实现并联合验证。" },
};
const CAPABILITIES = [
	{
		id: "route",
		title: "🧭 V3 零 Token 拓扑路由",
		badge: "0 成员调用",
		pain: "传统 Agent 不分轻重一上来就拉满多轮编排，小改动又慢又烧钱。",
		how: "先用静态 1-hop Ego-Graph 依赖图与 AST 复杂度探测（零模型花费）评估风险，低耦合走单跳快路，中风险自动挂载黑盒盲审，跨模块高风险直升全量 DAG 编排。",
		mode: "auto",
		blind: true,
		prompt: "评估当前模块的调用关系与改动风险，按最小代价完成修复并保留验证记录。",
		cta: "体验智能路由",
	},
	{
		id: "race",
		title: "🏁 并行 Best-of-N Worktree 竞速",
		badge: "2~3 路并发",
		pain: "单模型遇到棘手 Bug 容易钻牛角尖或写出过度膨胀的补丁。",
		how: "在互不干扰的独立 Git Worktree 中并行启动 2~3 个干净上下文成员/异构模型，按「自动验收通过 > 最小 Diff > 更低花费」客观选优，自动清理落选分支。",
		mode: "race",
		blind: false,
		prompt: "针对核心边界缺陷并行探索两种实现方案，按单测通过与最小 Diff 选出唯一胜出分支。",
		cta: "发起并行竞速",
	},
	{
		id: "review",
		title: "🛡 黑盒盲审 + 可执行只读反例",
		badge: "反同源回音室",
		pain: "同一个模型既当运动员又当裁判，或只看执行者自述容易放过隐藏回归。",
		how: "盲审隔离执行者思考过程、只看客观 git diff；检测同源模型家族时自动切入对抗模式，支持运行只读反例探针，探针失败直接将 accept 翻转为 rework。",
		mode: "fast",
		blind: true,
		prompt: "完善输入校验与错误处理，完成后由干净上下文成员执行黑盒盲审与边界反例核查。",
		cta: "启用盲审快路",
	},
	{
		id: "orchestrate",
		title: "🧩 DAG 任务拆解与联合集成",
		badge: "多分支联合验证",
		pain: "多个 Agent 并行改同一仓库极易互相覆盖或只在各自目录通过而合起来报错。",
		how: "总调度先冻结接口与路径契约（scope），各成员在独立分支并行交付后，由内核自动合成到集成 Worktree 跑完联合检查，全部通过才交付下游或人工合并。",
		mode: "orchestrate",
		blind: false,
		prompt: "将需求拆分为接口契约、核心实现与独立测试三个前置依赖任务，并行推进后联合验证。",
		cta: "切到全量编排",
	},
	{
		id: "gate",
		title: "🔒 人类合并闸门与一键交付草稿",
		badge: "主目录零越权",
		pain: "自动化编码最怕 Agent 私自改乱主工作区、烧爆预算或难整理提交记录。",
		how: "所有改动隔离停留在 pending 分支直到你审阅通过；硬性预算上限到达即熔断；审阅时可一键生成 Commit Message、PR 正文与 gh 创建命令。",
		mode: "auto",
		blind: true,
		prompt: "完成小范围功能增强并保持主工作区洁净，待审阅 Diff 后生成规范提交草稿。",
		cta: "回到工作流",
	},
];

const state = {
	mode: "auto",
	centerTab: "feed",
	reviewTab: "diff",
	busyRun: false,
	connected: false,
	reviewCollapsed: false,
	conversation: "default",
	conversations: [],
	appState: null,
	changes: [],
	cards: [],
	items: [],
	live: { busy: false, turns: 0, partial: "", tools: [] },
	selectedChangeId: null,
	selectedDetail: null,
	selectedDraft: null,
	raceSelected: new Set(),
	cmdIndex: 0,
};

function applyTheme(next) {
	document.documentElement.dataset.theme = next;
	try { localStorage.setItem(THEME_KEY, next); } catch {}
}
applyTheme(localStorage.getItem(THEME_KEY) || "dark");

function codingMembers() {
	return (state.appState?.agents ?? []).filter((a) => a.available && a.workspace !== "none");
}

function repoBaseName(dir) {
	if (!dir) return "未加载仓库";
	const clean = String(dir).replace(/[\\/]+$/, "");
	return clean.split(/[\\/]/).pop() || clean;
}

function setCenterTab(tab) {
	state.centerTab = tab;
	for (const btn of $("#wsCenterTabs").querySelectorAll(".ws-ctab")) {
		btn.classList.toggle("on", btn.dataset.centerTab === tab);
	}
	$("#wsFeed").hidden = tab !== "feed";
	$("#wsTasksView").hidden = tab !== "tasks";
	$("#wsCapabilitiesView").hidden = tab !== "capabilities";
	$("#wsComposerWrap").hidden = tab === "capabilities";
	if (tab === "tasks") renderTasksView();
	if (tab === "capabilities") renderCapabilitiesView();
}

function setReviewTab(tab) {
	state.reviewTab = tab;
	for (const btn of $("#wsReviewTabs").querySelectorAll(".ws-rtab")) {
		btn.classList.toggle("on", btn.dataset.reviewTab === tab);
	}
	$("#wsDiffContainer").hidden = tab !== "diff";
	$("#wsDraftContainer").hidden = tab !== "draft";
	if (tab === "draft" && state.selectedChangeId && !state.selectedDraft) {
		void loadDraft(state.selectedChangeId);
	} else if (tab === "draft") {
		renderDraft();
	}
}

function setMode(nextMode) {
	state.mode = nextMode;
	for (const el of $("#wsModes").querySelectorAll(".ws-mode")) el.classList.toggle("on", el.dataset.mode === nextMode);
	$("#wsReviewWrap").hidden = nextMode === "race" || nextMode === "orchestrate";
	$("#wsMemberSelect").hidden = nextMode === "race" || nextMode === "orchestrate";
	$("#wsModeHint").textContent = MODE_HINTS[nextMode] || "";
	renderRacePicks();
}

function renderRacePicks() {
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
	box.hidden = false;
	box.innerHTML = `<span>竞速成员（2~3 路）：</span>${members.map((m) => `
		<label class="ws-pick-chip">
			<input type="checkbox" data-race-member="${esc(m.kind)}" ${state.raceSelected.has(m.kind) ? "checked" : ""} />
			<span>${esc(AGENT_LABEL[m.kind] ?? m.label ?? m.kind)}</span>
		</label>`).join("")}`;
}

function renderPipeline() {
	const hasRoute = state.cards.some((c) => c.kind === "route");
	const hasRaceOrChange = state.cards.some((c) => c.kind === "race") || state.changes.length > 0;
	const hasReview = state.cards.some((c) => c.kind === "blind_review");
	const hasApplied = state.changes.some((c) => c.status === "applied");
	const hasPending = state.changes.some((c) => c.status === "pending" || c.status === "conflict");
	const states = {
		route: hasRoute ? "done" : "idle",
		exec: state.busyRun || state.live?.busy ? "active" : hasRaceOrChange ? "done" : "idle",
		review: hasReview ? "done" : "idle",
		gate: hasApplied ? "done" : hasPending ? "active" : "idle",
	};
	for (const btn of $("#wsPipeline").querySelectorAll(".ws-pipe-step")) {
		btn.dataset.state = states[btn.dataset.pipe] || "idle";
	}
}

function renderSide() {
	const convs = state.conversations.length ? state.conversations : [{ id: state.conversation, title: "默认会话" }];
	$("#wsConvList").innerHTML = convs.map((c) => `
		<button type="button" class="ws-list-item ${c.id === state.conversation ? "active" : ""}" data-conv="${esc(c.id)}">
			<strong>${esc(c.title || c.id)}</strong>
		</button>`).join("");

	const members = codingMembers();
	$("#wsMemberCount").textContent = String(members.length);
	$("#wsMembers").innerHTML = members.length
		? members.map((m) => `<span class="ws-member-chip"><i style="background:${agentColor(m.kind)}"></i>${esc(AGENT_LABEL[m.kind] ?? m.label ?? m.kind)}</span>`).join("")
		: `<span class="ws-muted">暂无可用成员</span>`;

	const sel = $("#wsMemberSelect");
	const prevVal = sel.value;
	sel.innerHTML = `<option value="">自动选成员</option>${members.map((m) => `<option value="${esc(m.kind)}">${esc(AGENT_LABEL[m.kind] ?? m.label ?? m.kind)}</option>`).join("")}`;
	if (members.some((m) => m.kind === prevVal)) sel.value = prevVal;
	renderRacePicks();

	const visibleChanges = state.changes.filter((c) => c.status !== "dropped" || c.id === state.selectedChangeId);
	$("#wsChangeCount").textContent = String(visibleChanges.filter((c) => c.status === "pending" || c.status === "conflict").length);
	$("#wsChanges").innerHTML = visibleChanges.length
		? visibleChanges.slice(0, 20).map((ch) => `
			<button type="button" class="ws-list-item ${ch.id === state.selectedChangeId ? "active" : ""}" data-change="${esc(ch.id)}">
				<span class="ws-list-row">
					<strong class="mono">#${esc(ch.id)}</strong>
					<span class="ws-pill" data-s="${esc(ch.status)}">${esc(ch.status)}</span>
				</span>
				<span class="ws-muted mono">${esc(ch.agent)} · ${ch.filesCount}f <span class="ws-stat-add">+${ch.add}</span>/<span class="ws-stat-del">-${ch.del}</span></span>
			</button>`).join("")
		: `<div class="ws-muted">暂无待审改动</div>`;
}

function renderTopbar() {
	const dir = state.appState?.workdir || "";
	const repoEl = $("#wsRepoName");
	repoEl.textContent = repoBaseName(dir);
	repoEl.title = dir;
	const prof = state.appState?.profile || "economy";
	if ($("#wsProfileSelect").value !== prof) $("#wsProfileSelect").value = prof;

	const spent = Number(state.appState?.budget?.spent ?? 0);
	const limit = state.appState?.budget?.perRunUsd;
	$("#wsCostMeter").textContent = limit ? `$${spent.toFixed(2)} / $${Number(limit).toFixed(2)}` : `$${spent.toFixed(2)}`;

	const usageRows = state.appState?.usage ?? [];
	const totalIn = usageRows.reduce((s, u) => s + Number(u.input ?? 0), 0);
	const totalCacheRead = usageRows.reduce((s, u) => s + Number(u.cacheRead ?? 0), 0);
	const cacheEl = $("#wsCacheMeter");
	if (cacheEl) {
		if (totalCacheRead > 0 && totalIn + totalCacheRead > 0) {
			const pct = Math.round((totalCacheRead / (totalIn + totalCacheRead)) * 100);
			cacheEl.textContent = `Cache ${pct}% · 上下文`;
		} else {
			cacheEl.textContent = "上下文";
		}
	}

	const running = state.busyRun || state.live?.busy;
	$("#wsStatus").dataset.state = running ? "busy" : "idle";
	$("#wsStatusText").textContent = running ? `执行中${state.live?.turns ? ` · 第 ${state.live.turns + 1} 轮` : ""}` : "待命";
	$("#wsStopBtn").hidden = !state.live?.busy;
	$("#wsRunBtn").disabled = state.busyRun;

	const tasks = (state.appState?.project?.tasks ?? []).filter((t) => t.status !== "dropped");
	const badge = $("#wsTasksBadge");
	badge.hidden = !tasks.length;
	badge.textContent = String(tasks.length);

	const conn = $("#wsConn");
	conn.dataset.state = state.connected ? "open" : "lost";
	conn.textContent = state.connected ? "内核已连接" : "重连中";
	renderPipeline();
}

function routeTakeaway(route) {
	if (route === "full_orchestration") return "高风险跨模块改动：已自动升级交由总调度拆解 DAG 并做联合集成测试，避免单跳盲改。";
	if (route === "fast_path_blind_review") return "中等复杂度改动：走单跳快路降低延迟，同时自动挂载独立黑盒盲审兜底。";
	return "低耦合局部改动：零 Token 确认无跨模块风险，直通单跳快路以节省耗时与费用。";
}

function raceTakeaway(card, winner) {
	const cands = card.candidates ?? [];
	if (!winner) return "没有任何候选通过全部自动验收，所有分支状态已保留，请检查失败详情后重跑。";
	const winLines = Number(winner.add ?? 0) + Number(winner.del ?? 0);
	const otherPass = cands.find((c) => c.changeId !== winner.changeId && (!c.checksConfigured || c.verificationPassed) && !c.isError && c.filesCount > 0);
	if (otherPass) {
		const otherLines = Number(otherPass.add ?? 0) + Number(otherPass.del ?? 0);
		return `胜出理由：#${winner.changeId} 通过全部自动验收，且 Diff 规模（${winLines} 行）显著小于另一通过候选（${otherLines} 行），已自动清理 ${card.droppedIds?.length ?? 0} 路落选分支。`;
	}
	return `胜出理由：#${winner.changeId} 是唯一通过自动验收的有效方案，其余 ${card.droppedIds?.length ?? 0} 路已自动清理。`;
}

function renderCardHtml(card) {
	if (card.kind === "race") {
		const cands = card.candidates ?? [];
		const winner = cands.find((c) => card.winnerChangeId && c.changeId === card.winnerChangeId);
		const maxDiff = Math.max(1, ...cands.map((c) => Number(c.add ?? 0) + Number(c.del ?? 0)));
		const rows = cands.map((cand, idx) => {
			const isWin = winner && cand.changeId === winner.changeId && cand.index === winner.index;
			const st = isWin ? "WINNER" : cand.dropped ? "DROPPED" : cand.isError ? "ERROR" : "LOSER";
			const tone = isWin ? "ok" : cand.isError ? "bad" : "muted";
			const checkStr = cand.checksConfigured ? (cand.verificationPassed ? "PASS" : "FAIL") : "NONE";
			const checkTone = cand.checksConfigured ? (cand.verificationPassed ? "ok" : "bad") : "muted";
			const cidHtml = cand.changeId ? `<button type="button" class="ws-change-btn" data-open-change="${esc(cand.changeId)}">#${esc(cand.changeId)}</button>` : "-";
			const diffTotal = Number(cand.add ?? 0) + Number(cand.del ?? 0);
			const barPct = diffTotal > 0 ? Math.max(10, Math.round((diffTotal / maxDiff) * 100)) : 0;
			const cost = cand.costUsd !== undefined ? `$${Number(cand.costUsd).toFixed(4)}` : "-";
			return `<tr class="${isWin ? "is-winner" : ""}">
				<td>#${idx + 1}</td>
				<td><span class="ws-pill" data-tone="${tone}">${st}</span></td>
				<td>${cidHtml}</td>
				<td class="mono">${esc(cand.member)}${cand.model ? `<span class="ws-muted">(${esc(cand.model)})</span>` : ""}</td>
				<td><span class="ws-pill" data-tone="${checkTone}">${checkStr}</span></td>
				<td class="mono"><span class="ws-diff-cell"><span>${cand.filesCount}f +${cand.add}/-${cand.del}</span><span class="ws-diff-bar"><i style="width:${barPct}%"></i></span></span></td>
				<td class="mono">${esc(cost)}</td>
			</tr>`;
		}).join("");
		return `<article class="ws-card ws-card-race">
			<header class="ws-card-head">
				<span class="ws-card-title">🏁 并行 Best-of-N 竞速</span>
				<div class="ws-badges">
					<span class="ws-pill" data-tone="${winner ? "ok" : "warn"}">${winner ? `胜出 #${esc(winner.changeId)}` : "未产生通过候选"}</span>
					${card.droppedIds?.length ? `<span class="ws-pill">已清理 ${card.droppedIds.length} 路</span>` : ""}
					${winner?.changeId ? `<button type="button" class="ws-mini-btn" data-open-change="${esc(winner.changeId)}">审阅 Diff →</button>` : ""}
				</div>
			</header>
			${card.task ? `<div class="ws-muted">${esc(short(card.task, 140))}</div>` : ""}
			<div class="ws-takeaway"><strong>决策解读：</strong>${esc(raceTakeaway(card, winner))}</div>
			<table class="ws-race-table"><thead><tr><th>排名</th><th>状态</th><th>改动</th><th>成员/模型</th><th>验收</th><th>Diff 规模</th><th>花费</th></tr></thead><tbody>${rows}</tbody></table>
		</article>`;
	}
	if (card.kind === "blind_review") {
		const sameFam = Boolean(card.sameModelFamily || /同源/.test(card.evidence ?? ""));
		const probe = Boolean(card.probeTriggered || /反例/.test(card.evidence ?? ""));
		const tone = card.verdict === "accept" ? "ok" : card.verdict === "block" ? "bad" : card.verdict === "skipped" ? "muted" : "warn";
		const why = probe
			? "独立审校未轻信执行者自述，通过只读反例探针在真实工作区验证边界，成功拦下隐藏缺陷。"
			: card.verdict === "accept"
				? "干净上下文审校只看客观 Diff 与测试快照，确认逻辑与边界均完整后放行。"
				: "干净上下文审校发现客观 Diff 存在缺失或回归风险，已要求返工后再复核。";
		return `<article class="ws-card ws-card-review" data-verdict="${esc(card.verdict)}">
			<header class="ws-card-head">
				<span class="ws-card-title">🛡 黑盒盲审</span>
				<div class="ws-badges">
					<span class="ws-pill" data-tone="${tone}">${esc(card.verdict.toUpperCase())}</span>
					<span class="ws-pill" data-tone="${sameFam ? "warn" : "info"}">${sameFam ? "同源对抗" : "异构独立"}</span>
					${probe ? `<span class="ws-pill" data-tone="info">可执行反例</span>` : ""}
					${card.changeId ? `<button type="button" class="ws-mini-btn" data-open-change="${esc(card.changeId)}">审阅 #${esc(card.changeId)} →</button>` : ""}
				</div>
			</header>
			<div class="ws-muted mono">审校=${esc(card.member)} · 返工 ${Number(card.reworks ?? 0)} 次</div>
			<div class="ws-takeaway"><strong>机制说明：</strong>${esc(why)}</div>
			<div class="ws-evidence-box">${esc(short(card.evidence ?? "", 260))}</div>
		</article>`;
	}
	const routeTone = card.route === "full_orchestration" ? "warn" : card.route === "fast_path_blind_review" ? "info" : "ok";
	const scorePct = Math.min(100, Math.max(4, Math.round(Number(card.complexityScore ?? 0) * 100)));
	const astChips = card.astProbe
		? `<span class="ws-pill">branch=${Number(card.astProbe.cyclomaticDensity ?? 0).toFixed(2)}</span><span class="ws-pill">nesting=${Number(card.astProbe.maxNestingNorm ?? 0).toFixed(2)}</span>`
		: "";
	return `<article class="ws-card ws-card-route">
		<header class="ws-card-head">
			<span class="ws-card-title">🧭 V3 零 Token 路由</span>
			<div class="ws-badges">
				<span class="ws-pill" data-tone="${routeTone}">${esc(card.route)}</span>
				<span class="ws-pill">${esc(card.budgetMode ?? "balanced")}</span>
			</div>
		</header>
		<div class="ws-takeaway"><strong>分流依据：</strong>${esc(routeTakeaway(card.route))}</div>
		<div class="ws-score-row mono">
			<span>风险分 ${Number(card.complexityScore ?? 0).toFixed(3)}</span>
			<span class="ws-score-bar"><i style="width:${scorePct}%"></i></span>
			${astChips}
		</div>
		<div class="ws-msg-body">${esc(short((card.reasons ?? []).join("；") || "无风险信号", 220))}</div>
	</article>`;
}

function renderFeed() {
	const feed = $("#wsFeed");
	const entries = [];
	for (const item of state.items) {
		if (item.type === "user") entries.push({ at: item.at ?? 0, html: `<div class="ws-msg user"><div class="ws-msg-head"><span>任务输入</span></div><div class="ws-msg-body">${esc(item.text)}</div></div>` });
		else if (item.type === "assistant" && item.text?.trim()) entries.push({ at: item.at ?? 0, html: `<div class="ws-msg assistant"><div class="ws-msg-head"><span>总调度</span></div><div class="ws-msg-body">${esc(item.text)}</div></div>` });
	}
	for (const card of state.cards) entries.push({ at: card.at ?? 0, html: renderCardHtml(card) });
	entries.sort((a, b) => a.at - b.at);
	for (const slot of state.live?.tools ?? []) {
		if (slot.status !== "done") {
			entries.push({ at: Infinity, html: `<div class="ws-msg live"><div class="ws-msg-head"><span>执行槽位 · ${esc(slot.name)}</span><span class="ws-pill" data-tone="info">${esc(slot.status)}</span></div><div class="ws-msg-body mono">${esc(short(slot.output || "运行中…", 280))}</div></div>` });
		}
	}
	if (state.live?.partial) {
		entries.push({ at: Infinity, html: `<div class="ws-msg live"><div class="ws-msg-head"><span>实时输出</span></div><div class="ws-msg-body">${esc(state.live.partial)}</div></div>` });
	}
	if (!entries.length) {
		if (emptyEl) {
			emptyEl.hidden = false;
			feed.replaceChildren(emptyEl);
		}
		return;
	}
	if (emptyEl) emptyEl.hidden = true;
	feed.innerHTML = entries.map((e) => e.html).join("");
	feed.scrollTop = feed.scrollHeight;
}

function renderTasksView() {
	const box = $("#wsTasksView");
	const tasks = (state.appState?.project?.tasks ?? []).filter((t) => t.status !== "dropped");
	const goal = state.appState?.project?.goal;
	if (!tasks.length) {
		box.innerHTML = `
			<div class="ws-view-head">
				<div><h2>任务分工板</h2><p>当使用「全量编排」处理复杂跨模块需求时，总调度会在此拆解 DAG 依赖并跟踪独立复核状态。</p></div>
				<button type="button" class="ws-btn ws-btn-primary" data-try-cap="orchestrate">切到全量编排拆解任务 →</button>
			</div>
			<div class="ws-empty" style="margin-top:12px;">
				<span class="ws-hero-kicker mono">ARTIFACT-BASED HANDOFF</span>
				<h2>当前没有活跃的 DAG 编排任务</h2>
				<p>简单/中等任务会自动走快路或并行竞速，不建分工表保持轻量；复杂多模块任务请切换到「全量编排」。</p>
			</div>`;
		return;
	}
	const toneOf = (s) => (s === "done" ? "ok" : s === "blocked" ? "bad" : s === "doing" || s === "review" ? "info" : "warn");
	box.innerHTML = `
		<div class="ws-view-head">
			<div><h2>任务分工板 (${tasks.length})</h2><p>${goal ? esc(short(goal, 120)) : "由总调度维护的结构化任务 DAG 与验收状态"}</p></div>
		</div>
		<div class="ws-tasks-grid">${tasks.map((t) => `
			<article class="ws-task-card">
				<div class="ws-card-head">
					<strong class="mono">${esc(t.id)}</strong>
					<span class="ws-pill" data-tone="${toneOf(t.status)}">${esc(t.status)}</span>
				</div>
				<div>${esc(t.title)}</div>
				<div class="ws-muted mono">负责=${esc(t.owner || "待分配")}${t.deps?.length ? ` · 依赖=${esc(t.deps.join(","))}` : ""}</div>
				${t.changes?.length ? `<div class="ws-badges">${t.changes.map((cid) => `<button type="button" class="ws-change-btn" data-open-change="${esc(cid)}">#${esc(cid)}</button>`).join("")}</div>` : ""}
			</article>`).join("")}
		</div>`;
}

function renderCapabilitiesView() {
	$("#wsCapabilitiesView").innerHTML = `
		<div class="ws-view-head">
			<div>
				<h2>为什么 Lemma 与普通单 Agent 工具不同？</h2>
				<p>不靠“角色扮演聊天”，而是把前沿多智能体工程机制内化为确定性调度内核：隔离、对抗、竞速、人类闸门。</p>
			</div>
		</div>
		<div class="ws-cap-grid">${CAPABILITIES.map((cap) => `
			<article class="ws-cap-card" id="cap-${esc(cap.id)}">
				<h3><span>${esc(cap.title)}</span><span class="ws-pill" data-tone="info">${esc(cap.badge)}</span></h3>
				<p class="ws-cap-row"><b>解决痛点：</b>${esc(cap.pain)}</p>
				<p class="ws-cap-row"><b>Lemma 做法：</b>${esc(cap.how)}</p>
				<div class="ws-cap-foot">
					<button type="button" class="ws-btn ws-btn-primary" data-try-cap="${esc(cap.id)}">${esc(cap.cta)} →</button>
				</div>
			</article>`).join("")}
		</div>`;
}

function renderStructuredDiff(diffText) {
	if (!diffText || !diffText.trim()) {
		return `<div class="ws-diff-placeholder">（当前没有文件文本差异）</div>`;
	}
	const sections = [];
	let current = null;
	let newLine = 0;
	for (const line of diffText.split("\n")) {
		const hdr = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (hdr) {
			current = { path: hdr[2], add: 0, del: 0, rows: [] };
			sections.push(current);
			continue;
		}
		if (!current) {
			current = { path: "patch", add: 0, del: 0, rows: [] };
			sections.push(current);
		}
		if (/^(index |new file |deleted file |--- |\+\+\+ )/.test(line)) continue;
		const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			newLine = Number(hunk[1]);
			current.rows.push({ cls: "hunk", ln: "…", text: line });
			continue;
		}
		if (line.startsWith("+")) {
			current.add++;
			current.rows.push({ cls: "add", ln: String(newLine++), text: line });
		} else if (line.startsWith("-")) {
			current.del++;
			current.rows.push({ cls: "del", ln: "-", text: line });
		} else if (line.length > 0) {
			current.rows.push({ cls: "", ln: String(newLine++), text: line });
		}
	}
	return sections.map((sec) => `
		<div class="ws-diff-file">
			<div class="ws-diff-file-head">
				<span class="ws-diff-file-path" title="${esc(sec.path)}">${esc(sec.path)}</span>
				<span class="ws-diff-file-stats">
					<span class="ws-stat-add">+${sec.add}</span>
					<span class="ws-stat-del">-${sec.del}</span>
					<button type="button" class="ws-mini-btn" data-copy-path="${esc(sec.path)}">复制路径</button>
				</span>
			</div>
			<div class="ws-diff-lines">${sec.rows.map((r) => `<div class="ws-diff-row ${r.cls}"><span class="ws-diff-ln">${esc(r.ln)}</span><span>${esc(r.text)}</span></div>`).join("")}</div>
		</div>`).join("");
}

function renderDraft() {
	const box = $("#wsDraftContainer");
	if (!state.selectedChangeId) {
		box.innerHTML = `<div class="ws-diff-placeholder">请先选择一个改动分支</div>`;
		return;
	}
	const d = state.selectedDraft;
	if (!d) {
		box.innerHTML = `<div class="ws-diff-placeholder">正在生成提交与 PR 草稿…</div>`;
		return;
	}
	box.innerHTML = `
		<div class="ws-draft-block">
			<div class="ws-draft-head"><span>Commit Message</span><button type="button" class="ws-mini-btn" data-copy-draft="commit">复制</button></div>
			<pre class="ws-draft-pre">${esc(d.commitMessage)}</pre>
		</div>
		<div class="ws-draft-block">
			<div class="ws-draft-head"><span>PR 描述 (${esc(d.prTitle)})</span><button type="button" class="ws-mini-btn" data-copy-draft="pr">复制</button></div>
			<pre class="ws-draft-pre">${esc(d.prBody)}</pre>
		</div>
		<div class="ws-draft-block">
			<div class="ws-draft-head"><span>GitHub CLI 命令</span><button type="button" class="ws-mini-btn" data-copy-draft="gh">复制</button></div>
			<pre class="ws-draft-pre">${esc(d.ghCommand)}</pre>
		</div>`;
}

async function loadDraft(id) {
	try {
		state.selectedDraft = await getJson(`/api/changes/${encodeURIComponent(id)}/draft`);
		if (state.reviewTab === "draft") renderDraft();
	} catch (err) {
		$("#wsDraftContainer").innerHTML = `<div class="ws-diff-placeholder">草稿加载失败：${esc(err.message)}</div>`;
	}
}

function renderReview() {
	const d = state.selectedDetail;
	const ch = d?.change;
	if (!ch) {
		$("#wsReviewTitle").textContent = "改动审阅";
		$("#wsReviewSub").textContent = "点击左侧改动或竞速候选查看客观 Diff";
		$("#wsReviewStatus").hidden = true;
		$("#wsReviewMeta").hidden = true;
		$("#wsReviewTabs").hidden = true;
		$("#wsReviewActions").hidden = true;
		$("#wsReviseBox").hidden = true;
		$("#wsDiffContainer").innerHTML = `<div class="ws-diff-placeholder">选择任意分支改动后，这里会按文件呈现带行号的客观 Git Diff；确认无误后通过安全闸门合并。</div>`;
		return;
	}
	$("#wsReviewTitle").textContent = `改动 #${ch.id}`;
	$("#wsReviewSub").textContent = `${ch.agent}${ch.model ? ` · ${ch.model}` : ""} · ${ch.branch}`;
	const pill = $("#wsReviewStatus");
	pill.hidden = false;
	pill.dataset.s = ch.status;
	pill.textContent = ch.status;
	const meta = $("#wsReviewMeta");
	meta.hidden = false;
	const ver = ch.verification ? ` · 验收=${ch.verification.passed ? "通过" : "未通过"}` : "";
	meta.innerHTML = `<div><strong>任务：</strong>${esc(short(ch.task, 140))}</div><div class="mono">文件=${ch.files?.length ?? 0} (<span class="ws-stat-add">+${ch.add}</span> / <span class="ws-stat-del">-${ch.del}</span>)${esc(ver)}</div>`;
	$("#wsReviewTabs").hidden = false;
	$("#wsDiffContainer").innerHTML = renderStructuredDiff(d.diff?.text ?? "");
	if (state.reviewTab === "draft") renderDraft();
	const actionable = ch.status === "pending" || ch.status === "conflict";
	$("#wsReviewActions").hidden = !actionable;
	if (!actionable) $("#wsReviseBox").hidden = true;
}

async function openChange(id) {
	if (!id) return;
	if (state.reviewCollapsed) {
		state.reviewCollapsed = false;
		$("#wsShell").classList.remove("review-collapsed");
	}
	const changed = state.selectedChangeId !== id;
	state.selectedChangeId = id;
	if (changed) state.selectedDraft = null;
	renderSide();
	try {
		state.selectedDetail = await getJson(`/api/workbench/changes/${encodeURIComponent(id)}`);
		renderReview();
		if (state.reviewTab === "draft" && !state.selectedDraft) void loadDraft(id);
	} catch (err) {
		toast(`读取改动失败：${err.message}`);
	}
}

async function refreshAll() {
	const [st, wb, conv] = await Promise.all([
		getJson("/api/state").catch(() => null),
		getJson("/api/workbench/snapshot").catch(() => null),
		getJson("/api/conversations").catch(() => null),
	]);
	if (st) {
		state.appState = st;
		setAgentLabels(st.agents);
	}
	if (wb) {
		state.changes = wb.changes ?? [];
		state.cards = wb.cards ?? [];
		if (!state.selectedChangeId) {
			const firstPending = state.changes.find((c) => c.status === "pending" || c.status === "conflict") ?? state.changes[0];
			if (firstPending) void openChange(firstPending.id);
		} else {
			void openChange(state.selectedChangeId);
		}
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
}

function connectSSE() {
	const es = new EventSource("/api/events");
	es.addEventListener("open", () => { state.connected = true; renderTopbar(); });
	es.addEventListener("error", () => { state.connected = false; renderTopbar(); });
	es.addEventListener("snapshot", (e) => {
		const snap = JSON.parse(e.data);
		state.items = snap.items ?? [];
		state.live = snap.live ?? state.live;
		if (snap.conversation?.id) setConversationScope(snap.conversation.id);
		void refreshAll();
	});
	es.addEventListener("items", (e) => {
		const fresh = JSON.parse(e.data);
		const known = new Set(state.items.map((x) => x.id));
		for (const item of fresh) if (!known.has(item.id)) state.items.push(item);
		renderFeed();
	});
	es.addEventListener("live", (e) => {
		state.live = JSON.parse(e.data);
		renderTopbar();
		renderFeed();
	});
	es.addEventListener("change", () => { void refreshAll(); });
	es.addEventListener("workbench_card", (e) => {
		const card = JSON.parse(e.data);
		state.cards = [card, ...state.cards].slice(0, 40);
		renderTopbar();
		renderFeed();
	});
}

// Command Palette
function buildCommands() {
	const items = [
		{ label: "切换视图：对话与决策流", hint: "feed", run: () => setCenterTab("feed") },
		{ label: "切换视图：任务分工板", hint: "tasks", run: () => setCenterTab("tasks") },
		{ label: "打开核心能力指南（了解 Lemma 机制）", hint: "guide", run: () => setCenterTab("capabilities") },
		{ label: "切换模式：智能路由 (Auto Route)", hint: "Alt+1", run: () => { setCenterTab("feed"); setMode("auto"); } },
		{ label: "切换模式：单跳快路 (Fast Path)", hint: "Alt+2", run: () => { setCenterTab("feed"); setMode("fast"); } },
		{ label: "切换模式：并行 Best-of-N 竞速 (Race)", hint: "Alt+3", run: () => { setCenterTab("feed"); setMode("race"); } },
		{ label: "切换模式：全量 DAG 编排 (Orchestrate)", hint: "Alt+4", run: () => { setCenterTab("feed"); setMode("orchestrate"); } },
		{ label: "展开/收起右侧 Diff 审阅面板", hint: "toggle", run: () => $("#wsToggleReview").click() },
		{ label: "切换明暗主题", hint: "theme", run: () => $("#wsThemeBtn").click() },
		{ label: "新建独立对话会话", hint: "new", run: () => $("#wsNewConvBtn").click() },
		{ label: "重置模型上下文", hint: "reset", run: () => $("#wsResetBtn").click() },
		{ label: "查看上下文透视 (/context)", hint: "context", run: () => void openContextDialog() },
		{ label: "分叉当前会话 (/fork)", hint: "fork", run: () => void triggerFork() },
		{ label: "导出可移植会话 (Markdown)", hint: "export md", run: () => triggerExport("md") },
		{ label: "导出可移植会话 (JSON)", hint: "export json", run: () => triggerExport("json") },
		{ label: "打开只读运营后台", hint: "/", run: () => { location.href = "/"; } },
	];
	for (const ch of state.changes.slice(0, 8)) {
		items.push({ label: `审阅改动 #${ch.id} (${ch.agent} · ${ch.status})`, hint: `+${ch.add}/-${ch.del}`, run: () => void openChange(ch.id) });
	}
	return items;
}

function renderPalette() {
	const q = $("#wsCmdInput").value.trim().toLowerCase();
	const filtered = buildCommands().filter((c) => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q));
	if (state.cmdIndex >= filtered.length) state.cmdIndex = Math.max(0, filtered.length - 1);
	const list = $("#wsCmdList");
	list.innerHTML = filtered.length
		? filtered.map((c, idx) => `<button type="button" class="ws-cmd-item ${idx === state.cmdIndex ? "active" : ""}" data-cmd-idx="${idx}"><span>${esc(c.label)}</span><span>${esc(c.hint)}</span></button>`).join("")
		: `<div class="ws-diff-placeholder">没有匹配的命令</div>`;
	list._cmds = filtered;
}

function openPalette() {
	const dlg = $("#wsCmdPalette");
	$("#wsCmdInput").value = "";
	state.cmdIndex = 0;
	renderPalette();
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	$("#wsCmdInput").focus();
}

async function openContextDialog() {
	const dlg = $("#wsContextDialog");
	const body = $("#wsCtxBody");
	body.innerHTML = `<div class="ws-diff-placeholder">正在读取上下文构成…</div>`;
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	try {
		const res = await fetch("/api/workbench/context");
		const snap = await res.json();
		if (!res.ok) throw new Error(snap.error || "读取失败");
		const cacheText = snap.cache.hitRate !== null
			? `${snap.cache.hitRate}%（读缓存 ${snap.cache.cacheReadTokens} / 新输入 ${snap.cache.inputTokens} / 写缓存 ${snap.cache.cacheWriteTokens}）`
			: `暂无缓存命中（新输入 ${snap.cache.inputTokens} / 输出 ${snap.cache.outputTokens}）`;
		body.innerHTML = `
			<div class="ws-ctx-grid mono">
				<div class="ws-ctx-row"><span>会话 / 模型</span><strong>CID:${esc(snap.conversationId)} · ${esc(snap.model)} (${esc(snap.profile)})</strong></div>
				<div class="ws-ctx-row"><span>工具前缀</span><strong>常驻 ${snap.tools.activeCount} 个 · 延迟待载 ${snap.tools.deferredCount} 个</strong></div>
				<div class="ws-ctx-row"><span>项目文档</span><strong>GOAL ${snap.projectDocs.goalChars} 字 · 分工 ${snap.projectDocs.boardTasks} 项 · HANDOFF ${snap.projectDocs.handoffChars} 字</strong></div>
				<div class="ws-ctx-row"><span>活跃对话</span><strong>${snap.transcript.activeEntries} 条（用户 ${snap.transcript.userTurns} · 总控 ${snap.transcript.assistantTurns} · 工具 ${snap.transcript.toolResults}）≈ ${snap.transcript.estimatedTokens} tok</strong></div>
				<div class="ws-ctx-row"><span>Prompt Cache</span><strong>${esc(cacheText)}</strong></div>
				<div class="ws-ctx-row"><span>花费 / 改动</span><strong>$${Number(snap.cache.spentUsd).toFixed(4)}${snap.cache.limitUsd ? ` / $${Number(snap.cache.limitUsd).toFixed(2)}` : ""} · 待审分支 ${snap.pendingChanges.length} 项</strong></div>
			</div>
		`;
	} catch (err) {
		body.innerHTML = `<div class="ws-diff-placeholder">${esc(err instanceof Error ? err.message : String(err))}</div>`;
	}
}

async function triggerFork() {
	try {
		const res = await fetch("/api/workbench/fork", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ switchToFork: false }),
		});
		const data = await res.json();
		if (!res.ok) throw new Error(data.error || "分叉失败");
		toast(`已分叉新分支 CID:${data.toId}（锚点 #${data.entryId}）`);
	} catch (err) {
		toast(err instanceof Error ? err.message : String(err), "err");
	}
}

function triggerExport(format = "md") {
	const a = document.createElement("a");
	a.href = `/api/workbench/export?format=${encodeURIComponent(format)}`;
	a.download = `lemma-session.${format}`;
	document.body.append(a);
	a.click();
	a.remove();
	toast(`正在导出 ${format.toUpperCase()} 会话记录`);
}
$("#wsCacheMeter")?.addEventListener("click", () => void openContextDialog());
$("#wsCtxCloseBtn")?.addEventListener("click", () => $("#wsContextDialog").close());
$("#wsCtxForkBtn")?.addEventListener("click", () => void triggerFork());
$("#wsContextDialog")?.addEventListener("click", (e) => {
	if (e.target === $("#wsContextDialog")) $("#wsContextDialog").close();
});
$("#wsExportBtn").addEventListener("click", () => triggerExport("md"));
$("#wsCmdBtn").addEventListener("click", openPalette);
$("#wsCmdInput").addEventListener("input", () => { state.cmdIndex = 0; renderPalette(); });
$("#wsCmdList").addEventListener("click", (e) => {
	const btn = e.target instanceof Element ? e.target.closest("[data-cmd-idx]") : null;
	if (!btn) return;
	const cmd = $("#wsCmdList")._cmds?.[Number(btn.dataset.cmdIdx)];
	$("#wsCmdPalette").close();
	cmd?.run();
});
$("#wsCmdPalette").addEventListener("click", (e) => {
	if (e.target === $("#wsCmdPalette")) $("#wsCmdPalette").close();
});

// UI & Keyboard Bindings
$("#wsCenterTabs").addEventListener("click", (e) => {
	const btn = e.target instanceof Element ? e.target.closest("[data-center-tab]") : null;
	if (btn) setCenterTab(btn.dataset.centerTab);
});
$("#wsReviewTabs").addEventListener("click", (e) => {
	const btn = e.target instanceof Element ? e.target.closest("[data-review-tab]") : null;
	if (btn) setReviewTab(btn.dataset.reviewTab);
});
$("#wsPipeline").addEventListener("click", (e) => {
	const btn = e.target instanceof Element ? e.target.closest("[data-jump-cap]") : null;
	if (!btn) return;
	setCenterTab("capabilities");
	const card = $(`#cap-${btn.dataset.jumpCap}`);
	card?.scrollIntoView({ behavior: "smooth", block: "center" });
});
$("#wsProfileSelect").addEventListener("change", async (e) => {
	const profile = e.target.value;
	try {
		await post("/api/profile", { profile });
		toast(`已切换研发档位为 ${profile}`);
		await refreshAll();
	} catch (err) {
		toast(`切换失败：${err.message}`);
	}
});
$("#wsThemeBtn").addEventListener("click", () => {
	applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});
$("#wsToggleReview").addEventListener("click", () => {
	state.reviewCollapsed = !state.reviewCollapsed;
	$("#wsShell").classList.toggle("review-collapsed", state.reviewCollapsed);
});
$("#wsModes").addEventListener("click", (e) => {
	const btn = e.target instanceof Element ? e.target.closest(".ws-mode") : null;
	if (btn) setMode(btn.dataset.mode);
});
$("#wsRacePicks").addEventListener("change", (e) => {
	const cb = e.target instanceof HTMLInputElement ? e.target : null;
	const member = cb?.dataset.raceMember;
	if (!member) return;
	if (cb.checked) {
		if (state.raceSelected.size >= 3) {
			cb.checked = false;
			toast("并行竞速最多同时选 3 个成员");
			return;
		}
		state.raceSelected.add(member);
	} else {
		state.raceSelected.delete(member);
	}
});
$("#wsInput").addEventListener("keydown", (e) => {
	if (e.key === "Enter" && !e.shiftKey) {
		e.preventDefault();
		$("#wsComposer").requestSubmit();
	}
});
$("#wsComposer").addEventListener("submit", async (e) => {
	e.preventDefault();
	const task = $("#wsInput").value.trim();
	if (!task || state.busyRun) return;
	let candidates;
	if (state.mode === "race") {
		const picks = [...state.raceSelected];
		if (picks.length >= 2) candidates = picks.slice(0, 3).map((member) => ({ member }));
	}
	state.busyRun = true;
	renderTopbar();
	try {
		const res = await post("/api/workbench/run", {
			mode: state.mode,
			task,
			blindReview: $("#wsBlindReview").checked,
			member: $("#wsMemberSelect").value || undefined,
			...(candidates ? { candidates } : {}),
		});
		$("#wsInput").value = "";
		setCenterTab("feed");
		await refreshAll();
		const winId = res.outcome?.winner?.changeId ?? res.outcome?.changeId;
		if (winId) await openChange(winId);
		toast("任务执行已受理");
	} catch (err) {
		toast(`执行失败：${err.message}`);
	} finally {
		state.busyRun = false;
		renderTopbar();
	}
});

document.addEventListener("keydown", (e) => {
	if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
		e.preventDefault();
		openPalette();
		return;
	}
	if (e.altKey && ["1", "2", "3", "4"].includes(e.key)) {
		e.preventDefault();
		setCenterTab("feed");
		setMode(["auto", "fast", "race", "orchestrate"][Number(e.key) - 1]);
		return;
	}
	const dlg = $("#wsCmdPalette");
	if (dlg.open) {
		const cmds = $("#wsCmdList")._cmds ?? [];
		if (e.key === "ArrowDown" && cmds.length) {
			e.preventDefault();
			state.cmdIndex = (state.cmdIndex + 1) % cmds.length;
			renderPalette();
		} else if (e.key === "ArrowUp" && cmds.length) {
			e.preventDefault();
			state.cmdIndex = (state.cmdIndex - 1 + cmds.length) % cmds.length;
			renderPalette();
		} else if (e.key === "Enter" && cmds[state.cmdIndex]) {
			e.preventDefault();
			dlg.close();
			cmds[state.cmdIndex].run();
		}
	}
});

document.addEventListener("click", async (e) => {
	const target = e.target instanceof Element ? e.target : null;
	const copyBtn = target?.closest("[data-copy-path]");
	if (copyBtn) {
		void copy(copyBtn.getAttribute("data-copy-path"));
		return;
	}
	const copyDraftBtn = target?.closest("[data-copy-draft]");
	if (copyDraftBtn && state.selectedDraft) {
		const kind = copyDraftBtn.getAttribute("data-copy-draft");
		const txt = kind === "commit" ? state.selectedDraft.commitMessage : kind === "pr" ? state.selectedDraft.prBody : state.selectedDraft.ghCommand;
		if (txt) void copy(txt);
		return;
	}
	const capBtn = target?.closest("[data-try-cap]");
	if (capBtn) {
		const cap = CAPABILITIES.find((c) => c.id === capBtn.getAttribute("data-try-cap"));
		if (cap) {
			setCenterTab("feed");
			setMode(cap.mode);
			$("#wsBlindReview").checked = cap.blind;
			$("#wsInput").value = cap.prompt;
			$("#wsInput").focus();
		}
		return;
	}
	const presetBtn = target?.closest("[data-preset]");
	if (presetBtn) {
		const preset = PRESETS[presetBtn.getAttribute("data-preset")];
		if (preset) {
			setMode(preset.mode);
			$("#wsBlindReview").checked = preset.blind;
			$("#wsInput").value = preset.prompt;
			$("#wsInput").focus();
		}
		return;
	}
	const chBtn = target?.closest("[data-change], [data-open-change]");
	if (chBtn) {
		const id = chBtn.getAttribute("data-change") || chBtn.getAttribute("data-open-change");
		if (id) void openChange(id);
		return;
	}
	const convBtn = target?.closest("[data-conv]");
	if (convBtn) {
		const id = convBtn.getAttribute("data-conv");
		if (!id || id === state.conversation) return;
		try {
			await post(`/api/conversations/${encodeURIComponent(id)}/select`, {});
			location.reload();
		} catch (err) { toast(`切换失败：${err.message}`); }
	}
});

$("#wsNewConvBtn").addEventListener("click", async () => {
	const title = prompt("新会话名称（可留空）") ?? "";
	try {
		await post("/api/conversations", { title });
		location.reload();
	} catch (err) { toast(`创建失败：${err.message}`); }
});
$("#wsStopBtn").addEventListener("click", async () => {
	try { await post("/api/abort", {}); toast("已发送中止请求"); } catch (err) { toast(err.message); }
});
$("#wsResetBtn").addEventListener("click", async () => {
	const ok = await confirmDialog({ title: "重置上下文", message: "清空当前对话模型上下文并保留所有改动与历史记录？", confirmText: "重置" });
	if (!ok) return;
	try { await post("/api/reset", {}); toast("上下文已重置"); } catch (err) { toast(err.message); }
});
$("#wsApplyBtn").addEventListener("click", async () => {
	if (!state.selectedChangeId) return;
	const ok = await confirmDialog({ title: `确认合并 #${state.selectedChangeId}`, message: "将此隔离分支的客观改动合并到主工作区（不会自动 git commit）。", confirmText: "确认合并" });
	if (!ok) return;
	try {
		const r = await post(`/api/changes/${encodeURIComponent(state.selectedChangeId)}/apply`, {});
		toast(r.message || "已合并到主目录");
		await refreshAll();
	} catch (err) { toast(`合并失败：${err.message}`); }
});
$("#wsDropBtn").addEventListener("click", async () => {
	if (!state.selectedChangeId) return;
	const ok = await confirmDialog({ title: `丢弃分支 #${state.selectedChangeId}`, message: "永久删除该隔离 worktree 与改动分支？", confirmText: "确认丢弃", danger: true });
	if (!ok) return;
	try {
		const r = await post(`/api/changes/${encodeURIComponent(state.selectedChangeId)}/drop`, {});
		toast(r.message || "已丢弃");
		state.selectedChangeId = null;
		state.selectedDetail = null;
		state.selectedDraft = null;
		await refreshAll();
		renderReview();
	} catch (err) { toast(`操作失败：${err.message}`); }
});
$("#wsReviseBtn").addEventListener("click", () => {
	const box = $("#wsReviseBox");
	box.hidden = !box.hidden;
	if (!box.hidden) $("#wsReviseInput").focus();
});
$("#wsReviseSubmit").addEventListener("click", async () => {
	if (!state.selectedChangeId) return;
	const note = $("#wsReviseInput").value.trim();
	if (!note) { toast("请先输入返工意见"); return; }
	try {
		await post(`/api/changes/${encodeURIComponent(state.selectedChangeId)}/revise`, { note, comments: [] });
		$("#wsReviseInput").value = "";
		$("#wsReviseBox").hidden = true;
		toast("已发送返工意见给内核调度");
	} catch (err) { toast(`打回失败：${err.message}`); }
});

connectSSE();
