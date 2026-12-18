// DOM 绑定与初始化：把模块能力接到页面事件上。
import { $, AGENT_LABEL, confirmDialog, copy, esc, getJson, post, toast } from "./util.js";
import { parseWorkspaceRoute } from "./workspace-route.js";
import { PRESETS, REVIEW_W_KEY, THEME_KEY, applyTheme, hashState, prefs, savePrefs, state, syncHash } from "./workspace-state.js";
import { expandFeedWindow, feedDirty, feedScrollState, renderFeed, scheduleFeedFlush, visibleFeedItems } from "./workspace-feed.js";
import { DIFF_SPLIT_KEY, DIFF_WRAP_KEY, getCommentsFor, loadDraft, navigateReview, openChange, persistReadMarks, renderReview, startReviewComment, syncReadProgress } from "./workspace-review.js";
import { openMemberProcess, renderRacePicks, renderScene, renderSide, renderTeam, renderTopbar, setCenterTab, setFlowMode, setMode, setRailOpen, setReviewTab, setTeamOpen, toggleReviewCollapsed, toggleReviewFocused, visibleConversations } from "./workspace-shell.js";
import { connectSSE, refreshAll, scheduleRefresh } from "./workspace-sync.js";
import { submitReassign, submitSupply, submitTaskRecovery } from "./workspace-actions.js";
import { buildCollaboration, summarizeReviewEvidence } from "./workspace-collaboration.js";
import { nextConversationCursor } from "./workspace-studio.js";
import { closeProxyTargetDialog, closeResourceDialog, openProxyTargetDialog, openResourceDialog, probeResource, removeProxyTarget, runResourceAction, setProxyGroupStrategy, setResourceCapture } from "./workspace-resources.js";
import { buildSetupGuide } from "./workspace-onboarding.js";
import { browseLocalDir, buildCommands, exportEvidence, openContextDialog, openEvidenceDialog, openPalette, openProjectDialog, openProjectPath, openRenameDialog, openTaskDetail, openTaskLog, projBrowser, renderEvidenceDialog, renderPalette, renderProjDirs, renderTaskDetailDialog, renderTaskLogDialog, submitRename, switchConversation, taskLogText, triggerExport, triggerFork, triggerReset } from "./workspace-dialogs.js";

let gPendingAt = 0;

async function applyRoute(route) {
	hashState.suppressed = true;
	try {
		if (route.tab && route.tab !== state.centerTab) setCenterTab(route.tab);
		if (route.changeId && route.changeId !== state.selectedChangeId) await openChange(route.changeId);
		if (route.evidence) { if (!state.appState) await refreshAll().catch(() => {}); openEvidenceDialog(route.taskId); }
		else if (route.logJobId) {
			if (!state.appState) await refreshAll().catch(() => {});
			const job = (state.appState?.jobs ?? []).find((item) => item.id === route.logJobId);
			openTaskLog(route.logJobId, job?.taskId);
		} else if (route.taskId) {
			if (!state.appState) await refreshAll().catch(() => {});
			openTaskDetail(route.taskId);
		}
	} finally {
		hashState.suppressed = false;
	}
}

document.addEventListener("submit", async (event) => {
	const form = event.target instanceof Element ? event.target.closest("form[data-repair-integration]") : null;
	if (!form) return;
	event.preventDefault();
	const id = form.getAttribute("data-repair-integration");
	const fields = /** @type {any} */ (form).elements;
	const member = String(fields?.member?.value ?? "").trim();
	const note = String(fields?.note?.value ?? "").trim();
	if (!member) { toast("请选择修复成员"); return; }
	const ok = await confirmDialog({ title: `修复集成 ${id}`, message: `将派 ${AGENT_LABEL[member] ?? member} 在联合集成副本上修复并重跑全量检查。`, confirmText: "派发修复" });
	if (!ok) return;
	const button = form.querySelector("button[type='submit']");
	if (button) button.disabled = true;
	try { await post(`/api/integrations/${encodeURIComponent(id)}/repair`, { member, ...(note ? { note } : {}) }); toast("已派成员修复集成"); await refreshAll(); }
	catch (err) { toast(`修复失败：${err.message}`); }
	finally { if (button) button.disabled = false; }
});

