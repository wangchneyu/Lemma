// Lemma 桌面薄壳（Windows 优先）：
//   - 单实例锁；二次启动聚焦已有窗口
//   - 主进程内嵌 Lemma 服务（dist/main.js，应用模式），窗口指向 /workspace
//   - 若 127.0.0.1:8787 已有 Lemma 实例（本机无头进程等），直接连接复用，不另起服务
//   - 托盘常驻：关闭窗口不退出；托盘菜单可退出
//   - 开机自启默认关（设置持久化到 userData/lemma-shell.json）
//   - 安装器渠道自动更新（electron-updater + GitHub Releases）
const { app, BrowserWindow, Tray, Menu, nativeImage, dialog, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const isPackaged = app.isPackaged;
const SETTINGS_FILE = path.join(app.getPath("userData"), "lemma-shell.json");
const DEFAULT_PORT = Number(process.env.PI_AGENT_PORT || 8787);

function loadSettings() {
	try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch { return {}; }
}
function saveSettings(next) {
	try {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), "utf8");
	} catch { /* 设置持久化失败不阻塞壳 */ }
}
/** 打包后 icon 位于 asar 外（asarUnpack），修正路径供 nativeImage 读取 */
function assetPath(name) {
	const raw = path.join(__dirname, "assets", name);
	return raw.includes("app.asar") ? raw.replace("app.asar", "app.asar.unpacked") : raw;
}
function debounce(fn, ms) {
	let timer = null;
	return (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), ms);
	};
}

let win = null;
let tray = null;
let quitting = false;
let baseUrl = "";
let stopService = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
} else {
	app.setAppUserModelId("com.lemma.agent");
	app.on("second-instance", () => showWindow());
	app.on("activate", () => showWindow());
	// 托盘常驻：窗口全关也不退出
	app.on("window-all-closed", () => {});
	app.on("before-quit", () => { quitting = true; });
	app.whenReady().then(main).catch((error) => {
		console.error("lemma-shell boot error:", error);
		if (process.env.LEMMA_SHELL_SMOKE !== "1") dialog.showErrorBox("Lemma 启动失败", error && error.message ? error.message : String(error));
		app.exit(1);
	});
}

function showWindow() {
	if (!win) return;
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
}

async function probe(port) {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1200) });
		if (!res.ok) return null;
		const body = await res.json();
		return body && body.name === "lemma" ? port : null;
	} catch { return null; }
}

async function fetchState() {
	try {
		const res = await fetch(`${baseUrl}/api/state`, { signal: AbortSignal.timeout(3000) });
		return res.ok ? await res.json() : null;
	} catch { return null; }
}

async function fetchProjects() {
	try {
		const res = await fetch(`${baseUrl}/api/projects`, { signal: AbortSignal.timeout(3000) });
		return res.ok ? await res.json() : null;
	} catch { return null; }
}

/** 落点：未配置 → /workspace 引导；有任务在跑或待合并 → /workspace；否则 → 应用首页 /home */
async function decideLanding() {
	try {
		const st = await fetchState();
		if (!st) return "/workspace";
		if (st.needsOnboarding) return "/workspace";
		const busy = Array.isArray(st.jobs) && st.jobs.some((j) => j.status === "running");
		const pending = Number(st.changeCounts?.pending ?? 0) > 0;
		return busy || pending ? "/workspace" : "/home";
	} catch { return "/workspace"; }
}

async function openWindow() {
	const landing = await decideLanding();
	const settings = loadSettings();
	const bounds = settings.bounds;
	win = new BrowserWindow({
		width: bounds?.width || 1440,
		height: bounds?.height || 900,
		x: bounds?.x,
		y: bounds?.y,
		minWidth: 960,
		minHeight: 620,
		title: "Lemma",
		icon: assetPath("icon.png"),
		autoHideMenuBar: true,
		show: false,
		backgroundColor: "#0f1115",
		webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
	});
	win.once("ready-to-show", () => { if (win) win.show(); });
	win.on("close", (event) => {
		if (!quitting && win) { event.preventDefault(); win.hide(); }
	});
	win.on("closed", () => { win = null; });
	const persistBounds = debounce(() => {
		if (!win || win.isDestroyed() || win.isMinimized()) return;
		const s = loadSettings();
		s.bounds = win.getBounds();
		saveSettings(s);
	}, 1000);
	win.on("move", persistBounds);
	win.on("resize", persistBounds);
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:/i.test(url)) shell.openExternal(url);
		return { action: "deny" };
	});
	win.loadURL(`${baseUrl}${landing}`);
}

async function quitApp() {
	if (quitting) return;
	quitting = true;
	try { if (stopService) await stopService(); } catch { /* 服务停不下来也照常退出 */ }
	app.exit(0);
}

async function toggleWorkflow(pause) {
	try {
		await fetch(`${baseUrl}/api/workflow`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: pause ? "pause" : "resume" }),
		});
	} catch { /* 界面状态照常刷新 */ }
	void rebuildTrayMenu();
}

async function openProjectPath(targetPath) {
	try {
		const res = await fetch(`${baseUrl}/api/projects/open`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: targetPath }),
		});
		if (!res.ok) {
			const body = await res.json().catch(() => ({}));
			dialog.showErrorBox("Lemma", body.error || `打开项目失败（HTTP ${res.status}）`);
			return;
		}
		showWindow();
		if (win) win.loadURL(`${baseUrl}/workspace`);
	} catch (error) {
		dialog.showErrorBox("Lemma", error && error.message ? error.message : String(error));
	}
}

