// 改动审阅：Diff 渲染、折行/已读偏好、行级批注与草稿、打开改动。外壳通过 ui 钩子注入。
import { $, esc, getJson, short, toast } from "./util.js";
import { CHANGE_STATUS_LABEL, state, syncHash, ui } from "./workspace-state.js";
import { formatTime, highlightCode, languageForPath, parseDiffSections } from "./workspace-render.js";

export const DIFF_SPLIT_KEY = "lemma-diff-split";
export const DIFF_WRAP_KEY = "lemma-diff-wrap";
export const DIFF_READ_KEY = "lemma-diff-read";

let loadingChangeId = null;

try { state.diffWrap = localStorage.getItem(DIFF_WRAP_KEY) === "1"; } catch {}
try { state.diffSplit = localStorage.getItem(DIFF_SPLIT_KEY) === "1"; } catch {}
try {
	const raw = JSON.parse(localStorage.getItem(DIFF_READ_KEY) || "{}");
	state.readMarks = new Map(Object.entries(raw).map(([key, paths]) => [key, new Set(Array.isArray(paths) ? paths : [])]));
} catch { state.readMarks = new Map(); }


export function persistReadMarks() {
	try { localStorage.setItem(DIFF_READ_KEY, JSON.stringify(Object.fromEntries([...state.readMarks].map(([key, set]) => [key, [...set]])))); } catch {}
}

export function isFileRead(changeId, path) {
	return Boolean(changeId && state.readMarks.get(changeId)?.has(path));
}

export function syncReadProgress() {
	const box = $("#wsDiffContainer");
	const el = $("#wsReadProgress");
	if (!box || !el) return;
	const files = box.querySelectorAll(".ws-diff-file").length;
	const read = box.querySelectorAll(".ws-diff-file.read").length;
	el.hidden = files === 0;
	el.textContent = files ? `已读 ${read}/${files}` : "";
	el.dataset.done = String(files > 0 && read === files);
}

export function getCommentsFor(changeId) {
	if (!changeId) return [];
	return state.lineComments.get(changeId) ?? [];
}

function splitSections(sec) {
	const out = [];
	let i = 0;
	const rows = sec.rows;
	while (i < rows.length) {
		const row = rows[i];
		if (row.cls === "hunk") { out.push({ kind: "hunk", text: row.text }); i++; continue; }
		if (row.cls === "del") {
			const dels = [];
			const adds = [];
			while (i < rows.length && rows[i].cls === "del") dels.push(rows[i++]);
			while (i < rows.length && rows[i].cls === "add") adds.push(rows[i++]);
			for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push({ kind: "pair", left: dels[k], right: adds[k] });
			continue;
		}
		if (row.cls === "add") { out.push({ kind: "pair", left: null, right: row }); i++; continue; }
		out.push({ kind: "pair", left: row, right: row });
		i++;
	}
	return out;
}

function splitCell(row, lang) {
	if (!row) return `<span class="ws-split-ln"></span><span class="ws-split-code empty"></span>`;
	const hasSign = /^[+\- ]/.test(row.text);
	const sign = hasSign ? row.text[0] : "";
	const code = hasSign ? row.text.slice(1) : row.text;
	return `<span class="ws-split-ln">${esc(row.ln)}</span><span class="ws-split-code ${row.cls}"><span class="ws-diff-sign">${esc(sign)}</span>${highlightCode(code, lang)}</span>`;
}

export function renderSplitDiff(sections, changeId) {
	const jumpEl = $("#wsFileJump");
	if (!sections.length) {
		if (jumpEl) { jumpEl.hidden = true; jumpEl.innerHTML = ""; }
		return `<div class="ws-diff-placeholder">（当前没有文件文本差异）</div>`;
	}
	if (jumpEl) {
		jumpEl.innerHTML = sections.map((sec, idx) => {
			const read = isFileRead(changeId, sec.path);
			const shortName = sec.path.split("/").pop() || sec.path;
			return `<button type="button" class="ws-file-chip ${read ? "read" : ""}" data-jump-file="${idx}" data-jump-path="${esc(sec.path)}" title="${esc(sec.path)}"><span>${esc(shortName)}</span><span class="ws-stat-add">+${sec.add}</span><span class="ws-stat-del">-${sec.del}</span></button>`;
		}).join("");
		jumpEl.hidden = state.reviewTab !== "diff" || sections.length < 1;
	}
	return sections.map((sec, idx) => {
		const read = isFileRead(changeId, sec.path);
		const lang = languageForPath(sec.path);
		const rows = splitSections(sec);
		const body = rows.map((row) => {
			if (row.kind === "hunk") return `<div class="ws-split-row hunk"><span class="ws-split-code hunk">${esc(row.text)}</span></div>`;
			return `<div class="ws-split-row">${splitCell(row.left, lang)}${splitCell(row.right, lang)}</div>`;
		}).join("");
		return `<div class="ws-diff-file ${read ? "read" : ""}" data-file-idx="${idx}" data-file-path="${esc(sec.path)}">
			<div class="ws-diff-file-head" data-toggle-file="${idx}">
				<span class="ws-diff-file-path" title="${esc(sec.path)}">▾ ${esc(sec.path)}</span>
				<span class="ws-diff-file-stats"><span class="ws-stat-add">+${sec.add}</span><span class="ws-stat-del">-${sec.del}</span><button type="button" class="ws-mini-btn ws-diff-read-btn" data-toggle-read="${esc(sec.path)}" aria-pressed="${read}" title="标记该文件已读">${read ? "已读" : "未读"}</button><button type="button" class="ws-mini-btn" data-copy-path="${esc(sec.path)}">复制</button></span>
			</div>
			<div class="ws-diff-lines ws-diff-split">${body}</div>
		</div>`;
	}).join("");
}

