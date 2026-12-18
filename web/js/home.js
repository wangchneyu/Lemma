// Lemma 应用首页：最近对话 / 纳管项目 / 首次引导 / 状态条。
// 只调用只读接口与少量控制接口（open/select/create/remove），全部走现有 API。
(() => {
	"use strict";
	const $ = (id) => document.getElementById(id);
	const esc = (text) => String(text ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

	// 主题跟随工作区设置（workspace 与首页共用同一个 key）
	const theme = localStorage.getItem("pi-agent-theme");
	if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);

	let toastTimer = null;
	function toast(text, isError = false) {
		const el = $("homeToast");
		el.textContent = text;
		el.classList.toggle("err", isError);
		el.hidden = false;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
	}

	async function api(path, options) {
		const res = await fetch(path, options);
		const type = res.headers.get("content-type") || "";
		const body = type.includes("json") ? await res.json() : await res.text();
		if (!res.ok) throw new Error((body && (body.error || body.message)) || `HTTP ${res.status}`);
		return body;
	}

	function renderConversations(list) {
		const host = $("homeConvList");
		if (!list || !list.length) {
			host.innerHTML = `<div class="home-empty">还没有对话。点击右上角「进入工作区」发起第一次协作，或「新建对话」开始。</div>`;
			return;
		}
		host.innerHTML = list.slice(0, 12).map((item) => {
			const badges = [];
			if (item.current) badges.push(`<span class="home-badge ok">当前</span>`);
			if (item.runningJobs > 0) badges.push(`<span class="home-badge run">后台 ${item.runningJobs}</span>`);
			if (item.busy) badges.push(`<span class="home-badge run">运行中</span>`);
			const workdir = item.workdir ? `<span class="mono">${esc(item.workdir)}</span>` : "";
			const time = item.digest?.lastAt ? `<span>${new Date(item.digest.lastAt).toLocaleString("zh-CN")}</span>` : "";
			return `<div class="home-item" data-id="${esc(item.id)}">
				<div class="home-item-main">
					<div class="home-item-title">${esc(item.title)}</div>
					<div class="home-item-meta">${workdir}${time}</div>
				</div>
				<div class="home-item-actions">${badges.join("")}<button class="btn ghost open-conv">打开</button></div>
			</div>`;
		}).join("");
		host.querySelectorAll(".open-conv").forEach((btn) => {
			btn.addEventListener("click", () => {
				const id = btn.closest(".home-item").dataset.id;
				void openConversation(id);
			});
		});
	}

	function renderProjects(list, currentPath) {
		const host = $("homeProjectList");
		if (!list || !list.length) {
			host.innerHTML = `<div class="home-empty">暂无纳管项目。进入项目目录运行 lemma，或在下方输入路径直接打开。</div>`;
			return;
		}
		const norm = (p) => (p || "").replace(/\\/g, "/").toLowerCase();
		host.innerHTML = list.slice(0, 12).map((item) => {
			const active = norm(item.path) === norm(currentPath) || item.active;
			return `<div class="home-item" data-path="${esc(item.path)}">
				<div class="home-item-main">
					<div class="home-item-title">${esc(item.name)}${active ? `<span class="home-badge ok" style="margin-left:8px">当前</span>` : ""}</div>
					<div class="home-item-meta"><span class="mono">${esc(item.path)}</span></div>
				</div>
				<div class="home-item-actions">
					<button class="btn ghost open-proj">打开工作区</button>
					<button class="btn danger rm-proj" title="从列表移除（不影响源码）">移除</button>
				</div>
			</div>`;
		}).join("");
		host.querySelectorAll(".open-proj").forEach((btn) => {
			btn.addEventListener("click", () => {
				void openProject(btn.closest(".home-item").dataset.path);
			});
		});
		host.querySelectorAll(".rm-proj").forEach((btn) => {
			btn.addEventListener("click", () => {
				const path = btn.closest(".home-item").dataset.path;
				if (!confirm(`从纳管列表移除 ${path}？（源码不受影响）`)) return;
				void api("/api/projects/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) })
					.then(() => { toast("已移除。"); return refresh(); })
					.catch((error) => toast(error.message, true));
			});
		});
	}

	async function openConversation(id) {
		try {
			await api(`/api/conversations/${encodeURIComponent(id)}/select`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
			setTimeout(() => { location.href = "/workspace"; }, 500);
		} catch (error) {
			toast(error.message, true);
		}
	}

	async function openProject(targetPath) {
		try {
			await api("/api/projects/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: targetPath }) });
			setTimeout(() => { location.href = "/workspace"; }, 500);
		} catch (error) {
			toast(error.message, true);
		}
	}

	async function renderStatus(state) {
		const strip = $("homeStatusStrip");
		if (!state) { strip.hidden = true; return; }
		const parts = [];
		parts.push(`<span>总控：${esc(state.orchestrator?.describe || "-")}</span>`);
		if (state.orchestrator?.keySource) parts.push(`<span>凭据：${esc(state.orchestrator.keySource)}</span>`);
		if (state.profile) parts.push(`<span>档位：${esc(state.profile)}</span>`);
		const running = Array.isArray(state.jobs) ? state.jobs.filter((j) => j.status === "running").length : 0;
		if (running) parts.push(`<span class="home-badge run">后台派工 ${running}</span>`);
		const pending = Number(state.changeCounts?.pending ?? 0);
		if (pending) parts.push(`<span class="home-badge warn">待合并改动 ${pending}</span>`);
		if (state.workflow?.paused) parts.push(`<span class="home-badge warn">自动协作已暂停</span>`);
		strip.hidden = false;
		strip.innerHTML = parts.join("");
	}

	async function refresh() {
		const [statePayload, convPayload, projPayload] = await Promise.all([
			fetch("/api/state").then((r) => (r.ok ? r.json() : null)).catch(() => null),
			fetch("/api/conversations").then((r) => (r.ok ? r.json() : null)).catch(() => null),
			fetch("/api/projects").then((r) => (r.ok ? r.json() : null)).catch(() => null),
		]);
		const state = statePayload;
		if (state) {
			$("homeSetupCard").hidden = !state.needsOnboarding;
			$("homeInstancePill").hidden = false;
			$("homeFootLeft").textContent = `Lemma · ${state.conversation?.id || "default"} · ${state.workdir || ""}`;
		} else {
			$("homeInstancePill").hidden = true;
			$("homeInstancePill").textContent = "连接中断";
			toast("无法连接本地服务，请确认 Lemma 仍在运行。", true);
		}
		renderConversations((convPayload || {}).conversations || []);
		renderProjects((projPayload || {}).projects || [], (projPayload || {}).current);
		await renderStatus(state);
	}

	$("homeRefreshBtn").addEventListener("click", () => void refresh());
	$("homeNewConvBtn").addEventListener("click", async () => {
		try {
			const created = await api("/api/conversations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
			await api(`/api/conversations/${encodeURIComponent(created.id)}/select`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
			setTimeout(() => { location.href = "/workspace"; }, 500);
		} catch (error) {
			toast(error.message, true);
		}
	});
	$("homeOpenBtn").addEventListener("click", () => {
		const path = $("homeOpenPath").value.trim();
		if (!path) return toast("请输入项目目录路径。", true);
		void openProject(path);
	});
	$("homeOpenPath").addEventListener("keydown", (event) => {
		if (event.key === "Enter") $("homeOpenBtn").click();
	});

	void refresh();
	const poll = setInterval(() => void refresh(), 8000);
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) void refresh();
	});
	window.addEventListener("beforeunload", () => clearInterval(poll));
})();
