// 线程与工作树视图：隔离 worktree、分支归属、改动规模、竞速/盲审证据与人工合入入口。
import { $, AGENT_LABEL, ago, esc, short } from "./util.js";
import { state } from "./workspace-state.js";

export const WORKTREE_STATUS_PRIORITY = { running: 0, pending: 1, conflict: 2, applied: 3, dropped: 4, empty: 5 };
export const WORKTREE_STATUS_LABEL = { running: "执行中", pending: "待审阅", applied: "已合入", conflict: "有冲突", dropped: "已丢弃", empty: "无改动" };
const STATUS_TONE = { running: "info", pending: "info", applied: "ok", conflict: "warn", dropped: "bad", empty: "muted" };
const REVIEW_VERDICT_LABEL = { accept: "盲审通过", rework: "盲审返工", block: "盲审阻塞", skipped: "盲审跳过" };
const PROFILE_LABEL = { economy: "经济", strict: "严格", overnight: "长任务" };

function baseName(dir) {
	if (!dir) return "未加载仓库";
	const clean = String(dir).replace(/[\\/]+$/, "");
	return clean.split(/[\\/]/).pop() || clean;
}

function shortSha(value) {
	return String(value ?? "").slice(0, 7) || "—";
}

/** 汇总当前对话的工作树/分支/证据（纯函数，便于单测）。 */
export function buildWorktreeOverview(source) {
	const appState = source?.appState ?? {};
	const changes = Array.isArray(source?.changes) ? source.changes : [];
	const cards = Array.isArray(source?.cards) ? source.cards : [];
	const conversationId = source?.conversation ?? "default";
	const conversationTitle = (Array.isArray(source?.conversations) ? source.conversations : []).find((item) => item.id === conversationId)?.title || "新对话";
	const enriched = changes.map((ch) => {
		const reviewCard = cards.find((card) => card.kind === "blind_review" && card.changeId === ch.id)
			?? cards.find((card) => card.kind === "blind_review" && !card.changeId && ch.status === "pending");
		const raceCard = cards.find((card) => card.kind === "race" && (card.winnerChangeId === ch.id || (Array.isArray(card.candidates) && card.candidates.some((cand) => cand.changeId === ch.id))));
		const raceCandidate = raceCard && Array.isArray(raceCard.candidates) ? raceCard.candidates.find((cand) => cand.changeId === ch.id) : null;
		const raceLabel = raceCard
			? (raceCard.winnerChangeId === ch.id ? "竞速胜出" : raceCandidate?.dropped ? "竞速落选" : "竞速候选")
			: "";
		return {
			...ch,
			statusLabel: WORKTREE_STATUS_LABEL[ch.status] ?? ch.status,
			statusTone: STATUS_TONE[ch.status] ?? "muted",
			agentLabel: AGENT_LABEL[ch.agent] ?? ch.agent,
			shortBase: shortSha(ch.base),
			shortHead: shortSha(ch.head),
			actionable: ch.status === "pending" || ch.status === "conflict",
			raceLabel,
			raceCardPresent: Boolean(raceCard),
			reviewLabel: reviewCard ? (REVIEW_VERDICT_LABEL[reviewCard.verdict] ?? `盲审 ${reviewCard.verdict ?? ""}`) : "",
			reviewCardPresent: Boolean(reviewCard),
			verificationLabel: ch.verification ? (ch.verification.passed ? "验收通过" : "验收未通过") : "",
			verificationTone: ch.verification ? (ch.verification.passed ? "ok" : "bad") : "muted",
		};
	});
	const sorted = [...enriched].sort((a, b) => (WORKTREE_STATUS_PRIORITY[a.status] ?? 9) - (WORKTREE_STATUS_PRIORITY[b.status] ?? 9) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
	const counts = { total: sorted.length, running: 0, pending: 0, conflict: 0, applied: 0, dropped: 0, empty: 0, actionable: 0 };
	let add = 0;
	let del = 0;
	let files = 0;
	for (const ch of sorted) {
		if (counts[ch.status] !== undefined) counts[ch.status]++;
		if (ch.status === "pending" || ch.status === "conflict") counts.actionable++;
		add += Number(ch.add ?? 0);
		del += Number(ch.del ?? 0);
		files += Number(ch.filesCount ?? (Array.isArray(ch.files) ? ch.files.length : 0));
	}
	return {
		projectName: baseName(appState.workdir),
		workdir: appState.workdir ?? "",
		profile: appState.profile ?? "economy",
		profileLabel: PROFILE_LABEL[appState.profile] ?? (appState.profile ?? "economy"),
		conversationId,
		conversationTitle,
		changes: sorted,
		counts,
		totals: { add, del, files },
	};
}

function worktreeCardHtml(ch) {
	const actions = [
		`<button type="button" class="ws-btn${ch.actionable ? " ws-btn-primary" : ""}" data-open-change="${esc(ch.id)}">审阅 Diff</button>`,
		ch.path ? `<button type="button" class="ws-mini-btn" data-copy-path="${esc(ch.path)}" title="复制 worktree 路径">复制路径</button>` : "",
		ch.branch ? `<button type="button" class="ws-mini-btn" data-copy-path="${esc(ch.branch)}" title="复制分支名">复制分支</button>` : "",
	].filter(Boolean).join("");
	const badges = [
		`<span class="ws-res-chip" data-tone="${esc(ch.statusTone)}">${esc(ch.statusLabel)}</span>`,
		ch.verificationLabel ? `<span class="ws-res-chip" data-tone="${esc(ch.verificationTone)}">${esc(ch.verificationLabel)}</span>` : "",
		ch.reviewLabel ? `<span class="ws-res-chip" data-tone="${esc(ch.reviewCardPresent ? "info" : "muted")}">${esc(ch.reviewLabel)}</span>` : "",
		ch.raceLabel ? `<span class="ws-res-chip" data-tone="${ch.raceLabel === "竞速落选" ? "muted" : "info"}">${esc(ch.raceLabel)}</span>` : "",
		ch.basedOn ? `<span class="ws-res-chip mono" title="基于改动 #${esc(ch.basedOn)} 开工">基于 #${esc(ch.basedOn)}</span>` : "",
	].filter(Boolean).join("");
	return `<article class="ws-wt-card" data-wt-id="${esc(ch.id)}" data-wt-status="${esc(ch.status)}">
		<header class="ws-wt-head">
			<div class="ws-wt-title">
				<strong class="mono ws-wt-id">#${esc(ch.id)}</strong>
				${badges}
			</div>
			<div class="ws-wt-actions">${actions}</div>
		</header>
		<p class="ws-wt-task">${esc(short(ch.task || "（没有任务说明）", 220))}</p>
		<dl class="ws-wt-meta">
			<div class="ws-wt-meta-wide"><dt>分支</dt><dd class="mono" title="${esc(ch.branch)}">${esc(ch.branch || "—")}</dd></div>
			<div class="ws-wt-meta-wide"><dt>工作树</dt><dd class="mono" title="${esc(ch.path ?? "")}">${esc(ch.path || "—")}</dd></div>
			<div><dt>成员</dt><dd>${esc(ch.agentLabel)}${ch.model ? `<span class="mono ws-wt-model" title="${esc(ch.model)}"> · ${esc(short(ch.model, 28))}</span>` : ""}</dd></div>
			<div><dt>提交</dt><dd class="mono">${esc(ch.shortBase)} → ${esc(ch.shortHead)}</dd></div>
			<div><dt>改动</dt><dd>${Number(ch.filesCount ?? 0)} 文件 <span class="ws-stat-add">+${Number(ch.add ?? 0)}</span>/<span class="ws-stat-del">-${Number(ch.del ?? 0)}</span></dd></div>
			<div><dt>更新</dt><dd>${esc(ago(ch.updatedAt))}</dd></div>
		</dl>
		${ch.message ? `<p class="ws-wt-message">${esc(short(ch.message, 240))}</p>` : ""}
	</article>`;
}

/** 渲染线程与工作树视图（纯函数）。 */
export function renderWorktreesHtml(source) {
	if (!source?.appState) {
		return `<div class="ws-wt-wrap"><div class="ws-diff-placeholder">正在读取线程与工作树…</div></div>`;
	}
	const view = buildWorktreeOverview(source);
	const { counts } = view;
	return `<div class="ws-wt-wrap">
		<header class="ws-wt-header">
			<div>
				<div class="ws-section-kicker">THREADS · WORKTREES · HUMAN GATE</div>
				<h2>线程与工作树</h2>
				<p>每个成员的改动落在独立 Git worktree 与分支中；这里看清归属、提交与证据，由你审阅后确认合入主目录（不会自动 git commit）。</p>
			</div>
			<div class="ws-wt-header-actions">
				<button type="button" class="ws-btn ws-btn-primary" data-worktree-action="new-thread">＋ 新建线程</button>
				<button type="button" class="ws-btn" data-worktree-action="refresh">刷新状态</button>
			</div>
		</header>
		<div class="ws-wt-cards">
			<article class="ws-res-card">
				<span class="ws-res-card-label">主工作区</span>
				<strong class="ws-res-card-value" title="${esc(view.workdir)}">${esc(view.projectName)}</strong>
				<span class="ws-res-card-sub mono" title="${esc(view.workdir)}">${esc(short(view.workdir, 40))}</span>
				<span class="ws-res-card-sub">研发档位：${esc(view.profileLabel)}</span>
			</article>
			<article class="ws-res-card">
				<span class="ws-res-card-label">当前线程</span>
				<strong class="ws-res-card-value" title="${esc(view.conversationTitle)}">${esc(short(view.conversationTitle, 24))}</strong>
				<span class="ws-res-card-sub mono">${esc(view.conversationId)}</span>
				<span class="ws-res-card-sub">独立会话存储 · 可导出 lemma.session.v1</span>
			</article>
			<article class="ws-res-card">
				<span class="ws-res-card-label">隔离工作树</span>
				<strong class="ws-res-card-value">${counts.total} 个</strong>
				<span class="ws-res-card-sub">待审 ${counts.pending} · 冲突 ${counts.conflict} · 执行中 ${counts.running}</span>
				<span class="ws-res-card-sub">已合入 ${counts.applied} · 已丢弃 ${counts.dropped}</span>
			</article>
			<article class="ws-res-card">
				<span class="ws-res-card-label">改动规模</span>
				<strong class="ws-res-card-value">${view.totals.files} 文件</strong>
				<span class="ws-res-card-sub"><span class="ws-stat-add">+${view.totals.add}</span> / <span class="ws-stat-del">-${view.totals.del}</span></span>
				<span class="ws-res-card-sub">等待人工确认：${counts.actionable} 项</span>
			</article>
		</div>
		${view.changes.length
			? `<div class="ws-wt-list">${view.changes.map(worktreeCardHtml).join("")}</div>`
			: `<div class="ws-wt-empty">
				<strong>当前线程还没有隔离工作树</strong>
				<p>发起一次编码任务后，成员会在各自的 worktree 与分支上工作；改动通过右侧 Diff 审阅，由你决定是否合入主目录。</p>
				<div class="ws-wt-empty-actions">
					<button type="button" class="ws-btn ws-btn-primary" data-worktree-action="new-thread">新建线程</button>
				</div>
			</div>`}
	</div>`;
}

/** 仅当内容变化时重绘工作树视图。 */
export function renderWorktrees() {
	const box = $("#wsWorktreesView");
	if (!box) return;
	const html = renderWorktreesHtml(state);
	if (box._lastHtml === html) return;
	box._lastHtml = html;
	box.innerHTML = html;
}