export function renderStructuredDiff(diffText, changeId, actionable) {
	const sections = parseDiffSections(diffText);
	const jumpEl = $("#wsFileJump");
	if (!sections.length) {
		jumpEl.hidden = true;
		jumpEl.innerHTML = "";
		return `<div class="ws-diff-placeholder">（当前没有文件文本差异）</div>`;
	}

	jumpEl.innerHTML = sections.map((sec, idx) => {
		const shortName = sec.path.split("/").pop() || sec.path;
		const read = isFileRead(changeId, sec.path);
		return `<button type="button" class="ws-file-chip ${read ? "read" : ""}" data-jump-file="${idx}" data-jump-path="${esc(sec.path)}" title="${esc(sec.path)}">
			<span>${esc(shortName)}</span>
			<span class="ws-stat-add">+${sec.add}</span><span class="ws-stat-del">-${sec.del}</span>
		</button>`;
	}).join("");
	jumpEl.hidden = state.reviewTab !== "diff" || sections.length < 1;

	const comments = getCommentsFor(changeId);
	return sections.map((sec, idx) => {
		const read = isFileRead(changeId, sec.path);
		return `
		<div class="ws-diff-file ${read ? "read" : ""}" data-file-idx="${idx}" data-file-path="${esc(sec.path)}">
			<div class="ws-diff-file-head" data-toggle-file="${idx}">
				<span class="ws-diff-file-path" title="${esc(sec.path)}">▾ ${esc(sec.path)}</span>
				<span class="ws-diff-file-stats">
					<span class="ws-stat-add">+${sec.add}</span>
					<span class="ws-stat-del">-${sec.del}</span>
					<button type="button" class="ws-mini-btn ws-diff-read-btn" data-toggle-read="${esc(sec.path)}" aria-pressed="${read}" title="标记该文件已读">${read ? "已读" : "未读"}</button>
					<button type="button" class="ws-mini-btn" data-copy-path="${esc(sec.path)}">复制</button>
				</span>
			</div>
			<div class="ws-diff-lines">${sec.rows.map((r) => {
				const canComment = actionable && r.lineNum !== null;
				const matched = canComment ? comments.filter((c) => c.file === sec.path && c.line === r.lineNum) : [];
				const isDrafting = canComment && state.draftingComment?.file === sec.path && state.draftingComment?.line === r.lineNum;
				const commentCards = matched.map((c) => `
					<div class="ws-line-comment-card">
						<span><strong class="mono">L${c.line}</strong> ${esc(c.note)}</span>
						<button type="button" class="ws-mini-btn" data-del-comment="${esc(c.id)}">移除</button>
					</div>`).join("");
				const draftForm = isDrafting ? `
					<form class="ws-line-comment-form" data-comment-form="1">
						<input type="text" id="wsLineCommentInput" placeholder="针对 ${esc(sec.path)}:${r.lineNum} 写一条修改意见…" autocomplete="off" />
						<button type="submit" class="ws-btn ws-btn-primary">添加</button>
						<button type="button" class="ws-mini-btn" data-cancel-comment="1">取消</button>
					</form>` : "";
				const lang = languageForPath(sec.path);
				const hasSign = r.cls !== "hunk" && /^[+\- ]/.test(r.text);
				const sign = hasSign ? r.text[0] : "";
				const code = hasSign ? r.text.slice(1) : r.text;
				const codeHtml = r.cls === "hunk" ? esc(r.text) : `<span class="ws-diff-sign">${esc(sign)}</span>${highlightCode(code, lang)}`;
				return `<div class="ws-diff-row ${r.cls}">
					<span class="ws-diff-ln">${canComment ? `<button type="button" class="ws-line-add-btn" data-add-comment-file="${esc(sec.path)}" data-add-comment-line="${r.lineNum}" title="在此行添加批注">+</button>` : ""}${esc(r.ln)}</span>
					<span class="ws-diff-code">${codeHtml}</span>
				</div>${commentCards}${draftForm}`;
			}).join("")}</div>
		</div>`;
	}).join("");
}