async function pickProject() {
	const result = await dialog.showOpenDialog(win ?? undefined, {
		title: "打开项目目录",
		properties: ["openDirectory"],
	});
	if (result.canceled || !result.filePaths[0]) return;
	await openProjectPath(result.filePaths[0]);
}

async function rebuildTrayMenu() {
	if (!tray) return;
	const settings = loadSettings();
	const st = await fetchState();
	const paused = st?.workflow?.paused === true;
	const projectPayload = await fetchProjects();
	const projects = Array.isArray(projectPayload?.projects) ? projectPayload.projects.slice(0, 8) : [];
	const devArgs = isPackaged ? [] : [path.join(__dirname, "main.cjs")];
	const items = [
		{ label: "打开 Lemma", click: () => showWindow() },
		{ label: "打开项目…", click: () => void pickProject() },
		...(projects.length
			? [{ label: "最近项目", submenu: projects.map((p) => ({ label: p.name, sublabel: p.path, click: () => void openProjectPath(p.path) })) }]
			: []),
		{ type: "separator" },
		{ label: paused ? "恢复自动协作" : "暂停自动协作", click: () => void toggleWorkflow(!paused) },
		{
			label: "开机自启",
			type: "checkbox",
			checked: !!settings.autostart,
			click: (item) => {
				const s = loadSettings();
				s.autostart = !!item.checked;
				saveSettings(s);
				app.setLoginItemSettings({ openAtLogin: !!item.checked, path: process.execPath, args: devArgs });
			},
		},
		{ type: "separator" },
		{ label: "退出 Lemma", click: () => void quitApp() },
	];
	tray.setContextMenu(Menu.buildFromTemplate(items));
}

function setupTray(icon) {
	tray = new Tray(icon);
	tray.setToolTip("Lemma");
	tray.on("click", () => showWindow());
	tray.on("right-click", () => void rebuildTrayMenu());
	void rebuildTrayMenu();
}

function parseLemmaArgs() {
	try {
		const raw = JSON.parse(process.env.LEMMA_ARGS || "[]");
		return Array.isArray(raw) ? raw : [];
	} catch { return []; }
}

function setupUpdater() {
	if (!isPackaged) return;
	try {
		const { autoUpdater } = require("electron-updater");
		autoUpdater.autoDownload = true;
		autoUpdater.on("update-downloaded", () => {
			const choice = dialog.showMessageBoxSync({
				type: "info",
				title: "Lemma 更新",
				message: "新版本已下载，重启后生效。",
				buttons: ["立即重启", "稍后"],
			});
			if (choice === 0) {
				quitting = true;
				autoUpdater.quitAndInstall();
			}
		});
		setTimeout(() => void autoUpdater.checkForUpdates().catch(() => {}), 5000);
	} catch { /* 无更新器（npm 渠道）时静默 */ }
}

async function main() {
	const settings = loadSettings();
	// 开机自启（默认关；每次启动按持久化设置对齐系统状态）
	const devArgs = isPackaged ? [] : [path.join(__dirname, "main.cjs")];
	app.setLoginItemSettings({ openAtLogin: !!settings.autostart, path: process.execPath, args: devArgs });

	// 1) 已有 Lemma 实例（无头进程等）→ 直接连接复用
	const existing = await probe(DEFAULT_PORT);
	if (existing) {
		baseUrl = `http://127.0.0.1:${existing}`;
		setupTray(nativeImage.createFromPath(assetPath("tray.png")));
		await openWindow();
		console.log("lemma-shell: connected to existing instance", baseUrl);
		if (process.env.LEMMA_SHELL_SMOKE === "1" && win) {
			win.webContents.once("did-finish-load", () => {
				setTimeout(() => { console.log("lemma-shell smoke: ok"); void quitApp(); }, 2500);
			});
		}
		return;
	}

	// 2) 主进程内嵌服务
	const distMain = path.join(__dirname, "..", "dist", "main.js");
	console.log("lemma-shell: dist=", distMain, "exists=", fs.existsSync(distMain));
	if (!fs.existsSync(distMain)) {
		dialog.showErrorBox("Lemma", `未找到服务模块：${distMain}\n请重新安装（npm install -g lemma-agent），或先执行 npm run build。`);
		app.quit();
		return;
	}
	const { startService } = await import(pathToFileURL(path.join(__dirname, "..", "dist", "service.js")).href);
	const info = await new Promise((resolve, reject) => {
		startService({
			argv: parseLemmaArgs(),
			autoExit: false,
			onReady: (ready) => resolve(ready),
		}).then(
			() => { if (!quitting) app.exit(0); },
			reject,
		);
	});
	console.log("lemma-shell: service ready", info.url);
	if (!info.url) {
		throw new Error("本地服务没能启动（端口可能被非 Lemma 进程占用）。请检查 127.0.0.1:8787 后重试。");
	}
	stopService = info.stop;
	baseUrl = info.url.replace(/\/$/, "");
	setupTray(nativeImage.createFromPath(assetPath("tray.png")));
	await openWindow();
	setupUpdater();
	// 冒烟模式（LEMMA_SHELL_SMOKE=1）：窗口加载后自动退出，供 CI/本地验证
	if (process.env.LEMMA_SHELL_SMOKE === "1" && win) {
		win.webContents.once("did-finish-load", () => {
			setTimeout(() => { console.log("lemma-shell smoke: ok"); void quitApp(); }, 2500);
		});
	}
}
