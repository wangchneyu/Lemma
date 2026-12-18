#!/usr/bin/env node
// Lemma 启动入口（应用优先）：
//   lemma                            拉起桌面应用（Electron 薄壳 + /workspace）；无壳时降级为「本地服务 + 默认浏览器」
//   lemma "任务" / --issue(s) / --pr-sync   无头批处理：优先投递到运行中的实例，否则本地直跑
//   lemma projects | doctor | --version | --help   原有子命令
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const distMain = join(root, "dist", "main.js");
const desktopMain = join(root, "desktop", "main.cjs");

const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
	const name = typeof args[0] === "string" ? args[0] : (warning && typeof warning === "object" ? warning.name : undefined);
	if (name === "ExperimentalWarning") return;
	return origEmitWarning(warning, ...args);
};

const argv = process.argv.slice(2);
const valueFlags = new Set(["--config", "--project", "--profile", "--resume", "--session", "--issue", "--issues", "--pr-sync"]);
const valueIndices = new Set();
const readFlagValue = (flag) => {
	const eq = argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
	if (eq) return eq;
	const idx = argv.indexOf(flag);
	if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("-")) {
		valueIndices.add(idx + 1);
		return argv[idx + 1];
	}
	return undefined;
};
for (const flag of valueFlags) readFlagValue(flag);
const positionals = argv.filter((a, idx) => !a.startsWith("-") && !valueIndices.has(idx));

if (argv.includes("--version") || argv.includes("-v")) {
	const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
	console.log(`${pkg.name} v${pkg.version}`);
	process.exit(0);
}

if (argv.includes("--help") || argv.includes("-h")) {
	console.log([
		"Lemma (lemma-agent) — 面向 coding 场景的持久化多 Agent 协同研发工作台（应用形态）",
		"",
		"用法：",
		"  lemma                         启动 Lemma 桌面应用（托盘常驻；无桌面壳时自动打开浏览器 /workspace）",
		"  lemma \"你的任务\"              无头单次运行任务，完成后自动退出（优先投递到运行中的实例）",
		"  lemma --issue=#42             无人值守导入 Issue 并闭环执行",
		"  lemma --issues=12,15 --draft-pr  夜间批量执行多个 GitHub Issue 并汇总晨间简报",
		"  lemma --pr-sync=<PR编号|URL> [--push-fix]  拉取 PR Review 意见与 CI 失败日志并处理",
		"  lemma --project=<编号|名|路径> 从任意目录直达已纳管项目",
		"  lemma doctor                  一键体检 Git / gh / Docker / 成员密钥 / 仓库工具链",
		"  lemma projects                列出本机纳管的全部历史项目与路径",
		"  lemma --version / -v          查看版本号",
		"",
		"零污染默认：未在仓库指定 storage 时，会话库与 worktree 自动存放于 ~/.lemma/projects/。",
		"首次使用：启动应用后在 /workspace 引导页配置总调度模型与 API 凭据。",
	].join("\n"));
	process.exit(0);
}

if (positionals[0] === "projects" || argv.includes("--projects")) {
	const { ProjectCatalog } = await import(new URL("../dist/projects.js", import.meta.url).href);
	const catalog = new ProjectCatalog();
	const list = catalog.list();
	if (!list.length) {
		console.log("暂无历史项目记录；进入任意项目目录直接执行 lemma 即可自动纳管。");
	} else {
		console.log("已纳管项目（通过 lemma --project=<编号|名称> 启动）：");
		list.forEach((p, idx) => {
			console.log(`  [${idx + 1}] ${p.name}  (${p.path})`);
		});
	}
	process.exit(0);
}

if (positionals[0] === "doctor" || argv.includes("--doctor")) {
	const { ProjectCatalog, resolveStartupWorkspace } = await import(new URL("../dist/projects.js", import.meta.url).href);
	const { applyWorkflowProfile, isWorkflowProfileId } = await import(new URL("../dist/profiles.js", import.meta.url).href);
	const { formatDoctorReport, runDoctorCheck } = await import(new URL("../dist/doctor.js", import.meta.url).href);
	const configArg = readFlagValue("--config");
	const projectArg = readFlagValue("--project");
	const profileArg = readFlagValue("--profile");
	const startup = resolveStartupWorkspace({
		envConfigPath: configArg || process.env.PI_AGENT_CONFIG,
		projectArg,
		catalog: new ProjectCatalog(),
	});
	if (profileArg && isWorkflowProfileId(profileArg)) {
		applyWorkflowProfile(startup.baseConfig, profileArg);
	}
	const report = runDoctorCheck(startup.baseConfig);
	console.log(formatDoctorReport(report));
	process.exit(0);
}

const hasBatchArgs = positionals.length > 0 || ["--issue", "--issues", "--pr-sync"].some((f) => argv.includes(f) || argv.some((a) => a.startsWith(`${f}=`)));
const headless = argv.includes("--headless");

if (hasBatchArgs) {
	await runHeadless(argv);
} else if (headless) {
	console.error("用法：lemma --headless \"任务\" 或 lemma --issue/--issues/--pr-sync …（无头模式需要任务参数）");
	process.exit(1);
} else {
	await launchApp(argv);
}

