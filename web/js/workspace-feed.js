// Feed 渲染引擎：条目级缓存、SSE 合批、渲染窗口。场景/布局更新通过 ui 钩子由入口注入。
import { $, esc, short } from "./util.js";
import { state, ui } from "./workspace-state.js";
import { feedFingerprint, feedWindowSlice, reconcileFeed } from "./workspace-studio.js";
import { renderCollaborationBrief } from "./workspace-collaboration.js";
import { formatTime, renderCardHtml, renderMarkdownLite, renderToolCallCard } from "./workspace-render.js";
import { renderSetupGuide } from "./workspace-onboarding.js";

export const emptyEl = $("#wsEmpty");

export const feedHtmlCache = new Map();

export let feedCacheUsed = new Set();

export let feedFrame = null;

export let feedFlushTimer = null;

export let feedDirty = false;

export const feedScrollState = { lastScrollAt: 0, lastGrowAt: 0 };



export function renderFeed() {
	feedDirty = false;
	if (feedFlushTimer) { clearTimeout(feedFlushTimer); feedFlushTimer = null; }
	if (feedFrame !== null) return;
	feedFrame = requestAnimationFrame(() => {
		feedFrame = null;
		const startedAt = performance.now();
		renderFeedNow();
		// 仅在调试/自动化中采集渲染耗时（默认关闭，开销可忽略）。
		if (Array.isArray(window.__wsPerfLog)) window.__wsPerfLog.push(performance.now() - startedAt);
	});
}

export function scheduleFeedFlush(delay = 100) {
	feedDirty = true;
	if (feedFlushTimer || document.hidden) return;
	feedFlushTimer = setTimeout(() => {
		feedFlushTimer = null;
		if (!feedDirty) return;
		if (Date.now() - feedScrollState.lastScrollAt < 300) { scheduleFeedFlush(160); return; }
		renderFeed();
	}, delay);
}

export function feedCacheGet(key, fingerprint, build) {
	feedCacheUsed.add(key);
	const hit = feedHtmlCache.get(key);
	if (hit && hit.fp === fingerprint) return hit.html;
	const html = build();
	feedHtmlCache.set(key, { fp: fingerprint, html });
	return html;
}

export const FEED_WINDOW_STEP = 150;

export function visibleFeedItems() {
	return feedWindowSlice(state.items, state.feedWindow).items;
}

export function expandFeedWindow(step = FEED_WINDOW_STEP) {
	const feed = $("#wsFeed");
	const before = feed.scrollHeight;
	state.feedWindow = Math.min(state.items.length, (state.feedWindow || FEED_WINDOW_STEP) + step);
	renderFeed();
	requestAnimationFrame(() => { feed.scrollTop += feed.scrollHeight - before; });
}

