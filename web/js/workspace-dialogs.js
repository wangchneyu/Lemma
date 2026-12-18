// 对话框与轻量交互：证据/日志/重命名/项目选择/命令面板。外壳通过 ui 钩子注入。
import { $, AGENT_LABEL, confirmDialog, copy, esc, getJson, post, short, toast } from "./util.js";
import { state, ui, applyTheme } from "./workspace-state.js";
import { workspaceHash } from "./workspace-route.js";
import { renderReviewEvidence, renderReviewEvidenceMarkdown } from "./workspace-collaboration.js";
import { renderMarkdownLite } from "./workspace-render.js";
import { highlightText, renderTaskDetail } from "./workspace-studio.js";
import { openChange } from "./workspace-review.js";
import { closeRail, renderSide, renderTopbar, setCenterTab, setMode, toggleReviewCollapsed, toggleReviewFocused } from "./workspace-shell.js";
import { openResourceDialog } from "./workspace-resources.js";

export async function openContextDialog() {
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
				<div class="ws-ctx-row"><span>花费 / 待审</span><strong>$${Number(snap.cache.spentUsd).toFixed(4)}${snap.cache.limitUsd ? ` / $${Number(snap.cache.limitUsd).toFixed(2)}` : ""} · 待审分支 ${snap.pendingChanges.length} 项</strong></div>
			</div>`;
	} catch (err) {
		body.innerHTML = `<div class="ws-diff-placeholder">${esc(err instanceof Error ? err.message : String(err))}</div>`;
	}
}

export async function triggerFork() {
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
		toast(err instanceof Error ? err.message : String(err));
	}
}

export function triggerExport(format = "md") {
	const a = document.createElement("a");
	a.href = `/api/workbench/export?format=${encodeURIComponent(format)}`;
	a.download = `lemma-session.${format}`;
	document.body.append(a);
	a.click();
	a.remove();
	toast(`正在导出 ${format.toUpperCase()} 会话记录`);
}

export async function triggerReset() {
	const ok = await confirmDialog({ title: "重置上下文", message: "清空当前对话模型上下文并保留所有改动与历史记录？", confirmText: "重置" });
	if (!ok) return;
	try { await post("/api/reset", {}); toast("上下文已重置"); } catch (err) { toast(err.message); }
}

export function renderEvidenceDialog() {
	$("#wsEvidenceBody").innerHTML = renderReviewEvidence(state, { ...(state.evidenceTask ? { taskId: state.evidenceTask } : {}), filter: state.evidenceFilter, query: state.evidenceQuery });
	$("#wsEvidenceTitle").textContent = state.evidenceTask ? `审查证据 · 任务 ${state.evidenceTask}` : "审查证据 · 本会话";
	$("#wsEvidenceScope").textContent = state.evidenceTask ? "仅显示该任务的验收与复核" : "全部任务与联合集成";
}

export const EVIDENCE_FILTER_LABELS = { all: "全部", failed: "未通过", passed: "通过", active: "进行中" };

export const JOB_STATUS_LABELS = { running: "进行中", done: "完成", failed: "失败", cancelled: "已取消" };

export function renderTaskLogDialog() {
	const log = state.taskLog;
	if (!log) return;
	const job = (state.appState?.jobs ?? []).find((item) => item.id === log.jobId);
	const task = (state.appState?.project?.tasks ?? []).find((item) => item.id === log.taskId);
	const status = job?.status ?? "running";
	const rawOutput = state.jobOutput[log.jobId] || (job?.output ?? []).join("\n") || (status === "running" ? "成员正在执行，输出到达后自动更新…" : "没有保留的输出。");
	state.taskLogText = rawOutput;
	const duration = job ? Math.max(0, Math.round(((job.endedAt ?? Date.now()) - (job.startedAt ?? Date.now())) / 1000)) : null;
	$("#wsMemberDialogTitle").textContent = `任务 ${log.taskId} · ${log.jobId} 执行日志`;
	const body = $("#wsMemberDialogBody");
	const existingOutput = body.querySelector("#wsLogOutput");
	if (existingOutput) {
		const meta = body.querySelector("#wsLogMeta");
		if (meta) meta.textContent = `${AGENT_LABEL[job?.agent] ?? job?.agent ?? task?.owner ?? "未知"} · ${job?.model ?? "默认模型"} · ${JOB_STATUS_LABELS[status] ?? status}${duration !== null ? ` · ${duration}s` : ""}${job?.costUsd !== undefined ? ` · $${Number(job.costUsd).toFixed(4)}` : ""}`;
		existingOutput.innerHTML = highlightText(rawOutput, state.taskLogQuery);
		if (state.taskLogFollow) existingOutput.scrollTop = existingOutput.scrollHeight;
		return;
	}
	const metaText = `${AGENT_LABEL[job?.agent] ?? job?.agent ?? task?.owner ?? "未知"} · ${job?.model ?? "默认模型"} · ${JOB_STATUS_LABELS[status] ?? status}${duration !== null ? ` · ${duration}s` : ""}${job?.costUsd !== undefined ? ` · $${Number(job.costUsd).toFixed(4)}` : ""}`;
	body.innerHTML = `<div class="ws-log-tools">
		<span class="mono ws-muted" id="wsLogMeta">${esc(metaText)}</span>
		<button type="button" class="ws-mini-btn" data-log-action="follow" aria-pressed="${state.taskLogFollow}">${state.taskLogFollow ? "跟随中" : "已暂停"}</button>
		<input type="search" id="wsLogSearch" placeholder="搜索输出…" value="${esc(state.taskLogQuery)}" autocomplete="off" />
		<button type="button" class="ws-mini-btn" data-log-action="copy">复制</button>
		<button type="button" class="ws-mini-btn" data-log-action="download">下载</button>
	</div>
	<h4>任务</h4><div class="ws-md">${renderMarkdownLite(task?.title || job?.task || "—")}</div>
	<h4>${status === "running" ? "实时输出" : "输出"}</h4>
	<pre id="wsLogOutput">${highlightText(rawOutput, state.taskLogQuery)}</pre>
	${job?.result && status !== "running" ? `<h4>结果</h4><pre>${esc(job.result)}</pre>` : ""}`;
	const output = body.querySelector("#wsLogOutput");
	if (output && state.taskLogFollow) output.scrollTop = output.scrollHeight;
}

export function taskLogText() {
	return state.taskLogText ?? "";
}

export function renderTaskDetailDialog() {
	const id = state.taskDetailId;
	const task = (state.appState?.project?.tasks ?? []).find((item) => item.id === id);
	if (!task) { $("#wsTaskDetailBody").innerHTML = '<div class="ws-scene-wait">任务已不存在或不属于当前会话。</div>'; return; }
	$("#wsTaskDetailTitle").textContent = `任务 ${task.id}`;
	$("#wsTaskDetailSub").textContent = `${task.title}`;
	$("#wsTaskDetailBody").innerHTML = renderTaskDetail(task, state.appState?.agents ?? [], state.appState?.jobs ?? []);
}

export function openTaskDetail(taskId) {
	if (!taskId) return;
	state.taskDetailId = String(taskId);
	const dlg = $("#wsTaskDialog");
	renderTaskDetailDialog();
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	$("#wsTaskDetailClose").focus();
}

export function openTaskLog(jobId, taskId) {
	if (!jobId) return;
	state.taskLog = { jobId, taskId: taskId || "—" };
	const dlg = $("#wsMemberDialog");
	renderTaskLogDialog();
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	$("#wsMemberDialogClose").focus();
}

export function openEvidenceDialog(taskId) {
	state.evidenceTask = taskId ? String(taskId) : null;
	state.evidenceFilter = "all";
	state.evidenceQuery = "";
	const search = $("#wsEvidenceSearch");
	if (search) search.value = "";
	const dlg = $("#wsEvidenceDialog");
	renderEvidenceDialog();
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	$("#wsEvidenceCloseBtn").focus();
}

export function exportEvidence(options = {}) {
	const all = options.all === true;
	const filter = all ? "all" : state.evidenceFilter;
	const filterLabel = EVIDENCE_FILTER_LABELS[filter] ?? "全部";
	const scope = all ? { includeIndex: true, includeJson: true } : { ...(state.evidenceTask ? { taskId: state.evidenceTask } : {}), filter };
	const markdown = renderReviewEvidenceMarkdown(state, scope);
	const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `lemma-review-evidence${all ? "-all" : `${state.evidenceTask ? `-${state.evidenceTask}` : ""}${filter !== "all" ? `-${filter}` : ""}`}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	toast(all ? "已导出全部审查证据（Markdown + JSON 附录）" : `已导出审查证据（${filterLabel}）Markdown`);
}