export function bindWorkspace() {
	$("#wsProjectBtn")?.addEventListener("click", () => void openProjectDialog());
	$("#wsProjCloseBtn")?.addEventListener("click", () => $("#wsProjectDialog").close());
	$("#wsProjectDialog")?.addEventListener("click", (e) => { if (e.target === $("#wsProjectDialog")) $("#wsProjectDialog").close(); });
	$("#wsProjPathForm")?.addEventListener("submit", (e) => {
		e.preventDefault();
		void openProjectPath($("#wsProjPathInput").value);
	});

	let lastErrorText = "";
	function showErrorBanner(message) {
		const banner = $("#wsErrorBanner");
		const text = $("#wsErrorText");
		if (!banner || !text) return;
		const next = `页面出现异常：${String(message ?? "未知错误").slice(0, 200)}`;
		if (next === lastErrorText && !banner.hidden) return;
		lastErrorText = next;
		text.textContent = next;
		banner.hidden = false;
	}
	window.addEventListener("error", (event) => showErrorBanner(event.error?.message ?? event.message));
	window.addEventListener("unhandledrejection", (event) => showErrorBanner(event.reason?.message ?? event.reason));
	$("#wsErrorClose")?.addEventListener("click", () => { $("#wsErrorBanner").hidden = true; });
$("#wsHelpClose")?.addEventListener("click", () => $("#wsHelpDialog").close());
$("#wsHelpDialog")?.addEventListener("click", (event) => { if (event.target === $("#wsHelpDialog")) $("#wsHelpDialog").close(); });
	$("#wsErrorReload")?.addEventListener("click", () => location.reload());
	$("#wsConnRetry")?.addEventListener("click", () => location.reload());

	function setPresentation(enabled) {
		state.presenting = enabled;
		$("#wsShell").classList.toggle("presenting", state.presenting);
		$("#wsPresentBtn").textContent = state.presenting ? "退出投屏 ⛶" : "投屏视图 ⛶";
		$("#wsPresentBtn").setAttribute("aria-pressed", String(state.presenting));
		// 投屏开关写回地址栏：刷新或转发链接后仍保持投屏。
		try {
			const url = new URL(location.href);
			if (enabled) url.searchParams.set("present", "1");
			else url.searchParams.delete("present");
			history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
		} catch {}
	}
	$("#wsTeamToggle").addEventListener("click", () => setTeamOpen(!state.teamOpen));
	$("#wsTeamClose").addEventListener("click", () => { setTeamOpen(false); renderFeed(); });
	$("#wsInspectorClose").addEventListener("click", () => { state.selectedNode = null; $("#wsTeamInspector").hidden = true; renderTeam(); });
	$("#wsTeamPanel").addEventListener("submit", async (e) => {
		const form = e.target.closest("form[data-recover-task]");
		if (!form) return;
		e.preventDefault();
		await submitTaskRecovery(form);
	});
	$("#wsTasksView").addEventListener("click", async (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-gate-action]") : null;
		if (!btn) return;
		const action = btn.getAttribute("data-gate-action") || "";
		try {
			if (action === "open-collaboration") { setCenterTab("collaboration"); return; }
			if (action === "open-ops") { location.href = "/ops"; return; }
			if (action === "workflow-resume" || action === "workflow-pause") {
				const resumed = action === "workflow-resume";
				const ok = await confirmDialog({ title: resumed ? "恢复自动协作" : "暂停自动协作", message: resumed ? "恢复自动派工、恢复与集成推进？" : "暂停自动派工、恢复与集成推进？已有作业继续运行。", confirmText: resumed ? "恢复" : "暂停" });
				if (!ok) return;
				await post("/api/workflow", { action: resumed ? "resume" : "pause" });
				toast(resumed ? "已恢复自动协作" : "已暂停自动协作");
				await refreshAll();
				return;
			}
			if (action === "git-approve" || action === "git-reject") {
				const gateId = btn.getAttribute("data-gate-id") || "";
				if (!gateId) return;
				const approve = action === "git-approve";
				const ok = await confirmDialog({ title: approve ? "批准 Git 操作" : "拒绝 Git 操作", message: approve ? `将执行待确认的 Git 操作 #${gateId}（人工授权）。` : `将拒绝待确认的 Git 操作 #${gateId}，不会执行。`, confirmText: approve ? "批准并执行" : "拒绝", danger: !approve });
				if (!ok) return;
				await post(`/api/git/gates/${encodeURIComponent(gateId)}/resolve`, { action: approve ? "approve" : "reject" });
				toast(approve ? "已批准并执行 Git 操作" : "已拒绝该 Git 操作");
				await refreshAll();
			}
		} catch (err) { toast(`操作失败：${err instanceof Error ? err.message : String(err)}`); await refreshAll(); }
	});
	$("#wsTasksView").addEventListener("submit", async (e) => {
		const supply = e.target.closest("form[data-supply-task]");
		if (supply) { e.preventDefault(); await submitSupply(supply); return; }
		const reassign = e.target.closest("form[data-reassign-task]");
		if (reassign) { e.preventDefault(); await submitReassign(reassign); return; }
		const form = e.target.closest("form[data-recover-task]");
		if (!form) return;
		e.preventDefault();
		await submitTaskRecovery(form);
	});
	$("#wsEvidenceSearch")?.addEventListener("input", (event) => { state.evidenceQuery = event.target.value; renderEvidenceDialog(); });
$("#wsEvidenceCopy")?.addEventListener("click", () => {
	const summary = summarizeReviewEvidence(state, { ...(state.evidenceTask ? { taskId: state.evidenceTask } : {}), filter: state.evidenceFilter, query: state.evidenceQuery });
	void copy(summary).then(() => toast("已复制证据摘要"));
});
$("#wsEvidenceExport").addEventListener("click", () => exportEvidence());
	$("#wsEvidenceExportAll").addEventListener("click", () => exportEvidence({ all: true }));
	$("#wsConvSearch")?.addEventListener("input", (e) => { state.convQuery = e.target.value; state.convCursor = -1; renderSide(); });
	$("#wsConvSearch")?.addEventListener("keydown", (e) => {
		const convs = visibleConversations();
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			state.convCursor = nextConversationCursor(convs.length, state.convCursor, e.key === "ArrowDown" ? 1 : -1);
			renderSide();
			$(`#wsConvList .ws-conv-row[data-conv-index="${state.convCursor}"]`)?.scrollIntoView({ block: "nearest" });
			return;
		}
		if (e.key === "Enter") {
			const target = convs[state.convCursor] ?? convs[0];
			if (!target) return;
			e.preventDefault();
			void switchConversation(target.id);
			return;
		}
		if (e.key !== "Escape") return;
		e.preventDefault();
		e.target.value = "";
		state.convQuery = "";
		state.convCursor = -1;
		renderSide();
		e.target.blur();
	});
	$("#wsEvidenceCloseBtn").addEventListener("click", () => $("#wsEvidenceDialog").close());