/** 无头批处理：优先投递到运行中的实例（HTTP），否则本地直跑（行为与旧版一致） */
async function runHeadless(args) {
	const instance = await probeInstance();
	if (instance) {
		await submitToInstance(instance, args);
		return;
	}
	if (!existsSync(distMain)) {
		console.error("未找到服务模块（dist/main.js）。请先执行 npm run build 或重新安装 lemma-agent。");
		process.exit(1);
	}
	const { startMain } = await import(new URL("../dist/main.js", import.meta.url).href);
	await startMain({ argv: args });
}

async function probeInstance() {
	const port = Number(process.env.PI_AGENT_PORT || 8787);
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1500) });
		if (!res.ok) return null;
		const body = await res.json();
		return body && body.name === "lemma" ? { port } : null;
	} catch {
		return null;
	}
}

function toBatchRequest(args) {
	const value = (f) => {
		const eq = args.find((a) => a.startsWith(`${f}=`))?.slice(f.length + 1);
		if (eq !== undefined) return eq;
		const idx = args.indexOf(f);
		return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-") ? args[idx + 1] : undefined;
	};
	const has = (f) => args.includes(f);
	const issues = value("--issues");
	if (issues) return { kind: "issues", issues, strict: !has("--no-strict"), draftPr: has("--draft-pr"), forceIssue: has("--force-issue") };
	const issue = value("--issue");
	if (issue) return { kind: "issue", issue, strict: !has("--no-strict"), draftPr: has("--draft-pr"), forceIssue: has("--force-issue") };
	const pr = value("--pr-sync");
	if (pr) return { kind: "pr-sync", pr, pushFix: has("--push-fix") };
	const skipped = new Set(["--config", "--project", "--profile", "--resume", "--session", "--issue", "--issues", "--pr-sync", "--headless", "--no-web"]);
	const valueIndices = new Set();
	for (const f of ["--config", "--project", "--profile", "--resume", "--session", "--issue", "--issues", "--pr-sync"]) {
		const idx = args.indexOf(f);
		if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("-")) valueIndices.add(idx + 1);
	}
	const positionals = args.filter((a, idx) => !a.startsWith("-") && !valueIndices.has(idx));
	const task = positionals.join(" ").trim();
	if (!task) throw new Error("没有可执行的任务。");
	return { kind: "task", task };
}

async function submitToInstance({ port }, args) {
	let request;
	try {
		request = toBatchRequest(args);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
	console.log(`检测到运行中的 Lemma 实例（127.0.0.1:${port}），任务已投递到同一会话账本…\n`);
	const res = await fetch(`http://127.0.0.1:${port}/api/batch?wait=1`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(request),
	});
	if (!res.ok) {
		console.error(`投递失败：HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
		process.exit(1);
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	let result = null;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
		let idx;
		while ((idx = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, idx);
			buf = buf.slice(idx + 1);
			if (!line.trim()) continue;
			try {
				const msg = JSON.parse(line);
				if (msg.log !== undefined) console.log(msg.log);
				else if (msg.result) result = msg.result;
				else if (msg.error) console.error(msg.error);
			} catch {
				console.log(line);
			}
		}
	}
	if (!result) {
		console.error("未收到执行结果。");
		process.exit(1);
	}
	if (result.message) console.log(result.message);
	if (result.briefPath) console.log(`晨间简报：${result.briefPath}`);
	if (result.prUrl) console.log(`Draft PR：${result.prUrl}`);
	process.exit(result.exitCode ?? 1);
}

/** 应用启动：优先桌面壳，其次浏览器降级模式 */
async function launchApp(args) {
	const electronPath = tryResolveElectron();
	if (electronPath && existsSync(desktopMain)) {
		const child = spawn(electronPath, [desktopMain], {
			cwd: root,
			env: { ...process.env, LEMMA_ARGS: JSON.stringify(args) },
			stdio: "ignore",
			detached: true,
			windowsHide: true,
		});
		child.on("error", (err) => {
			console.error(`Lemma 应用启动失败：${err.message}（改用浏览器模式）`);
			void launchBrowserMode(args);
		});
		child.unref();
		console.log("Lemma 已启动：窗口与托盘就绪（关闭窗口不会退出，托盘菜单可彻底退出）。");
		return;
	}
	await launchBrowserMode(args);
}

async function launchBrowserMode(args) {
	if (!existsSync(distMain)) {
		console.error("未找到服务模块（dist/main.js）。请先执行 npm run build 或重新安装 lemma-agent。");
		process.exit(1);
	}
	console.log("未检测到桌面壳，使用浏览器模式：本地服务 + 默认浏览器打开 /workspace（Ctrl+C 退出）。");
	const { startMain } = await import(new URL("../dist/main.js", import.meta.url).href);
	await startMain({ argv: [...args, "--web-only", "--open"], webOnly: true, autoExit: true });
}

function tryResolveElectron() {
	try {
		return require("electron");
	} catch {
		return null;
	}
}