export async function switchConversation(id) {
	if (!id || id === state.conversation) return;
	closeRail();
	try {
		await post(`/api/conversations/${encodeURIComponent(id)}/select`, {});
		location.reload();
	} catch (err) {
		toast(`切换失败：${err.message}`);
	}
}

export function openRenameDialog(id = state.conversation) {
	const target = id || state.conversation;
	const conv = state.conversations.find((item) => item.id === target);
	state.renamingConversation = target;
	$("#wsRenameInput").value = conv?.title && conv.title !== target ? conv.title : "";
	$("#wsRenameTarget").textContent = target;
	const dlg = $("#wsRenameDialog");
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	$("#wsRenameInput").focus();
	$("#wsRenameInput").select();
}

export async function submitRename(event) {
	event?.preventDefault();
	const id = state.renamingConversation || state.conversation;
	const title = $("#wsRenameInput").value.trim();
	if (!title) { toast("请输入对话标题"); return; }
	const button = $("#wsRenameSave");
	if (button.disabled) return;
	button.disabled = true;
	try {
		await post(`/api/conversations/${encodeURIComponent(id)}/title`, { title, expectedSession: state.conversation });
		const conv = state.conversations.find((item) => item.id === id);
		if (conv) conv.title = title;
		$("#wsRenameDialog").close();
		renderSide();
		renderTopbar();
		toast(`已重命名对话：${title}`);
		if (id === state.conversation) await ui.refreshAll?.();
	} catch (err) {
		toast(`重命名失败：${err.message}`);
	} finally {
		button.disabled = false;
	}
}