$("#wsTaskDetailClose")?.addEventListener("click", () => { state.taskDetailId = null; $("#wsTaskDialog").close(); });
$("#wsTaskDialog")?.addEventListener("click", (event) => { if (event.target === $("#wsTaskDialog")) { state.taskDetailId = null; $("#wsTaskDialog").close(); } });
$("#wsTaskDialog")?.addEventListener("submit", async (event) => {
	const supply = event.target.closest("form[data-supply-task]");
	if (supply) { event.preventDefault(); await submitSupply(supply); return; }
	const reassign = event.target.closest("form[data-reassign-task]");
	if (reassign) { event.preventDefault(); await submitReassign(reassign); return; }
	const recover = event.target.closest("form[data-recover-task]");
	if (recover) { event.preventDefault(); await submitTaskRecovery(recover); }
});
	$("#wsEvidenceDialog").addEventListener("click", (e) => { if (e.target === $("#wsEvidenceDialog")) $("#wsEvidenceDialog").close(); });
	$("#wsRenameForm").addEventListener("submit", submitRename);
	$("#wsRenameCloseBtn").addEventListener("click", () => $("#wsRenameDialog").close());
	$("#wsRenameDialog").addEventListener("click", (e) => { if (e.target === $("#wsRenameDialog")) $("#wsRenameDialog").close(); });
	$("#wsFeed").addEventListener("scroll", () => {
		feedScrollState.lastScrollAt = Date.now();
		const feed = $("#wsFeed");
		$("#wsJumpLatest").hidden = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
		if (feed.scrollTop < 60 && Date.now() - feedScrollState.lastGrowAt > 400 && state.items.length > visibleFeedItems().length) {
			feedScrollState.lastGrowAt = Date.now();
			expandFeedWindow();
		}
	}, { passive: true });
	document.addEventListener("visibilitychange", () => { if (!document.hidden && feedDirty) scheduleFeedFlush(0); });
	$("#wsJumpLatest").addEventListener("click", () => { const feed = $("#wsFeed"); feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" }); });
	document.addEventListener("click", (e) => {
		const flowMode = e.target instanceof Element ? e.target.closest("[data-flow-mode]") : null;
		if (flowMode) { setFlowMode(flowMode.dataset.flowMode); renderScene(); }
		const button = e.target instanceof Element ? e.target.closest("[data-scene-tab]") : null;
		if (button) setCenterTab(button.dataset.sceneTab);
		const node = e.target instanceof Element ? e.target.closest("[data-scene-node]") : null;
		if (node) void openMemberProcess(node.dataset.sceneNode);
	});
	$("#wsMemberDialogClose").addEventListener("click", () => { state.taskLog = null; $("#wsMemberDialog").close(); });
$("#wsMemberDialog").addEventListener("input", (event) => {
	if (event.target?.id !== "wsLogSearch") return;
	state.taskLogQuery = event.target.value;
	renderTaskLogDialog();
});
$("#wsMemberDialog").addEventListener("click", (event) => {
	const action = event.target instanceof Element ? event.target.closest("[data-log-action]") : null;
	if (!action) return;
	const kind = action.getAttribute("data-log-action");
	if (kind === "follow") { state.taskLogFollow = !state.taskLogFollow; renderTaskLogDialog(); return; }
	if (kind === "copy") { void copy(taskLogText()).then(() => toast("已复制日志")); return; }
	if (kind === "download") {
		const blob = new Blob([taskLogText()], { type: "text/plain;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const link = document.createElement("a");
		link.href = url;
		link.download = `lemma-${state.taskLog?.taskId ?? "task"}-${state.taskLog?.jobId ?? "log"}.log`;
		document.body.append(link); link.click(); link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		toast("已下载日志");
	}
});
	$("#wsMemberDialog").addEventListener("click", (e) => {
		if (e.target === $("#wsMemberDialog")) { state.taskLog = null; $("#wsMemberDialog").close(); }
		const change = e.target instanceof Element ? e.target.closest("[data-process-change]") : null;
		if (change) { state.taskLog = null; $("#wsMemberDialog").close(); void openChange(change.dataset.processChange); }
	});
	$("#wsProjOpenCurBtn")?.addEventListener("click", () => void openProjectPath(projBrowser.curPath));
	$("#wsProjUpBtn")?.addEventListener("click", () => { if (projBrowser.parent) void browseLocalDir(projBrowser.parent); });
	$("#wsProjFilter")?.addEventListener("input", renderProjDirs);

	// 顶栏与下拉菜单绑定
	$("#wsRenameTitleBtn")?.addEventListener("click", () => openRenameDialog());
	$("#wsRailToggle")?.addEventListener("click", () => setRailOpen(!$("#wsShell").classList.contains("rail-open")));
	$("#wsRailBackdrop")?.addEventListener("click", () => setRailOpen(false));
	$("#wsRailClose")?.addEventListener("click", () => setRailOpen(false));
	$("#wsMobileNav")?.addEventListener("click", (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-mobile-view]") : null;
		if (!btn) return;
		const view = btn.dataset.mobileView;
		if (view === "review") toggleReviewCollapsed(!state.reviewCollapsed);
		else { toggleReviewCollapsed(true); setCenterTab(view); }
		renderTopbar();
	});
	$("#wsCtxCloseBtn")?.addEventListener("click", () => $("#wsContextDialog").close());
	$("#wsCtxForkBtn")?.addEventListener("click", () => void triggerFork());
	$("#wsContextDialog")?.addEventListener("click", (e) => { if (e.target === $("#wsContextDialog")) $("#wsContextDialog").close(); });
	$("#wsCmdInput").addEventListener("input", () => { state.cmdIndex = 0; renderPalette(); });
	$("#wsCmdList").addEventListener("click", (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-cmd-idx]") : null;
		if (!btn) return;
		const cmd = $("#wsCmdList")._cmds?.[Number(btn.dataset.cmdIdx)];
		$("#wsCmdPalette").close();
		cmd?.run();
	});
	$("#wsCmdPalette").addEventListener("click", (e) => { if (e.target === $("#wsCmdPalette")) $("#wsCmdPalette").close(); });

	$("#wsMoreBtn").addEventListener("click", (e) => {
		e.stopPropagation();
		const open = $("#wsMoreMenu").hidden;
		$("#wsMoreMenu").hidden = !open;
		$("#wsMoreBtn").setAttribute("aria-expanded", String(open));
	});
	$("#wsMoreMenu").addEventListener("click", (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-menu-action]") : null;
		if (!btn) return;
		$("#wsMoreMenu").hidden = true;
		$("#wsMoreBtn").setAttribute("aria-expanded", "false");
		const act = btn.dataset.menuAction;
		if (act === "project") void openProjectDialog();
		else if (act === "conversations") setRailOpen(true);
		else if (act === "new-chat") $("#wsNewChat").click();
		else if (act === "command") openPalette();
		else if (act === "team") setTeamOpen(!state.teamOpen);
		else if (act === "worktrees") setCenterTab("worktrees");
		else if (act === "resources") setCenterTab("resources");
		else if (act === "present") setPresentation(!state.presenting);
		else if (act === "ops") { location.href = "/ops"; }
	else if (act === "copy-link") { void copy(location.href).then(() => toast("已复制当前视图链接")); }
		else if (act === "context") void openContextDialog();
		else if (act === "fork") void triggerFork();
		else if (act === "export-md") triggerExport("md");
		else if (act === "export-json") triggerExport("json");
		else if (act === "toggle-review") toggleReviewCollapsed();
		else if (act === "theme") applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
		else if (act === "reset") void triggerReset();
	});

	$("#wsSplitToggle")?.addEventListener("click", () => {
	state.diffSplit = !state.diffSplit;
	try { localStorage.setItem(DIFF_SPLIT_KEY, state.diffSplit ? "1" : "0"); } catch {}
	renderReview();
});
$("#wsFoldAll")?.addEventListener("click", () => {
	const files = [...document.querySelectorAll("#wsDiffContainer .ws-diff-file")];
	if (!files.length) return;
	const collapse = !files.every((file) => file.classList.contains("collapsed"));
	for (const file of files) file.classList.toggle("collapsed", collapse);
	$("#wsFoldAll").textContent = collapse ? "展开全部" : "折叠全部";
});
$("#wsWrapToggle").addEventListener("click", () => {
		state.diffWrap = !state.diffWrap;
		try { localStorage.setItem(DIFF_WRAP_KEY, state.diffWrap ? "1" : "0"); } catch {}
		$("#wsDiffContainer").classList.toggle("wrap", state.diffWrap);
		$("#wsWrapToggle").setAttribute("aria-pressed", String(state.diffWrap));
	});
	$("#wsFocusReviewBtn").addEventListener("click", () => toggleReviewFocused());
	$("#wsOpenReviewBtn").addEventListener("click", () => { toggleReviewCollapsed(false); renderTopbar(); renderReview(); });
	$("#wsCollapseReviewBtn").addEventListener("click", () => toggleReviewCollapsed(true));
	$("#wsCenterTabs").addEventListener("click", (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-center-tab]") : null;
		if (btn) setCenterTab(btn.dataset.centerTab);
	});
	$("#wsResourcesView")?.addEventListener("click", async (e) => {
		const target = e.target instanceof Element ? e.target : null;
		if (!target) return;
		try {
			const probeBtn = target.closest("[data-resource-probe]");
			if (probeBtn) { await probeResource(probeBtn.getAttribute("data-resource-probe") || ""); return; }
			const addTarget = target.closest("[data-resource-target-add]");
			if (addTarget) { openProxyTargetDialog(addTarget.getAttribute("data-resource-target-add") || "openai", undefined, null); return; }
			const editTarget = target.closest("[data-resource-target-edit]");
			if (editTarget) {
				const [protocol, indexRaw] = (editTarget.getAttribute("data-resource-target-edit") || "").split(":");
				const index = Number(indexRaw);
				const targetObj = state.appState?.proxyStatus?.groups?.[protocol]?.targets?.[index] ?? null;
				openProxyTargetDialog(protocol, index, targetObj);
				return;
			}
			const removeTarget = target.closest("[data-resource-target-remove]");
			if (removeTarget) {
				const [protocol, indexRaw] = (removeTarget.getAttribute("data-resource-target-remove") || "").split(":");
				const index = Number(indexRaw);
				const targetObj = state.appState?.proxyStatus?.groups?.[protocol]?.targets?.[index] ?? null;
				const ok = await confirmDialog({ title: "删除上游目标", message: `将从 ${protocol} 分组移除 ${targetObj?.name || targetObj?.host || "该目标"}？已保存的本机凭据不会被删除。`, confirmText: "删除", danger: true });
				if (!ok) return;
				await removeProxyTarget(protocol, index);
				return;
			}
			const btn = target.closest("[data-resource-action]");
			if (!btn) return;
			await runResourceAction(btn.getAttribute("data-resource-action") || "");
		} catch (err) { toast(`操作失败：${err instanceof Error ? err.message : String(err)}`); }
	});
	$("#wsResourcesView")?.addEventListener("change", async (e) => {
		const target = e.target;
		try {
			if (target instanceof HTMLInputElement && target.dataset.resourceCapture) {
				await setResourceCapture(target.dataset.resourceCapture, target.checked);
				return;
			}
			if (target instanceof HTMLSelectElement && target.dataset.resourceGroupStrategy) {
				await setProxyGroupStrategy(target.dataset.resourceGroupStrategy, target.value);
			}
		} catch (err) { toast(`更新失败：${err instanceof Error ? err.message : String(err)}`); await refreshAll(); }
	});
	$("#wsProxyTargetDialog")?.addEventListener("click", (e) => {
		if (e.target === $("#wsProxyTargetDialog")) { closeProxyTargetDialog(); return; }
		if (e.target instanceof Element && e.target.closest("[data-proxy-dialog-close]")) closeProxyTargetDialog();
	});
	$("#wsProxyTargetDialog")?.addEventListener("keydown", (e) => {
		if (e.key === "Escape") { e.preventDefault(); closeProxyTargetDialog(); }
	});
	$("#wsResourceDialog")?.addEventListener("click", (e) => {
		if (e.target === $("#wsResourceDialog")) { closeResourceDialog(); return; }
		if (e.target instanceof Element && e.target.closest("[data-resource-dialog-close]")) closeResourceDialog();
	});
	$("#wsResourceDialog")?.addEventListener("keydown", (e) => {
		if (e.key === "Escape") { e.preventDefault(); closeResourceDialog(); }
	});
	$("#wsConnectBtn")?.addEventListener("click", () => openResourceDialog());
	$("#wsReviewTabs").addEventListener("click", (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-review-tab]") : null;
		if (btn) setReviewTab(btn.dataset.reviewTab);
	});
	$("#wsProfileSelect").addEventListener("change", async (e) => {
		const profile = e.target.value;
		try {
			await post("/api/profile", { profile });
			toast(`已切换研发档位为 ${profile}`);
			await refreshAll();
		} catch (err) { toast(`切换失败：${err.message}`); }
	});
	$("#wsBlindReview").addEventListener("change", savePrefs);
	$("#wsThreadContext")?.addEventListener("change", savePrefs);
	$("#wsMemberSelect").addEventListener("change", () => { savePrefs(); renderSide(); });
	$("#wsControllerModel")?.addEventListener("change", async (e) => {
		const modelId = e.target instanceof HTMLSelectElement ? e.target.value : "";
		if (!modelId) return;
		try {
			const res = await post("/api/model", { modelId });
			toast(`总控模型已切换：${res.modelId || modelId}`);
			await refreshAll();
		} catch (err) {
			toast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
			await refreshAll();
		}
	});
	$("#wsModelSelect")?.addEventListener("change", savePrefs);
	$("#wsWorktreesView")?.addEventListener("click", (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-worktree-action]") : null;
		if (!btn) return;
		if (btn.dataset.worktreeAction === "new-thread") { $("#wsNewChat").click(); return; }
		if (btn.dataset.worktreeAction === "refresh") {
			refreshAll().then(() => toast("工作树状态已刷新")).catch((err) => toast(`刷新失败：${err instanceof Error ? err.message : String(err)}`));
		}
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
			if (state.raceSelected.size >= 3) { cb.checked = false; toast("并行竞速最多选 3 个成员"); return; }
			state.raceSelected.add(member);
		} else {
			state.raceSelected.delete(member);
		}
		savePrefs();
		renderRacePicks();
	});
	$("#wsInput").addEventListener("keydown", (e) => {
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			$("#wsComposer").requestSubmit();
		}
	});
	function resizeInput() {
		const input = $("#wsInput");
		input.style.height = "auto";
		input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
		renderTopbar();
	}
	$("#wsInput").addEventListener("input", resizeInput);
	$("#wsComposer").addEventListener("submit", async (e) => {
		e.preventDefault();
		const task = $("#wsInput").value.trim();
		if (!task || state.busyRun || state.workbenchStream || state.sendingMessage) return;
		const setup = buildSetupGuide(state.appState);
		if (setup?.needsKey) {
			toast("请先接入模型资源，再发送任务");
			if (setup.canEdit) openResourceDialog(); else setCenterTab("resources");
			return;
		}
		if (buildCollaboration(state).busy) {
			state.sendingMessage = true;
			$("#wsInput").value = "";
			resizeInput();
			try {
				await post("/api/workbench/message", { text: task, intent: $("#wsMessageIntent").value });
				toast("已交给总控，消息与处理方式已记录");
			} catch (err) { if (!$("#wsInput").value) $("#wsInput").value = task; toast(`发送失败：${err.message}`); }
			finally { state.sendingMessage = false; resizeInput(); }
			return;
		}
		let candidates;
		if (state.mode === "race") {
			const picks = [...state.raceSelected].slice(0, 3);
			if (picks.length < 2) {
				toast("并行竞速需选择至少 2 位成员（可在「执行设置」中勾选）");
				setMode("race");
				return;
			}
			candidates = picks.map((member) => ({ member }));
		}
		state.busyRun = true;
		state.pendingTask = { task, mode: state.mode, startedAt: Date.now() };
		$("#wsInput").value = "";
		resizeInput();
		setCenterTab("feed");
		renderTopbar();
		renderFeed();
		try {
			const selectedModel = $("#wsModelSelect")?.value || undefined;
			const res = await post("/api/workbench/run", {
				mode: state.mode,
				task,
				blindReview: $("#wsBlindReview").checked,
				includeThreadContext: Boolean($("#wsThreadContext")?.checked),
				member: $("#wsMemberSelect").value || undefined,
				...(selectedModel && (state.mode === "fast" || state.mode === "auto") ? { model: selectedModel } : {}),
				...(candidates ? { candidates } : {}),
			});
			await refreshAll();
			state.pendingTask = null;
			const winId = res.outcome?.winner?.changeId ?? res.outcome?.changeId;
			if (winId) { state.selectedChangeId = winId; renderSide(); setTeamOpen(true); }
			toast(res.accepted ? "任务已受理，协作进度实时更新" : "执行结束，可以审阅交付结果");
		} catch (err) {
			state.pendingTask = null;
			if (!$("#wsInput").value) $("#wsInput").value = task;
			toast(`执行失败：${err.message}`);
		} finally {
			state.busyRun = false;
			resizeInput();
			renderFeed();
		}
	});

	// 行级批注表单提交
	$("#wsDiffContainer").addEventListener("submit", (e) => {
		const form = e.target instanceof Element ? e.target.closest("[data-comment-form]") : null;
		if (!form || !state.draftingComment || !state.selectedChangeId) return;
		e.preventDefault();
		const note = ($("#wsLineCommentInput")?.value ?? "").trim();
		if (!note) return;
		const list = [...getCommentsFor(state.selectedChangeId)];
		list.push({ id: `lc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, file: state.draftingComment.file, line: state.draftingComment.line, note });
		state.lineComments.set(state.selectedChangeId, list);
		state.draftingComment = null;
		renderSide();
		renderReview();
	});

	document.addEventListener("keydown", (e) => {
	const activeEl = document.activeElement;
	const typingNow = activeEl instanceof HTMLElement && (activeEl.matches("input, textarea, select, [contenteditable='true']") || activeEl.isContentEditable);
	const dialogNow = !!document.querySelector("dialog[open]");
	if (!typingNow && !dialogNow) {
		if (e.key === "?") { e.preventDefault(); const dlg = $("#wsHelpDialog"); if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal(); return; }
		if (e.key === "g") { gPendingAt = Date.now(); return; }
		if (gPendingAt && Date.now() - gPendingAt < 1200 && ["c", "t", "e", "r", "w"].includes(e.key)) {
			e.preventDefault();
			gPendingAt = 0;
			if (e.key === "c") setCenterTab("collaboration");
			else if (e.key === "t") setCenterTab("tasks");
			else if (e.key === "w") setCenterTab("worktrees");
			else if (e.key === "r") setCenterTab("resources");
			else { setCenterTab("collaboration"); openEvidenceDialog(); }
			return;
		}
	}
		if (e.key === "Escape" && $("#wsRunSettings").open) { $("#wsRunSettings").open = false; $("#wsRunSettings summary").focus(); e.preventDefault(); return; }
		// 审阅 Diff 键盘导航：j/k 文件，[/] hunk（输入框与弹窗内不拦截）。
	if (!e.ctrlKey && !e.metaKey && !e.altKey && ["j", "k", "[", "]", "c"].includes(e.key) && !state.reviewCollapsed) {
		const active = document.activeElement;
		const typing = active instanceof HTMLElement && (active.matches("input, textarea, select, [contenteditable='true']") || active.isContentEditable);
		if (!typing && !document.querySelector("dialog[open]")) {
			e.preventDefault();
			if (e.key === "j") navigateReview(1, "file");
			else if (e.key === "k") navigateReview(-1, "file");
			else if (e.key === "]") navigateReview(1, "hunk");
			else if (e.key === "[") navigateReview(-1, "hunk");
			else startReviewComment();
			return;
		}
	}
	if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "n") { e.preventDefault(); $("#wsNewChat").click(); return; }
		if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
			const active = document.activeElement;
			const typing = active instanceof HTMLElement && (active.matches("input, textarea, select, [contenteditable='true']") || active.isContentEditable);
			if (!typing && !document.querySelector("dialog[open]")) {
				e.preventDefault();
				$("#wsConvSearch").focus();
				return;
			}
		}
		if (e.key === "Escape" && $("#wsShell").classList.contains("rail-open") && !document.querySelector("dialog[open]")) { setRailOpen(false); $("#wsRailToggle").focus(); return; }
		if (e.key === "Escape" && state.teamOpen && !document.querySelector("dialog[open]")) { setTeamOpen(false); $("#wsTeamToggle").focus(); return; }
		if (e.key === "Escape" && state.presenting && !document.querySelector("dialog[open]")) { setPresentation(false); return; }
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
		if (!target?.closest("#wsRunSettings")) $("#wsRunSettings").open = false;
		if (!target) return;
		const openTask = target?.closest("[data-open-task]");
	if (openTask) {
		openTaskDetail(openTask.getAttribute("data-open-task"));
		return;
	}
	const gotoTask = target?.closest("[data-goto-task]");
		if (gotoTask) {
			const id = gotoTask.getAttribute("data-goto-task");
			const card = document.querySelector(`.ws-task-card[data-task="${CSS.escape(id)}"]`);
			if (card) {
				card.scrollIntoView({ behavior: "smooth", block: "center" });
				card.classList.remove("flash");
				void card.offsetWidth;
				card.classList.add("flash");
			}
			return;
		}
		const evidenceBtn = target?.closest("[data-open-evidence]");
		if (evidenceBtn) {
			openEvidenceDialog(evidenceBtn.getAttribute("data-evidence-task"));
			return;
		}
		const evidenceFilter = target?.closest("[data-evidence-filter]");
		if (evidenceFilter) {
			state.evidenceFilter = evidenceFilter.getAttribute("data-evidence-filter") || "all";
			renderEvidenceDialog();
			return;
		}
		const taskLogBtn = target?.closest("[data-task-log]");
		if (taskLogBtn) {
			openTaskLog(taskLogBtn.getAttribute("data-task-log"), taskLogBtn.getAttribute("data-task-log-task"));
			return;
		}
		const cancelDispatch = target?.closest("[data-cancel-job]");
		if (cancelDispatch) {
			const jobId = cancelDispatch.getAttribute("data-cancel-job");
			const taskId = cancelDispatch.getAttribute("data-cancel-task") || "";
			const ok = await confirmDialog({ title: `取消派工 ${jobId}`, message: `取消任务 ${taskId} 当前正在执行的成员派工？已写出的改动与结果会保留，任务退回待办。`, confirmText: "取消派工", danger: true });
			if (!ok) return;
			cancelDispatch.disabled = true;
			try { await post(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {}); toast(`已请求取消 ${jobId}`); await refreshAll(); }
			catch (err) { toast(`取消失败：${err.message}`); }
			finally { cancelDispatch.disabled = false; }
			return;
		}
		const unlockBtn = target?.closest("[data-unlock-task]");
		if (unlockBtn) {
			const taskId = unlockBtn.getAttribute("data-unlock-task");
			const ok = await confirmDialog({ title: `解锁任务 ${taskId}`, message: "释放这个任务上已过时的派工占用锁？后台作业仍在运行时后端会拒绝。", confirmText: "解锁" });
			if (!ok) return;
			unlockBtn.disabled = true;
			try { await post(`/api/tasks/${encodeURIComponent(taskId)}/unlock`, {}); toast(`已解锁任务 ${taskId}`); await refreshAll(); }
			catch (err) { toast(`解锁失败：${err.message}`); }
			finally { unlockBtn.disabled = false; }
			return;
		}
		const cancelRecoveryBtn = target?.closest("[data-cancel-recovery]");
		if (cancelRecoveryBtn) {
			const taskId = cancelRecoveryBtn.getAttribute("data-cancel-recovery");
			const ok = await confirmDialog({ title: `取消恢复计划 ${taskId}`, message: "取消这个任务待执行的恢复计划？任务会回到原状态，可以稍后重新发起。", confirmText: "取消计划", danger: true });
			if (!ok) return;
			cancelRecoveryBtn.disabled = true;
			try { await post(`/api/tasks/${encodeURIComponent(taskId)}/recover`, { action: "cancel", note: "用户取消恢复计划" }); toast(`已取消 ${taskId} 的恢复计划`); await refreshAll(); }
			catch (err) { toast(`取消失败：${err.message}`); }
			finally { cancelRecoveryBtn.disabled = false; }
			return;
		}
		const renameBtn = target?.closest("[data-rename-conv]");
		if (renameBtn) {
			e.stopPropagation();
			openRenameDialog(renameBtn.getAttribute("data-rename-conv"));
			return;
		}
		const memberButton = target?.closest("[data-team-member]");
		if (memberButton) {
			const nodes = buildCollaboration(state).nodes.filter((node) => node.member === memberButton.dataset.teamMember);
			const node = nodes.find((node) => node.status === "running") || nodes.at(-1);
			if (node) void openMemberProcess(node.key); else setTeamOpen(true);
			return;
		}
		const stopJob = target?.closest("[data-stop-job]");
		if (stopJob) {
			stopJob.disabled = true;
			try { await post(`/api/jobs/${encodeURIComponent(stopJob.dataset.stopJob)}/cancel`, {}); toast("已请求停止此成员"); await refreshAll(); }
			catch (err) { toast(`停止失败：${err.message}`); }
			finally { stopJob.disabled = false; }
			return;
		}
		if (!target?.closest(".ws-more-wrap")) $("#wsMoreMenu").hidden = true;

		const openProjBtn = target?.closest("[data-open-proj]");
		if (openProjBtn) {
			e.stopPropagation();
			void openProjectPath(openProjBtn.getAttribute("data-open-proj"));
			return;
		}

		const enterDirBtn = target?.closest("[data-enter-dir]");
		if (enterDirBtn) {
			void browseLocalDir(enterDirBtn.getAttribute("data-enter-dir"));
			return;
		}

		const feedWindowBtn = target?.closest("[data-feed-window]");
		if (feedWindowBtn) {
			expandFeedWindow();
			return;
		}
		const loadMoreBtn = target?.closest("[data-load-more]");
		if (loadMoreBtn && !state.loadingHistory && state.items.length) {
			const oldest = Math.min(...state.items.map((x) => Number(x.id ?? Infinity)));
			if (Number.isFinite(oldest)) {
				state.loadingHistory = true;
				renderFeed();
				try {
					const older = await getJson(`/api/history?before=${oldest}&limit=100`);
					const known = new Set(state.items.map((x) => x.id));
					const add = (older.items ?? []).filter((x) => !known.has(x.id));
					state.items = [...add, ...state.items];
					state.hasMore = Boolean(older.hasMore);
				} catch (err) { toast(`加载历史失败：${err.message}`); }
				finally { state.loadingHistory = false; renderFeed(); }
			}
			return;
		}

		const readBtn = target?.closest("[data-toggle-read]");
		if (readBtn) {
			e.stopPropagation();
			const changeId = state.selectedChangeId;
			if (!changeId) return;
			const path = readBtn.getAttribute("data-toggle-read");
			const set = new Set(state.readMarks.get(changeId) ?? []);
			const next = !set.has(path);
			if (next) set.add(path); else set.delete(path);
			state.readMarks.set(changeId, set);
			persistReadMarks();
			readBtn.closest(".ws-diff-file")?.classList.toggle("read", next);
			readBtn.setAttribute("aria-pressed", String(next));
			readBtn.textContent = next ? "已读" : "未读";
			const chip = [...document.querySelectorAll("#wsFileJump .ws-file-chip")].find((node) => node.dataset.jumpPath === path);
			chip?.classList.toggle("read", next);
			syncReadProgress();
			return;
		}

		const copyBtn = target?.closest("[data-copy-path]");
		if (copyBtn) { e.stopPropagation(); void copy(copyBtn.getAttribute("data-copy-path")); return; }

		const toggleFile = target?.closest("[data-toggle-file]");
		if (toggleFile) {
			const idx = toggleFile.getAttribute("data-toggle-file");
			const fileBox = $(`.ws-diff-file[data-file-idx="${idx}"]`);
			fileBox?.classList.toggle("collapsed");
			return;
		}

		const jumpFile = target?.closest("[data-jump-file]");
		if (jumpFile) {
			const idx = jumpFile.getAttribute("data-jump-file");
			const fileBox = $(`.ws-diff-file[data-file-idx="${idx}"]`);
			if (fileBox) {
				fileBox.classList.remove("collapsed");
				fileBox.scrollIntoView({ behavior: "smooth", block: "start" });
			}
			return;
		}

		const addCommentBtn = target?.closest("[data-add-comment-file]");
		if (addCommentBtn) {
			state.draftingComment = {
				file: addCommentBtn.getAttribute("data-add-comment-file"),
				line: Number(addCommentBtn.getAttribute("data-add-comment-line")),
			};
			renderReview();
			return;
		}

		if (target?.closest("[data-cancel-comment]")) {
			state.draftingComment = null;
			renderReview();
			return;
		}

		const delCommentBtn = target?.closest("[data-del-comment]");
		if (delCommentBtn && state.selectedChangeId) {
			const cid = delCommentBtn.getAttribute("data-del-comment");
			const next = getCommentsFor(state.selectedChangeId).filter((c) => c.id !== cid);
			state.lineComments.set(state.selectedChangeId, next);
			renderSide();
			renderReview();
			return;
		}

		const copyDraftBtn = target?.closest("[data-copy-draft]");
		if (copyDraftBtn && state.selectedDraft) {
			const kind = copyDraftBtn.getAttribute("data-copy-draft");
			const txt = kind === "commit" ? state.selectedDraft.commitMessage : kind === "pr" ? state.selectedDraft.prBody : state.selectedDraft.ghCommand;
			if (txt) void copy(txt);
			return;
		}

		const presetBtn = target?.closest("[data-preset]");
		if (presetBtn) {
			const preset = PRESETS[presetBtn.getAttribute("data-preset")];
			if (preset) {
				const guide = buildSetupGuide(state.appState);
				if (guide?.needsKey || (guide?.noCoding && preset.mode !== "orchestrate")) {
					toast(guide.needsKey ? "请先接入模型资源，再开始任务" : "还没有可用编码成员，请先接入成员");
					if (guide.canEdit) openResourceDialog(); else setCenterTab("resources");
					return;
				}
				setMode(preset.mode);
				$("#wsBlindReview").checked = preset.blind;
				$("#wsInput").value = preset.prompt;
				setCenterTab("feed");
				resizeInput();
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
			void switchConversation(convBtn.getAttribute("data-conv"));
			return;
		}
	});

	$("#wsEmpty")?.addEventListener("click", async (e) => {
		const btn = e.target instanceof Element ? e.target.closest("[data-setup-action]") : null;
		if (!btn) return;
		const action = btn.getAttribute("data-setup-action") || "";
		try {
			if (action === "connect") openResourceDialog();
			else if (action === "use-native") await runResourceAction("use-native");
			else if (action === "resources") setCenterTab("resources");
			else if (action === "refresh") { await refreshAll(); toast("已重新扫描本机资源"); }
		} catch (err) { toast(`操作失败：${err instanceof Error ? err.message : String(err)}`); }
	});
	$("#wsNewChat").addEventListener("click", () => $("#wsNewConvBtn").click());
	$("#wsNewConvBtn").addEventListener("click", async () => {
		const button = $("#wsNewChat");
		if (button.disabled) return;
		button.disabled = true;
		try {
			await post("/api/conversations", { title: "新对话" });
			location.reload();
		} catch (err) { toast(`创建失败：${err.message}`); }
		finally { button.disabled = false; }
	});
	$("#wsStopBtn").addEventListener("click", async () => {
		try { await post("/api/abort", {}); toast("已发送中止请求"); } catch (err) { toast(err.message); }
	});
	$("#wsApplyBtn").addEventListener("click", async () => {
		if (!state.selectedChangeId) return;
		const ok = await confirmDialog({ title: `确认合并 #${state.selectedChangeId}`, message: "将此隔离分支的客观改动合并到主工作区（不会自动 git commit）。", confirmText: "确认合并" });
		if (!ok) return;
		try {
			const r = await post(`/api/changes/${encodeURIComponent(state.selectedChangeId)}/apply`, {});
			toast(r.message || "已合并到主目录");
			state.lineComments.delete(state.selectedChangeId);
			state.readMarks.delete(state.selectedChangeId);
			persistReadMarks();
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
			state.lineComments.delete(state.selectedChangeId);
			state.readMarks.delete(state.selectedChangeId);
			persistReadMarks();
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
		const comments = getCommentsFor(state.selectedChangeId).map(({ file, line, note: n }) => ({ file, line, note: n }));
		if (!note && !comments.length) { toast("请填写返工意见或先在 Diff 行号点击 + 添加行级批注"); return; }
		try {
			await post(`/api/changes/${encodeURIComponent(state.selectedChangeId)}/revise`, { note, comments });
			$("#wsReviseInput").value = "";
			state.lineComments.delete(state.selectedChangeId);
			$("#wsReviseBox").hidden = true;
			renderSide();
			renderReview();
			toast(comments.length ? `已打包 ${comments.length} 条行级批注发送返工` : "已发送返工意见给内核调度");
		} catch (err) { toast(`打回失败：${err.message}`); }
	});

	// 首次不依赖 SSE 首包；执行期间补齐会话/成员变化，断线时保留已显示的记录。
	setMode(prefs.mode);
	$("#wsBlindReview").checked = prefs.blind;
	if ($("#wsThreadContext")) $("#wsThreadContext").checked = prefs.threadContext !== false;
	state.pendingMember = prefs.member;
	state.pendingModel = prefs.model || "";
	for (const id of prefs.race) state.raceSelected.add(id);
	resizeInput();
	connectSSE();
	if (new URLSearchParams(location.search).get("present") === "1") setPresentation(true);
	// 深链：首屏按 hash 还原视图/改动；浏览器前进后退与外部分享链接同样生效。
	const initialRoute = parseWorkspaceRoute(location.hash);
	const hasRoute = initialRoute.tab !== "feed" || initialRoute.changeId || initialRoute.taskId || initialRoute.evidence || initialRoute.logJobId;
	if (hasRoute) void applyRoute(initialRoute);
	else syncHash();
	window.addEventListener("hashchange", () => void applyRoute(parseWorkspaceRoute(location.hash)));
	// 窗口尺寸变化时重算协作场景与桑基高度（防抖，避免拖动时重绘抖动）。
	let layoutTimer = null;
	window.addEventListener("resize", () => {
		if (layoutTimer) return;
		layoutTimer = setTimeout(() => { layoutTimer = null; renderScene(); }, 140);
	});
	void refreshAll();
	setInterval(() => {
		if (!document.hidden && (state.busyRun || state.live?.busy || state.workbenchStream || state.appState?.jobs?.some((job) => job.status === "running"))) scheduleRefresh();
	}, 2500);

	// 恢复上次拖拽的审阅栏宽度
	// 拖拽调节审阅栏宽度
	(() => {
		const handle = $("#wsResizer");
		if (!handle) return;
		const clampWidth = (value) => Math.round(Math.min(Math.min(window.innerWidth * 0.72, 1100), Math.max(340, value)));
		const applyWidth = (value) => {
			const next = clampWidth(value);
			document.documentElement.style.setProperty("--review-w", `${next}px`);
			handle.setAttribute("aria-valuenow", String(next));
			handle.setAttribute("aria-valuemax", String(Math.round(Math.min(window.innerWidth * 0.72, 1100))));
			try { localStorage.setItem(REVIEW_W_KEY, String(next)); } catch {}
			return next;
		};
		try { handle.setAttribute("aria-valuenow", String(clampWidth(Number(localStorage.getItem(REVIEW_W_KEY)) || 460))); } catch {}
		let dragging = false;
		handle.addEventListener("mousedown", (e) => {
			e.preventDefault();
			dragging = true;
			handle.classList.add("dragging");
			document.body.style.cursor = "col-resize";
		});
		// 键盘可达：←/→ 每次 24px，Home/End 到最小/最大。
		handle.addEventListener("keydown", (e) => {
			if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
			e.preventDefault();
			const current = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--review-w")) || 460;
			const next = e.key === "Home" ? 340 : e.key === "End" ? window.innerWidth : current + (e.key === "ArrowLeft" ? 24 : -24);
			applyWidth(next);
			renderScene();
		});
		window.addEventListener("mousemove", (e) => {
			if (!dragging) return;
			applyWidth(window.innerWidth - e.clientX);
		});
		window.addEventListener("mouseup", () => {
			if (!dragging) return;
			dragging = false;
			handle.classList.remove("dragging");
			document.body.style.cursor = "";
		});
	})();
}
