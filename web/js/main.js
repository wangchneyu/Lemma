// 后台入口：路由、顶栏状态、导航计数、主题，以及把数据变化分发给当前页面。
import { closeDrawer } from "./drawer.js";
import { buildRuns, connect, pendingChanges, runningJobs, store, subscribe } from "./store.js";
import { noteSlots } from "./ticket.js";
import { $, $$, FAILURE_LABEL, confirmDialog, copy, post, toast } from "./util.js";
import { VIEWS } from "./views.js";
import "./conversations.js";

const content = $("#content");
let view = null;
let viewName = "";

// ---------- 路由：#/页面/参数 ----------
function route() {
	const [name, ...params] = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
	const target = VIEWS[name] ? name : "overview";
	const key = `${target}/${params.join("/")}`;
	if (key === viewName) return;
	view?.unmount?.();
	viewName = key;
	view = VIEWS[target]();
	closeDrawer();
	$("#pageTitle").textContent = view.title;
	$("#pageSub").textContent = view.sub;
	document.title = `${view.title} · Lemma 后台`;
	for (const a of $$("#nav a")) a.classList.toggle("active", a.dataset.view === target);
	content.replaceChildren();
	content.scrollTop = 0;
	view.mount(content, params);
}
addEventListener("hashchange", route);

// ---------- 顶栏 / 导航 ----------
function renderChrome() {
	const { live, state } = store;
	$("#pageSub").textContent = view?.sub ?? "";
	const status = $("#status");
	const running = live.tools.filter((t) => t.status === "running" && t.name.startsWith("ask_")).length;
	const inbox = live.inbox ?? [];
	const steers = inbox.filter((i) => i.mode === "steer").length;
	const queued = inbox.length - steers;
	const jobs = runningJobs().length;
	const waiting = `${steers ? ` · 插话 ${steers}` : ""}${queued ? ` · 排队 ${queued}` : ""}${jobs ? ` · 后台 ${jobs}` : ""}`;
	// 失败之后做过「重置上下文」（最后一条记录是重置分隔线）：上一轮的失败已经不相关了
	const resetSince = store.items.at(-1)?.type === "divider" && store.items.at(-1)?.label === "新的上下文";
	const failure = resetSince ? undefined : live.runFailure;
	if (live.busy) {
		status.dataset.state = "busy";
		$("#statusText").textContent = `调度中 · 第 ${live.turns + 1} 轮${running ? ` · ${running} 名成员执行中` : ""}${live.retry ? " · 模型重试中" : ""}${waiting}`;
	} else if (jobs) {
		status.dataset.state = "busy";
		$("#statusText").textContent = `后台执行中 · ${jobs} 项（总调度空闲，结果回来后自动继续）`;
	} else if (failure && failure.reason !== "aborted") {
		status.dataset.state = "failed";
		// 服务商内容检查拦下整段上下文时，续跑没用，提示重置上下文
		const blocked = failure.reason === "model_error" && /violate .*(terms|usage polic)|blocked as it seems|content (policy|filter)|内容(安全|审核|政策)/i.test(failure.detail ?? "");
		$("#statusText").textContent = blocked ? "上一轮被模型服务商拦截：点「重置上下文」恢复" : `上一轮未完成：${FAILURE_LABEL[failure.reason] ?? failure.reason}`;
	} else {
		status.dataset.state = "idle";
		$("#statusText").textContent = failure ? "待命 · 上一轮已中止" : "待命";
	}
	$("#stopBtn").hidden = !live.busy;
	const turnMeter = $("#turnMeter");
	if (turnMeter) {
		const maxTurns = state?.orchestrator?.maxTurns ?? 40;
		const threshold = state?.handoffThresholdTurns ?? Math.max(8, Math.floor(maxTurns * 0.75));
		const curTurns = Number(live.turns ?? 0);
		if (curTurns > 0) {
			turnMeter.hidden = false;
			turnMeter.textContent = `轮次 ${curTurns}/${maxTurns}`;
			turnMeter.dataset.warn = curTurns >= threshold ? "1" : "";
			turnMeter.title = curTurns >= threshold ? `已达自动阶段接力阈值（${threshold} 轮），建议在阶段完成时执行阶段接力` : `当前总控已用 ${curTurns} 轮（上限 ${maxTurns}，达到 ${threshold} 轮自动触发阶段接力）`;
		} else {
			turnMeter.hidden = true;
		}
	}
	const stallsCount = (state?.workflowStalls ?? []).length;
	const counts = {
		runs: buildRuns().filter((r) => !r.divider).length + (store.hasMore ? "+" : ""),
		dispatches: store.dispatches.length || "",
		changes: pendingChanges().length || "",
		project: (() => {
			const tasks = (state?.project?.tasks ?? []).filter((t) => t.status !== "dropped");
			return tasks.length ? `${tasks.filter((t) => t.status === "done").length}/${tasks.length}` : "";
		})(),
		sessions: state?.sessions.length || "",
		dag: (() => {
			if (stallsCount > 0) return `告警 ${stallsCount}`;
			const tasks = (state?.project?.tasks ?? []).filter((t) => t.status === "doing" || t.status === "review");
			return tasks.length ? `${tasks.length} 活跃` : "";
		})(),
		topology: runningJobs().length ? `后台 ${runningJobs().length}` : "",
		gateway: (() => {
			const ps = state?.proxyStatus;
			if (!ps?.enabled) return "";
			const cooled = ps.pool?.cooledKeys?.length ?? 0;
			return cooled > 0 ? `冷却 ${cooled}` : "运行";
		})(),
	};
	for (const [k, v] of Object.entries(counts)) {
		const el = $(`[data-count="${k}"]`);
		if (el) {
			el.textContent = v ? String(v) : "";
			if (k === "dag") el.classList.toggle("alert", stallsCount > 0);
		}
	}
}