export function renderFeedNow() {
	ui.renderScene?.();
	renderSetupGuide();
	feedCacheUsed = new Set();
	const feed = $("#wsFeed");
	if (!state.items.length && !state.connected) {
		const skeleton = document.createElement("div");
		skeleton.className = "ws-skeleton";
		skeleton.style.padding = "24px 22px";
		skeleton.innerHTML = `<div class="ws-skeleton-block"><div class="ws-skeleton-line" data-w="50"></div><div class="ws-skeleton-line" data-w="90"></div><div class="ws-skeleton-line" data-w="70"></div></div><div class="ws-skeleton-block"><div class="ws-skeleton-line" data-w="70"></div><div class="ws-skeleton-line" data-w="90"></div></div>`;
		feed.replaceChildren(skeleton);
		state.feedEmpty = false;
		ui.updateChatLayout?.();
		return;
	}
	const nearBottom = state.centerTab === "feed" && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
	const entries = [];

	// 先按 callId 索引工具返回结果，以便和 assistant.toolCalls 精准配对
	const toolByCallId = new Map();
	const pairedToolItemIds = new Set();
	for (const item of state.items) {
		if (item.type === "tool" && item.callId) toolByCallId.set(item.callId, item);
	}

	const visibleItems = visibleFeedItems();
	const hiddenCount = state.items.length - visibleItems.length;
	if (hiddenCount > 0) {
		entries.push({ at: -Infinity, seq: -1, html: `<button type="button" class="ws-feed-window" data-feed-window="${hiddenCount}">展开更早的 ${hiddenCount} 条消息（当前显示最近 ${visibleItems.length} 条）</button>` });
	}
	for (const item of visibleItems) {
		const ts = formatTime(item.at);
		if (item.type === "user") {
			entries.push({
				at: item.at ?? 0,
				seq: item.id ?? 0,
				html: feedCacheGet(`user:${item.id}`, feedFingerprint(item), () => `<div class="ws-msg user">
					<div class="ws-msg-head"><span>你</span><span class="mono">${esc(ts)}</span></div>
					<div class="ws-msg-body">${esc(item.text)}</div>
				</div>`),
			});
		} else if (item.type === "assistant") {
			const calls = item.toolCalls ?? [];
			const matchedFor = (call) => toolByCallId.get(call.id);
			for (const call of calls) { const paired = matchedFor(call); if (paired) pairedToolItemIds.add(paired.id); }
			const html = feedCacheGet(`assistant:${item.id}`, feedFingerprint(item, matchedFor), () => {
				const toolsHtml = calls.length
					? `<div class="ws-tool-list">${calls.map((call) => {
						const matched = matchedFor(call);
						return renderToolCallCard({
							name: call.name,
							args: call.args,
							resultText: matched?.text,
							isError: matched?.isError,
							status: matched ? "done" : "running",
							open: Boolean(matched?.isError),
						});
					}).join("")}</div>`
					: "";
				const bodyHtml = item.text?.trim() ? `<div class="ws-msg-body ws-md">${renderMarkdownLite(item.text)}</div>` : "";
				const errHtml = item.error ? `<div class="ws-msg-err mono">${esc(item.error)}</div>` : "";
				if (!bodyHtml && !toolsHtml && !errHtml) return "";
				return `<div class="ws-msg assistant">
					<div class="ws-msg-head"><span>Lemma 总调度</span><span class="mono">${esc(ts)}</span></div>
					${bodyHtml}${toolsHtml}${errHtml}
				</div>`;
			});
			if (html) entries.push({ at: item.at ?? 0, seq: item.id ?? 0, html });
		} else if (item.type === "tool" && !pairedToolItemIds.has(item.id)) {
			entries.push({
				at: item.at ?? 0,
				seq: item.id ?? 0,
				html: feedCacheGet(`tool:${item.id}`, feedFingerprint(item), () => renderToolCallCard({
					name: item.name || "tool",
					args: null,
					resultText: item.text,
					isError: item.isError,
					status: "done",
					open: Boolean(item.isError),
				})),
			});
		} else if (item.type === "job") {
			entries.push({
				at: item.at ?? 0,
				seq: item.id ?? 0,
				html: feedCacheGet(`job:${item.id}`, feedFingerprint(item), () => `<article class="ws-job-card">
					<div class="ws-card-head">
						<span class="ws-card-title mono">后台成员回报 · ${esc(item.job)} (${esc(item.agent)})</span>
						<span class="ws-pill" data-tone="${item.status === "done" ? "ok" : item.status === "failed" ? "bad" : "warn"}">${esc(item.status)}</span>
					</div>
					<div class="ws-msg-body ws-md">${renderMarkdownLite(short(item.text ?? "", 1200))}</div>
				</article>`),
			});
		} else if (item.type === "workbench") {
			const modeLabel = item.mode === "race" ? "并行竞速" : item.mode === "auto" ? "智能路由" : "单跳快路";
			const pills = [];
			if (item.race) {
				pills.push(`<span class="ws-pill" data-tone="${item.race.winnerChangeId ? "ok" : "warn"}">🏁 ${item.race.candidatesCount} 路竞速${item.race.winnerChangeId ? ` · 胜出 #${esc(item.race.winnerChangeId)}` : ""}</span>`);
				if (item.race.droppedCount) pills.push(`<span class="ws-pill">自动清理 ${item.race.droppedCount} 路落选</span>`);
			}
			if (item.route) pills.push(`<span class="ws-pill" data-tone="info">🧭 ${esc(item.route)}</span>`);
			if (item.blindReview) {
				const bt = item.blindReview.verdict === "accept" ? "ok" : item.blindReview.verdict === "block" ? "bad" : "warn";
				pills.push(`<span class="ws-pill" data-tone="${bt}">🛡 盲审 ${esc(item.blindReview.verdict.toUpperCase())}${item.blindReview.reworks ? ` · 返工 ${item.blindReview.reworks} 次` : ""}</span>`);
			}
			if (item.member) pills.push(`<span class="ws-pill mono">${esc(item.member)}</span>`);
			const diffBtn = item.changeId ? `<button type="button" class="ws-mini-btn" data-open-change="${esc(item.changeId)}">审阅 Diff #${esc(item.changeId)} →</button>` : "";
			entries.push({
				at: (item.at ?? 0) - 1,
				seq: item.id ?? 0,
				html: feedCacheGet(`workbench-user:${item.id}`, `${item.task}`, () => `<div class="ws-msg user">
					<div class="ws-msg-head"><span>你</span><span class="mono">${esc(ts)}</span></div>
					<div class="ws-msg-body">${esc(item.task)}</div>
				</div>`),
			});
			entries.push({
				at: item.at ?? 0,
				seq: (item.id ?? 0) + 0.5,
				html: feedCacheGet(`workbench-answer:${item.id}`, feedFingerprint(item), () => `<div class="ws-msg assistant">
					<div class="ws-msg-head"><span>Lemma · ${esc(modeLabel)}</span><span class="mono">${esc(ts)}</span></div>
					${pills.length || diffBtn ? `<div class="ws-adv-strip">${pills.join("")}${diffBtn}</div>` : ""}
					<div class="ws-msg-body ws-md">${renderMarkdownLite(item.answer)}</div>
					${item.isError ? `<div class="ws-msg-err mono">执行返回异常，请查看详情或重试</div>` : ""}
				</div>`),
			});
		} else if (item.type === "divider") {
			entries.push({
				at: item.at ?? 0,
				seq: item.id ?? 0,
				html: feedCacheGet(`divider:${item.id}`, feedFingerprint(item), () => `<div class="ws-divider mono">${esc(item.label || "新上下文")}</div>`),
			});
		}
	}

	// 仅在对话流展示高价值的并行竞速对比表与黑盒盲审证据卡，避免重复刷屏底层路由调试卡
	for (const card of state.cards) {
		if (card.kind === "route") continue;
		entries.push({ at: card.at ?? 0, seq: 999999, html: feedCacheGet(`card:${card.kind}:${card.at}`, JSON.stringify(card), () => renderCardHtml(card)) });
	}
	entries.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
	// 请求尚未进入 Durable 记录时，先显示刚发送的消息；持久化或流开始后由真实记录接替。
	if (state.pendingTask && !state.workbenchStream && !state.items.some((item) =>
		(item.type === "user" || item.type === "workbench") &&
		(item.text ?? item.task) === state.pendingTask.task && (item.at ?? 0) >= state.pendingTask.startedAt - 1000)) {
		entries.push({ at: Infinity, seq: 0, html: `<div class="ws-msg user"><div class="ws-msg-head"><span>你</span><span class="mono">${esc(formatTime(state.pendingTask.startedAt))}</span></div><div class="ws-msg-body">${esc(state.pendingTask.task)}</div></div>` });
	}

	// 快路 / 竞速实时流式执行过程（用户输入立刻可见 + 实时成员日志流）
	if (state.workbenchStream && state.workbenchStream.status === "running") {
		const ws = state.workbenchStream;
		const mLabel = ws.mode === "race" ? "并行竞速" : ws.mode === "auto" ? "智能路由" : "单跳快路";
		entries.push({
			at: Infinity,
			seq: Infinity - 2,
			html: `<div class="ws-msg user"><div class="ws-msg-head"><span>你</span><span class="ws-pill" data-tone="info">${esc(mLabel)}</span></div><div class="ws-msg-body">${esc(ws.task)}</div></div>`,
		});
		entries.push({
			at: Infinity,
			seq: Infinity - 1,
			html: renderToolCallCard({
				name: `${mLabel} · 实时执行流`,
				args: null,
				resultText: ws.output || "正在初始化隔离 Worktree 并拉起编码成员…",
				isError: false,
				status: "running",
				open: true,
			}),
		});
	}

	// 实时流式工具调用槽位（展开显示增量输出）
	const activeTools = (state.live?.tools ?? []).filter((slot) => slot.status !== "done");
	for (const slot of activeTools) {
		entries.push({
			at: Infinity,
			seq: Infinity,
			html: renderToolCallCard({
				name: slot.name,
				args: slot.details && typeof slot.details === "object" ? slot.details : null,
				resultText: slot.output || "正在执行中…",
				isError: false,
				status: "running",
				open: true,
			}),
		});
	}

	// 实时流式回答正文（带闪烁光标）
	if (state.live?.partial) {
		entries.push({
			at: Infinity,
			seq: Infinity,
			html: `<div class="ws-msg live">
				<div class="ws-msg-head"><span>Lemma 总调度 · 正在流式输出</span><span class="ws-pill" data-tone="info">STREAM</span></div>
				<div class="ws-msg-body ws-md">${renderMarkdownLite(state.live.partial).replace(/<\/p>\s*$/, "<span class=\"ws-caret\"></span></p>")}</div>
			</div>`,
		});
	} else if (state.busyRun || (state.live?.busy && !activeTools.length)) {
		entries.push({
			at: Infinity,
			seq: Infinity,
			html: `<div class="ws-live-pulse"><span class="ws-dot"></span><span>内核正在推理与隔离 Worktree 调度中…</span></div>`,
		});
	}

	// 排队消息提示
	for (const q of state.live?.inbox ?? []) {
		entries.push({
			at: Infinity,
			seq: Infinity,
			html: `<div class="ws-msg user" style="opacity:0.72;"><div class="ws-msg-head"><span>已排队（${q.mode === "steer" ? "插话" : "随后执行"}）</span></div><div class="ws-msg-body">${esc(q.text)}</div></div>`,
		});
	}

	const collaboration = !state.teamOpen ? renderCollaborationBrief(state) : "";
	if (collaboration) entries.push({ at: Infinity, seq: Infinity, html: collaboration });
	state.feedEmpty = !entries.length;
	ui.updateChatLayout?.();
	if (!entries.length) {
		if (emptyEl) {
			emptyEl.hidden = false;
			feed.replaceChildren(emptyEl);
		}
		return;
	}
	if (emptyEl) emptyEl.hidden = true;
	const loadMoreHtml = state.hasMore
		? `<button type="button" class="ws-load-more" data-load-more="1" ${state.loadingHistory ? "disabled" : ""}>${state.loadingHistory ? "正在加载更早记录…" : "↑ 加载更早的对话记录"}</button>`
		: "";
	for (const key of [...feedHtmlCache.keys()]) {
		if (!feedCacheUsed.has(key)) feedHtmlCache.delete(key);
	}
	reconcileFeed(feed, [
		...(loadMoreHtml ? [{ key: "load-more", html: loadMoreHtml }] : []),
		...entries.map((entry) => ({ key: entry.seq === Infinity ? `live:${entry.html.match(/class="([^"]+)/)?.[1]}` : `entry:${entry.at}:${entry.seq}`, html: entry.html })),
	]);
	if (nearBottom) feed.scrollTop = feed.scrollHeight;
	if (state.centerTab === "feed") { state.feedScrollTop = feed.scrollTop; $("#wsJumpLatest").hidden = nearBottom; }
}