export function buildCommands() {
	const items = [
		{ label: "打开 / 切换本机项目目录", hint: "project", run: () => void openProjectDialog() },
		{ label: "重命名当前对话", hint: "rename", run: () => openRenameDialog() },
		{ label: "查看审查证据（验收 / 复核 / 联合检查）", hint: "evidence", run: () => openEvidenceDialog() },
		{ label: "导出审查证据 (Markdown)", hint: "evidence md", run: () => exportEvidence() },
		{ label: "导出全部审查证据 (Markdown + JSON)", hint: "evidence all", run: () => exportEvidence({ all: true }) },
		{ label: "搜索对话", hint: "/", run: () => { $("#wsConvSearch").focus(); } },
		{ label: "复制当前视图链接", hint: "link", run: () => void copy(location.href).then(() => toast("已复制当前视图链接")) },
		{ label: "复制当前审阅深链", hint: "link", run: () => void copy(`${location.origin}${location.pathname}${location.search}${workspaceHash(state.centerTab, state.selectedChangeId)}`) },
		{ label: "快捷键帮助 (?)", hint: "help", run: () => { const dlg = $("#wsHelpDialog"); if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal(); } },
		{ label: "切换视图：协作详情", hint: "collaboration", run: () => setCenterTab("collaboration") },
		{ label: "切换视图：线程与工作树", hint: "worktrees", run: () => setCenterTab("worktrees") },
		{ label: "新建线程 / 对话", hint: "Alt+N", run: () => $("#wsNewChat").click() },
		{ label: "查看上下文透视 (/context)", hint: "context", run: () => void openContextDialog() },
		{ label: "分叉当前会话 (/fork)", hint: "fork", run: () => void triggerFork() },
		{ label: "切换视图：对话流", hint: "feed", run: () => setCenterTab("feed") },
		{ label: "切换视图：任务分工板", hint: "tasks", run: () => setCenterTab("tasks") },
		{ label: "切换视图：资源中心（订阅 / 中转 / 网关）", hint: "resources", run: () => setCenterTab("resources") },
		{ label: "接入 API / 中转资源", hint: "connect", run: () => openResourceDialog() },
		{ label: "切换模式：智能路由", hint: "Alt+1", run: () => { setCenterTab("feed"); setMode("auto"); } },
		{ label: "切换模式：单跳快路", hint: "Alt+2", run: () => { setCenterTab("feed"); setMode("fast"); } },
		{ label: "切换模式：并行竞速", hint: "Alt+3", run: () => { setCenterTab("feed"); setMode("race"); } },
		{ label: "切换模式：全量编排", hint: "Alt+4", run: () => { setCenterTab("feed"); setMode("orchestrate"); } },
		{ label: "专注 Diff 审阅模式", hint: "focus", run: () => toggleReviewFocused() },
		{ label: "显示 / 隐藏审阅栏", hint: "toggle", run: () => toggleReviewCollapsed() },
		{ label: "导出会话 (Markdown)", hint: "export md", run: () => triggerExport("md") },
		{ label: "导出会话 (JSON)", hint: "export json", run: () => triggerExport("json") },
		{ label: "切换明暗主题", hint: "theme", run: () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark") },
		{ label: "重置模型上下文", hint: "reset", run: () => void triggerReset() },
		{ label: "打开只读运维后台", hint: "/ops", run: () => { location.href = "/ops"; } },
	];
	for (const ch of state.changes.slice(0, 8)) {
		items.push({ label: `审阅改动 #${ch.id} (${ch.agent} · ${ch.status})`, hint: `+${ch.add}/-${ch.del}`, run: () => void openChange(ch.id) });
	}
	return items;
}

export function renderPalette() {
	const q = $("#wsCmdInput").value.trim().toLowerCase();
	const filtered = buildCommands().filter((c) => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q));
	if (state.cmdIndex >= filtered.length) state.cmdIndex = Math.max(0, filtered.length - 1);
	const list = $("#wsCmdList");
	list.innerHTML = filtered.length
		? filtered.map((c, idx) => `<button type="button" class="ws-cmd-item ${idx === state.cmdIndex ? "active" : ""}" data-cmd-idx="${idx}"><span>${esc(c.label)}</span><span>${esc(c.hint)}</span></button>`).join("")
		: `<div class="ws-diff-placeholder">没有匹配的命令</div>`;
	list._cmds = filtered;
}