subscribe((kind, payload) => {
	if (kind === "conn") {
		const conn = $("#conn");
		conn.dataset.state = store.connected ? "open" : "lost";
		conn.textContent = store.connected ? "已连接终端" : "与终端断开，重连中";
		return;
	}
	if (kind === "live" || kind === "snapshot") noteSlots(store.live.tools);
	renderChrome();
	if (kind === "snapshot") {
		// 重新连上终端（比如终端重启了）：整页重建
		viewName = "";
		route();
		return;
	}
	view?.update(kind, payload);
});

// 每秒刷新计时（执行中的派工、运行时长）
setInterval(() => {
	if (store.live.busy || runningJobs().length) view?.update("tick");
}, 1000);

// ---------- 控制 ----------
$("#stopBtn").addEventListener("click", async () => {
	try {
		await post("/api/abort");
		toast("已中止本轮");
	} catch (err) {
		toast(`中止失败：${err.message}`);
	}
});
$("#resetBtn").addEventListener("click", async () => {
	const choice = await confirmDialog({
		title: "重置当前总控上下文",
		message: "将总控模型（总调度）的本轮对话记忆清零，相当于在聊天里发一次“忘记刚才说的、重新开始”。",
		details: [
			"会重置：总控下一条消息不再携带之前的上下文（可省 Token、摆脱跑偏或上游内容拦截）。",
			"会保留：当前对话的聊天记录、派工明细、待合并改动与用量统计都会留在当前会话中。",
			"如果你想另起一套完全独立的会话和后台数据，可以点左下角的“改为新建对话”。",
		],
		confirmText: "确认重置上下文",
		cancelText: "取消",
		altText: "改为新建对话",
	});
	if (choice === "alt") {
		$("#sideNewConversationBtn")?.click();
		return;
	}
	if (!choice) return;
	try {
		await post("/api/reset", { expectedSession: store.state?.conversation?.id });
		toast("已开始新的上下文");
	} catch (err) {
		toast(`操作失败：${err.message}`);
	}
});
document.addEventListener("click", (e) => {
	const target = e.target instanceof Element ? e.target.closest("[data-copy]") : null;
	if (target) {
		e.preventDefault();
		copy(target.getAttribute("data-copy"));
	}
});

// ---------- 主题 ----------
function applyTheme(theme) {
	if (theme) document.documentElement.dataset.theme = theme;
	else delete document.documentElement.dataset.theme;
}
try {
	applyTheme(localStorage.getItem("pi-agent-theme"));
} catch {
	/* 无存储权限时跟随系统 */
}
$("#themeToggle").addEventListener("click", () => {
	const current = document.documentElement.dataset.theme ?? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
	const next = current === "light" ? "dark" : "light";
	applyTheme(next);
	try {
		localStorage.setItem("pi-agent-theme", next);
	} catch {
		/* 忽略 */
	}
});

route();
connect();