export function renderRaceSwitcher(changeId) {
	const box = $("#wsRaceSwitcher");
	const raceCard = state.cards.find((c) => c.kind === "race" && (c.candidates ?? []).some((cand) => cand.changeId === changeId));
	if (!raceCard) {
		box.hidden = true;
		box.innerHTML = "";
		return;
	}
	const cands = (raceCard.candidates ?? []).filter((c) => c.changeId);
	if (cands.length < 2) {
		box.hidden = true;
		box.innerHTML = "";
		return;
	}
	box.hidden = false;
	box.innerHTML = `<span class="ws-muted mono">竞速候选：</span>${cands.map((cand, idx) => {
		const isWin = raceCard.winnerChangeId && cand.changeId === raceCard.winnerChangeId;
		const active = cand.changeId === changeId;
		return `<button type="button" class="ws-race-tab ${active ? "active" : ""}" data-open-change="${esc(cand.changeId)}">
			<span>${isWin ? "★" : `#${idx + 1}`} ${esc(cand.member)}</span>
			<span class="mono">+${cand.add}/-${cand.del}</span>
		</button>`;
	}).join("")}`;
}

export function renderDraft() {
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

export async function loadDraft(id) {
	try {
		state.selectedDraft = await getJson(`/api/changes/${encodeURIComponent(id)}/draft`);
		if (state.reviewTab === "draft") renderDraft();
	} catch (err) {
		$("#wsDraftContainer").innerHTML = `<div class="ws-diff-placeholder">草稿加载失败：${esc(err.message)}</div>`;
	}
}

export function updateReviseUI(changeId, actionable) {
	const comments = getCommentsFor(changeId);
	const reviseBtn = $("#wsReviseBtn");
	const summary = $("#wsReviseSummary");
	reviseBtn.textContent = comments.length ? `打包打回 (${comments.length} 条批注)` : "打回修改";
	if (comments.length && actionable) {
		summary.hidden = false;
		summary.textContent = `已暂存 ${comments.length} 条行级批注，点击「发送返工」将连同文件行号一并交给内核修复。`;
		$("#wsReviseBox").hidden = false;
	} else {
		summary.hidden = true;
		if (!actionable) $("#wsReviseBox").hidden = true;
	}
}

export function renderReview() {
	const d = state.selectedDetail;
	const ch = d?.change;
	if (!ch) {
		$("#wsReviewTitle").textContent = "改动审阅";
		$("#wsReviewSub").textContent = "选择左侧分支或竞速候选查看客观 Diff";
		$("#wsReviewStatus").hidden = true;
		$("#wsRaceSwitcher").hidden = true;
		$("#wsReviewMeta").hidden = true;
		$("#wsReviewTabs").hidden = true;
		$("#wsFileJump").hidden = true;
		$("#wsReviewActions").hidden = true;
		$("#wsReviseBox").hidden = true;
		$("#wsDiffContainer").innerHTML = `<div class="ws-diff-placeholder">选择任意隔离分支后，这里会按文件呈现带行号的客观 Git Diff；支持悬停行号添加行级批注并打包打回返工。</div>`;
		return;
	}
	$("#wsReviewTitle").textContent = `改动 #${ch.id}`;
	$("#wsReviewSub").textContent = `${ch.agent}${ch.model ? ` · ${ch.model}` : ""} · ${ch.branch}`;
	const pill = $("#wsReviewStatus");
	pill.hidden = false;
	pill.dataset.s = ch.status;
	pill.textContent = CHANGE_STATUS_LABEL[ch.status] ?? ch.status;

	renderRaceSwitcher(ch.id);

	const meta = $("#wsReviewMeta");
	meta.hidden = false;
	const ver = ch.verification ? ` · 验收 ${ch.verification.passed ? "PASS" : "FAIL"}` : "";
	const worktreeRow = ch.path ? `<div class="ws-review-worktree mono"><span title="${esc(ch.path)}">⌂ ${esc(short(ch.path, 60))}</span><button type="button" class="ws-mini-btn" data-copy-path="${esc(ch.path)}">复制路径</button></div>` : "";
	meta.innerHTML = `<div>${esc(short(ch.task, 140))}</div><div class="mono">文件 ${ch.files?.length ?? 0} (<span class="ws-stat-add">+${ch.add}</span> / <span class="ws-stat-del">-${ch.del}</span>)${esc(ver)}</div>${worktreeRow}`;

	const actionable = ch.status === "pending" || ch.status === "conflict";
	$("#wsReviewTabs").hidden = false;
	const sections = parseDiffSections(d.diff?.text ?? "");
	$("#wsDiffContainer").innerHTML = state.diffSplit ? renderSplitDiff(sections, ch.id) : renderStructuredDiff(d.diff?.text ?? "", ch.id, actionable);
	$("#wsSplitToggle")?.setAttribute("aria-pressed", String(state.diffSplit));
	const hintEl = $("#wsDiffHint");
	if (hintEl) hintEl.textContent = state.diffSplit ? "并排模式：切回统一视图可添加行级批注" : "悬停代码行点击 + 添加行级批注";
	if (state.draftingComment) $("#wsLineCommentInput")?.focus();
	if (state.reviewTab === "draft") renderDraft();
	$("#wsReviewActions").hidden = !actionable;
	$("#wsDiffContainer").classList.toggle("wrap", state.diffWrap);
	$("#wsWrapToggle").setAttribute("aria-pressed", String(state.diffWrap));
	syncReadProgress();
	updateReviseUI(ch.id, actionable);
}

export async function loadChangeDetail(id) {
	if (loadingChangeId === id) return;
	loadingChangeId = id;
	if (!state.selectedDetail || state.selectedDetail.change?.id !== id) {
		$("#wsDiffContainer").innerHTML = renderDiffSkeleton();
		$("#wsReviewActions").hidden = true;
		$("#wsReviewMeta").hidden = true;
		$("#wsFileJump").hidden = true;
	}
	try {
		state.selectedDetail = await getJson(`/api/workbench/changes/${encodeURIComponent(id)}`);
		if (state.selectedChangeId !== id) return;
		renderReview();
		if (state.reviewTab === "draft" && !state.selectedDraft) void loadDraft(id);
		syncHash();
	} catch (err) {
		toast(`读取改动失败：${err.message}`);
	} finally {
		if (loadingChangeId === id) loadingChangeId = null;
	}
}

export async function openChange(id) {
	if (!id) return;
	ui.closeRail?.();
	if (state.teamOpen) ui.setTeamOpen?.(false);
	const changed = state.selectedChangeId !== id;
	state.selectedChangeId = id;
	if (state.reviewCollapsed) ui.toggleReviewCollapsed?.(false);
	if (changed) {
		state.selectedDraft = null;
		state.draftingComment = null;
	}
	ui.renderSide?.();
	await loadChangeDetail(id);
}

export function renderDiffSkeleton() {
	const block = (title) => `<div class="ws-diff-file"><div class="ws-diff-file-head"><span class="ws-diff-file-path">${esc(title)}</span></div><div class="ws-diff-lines"><div class="ws-skeleton" style="padding:10px 12px;">${'<div class="ws-skeleton-line" data-w="90"></div>'.repeat(4)}${'<div class="ws-skeleton-line" data-w="70"></div>'} <div class="ws-skeleton-line" data-w="50"></div></div></div></div>`;
	return `<div class="ws-diff-skeleton">${block("正在加载文件差异…")}${block("…")}</div>`;
}

function currentReviewIndex(list, box) {
	const top = box.getBoundingClientRect().top;
	const firstVisible = list.findIndex((node) => node.getBoundingClientRect().top >= top - 2);
	return firstVisible >= 0 ? firstVisible : 0;
}

// j/k 在文件间跳转；[/] 在 hunk 间跳转。
export function navigateReview(delta, kind = "file") {
	const box = $("#wsDiffContainer");
	if (!box) return;
	const selector = kind === "file" ? ".ws-diff-file" : ".ws-diff-row.hunk";
	const list = [...box.querySelectorAll(selector)];
	if (!list.length) return;
	const index = currentReviewIndex(list, box);
	const target = list[Math.max(0, Math.min(list.length - 1, index + delta))];
	const focus = kind === "file" ? target.querySelector(".ws-diff-file-head") ?? target : target;
	focus.scrollIntoView({ behavior: "smooth", block: kind === "file" ? "start" : "center" });
	target.classList.remove("flash");
	void target.offsetWidth;
	target.classList.add("flash");
}

// c：从当前可见的第一条增删行打开行级批注。
export function startReviewComment() {
	const box = $("#wsDiffContainer");
	if (!box) return;
	const rows = [...box.querySelectorAll(".ws-diff-row.add, .ws-diff-row.del")];
	if (!rows.length) return;
	const top = box.getBoundingClientRect().top;
	const row = rows.find((node) => node.getBoundingClientRect().top >= top - 2) ?? rows[0];
	row.querySelector(".ws-line-add-btn")?.click();
}