export function openPalette() {
	const dlg = $("#wsCmdPalette");
	$("#wsCmdInput").value = "";
	state.cmdIndex = 0;
	renderPalette();
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	$("#wsCmdInput").focus();
}

export const projBrowser = { curPath: "", parent: null, dirs: [] };

export function renderProjDirs() {
	const q = ($("#wsProjFilter")?.value ?? "").trim().toLowerCase();
	const list = projBrowser.dirs.filter((d) => !q || d.name.toLowerCase().includes(q));
	const box = $("#wsProjDirList");
	if (!list.length) {
		box.innerHTML = `<div class="ws-diff-placeholder">${q ? "没有匹配的子文件夹" : "当前目录下没有子文件夹"}</div>`;
		return;
	}
	box.innerHTML = list.map((d) => `
		<div class="ws-proj-dir-row" data-enter-dir="${esc(d.path)}">
			<span class="ws-proj-dir-name">
				<span>${d.isGit ? "📦" : "📁"}</span>
				<strong>${esc(d.name)}</strong>
				${d.isGit ? `<span class="ws-pill" data-tone="ok">Git</span>` : ""}
			</span>
			<button type="button" class="ws-mini-btn" data-open-proj="${esc(d.path)}">打开</button>
		</div>`).join("");
}

export async function browseLocalDir(targetPath) {
	const box = $("#wsProjDirList");
	box.innerHTML = `<div class="ws-diff-placeholder">正在读取目录…</div>`;
	try {
		const url = targetPath ? `/api/fs/dirs?path=${encodeURIComponent(targetPath)}` : "/api/fs/dirs";
		const data = await getJson(url);
		projBrowser.curPath = data.path;
		projBrowser.parent = data.parent;
		projBrowser.dirs = data.dirs ?? [];
		$("#wsProjPathInput").value = data.path;
		$("#wsProjCurPath").textContent = data.path;
		$("#wsProjCurPath").title = data.path;
		$("#wsProjUpBtn").disabled = !data.parent;
		$("#wsProjGitBadge").hidden = !data.isGit;
		$("#wsProjFilter").value = "";
		$("#wsProjRoots").innerHTML = (data.roots ?? []).map((r) => `<button type="button" class="ws-mini-btn mono" data-enter-dir="${esc(r)}">${esc(r)}</button>`).join("");
		renderProjDirs();
	} catch (err) {
		box.innerHTML = `<div class="ws-diff-placeholder">${esc(err.message)}</div>`;
	}
}

export async function openProjectPath(targetPath) {
	const p = String(targetPath ?? "").trim();
	if (!p) { toast("请输入或选择一个本机目录"); return; }
	try {
		const res = await post("/api/projects/open", { path: p });
		$("#wsProjectDialog").close();
		toast(`已切换项目：${res.name || p}`);
		if (res.reload) {
			setTimeout(() => location.reload(), 350);
		} else {
			await ui.refreshAll?.();
		}
	} catch (err) {
		toast(`切换项目失败：${err.message}`);
	}
}

export async function openProjectDialog() {
	const dlg = $("#wsProjectDialog");
	if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
	try {
		const data = await getJson("/api/projects");
		const list = data.projects ?? [];
		const recentBox = $("#wsProjRecent");
		if (list.length) {
			recentBox.hidden = false;
			$("#wsProjRecentList").innerHTML = list.slice(0, 8).map((p) => `
				<button type="button" class="ws-proj-recent-chip ${p.active ? "active" : ""}" data-open-proj="${esc(p.path)}" title="${esc(p.path)}">
					<span>📦 ${esc(p.name)}</span>
				</button>`).join("");
		} else {
			recentBox.hidden = true;
		}
		await browseLocalDir(data.current || state.appState?.workdir || "");
	} catch (err) {
		toast(`读取项目列表失败：${err.message}`);
	}
}
