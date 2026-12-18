// 入口（终端是主体，后台网页随终端一起启动）：
//   npm start                 真实模型 + 新版终端 + 后台网页 http://127.0.0.1:8787
//   npm start -- "你的问题"    单次提问，答完退出（不开后台）
//   npm run tui               新版终端，真实模型；--plain 回到普通模式
//   --no-web                  不开后台网页
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { clearLine, createInterface, cursorTo, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { startAdmin, type AdminServer } from "./admin.ts";
import { startProxyServer, type ProxyServerHandle } from "./proxy.ts";
import { Board, boardTasks, STATUS_LABEL, type BoardState } from "./board.ts";
import { applyChange, cleanChanges, dropChange, pendingChanges } from "./change-ops.ts";
import { initRules, promoteLessonsToRules, scanConventions, syncRules } from "./conventions.ts";
import { openApp } from "./app.ts";
import { loadConfig, sameConfigRepoRoot, type AppConfig } from "./config.ts";
import { memberSettingsCommand, MEMBER_HELP, type SettingQuestion } from "./member-settings.ts";
import { createBootPrompter, needsFirstRunOnboarding, runTerminalOnboarding } from "./onboarding.ts";
import { editSettings, type SettingsDraft } from "./settings.ts";
import { clip, Jobs, type JobRecord, type JobsState } from "./jobs.ts";
import { createOrchestratorModel, orchestratorKeyWarning, type OrchestratorModel } from "./models.ts";
import { controllerModels, nativeModelCatalog, selectControllerModel, restoreControllerModel } from "./model-selection.ts";
import { colors as c, follow, setOutputSink, writeLine as log } from "./printer.ts";
import { formatBlindReviewCard, formatRouteCard } from "./workbench-cards.ts";
import { AgentSessions, RunBudget } from "./dispatch.ts";
import { distillReviewLessons, Learning } from "./learning.ts";
import { addRepoMemory, clearRepoMemory, loadRepoMemory, removeRepoMemory, type RepoMemoryKind } from "./repo-memory.ts";
import { Results, resultPage } from "./results.ts";
import { Operations, operationList, resolveOperation } from "./operations.ts";
import { CostLedger, Resources, resourceSnapshot } from "./resources.ts";
import { resultExcerpt } from "./deliverables.ts";
import { taskCommand, TASK_HELP } from "./task-commands.ts";
import { AgentTerminal, type ApplyPromptDecision, type ApplyPromptRequest } from "./terminal.ts";
import { conversationWelcome } from "./terminal-layout.ts";
import { readyTasks, taskReadiness } from "./task-readiness.ts";
import { detectWorkflowStalls } from "./task-workflow.ts";
import { toViewItem } from "./view.ts";
import { buildPortableSessionJson, renderPortableSessionMarkdown } from "./workbench-cards.ts";
import {
	buildBatchMorningBrief,
	buildIssueAutonomousPrompt,
	buildMorningBrief,
	buildPrSyncPrompt,
	checkRepoContributionPolicy,
	createDraftPr,
	evaluateBatchIssueOutcome,
	fetchGithubIssue,
	fetchPrFeedback,
	formatIssueGoal,
	parseBatchIssueRefs,
	pushPrBranchFix,
	runIssueBatchQueue,
	type GithubIssue,
} from "./issue-workflow.ts";
import { Integrations, integrationSummary } from "./integrations.ts";
import { listNativeConversations, watchTerminalState } from "./terminal-state.ts";
import { SessionCatalog } from "./sessions.ts";
import { findRepoRoot, initProjectConfig, ProjectCatalog, projectIdForPath, resolveStartupWorkspace } from "./projects.ts";
import { liveDigest, storedDigest } from "./digest.ts";
import { formatDoctorReport, runDoctorCheck } from "./doctor.ts";
import { applyWorkflowProfile, isWorkflowProfileId, profileToRoutingBudgetMode, WORKFLOW_PROFILES } from "./profiles.ts";
import { formatContextLens } from "./context-lens.ts";
import { spawn } from "node:child_process";
import { parseBatchRequest, type BatchRequest, type BatchResult } from "./batch-api.ts";

const APP_VERSION = (() => {
	try { return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "1.1.4"); }
	catch { return "1.1.4"; }
})();

export interface MainOverrides {
	config?: (base: AppConfig) => AppConfig;
	createOrchestrator?: (config: AppConfig) => OrchestratorModel;
	onOrchestrator?: (model: OrchestratorModel) => void;
	/** 显式指定命令行参数（默认取 process.argv.slice(2)；应用壳宿主进程的 argv 不是 Lemma 参数时使用） */
	argv?: string[];
	/** 应用模式：只启动服务与网页，不进 TUI/REPL，进程驻留直到 stop() 被调用 */
	webOnly?: boolean;
	/** 服务就绪（或停止）回调；stop() 调用后 startMain 才会返回 */
	onWebReady?: (info: MainWebInfo) => void;
	/** 为 false 时 shutdown 不强制 process.exit，由宿主控制退出（应用壳用） */
	autoExit?: boolean;
}

export interface MainWebInfo {
	url: string;
	port: number;
	sessionId: string;
	configPath: string;
	workdir: string;
	needsOnboarding: boolean;
	stop(): Promise<void>;
}

export async function startMain(overrides?: MainOverrides): Promise<void> {
const context = BACKGROUND_CONTEXT;
/** 启动期致命错误：CLI 直接退出；应用壳（autoExit=false）抛给宿主处理 */
function failStartup(message: string): Error {
	console.error(message);
	if (overrides?.autoExit !== false) process.exit(1);
	return new Error(message);
}
const argv = overrides?.argv ?? process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const configEq = argv.find((a) => a.startsWith("--config="))?.slice(9);
const configFlagIdx = argv.indexOf("--config");
const configValIdx = configFlagIdx >= 0 && argv[configFlagIdx + 1] && !argv[configFlagIdx + 1]!.startsWith("-") ? configFlagIdx + 1 : -1;
const configArg = configEq || (configValIdx >= 0 ? argv[configValIdx] : undefined);
const projectEq = argv.find((a) => a.startsWith("--project="))?.slice(10);
const projectFlagIdx = argv.indexOf("--project");
const projectValIdx = projectFlagIdx >= 0 && argv[projectFlagIdx + 1] && !argv[projectFlagIdx + 1]!.startsWith("-") ? projectFlagIdx + 1 : -1;
const projectArg = projectEq || (projectValIdx >= 0 ? argv[projectValIdx] : undefined);
const projectCatalog = new ProjectCatalog();
const startup = resolveStartupWorkspace({
	envConfigPath: configArg || process.env.PI_AGENT_CONFIG,
	projectArg,
	catalog: projectCatalog,
});
const configPath = startup.configPath;
const baseConfig = startup.baseConfig;
const sessionCatalog = new SessionCatalog(overrides?.config ? overrides.config(baseConfig) : baseConfig);
const resumeEq = argv.find((a) => a.startsWith("--resume="))?.slice(9);
const resumeFlagIdx = argv.indexOf("--resume");
const resumeValIdx = resumeFlagIdx >= 0 && argv[resumeFlagIdx + 1] && !argv[resumeFlagIdx + 1]!.startsWith("-") ? resumeFlagIdx + 1 : -1;
const resumeArg = resumeEq || (resumeValIdx >= 0 ? argv[resumeValIdx] : undefined);
const sessionEq = argv.find((a) => a.startsWith("--session="))?.slice(10);
const sessionFlagIdx = argv.indexOf("--session");
const sessionValIdx = sessionFlagIdx >= 0 && argv[sessionFlagIdx + 1] && !argv[sessionFlagIdx + 1]!.startsWith("-") ? sessionFlagIdx + 1 : -1;
const sessionArg = sessionEq || (sessionValIdx >= 0 ? argv[sessionValIdx] : undefined);
let sessionId = resumeArg ?? sessionArg ?? sessionCatalog.selected();
if (sessionId !== "default" && !sessionCatalog.list().some((s) => s.id === sessionId)) sessionCatalog.create(sessionId);
const profileEq = argv.find((a) => a.startsWith("--profile="))?.slice(10);
const profileFlagIdx = argv.indexOf("--profile");
const profileValIdx = profileFlagIdx >= 0 && argv[profileFlagIdx + 1] && !argv[profileFlagIdx + 1]!.startsWith("-") ? profileFlagIdx + 1 : -1;
const profileArg = profileEq || (profileValIdx >= 0 ? argv[profileValIdx] : undefined);
let config = sessionCatalog.config(sessionId);
if (profileArg) {
	if (!isWorkflowProfileId(profileArg)) {
		throw failStartup(`无效的 --profile=${profileArg}（支持：economy、strict、overnight）。`);
	}
	config = applyWorkflowProfile(config, profileArg);
}
let orchestrator = overrides?.createOrchestrator ? overrides.createOrchestrator(config) : createOrchestratorModel(config.orchestrator, `${config.storage}.models.json`);
let app = await openApp(config, orchestrator, context).catch((error: Error) => {
	// 应用壳宿主（autoExit=false）由宿主弹窗/退出；CLI 直接失败退出。
	// 不能用 process.exit 兜底：Electron 主进程里它不会终止，会带着 undefined 继续执行。
	throw failStartup(error.message);
});
let { harness, root, agents } = app;
sessionCatalog.select(sessionId);
type Runtime = { app: typeof app; config: typeof config; orchestrator: typeof orchestrator };
const sessions = new Map<string, Runtime>([[sessionId, { app, config, orchestrator }]]);
const drafts = new Map<string, string>();
overrides?.onOrchestrator?.(orchestrator);
let stopFollowing = async () => {};
let terminalUI: AgentTerminal | undefined;
let terminalConversation: Conversation | undefined;
let terminalGeneration = 0;
let terminalCommands = Promise.resolve();
let activeTerminalCommands = 0;
let stopTerminalStatus = () => {};
let lastIngestedIssue: GithubIssue | undefined;
const terminalDraftKey = () => `${sessionId}:${terminalConversation?.id ?? root.id}`;
// 后台派工的实时输出：带上编号打印，提示符跟着重画
function attachJobOutput(id: string, target: typeof app) { target.jobs.on("output", (job: string, line: string) => {
	if (id !== sessionId || closing || terminalUI) return;
	// 先擦掉当前的提示符行再打印；终端空闲时再把提示符（和已经输入的内容）画回来
	clearPromptLine();
	log(c.dim(`  [${id === sessionId ? job : `${id}/${job}`}] ${line}`));
	if (replIdle()) rl?.prompt(true);
}); }
let applyConfirmQueue: Promise<unknown> = Promise.resolve();
function attachSessionHandlers(id: string, target: typeof app) {
	attachJobOutput(id, target);
	target.confirmApply = (req: ApplyPromptRequest): Promise<ApplyPromptDecision> => {
		const run = async (): Promise<ApplyPromptDecision> => {
			if (id !== sessionId || closing) return { approvedIds: [], deferred: true, reason: "当前不在该交互会话中。" };
			if (terminalUI) {
				const decision = await terminalUI.confirmApply(req);
				if (decision.approvedIds.length) log(c.cyan(`已确认合并：${decision.approvedIds.map((x) => `#${x}`).join("、")}`));
				return decision;
			}
			if (rl && process.stdin.isTTY) {
				log(c.cyan("\n⚑ 请求确认合并改动到工作区："));
				if (req.summary) log(c.yellow(`  ${req.summary}`));
				for (const item of req.items) log(`  • #${item.id} (${item.isIntegration ? "联合集成" : item.agent}) ${item.filesCount} 文件 +${item.add} −${item.del} — ${item.task}`);
				try {
					const answer = (await settingQuestion({ title: "同意全部合并请输入 y（留空或 n 暂不合并）" })).trim().toLowerCase();
					return { approvedIds: answer === "y" || answer === "yes" ? req.items.map((x) => x.id) : [] };
				} catch {
					return { approvedIds: [] };
				}
			}
			return { approvedIds: [], deferred: true, reason: "当前没有交互终端可弹窗确认。" };
		};
		const queued = applyConfirmQueue.then(run, run);
		applyConfirmQueue = queued.catch(() => {});
		return queued;
	};
}
attachSessionHandlers(sessionId, app);

let rl: Interface | undefined;
/** 先光标回行首再清整行：草稿在行尾时，先 clearLine 只会清掉光标右侧的空内容，所以要回行首再清 */
function clearPromptLine() {
	if (rl && process.stdout.isTTY) {
		cursorTo(process.stdout, 0);
		clearLine(process.stdout, 0);
	}
}
/** 终端在等你输入（没有在等总调度回答） */
let replIdle = () => false;
let admin: AdminServer | undefined;
let proxyServer: ProxyServerHandle | undefined;
let proxyOwner: typeof app | undefined;
let webPort: number | undefined;
let closing = false;
let switchingSession = false;
let configuring = false;
/** 应用模式下驻留的 keep-alive Promise 的释放函数；被调用后 startMain 返回 */
let serviceRelease: (() => void) | undefined;
let batchRunning = false;
let plainQuestion: { resolve(value: string): void; reject(error: Error): void; secret: boolean } | undefined;

async function assertConfigIdle(): Promise<void> {
	if (closing || switchingSession) throw new Error("正在切换或退出，请稍后配置。");
	if (terminalConversation && String(terminalConversation.id) !== String(root.id)) throw new Error("请先 /main 返回总控再配置成员。");
	for (const runtime of sessions.values()) {
		const state = await runtime.app.harness.inspect(context);
		if (state.tasks.length || state.submissions.length) throw new Error("有会话正在执行任务，请先等待完成或 /abort all，再修改团队配置。");
	}
}
async function settingQuestion(input: SettingQuestion): Promise<string> {
	if (terminalUI) return terminalUI.question(input);
	if (!rl) throw new Error("请在交互终端中执行配置命令。");
	if (input.secret && !process.stdin.isTTY) throw new Error("密钥输入需要交互终端；请用 npm start，或预先设置凭据环境变量。");
	log(`${input.title}${input.value ? `（留空保留：${input.value}）` : ""}`);
	return new Promise((resolve, reject) => { plainQuestion = { resolve, reject, secret: !!input.secret }; });
}
async function commitSettings(draft: SettingsDraft, next: AppConfig, controller: boolean): Promise<void> {
	await assertConfigIdle();
	// Stage registry/model changes first; no Harness or session database is replaced.
	const targets = [...sessions.values()].map((runtime) => {
		const candidate = {
			...runtime.config,
			agents: next.agents,
			roles: next.roles,
			collaboration: next.collaboration,
			execution: next.execution,
			budget: next.budget,
			proxy: next.proxy,
			autonomy: sameConfigRepoRoot(runtime.config.workdir, next) ? next.autonomy : { ...next.autonomy, checks: [] },
			...(controller ? { orchestrator: next.orchestrator } : {}),
		};
		const model = controller ? createOrchestratorModel(next.orchestrator, `${runtime.config.storage}.models.json`) : undefined;
		return { runtime, candidate, model, apply: runtime.app.prepareMembers(candidate) };
	});
	draft.save();
	for (const target of targets) {
		if (target.model) {
			// Keep the original Models object referenced by Harness and native selectors.
			const provider = target.model.models.getProvider(target.model.ref.provider);
			if (!provider) throw new Error("总控模型目录未注册。");
			target.runtime.orchestrator.models.setProvider(provider);
			Object.assign(target.runtime.orchestrator, { ...target.model, models: target.runtime.orchestrator.models });
			await restoreControllerModel(target.runtime.app.harness, target.runtime.app.root, target.runtime.orchestrator.models, target.model.ref, context);
		}
		target.apply();
	}
	Object.assign(baseConfig, next);
	({ app, config, orchestrator } = sessions.get(sessionId)!);
	({ harness, root, agents } = app);
	await startWeb();
	if (controller) terminalUI?.setModel(`${orchestrator.ref.provider}/${orchestrator.ref.modelId}`);
}

async function conversationList() {
	return Promise.all(sessionCatalog.list().map(async (info) => {
		const runtime = sessions.get(info.id);
		const live = runtime ? await runtime.app.harness.snapshot(LiveDoc, runtime.app.root.id, context) : undefined;
		const jobs = runtime ? await runtime.app.harness.snapshot(Jobs, context) : undefined;
		const digest = runtime ? await liveDigest(runtime.app.harness, runtime.app.root, info.storage) : await storedDigest(info.id, info.storage);
		return { id: info.id, title: info.title, named: info.title !== info.id, digest, createdAt: info.createdAt, workdir: info.workdir,
			current: info.id === sessionId, opened: !!runtime, controllerId: runtime ? String(runtime.app.root.id) : null,
			busy: live?.run !== undefined, runningJobs: Object.values(jobs?.jobs ?? {}).filter((j) => j.status === "running").length };
	}));
}

async function ensureProxyServer() {
	if (admin) {
		await proxyServer?.close().catch(() => {});
		proxyServer = undefined;
		proxyOwner = undefined;
		return;
	}
	if (!config.proxy?.enabled) {
		await proxyServer?.close().catch(() => {});
		proxyServer = undefined;
		proxyOwner = undefined;
		return;
	}
	if (proxyServer && proxyOwner === app) return;
	await proxyServer?.close().catch(() => {});
	const port = webPort ?? Number(process.env.PI_AGENT_PORT ?? config.web.port);
	proxyServer = await startProxyServer(app.proxy, port).catch((error: Error) => {
		log(c.red(`本地代理没能启动：${error.message}（将按直连方式运行）`));
		return undefined;
	});
	proxyOwner = proxyServer ? app : undefined;
}

async function startWeb() {
	if (!config.web.enabled || flags.has("--no-web")) {
		await ensureProxyServer();
		return;
	}
	await proxyServer?.close().catch(() => {});
	proxyServer = undefined;
	proxyOwner = undefined;
	const port = webPort ?? Number(process.env.PI_AGENT_PORT ?? config.web.port);
	const options = {
		app, config, configPath, orchestrator, port, context,
		session: { id: sessionId, title: sessionCatalog.get(sessionId).title, controllerId: String(root.id) },
		settings: {
			path: configPath,
			config: () => config,
			assertIdle: assertConfigIdle,
			commit: commitSettings,
		},
		projects: {
			list: () => projectCatalog.list(),
			async open(targetPath: string) {
				const targetRoot = findRepoRoot(targetPath);
				const id = `proj-${projectIdForPath(targetRoot)}`;
				const entry = projectCatalog.touch(targetRoot);
				if (sessionCatalog.list().some((s) => s.id === id)) await sessionCommand(`/session use ${id}`);
				else await sessionCommand(`/session new ${id} "${targetRoot}"`);
				return { id, path: targetRoot, name: entry.name };
			},
			remove: (idOrPath: string) => Boolean(projectCatalog.remove(idOrPath)),
		},
		conversations: {
			list: conversationList,
			busy: () => switchingSession || configuring || closing || activeTerminalCommands > 0,
			async create(title: string) {
				const label = title.trim() || `新对话 ${new Date().toLocaleString("zh-CN")}`;
				if (label.length > 120) throw new Error("对话标题不能超过 120 个字符");
				const info = sessionCatalog.create(`c-${randomUUID().slice(0, 12)}`, config.workdir);
				sessionCatalog.rename(info.id, label);
				return { id: info.id };
			},
			select: (id: string) => sessionCommand(`/session use ${id}`),
			async rename(id: string, title: string) {
				sessionCatalog.rename(id, title);
				if (id === sessionId && admin) log(`网页已重命名当前对话：${title}`);
			},
		},
		notify: (line: string) => { clearPromptLine(); log(c.yellow(`\n[${line}]`)); rl?.prompt(true); },
		batch: runBatchRequest,
	};
	if (admin) await admin.rebind(options);
	else admin = await startAdmin(options).catch((error: Error) => { log(c.red(`后台网页没能启动：${error.message}（终端照常可用）`)); return undefined; });
	if (admin) webPort = Number(new URL(admin.url).port);
}

async function sessionCommand(line: string) {
	if (configuring) throw new Error("正在配置，请完成或取消配置后再切换会话。");
	const [, action = "list", suppliedId = "", ...rest] = line.split(/\s+/);
	const id = action === "new" && !suppliedId ? `s-${Date.now().toString(36)}` : suppliedId;
	if (action === "list" || !action) {
		for (const info of sessionCatalog.list()) {
			const runtime = sessions.get(info.id);
			const live = runtime ? await runtime.app.harness.snapshot(LiveDoc, runtime.app.root.id, context) : undefined;
			const doc = runtime ? await runtime.app.harness.snapshot(Jobs, context) : undefined;
			const jobs = Object.values(doc?.jobs ?? {}).filter((j) => j.status === "running").length;
			log(`${info.id === sessionId ? "●" : "○"} ${info.id} · ${info.title} · 总控对话 ${runtime ? String(runtime.app.root.id) : "打开后显示"} · ${live?.run ? "运行中" : runtime ? "已打开" : "未打开"} · 后台 ${jobs} · ${info.workdir}`);
		}
		log("/session new <编号> [项目路径] · /session use <编号> · /session rename <编号> <标题>；切换不会中止其他会话。");
		return;
	}
	if (action === "rename") { sessionCatalog.rename(id, rest.join(" ")); log(`已重命名 ${id}。`); return; }
	if (action !== "new" && action !== "use") throw new Error("用法：/sessions 或 /session new|use|rename <编号>");
	if (activeTerminalCommands) throw new Error("当前控制命令尚未完成，请稍后再切换会话。");
	if (switchingSession) throw new Error("正在切换会话，请稍后。");
	switchingSession = true;
	try {
		if (action === "new") sessionCatalog.create(id, rest.join(" ").replace(/^"|"$/g, "") || config.workdir);
		if (id === sessionId) return;
		let runtime = sessions.get(id);
		if (!runtime) {
			const nextConfig = sessionCatalog.config(id);
			const nextModel = overrides?.createOrchestrator ? overrides.createOrchestrator(nextConfig) : createOrchestratorModel(nextConfig.orchestrator, `${nextConfig.storage}.models.json`);
			const nextApp = await openApp(nextConfig, nextModel, context);
			overrides?.onOrchestrator?.(nextModel);
			runtime = { app: nextApp, config: nextConfig, orchestrator: nextModel };
			sessions.set(id, runtime);
			attachSessionHandlers(id, nextApp);
		}
		const wasTui = !!terminalUI;
		if (terminalUI) drafts.set(terminalDraftKey(), terminalUI.editor.getExpandedText());
		terminalGeneration++;
		stopTerminalStatus();
		await stopFollowing();
		const previousId = sessionId;
		const previousRuntime = sessions.get(previousId)!;
		const previousConversation = terminalConversation;
		sessionId = id;
		terminalConversation = undefined;
		({ app, config, orchestrator } = runtime);
		({ harness, root, agents } = app);
		try { await startWeb(); sessionCatalog.select(id); }
		catch (error) {
			sessionId = previousId;
			({ app, config, orchestrator } = previousRuntime);
			({ harness, root, agents } = app);
			terminalConversation = previousConversation;
			if (!closing) await startWeb().catch((rollbackError: unknown) => log(c.red(`恢复网页绑定失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)));
			if (wasTui && !closing) await startTui();
			else if (!closing) stopFollowing = await follow(root, context, { replay: true });
			throw error;
		}
		if (closing) return;
		if (wasTui) await startTui();
		else { stopFollowing = await follow(root, context, { replay: true }); await printBanner(); }
		if (closing) return;
		harness.resume();
		log(`已切换到 ${sessionId}。其他已打开会话继续运行；网页显示当前会话。`);
	} finally { switchingSession = false; }
}

async function printBanner() {
	const controller = await root.agent(context);
	const modelDesc = controller.model ? `${controller.model.provider}/${controller.model.modelId}` : orchestrator.describe;
	const width = process.stdout.columns || 90;
	for (const line of conversationWelcome(width, false, {
		version: APP_VERSION,
		model: modelDesc,
		keySource: orchestrator.info?.keySource,
		workdir: config.workdir,
		web: admin?.url,
		agents: agents.filter((a) => a.available).map((a) => a.kind),
		proxyEnabled: Boolean(config.proxy?.enabled),
	})) log(line);
	log(c.cyan(`会话：${sessionId} · ${sessionCatalog.get(sessionId).title} · 总控 CID:${root.id}`));
	if (admin) {
		log(`${c.dim("工作区（主入口）：")}${c.cyan(`${admin.url}/workspace`)}`);
		log(`${c.dim("运维后台（观测）：")}${c.dim(`${admin.url}/ops`)}`);
	}
	log(c.dim(`总调度：${orchestrator.info?.type ?? config.orchestrator.type} · 配置文件：${configPath} · 会话存储：${config.storage}`));
	for (const a of agents.filter((item) => !item.available)) {
		log(`  ${c.red("○")} ${a.label ?? a.kind} (${a.kind}) — ${a.reason}`);
	}
	const authWarn = orchestratorKeyWarning(config.orchestrator);
	if (authWarn) log(c.yellow(`⚠ ${authWarn}（可执行 /onboarding 快速初始化）`));
}

async function shutdown(code = 0): Promise<void> {
	if (closing) return;
	closing = true;
	process.exitCode = code;
	const allowExit = overrides?.autoExit !== false;
	// 即使切换会话时某个资源已关闭或关闭失败，也必须最终退出并释放其余运行时。
	if (allowExit) setTimeout(() => process.exit(code), 4000).unref();
	for (const runtime of sessions.values()) runtime.app.jobs.closing = true;
	stopTerminalStatus();
	const hadTui = Boolean(terminalUI);
	terminalUI?.stop();
	setOutputSink(undefined);
	if (hadTui && sessionId) {
		process.stdout.write(`\n${c.dim("恢复本次会话：")}\n${c.dim(`lemma --resume ${sessionId}`)}\n`);
	}
	// readline 可能正在同步分发同一批粘贴进来的多行，推迟到分发完再关
	setImmediate(() => rl?.close());
	await admin?.close().catch(() => {});
	await proxyServer?.close().catch(() => {});
	await stopFollowing().catch(() => {});
	// 关闭时被打断的后台派工不收尾，下次启动续接它的会话接着做
	await Promise.allSettled([...sessions.values()].map((runtime) => runtime.app.harness.close(context)));
	// 应用模式：释放驻留，由宿主（Electron 壳）决定何时退出。
	serviceRelease?.();
	if (!allowExit) return;
	// 不直接 process.exit()：Windows 上句柄未关完就退出会触发 libuv 断言。
	// 让事件循环自然结束；万一有残留句柄，2 秒后兜底退出。
	setTimeout(() => process.exit(code), 2000).unref();
}

/** 把 writeLine 输出转发为逐行回调（HTTP 批处理流式回传用）；返回恢复函数 */
function captureLog(onLine: (line: string) => void): () => void {
	let buffer = "";
	setOutputSink((text) => {
		buffer += `${text}\n`;
		let i: number;
		while ((i = buffer.indexOf("\n")) >= 0) {
			onLine(buffer.slice(0, i));
			buffer = buffer.slice(i + 1);
		}
	});
	return () => { setOutputSink(undefined); if (buffer) onLine(buffer); };
}

/** 桌面壳不可用时降级为浏览器模式：起服务后打开系统默认浏览器 */
function openDefaultBrowser(url: string) {
	try {
		if (process.platform === "win32") spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
		else if (process.platform === "darwin") spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
		else spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
	} catch { /* 打开失败不阻塞服务 */ }
}

/**
 * 提交一条输入。whenBusy：
 *   steer    总调度正忙时插进当前这一轮（在这一轮工具做完后、下一次思考前看到）；空闲时就是新的一轮
 *   followUp 正忙时排队，这一轮结束后作为新的一轮处理
 */
/** 模型服务商因内容政策拦截整段请求（换个说法或续跑都没用，只能重置上下文） */
const CONTEXT_BLOCKED = /violate .*(terms|usage polic)|blocked as it seems|content (policy|filter)|safety (system|filter)|内容(安全|审核|政策)/i;

async function ask(text: string, whenBusy: "steer" | "followUp" = "followUp") {
	if (configuring) throw new Error("正在配置，请完成或取消后再发送任务。");
	const target = root;
	const id = sessionId;
	const submission = await target.submit({ type: "input", content: text, whenBusy }, context);
	const settled = await submission.wait(context);
	if (settled.status !== "done" && id === sessionId && (!terminalConversation || String(terminalConversation.id) === String(root.id))) {
		const { reason, detail } = settled as { reason?: string; detail?: string };
		log(c.red(`\n[${id}] 本轮没有完成：${reason ?? settled.status}${detail ? ` — ${detail}` : ""}`));
		if (reason === "model_error" && CONTEXT_BLOCKED.test(detail ?? "")) {
			// 服务商的内容检查拦下的是整段上下文：之后每次请求都会带上它，续跑和重发都没用
			log(c.yellow("（这是模型服务商的内容检查拦截，不是 Lemma 的故障。被拦的那条消息还在上下文里，之后每次请求都会被拦。输入 /new 重置上下文就能恢复；对话记录仍保存在存储里。）"));
		} else if (reason === "model_error" && /Provider is not configured/i.test(detail ?? "")) {
			const authWarn = orchestratorKeyWarning(config.orchestrator);
			if (authWarn) log(c.yellow(`（${authWarn}）`));
		} else if (reason === "turn_limit") {
			const liveAfter = await harness.snapshot(LiveDoc, target.id, context) as any;
			const turns = Number(liveAfter?.run?.turns ?? config.orchestrator.maxTurns ?? 40);
			const ho = await app.checkAutoHandoff(turns, { autoContinue: true }, context).catch(() => ({ triggered: false }));
			if (ho.triggered) log(c.cyan(`（轮次已达上限，Sentinel 已自动固化 .pi-agent/HANDOFF.md 并重置上下文接力续跑）`));
			else log(c.dim("（输入 /continue 可以在原来的上下文里续跑，或 /handoff 固化阶段简报后轻装继续）"));
		} else if (reason === "model_error" || reason === "interrupted") log(c.dim("（输入 /continue 可以在原来的上下文里续跑）"));
	} else if (settled.status === "done" && id === sessionId) {
		const liveAfter = await harness.snapshot(LiveDoc, target.id, context) as any;
		const turns = Number(liveAfter?.run?.turns ?? 0);
		if (turns > 0) {
			const ho = await app.checkAutoHandoff(turns, { autoContinue: false }, context).catch(() => ({ triggered: false }));
			if (ho.triggered) log(c.cyan(`（轮次已达接力阈值，Sentinel 已自动沉淀 .pi-agent/HANDOFF.md 并重置冗余上下文，任务板与成果完整保留）`));
		}
	}
	return settled;
}

async function liveState(): Promise<any> {
	return harness.snapshot(LiveDoc, root.id, context);
}

/** 上一轮出错 / 中断后，不重新输入，直接在原来的上下文里续跑 */
async function continueRun() {
	const target = root, targetHarness = harness;
	const live = await targetHarness.snapshot(LiveDoc, target.id, context);
	if (live?.run) return log(c.dim("总调度正在运行，不需要续跑。"));
	if (!live?.runFailure) return log(c.dim("上一轮已经正常结束，没有可以续跑的。"));
	if (live.runFailure.reason === "aborted" || live.runFailure.reason === "reset") {
		log(c.dim(`上一轮是被${live.runFailure.reason === "aborted" ? "中止" : "重置"}的，仍然尝试续跑。`));
	}
	log(c.yellow("续跑上一轮…"));
	const submission = await target.submit({ type: "continue" }, context);
	const settled = await submission.wait(context);
	if (settled.status !== "done") {
		const { reason, detail } = settled as { reason?: string; detail?: string };
		log(c.red(reason === "nothing_to_answer" ? "没有需要续跑的内容：上一轮停在已经回答完的地方。" : `续跑没有完成：${reason ?? settled.status}${detail ? ` — ${detail}` : ""}`));
	}
}

/** 手动压缩：把较早的对话总结成摘要，总调度之后只看摘要 + 最近的内容（原始记录仍在存储里） */
async function compactNow(instructions: string | undefined) {
	const target = root, targetHarness = harness;
	log(c.yellow("正在压缩上下文…"));
	const taskId = await target.compact(instructions, context);
	const outcome = ((await targetHarness.waitForTask(taskId, context)) as any).state?.outcome;
	if (outcome?.status === "completed") {
		// entryId：空闲时摘要已直接放入；submissionId：正忙，摘要在这一轮的下一个间隙放入；都没有：对话还短，不需要压缩
		const r = outcome.result ?? {};
		log(
			r.entryId !== undefined
				? c.green("已压缩：较早的对话换成了摘要（原始记录仍在存储里）。")
				: r.submissionId !== undefined
					? c.green("摘要已生成，会在这一轮的下一个间隙放入。")
					: c.dim("对话还不长，没有需要压缩的内容。"),
		);
	} else {
		log(c.red(`压缩没有完成：${outcome?.status ?? "未知"}${outcome?.error ? ` — ${outcome.error}` : ""}`));
	}
}

const JOB_STATUS: Record<JobRecord["status"], string> = { running: "进行中", done: "完成", failed: "失败", cancelled: "已取消" };

async function jobList(targetHarness = harness): Promise<JobRecord[]> {
	const doc = (await targetHarness.snapshot(Jobs, context)) as JobsState | undefined;
	return Object.values(doc?.jobs ?? {}).sort((a, b) => b.startedAt - a.startedAt);
}

function jobLine(j: JobRecord): string {
	const color = j.status === "running" ? c.cyan : j.status === "done" ? c.green : j.status === "failed" ? c.red : c.dim;
	const seconds = Math.round(((j.endedAt ?? Date.now()) - j.startedAt) / 1000);
	return `  ${color(`${j.id} ${JOB_STATUS[j.status]}`.padEnd(9))} ${j.agent}${j.model ? c.dim(`/${j.model}`) : ""}${j.taskId ? ` · ${j.taskId}` : ""}  ${c.dim(`${seconds}s${j.costUsd !== undefined ? ` · $${j.costUsd.toFixed(3)}` : ""}${j.changeId ? ` · 改动 #${j.changeId}` : ""}`)}  ${c.dim(clip(j.task, 50))}`;
}

async function jobsCommand(arg: string) {
	const targetApp = app, targetHarness = harness;
	const [sub, target = ""] = arg.split(/\s+/, 2);
	const jobs = await jobList(targetHarness);
	if (sub === "respond") {
		const parts = arg.trim().split(/\s+/).slice(1);
		const id = parts[0] ?? "";
		const replyRaw = parts.slice(1).join(" ").trim();
		if (!id || !replyRaw) return log(c.dim("用法：/jobs respond <编号> <y|n|cancel|文本>"));
		if (replyRaw === "cancel") {
			const r = await targetApp.jobs.cancel(id, "user", context);
			return log(r === "cancelled" ? c.yellow(`已取消 ${id}`) : r === "not_running" ? c.dim(`${id} 已经结束`) : c.red(`没有后台派工 ${id}`));
		}
		const payload = replyRaw === "y" || replyRaw === "yes" ? "y\n" : replyRaw === "n" || replyRaw === "no" ? "n\n" : `${replyRaw}\n`;
		if (targetApp.jobs.sendInput(id, payload)) log(c.green(`已向 ${id} 写入交互响应。`));
		else log(c.yellow(`${id} 当前 stdin 已关闭，无法直接写入确认；可执行 /jobs cancel ${id} 中止后调整 permissionMode 重试。`));
		return;
	}
	if (sub === "cancel") {
		const ids = target === "all" ? jobs.filter((j) => j.status === "running").map((j) => j.id) : [target];
		if (!ids[0]) return log(c.dim(target === "all" ? "没有进行中的后台派工。" : "用法：/jobs cancel <编号|all>"));
		for (const id of ids) {
			const r = await targetApp.jobs.cancel(id, "user", context);
			log(r === "cancelled" ? c.yellow(`已取消 ${id}（总调度会收到通知）`) : r === "not_running" ? c.dim(`${id} 已经结束了`) : c.red(`没有后台派工 ${id}`));
		}
		return;
	}
	if (sub) {
		const j = jobs.find((x) => x.id.toLowerCase() === sub.toLowerCase());
		if (!j) return log(c.red(`没有后台派工 ${sub}`));
		log(jobLine(j));
		log(c.dim(`  任务：${j.task}`));
		if (j.sessionId) log(c.dim(`  会话：${j.sessionId}`));
		const lines = targetApp.jobs.recent(j.id).slice(-12);
		if (lines.length) log([c.dim("  最近输出："), ...lines.map((l) => c.dim(`    ${l}`))].join("\n"));
		if (j.result) log(`  结果：${clip(j.result, 600)}`);
		return;
	}
	if (!jobs.length) return log(c.dim("还没有后台派工。总调度派耗时长、互不依赖的任务时会放到后台（background: true）。"));
	const running = jobs.filter((j) => j.status === "running");
	for (const j of [...running, ...jobs.filter((j) => j.status !== "running").slice(0, 10)]) log(jobLine(j));
	log(c.dim(`  /jobs <编号> 看详情和实时输出，/jobs cancel <编号|all> 取消${admin ? `；拓扑：${admin.url}/#/topology` : ""}`));
}

/** 单次提问模式：等后台派工和它们触发的后续处理都结束 */
async function untilSettled() {
	for (;;) {
		const running = (await jobList()).some((j) => j.status === "running");
		const busy = (await liveState())?.run !== undefined;
		if (!running && !busy) return;
		await new Promise((r) => setTimeout(r, 500));
	}
}

const STATUS_TEXT: Record<string, string> = {
	running: "进行中",
	pending: "待合并",
	empty: "无改动",
	applied: "已合并",
	dropped: "已丢弃",
	conflict: "有冲突",
};

function printChanges(all: boolean) {
	const list = app.changes.list().filter((c) => all || c.status === "pending" || c.status === "conflict" || c.status === "running");
	if (!list.length) {
		log(c.dim(all ? "还没有隔离派工的改动。" : "没有待合并的改动（/changes all 查看全部）。"));
		return;
	}
	for (const ch of list) {
		const color = ch.status === "pending" ? c.yellow : ch.status === "conflict" ? c.red : ch.status === "applied" ? c.green : c.dim;
		log(
			`  ${color(`#${ch.id}`)} ${color(STATUS_TEXT[ch.status] ?? ch.status)}  ${ch.agent}${ch.model ? c.dim(`/${ch.model}`) : ""}  ${ch.files.length} 个文件 ${c.green(`+${ch.add}`)} ${c.red(`−${ch.del}`)}  ${c.dim(ch.task.replace(/\s+/g, " ").slice(0, 50))}`,
		);
		if (ch.integration) log(c.dim(`    集成 ${ch.integration.status} · 来源 ${ch.integration.sources.map((source) => `#${source.id}`).join(" + ")} · 检查 ${ch.integration.reports.filter((report) => report.passed).length}/${ch.integration.checks.length} · /integrate show ${ch.id}`));
	}
	log(c.dim("  /diff <编号> 看改了哪些文件，/apply <编号> 合并到主目录，/drop <编号> 丢弃，/clean 清理已合并的 worktree"));
}

async function changeCommand(line: string): Promise<boolean> {
	if (/^\/integrate(?:\s|$)/.test(line)) {
		const [, action = "list", ...args] = line.trim().split(/\s+/);
		if (action === "list" || action === "show") {
			const records = Object.values((await harness.snapshot(Integrations, context))?.records ?? {}).filter((record) => record.integration?.controllerId === String((terminalConversation ?? root).id) && (action !== "show" || record.id === args[0]));
			if (!records.length) log("当前没有集成记录；/integrate create <改动ID1> <改动ID2> 启动联合合并与检查。");
			for (const record of records) log(JSON.stringify(integrationSummary(app.changes.get(record.id) ?? record), null, 2)); return true;
		}
		if (terminalConversation && String(terminalConversation.id) !== String(root.id)) throw new Error("请先 /main 返回总控操作集成。");
		if (action === "cancel" && args.length === 1) { await app.cancelIntegration(root.id, args[0]!, context); log(`集成 ${args[0]} 已取消；现场与来源分支保留。`); return true; }
		if (action === "rerun" && args.length === 1) { const record = await app.rerunIntegration(root.id, args[0]!, context); log(JSON.stringify(integrationSummary(record), null, 2)); return true; }
		if (action === "repair" && args.length >= 2) { const [targetId, member, ...noteParts] = args; const record = await app.repairIntegration(root.id, targetId!, member!, noteParts.join(" ").trim() || undefined, context); log(JSON.stringify(integrationSummary(record), null, 2)); return true; }
		if (action !== "create" || args.length < 2) throw new Error("/integrate create <改动ID1> <改动ID2> … · /integrate rerun <ID> · /integrate repair <ID> <成员ID> [说明] · /integrate list · /integrate show <ID> · /integrate cancel <ID>");
		const record = await app.integrate(root.id, args, context); log(JSON.stringify(integrationSummary(record), null, 2)); return true;
	}
	const targetChanges = app.changes;
	const [cmd, arg = ""] = line.split(/\s+/, 2);
	switch (cmd) {
		case "/changes":
			printChanges(arg === "all");
			return true;
		case "/diff": {
			const ch = app.changes.get(arg);
			if (!ch) {
				log(c.red(`找不到改动 ${arg || "（请给出编号）"}`));
				return true;
			}
			log(`#${ch.id}  ${ch.branch}  ${STATUS_TEXT[ch.status] ?? ch.status}${ch.basedOn ? c.dim(`  基于 #${ch.basedOn}`) : ""}`);
			if (ch.integration) log(c.dim(`联合检查：${ch.integration.status}；/integrate show ${ch.id} 查看完整记录。`));
			for (const f of ch.files) log(`  ${c.green(`+${f.add}`.padStart(6))} ${c.red(`−${f.del}`.padEnd(6))} ${f.path}`);
			if (admin) log(c.dim(`  完整差异：${admin.url}/#/changes/${ch.id} · 工作区审阅：${admin.url}/workspace#/change/${ch.id}`));
			return true;
		}
		case "/apply":
		case "/drop": {
			let pick = arg;
			if (!pick) {
				const pending = pendingChanges(targetChanges);
				if (!pending.length) {
					log(c.dim("没有待合并的改动。"));
					return true;
				}
				if (terminalUI) {
					pick = (await terminalUI.selectPendingChange(cmd, pending.map((ch) => ({
						id: ch.id, agent: ch.agent, branch: ch.branch, root: ch.root,
						filesCount: ch.files.length, add: ch.add, del: ch.del, task: ch.task, isIntegration: !!ch.integration,
					})))) ?? "";
					if (!pick) { log(c.dim("已取消。")); return true; }
				} else {
					log(c.red(`用法：${cmd} <编号>（或 ${cmd} all 处理全部待合并的改动）`));
					return true;
				}
			}
			const ids = pick === "all" ? pendingChanges(targetChanges).map((ch) => ch.id) : [pick];
			if (!ids.length) log(c.dim("没有待合并的改动。"));
			for (const id of ids) {
				const r = cmd === "/apply" ? await applyChange(targetChanges, id) : await dropChange(targetChanges, id);
				log(r.ok ? c.green(r.message) : c.red(r.message));
			}
			return true;
		}
		case "/clean": {
			const r = await cleanChanges(targetChanges);
			log(c.green(r.message));
			return true;
		}
		default:
			return false;
	}
}

async function command(line: string): Promise<boolean> {
	if (line === "/onboarding") {
		if (configuring || switchingSession || closing) throw new Error("当前正在配置、切换或退出。");
		configuring = true;
		try {
			await runTerminalOnboarding({
				config,
				draftFactory: () => editSettings(configPath),
				ask: (prompt) => settingQuestion(prompt),
				select: terminalUI ? (opts) => terminalUI!.select(opts) : undefined,
				commit: commitSettings,
				log,
			});
		} finally {
			configuring = false;
		}
		return true;
	}
	if (/^\/fast(?:\s|$)/.test(line)) {
		const rest = line.slice(5).trim();
		if (!rest) {
			log(c.dim("用法：/fast [--auto] [--review] [成员ID|readonly] <单文件任务说明>（跳过总调度首尾往返直通成员；--auto 启用 V3 零 Token 图+AST 风险分流；--review 触发 1 次干净上下文盲审）"));
			return true;
		}
		if (terminalConversation && String(terminalConversation.id) !== String(root.id)) throw new Error("请先 /main 返回总控再使用 /fast。");
		const tokens = rest.split(/\s+/);
		const blindReview = tokens.includes("--review");
		const autoRoute = tokens.includes("--auto");
		const cleanRest = tokens.filter((t) => t !== "--review" && t !== "--auto").join(" ").trim();
		const firstSpace = cleanRest.search(/\s/);
		const firstToken = firstSpace === -1 ? cleanRest : cleanRest.slice(0, firstSpace);
		const afterFirst = firstSpace === -1 ? "" : cleanRest.slice(firstSpace).trim();
		let member: string | undefined;
		let readonly = false;
		let taskText = cleanRest;
		if (firstToken === "readonly" && afterFirst) {
			readonly = true;
			taskText = afterFirst;
		} else if (afterFirst && Object.prototype.hasOwnProperty.call(config.agents, firstToken)) {
			member = firstToken;
			taskText = afterFirst;
		}
		const budgetMode = profileToRoutingBudgetMode(config.profile);
		log(c.dim(`⚡ 单跳快路启动${readonly ? "（只读免隔离）" : autoRoute ? `（V3 自动路由 · ${budgetMode}）` : blindReview ? "（含轻量独立盲审）" : ""}${member ? ` · 成员 ${member}` : ""}…`));
		const outcome = await app.fastDispatch(root.id, taskText, {
			member,
			readonly,
			blindReview: blindReview && !readonly,
			autoRoute: autoRoute && !readonly,
			budgetMode,
			onOutput: (chunk) => {
				for (const ln of chunk.split(/\r?\n/)) if (ln.trim()) log(c.dim(`  ${ln}`));
			},
		});
		if (outcome.routing) {
			const r = outcome.routing;
			log(formatRouteCard({
				route: r.route,
				complexityScore: r.complexityScore,
				budgetMode,
				reasons: r.reasons,
				riskSignals: r.riskSignals,
				astProbe: { cyclomaticDensity: r.astProbe.probeCyclomaticDensity, maxNestingNorm: r.astProbe.probeMaxNestingNorm },
			}));
		}
		log(outcome.result.isError ? c.red(outcome.result.text) : outcome.result.text);
		if (outcome.blindReview) {
			const br = outcome.blindReview;
			log(formatBlindReviewCard({
				member: br.member,
				verdict: br.verdict,
				reworks: br.reworks,
				evidence: br.evidence,
				...(outcome.changeId ? { changeId: outcome.changeId } : {}),
			}, { webUrl: admin && outcome.changeId ? `${admin.url}/#/changes/${outcome.changeId}` : undefined }));
		}
		if (outcome.applyMessage) log(outcome.applied ? c.green(`✓ ${outcome.applyMessage}`) : c.yellow(outcome.applyMessage));
		else if (outcome.escalated && outcome.changeId) log(c.yellow(`⚠ 快路改动已自动升级保留在独立分支 #${outcome.changeId}，建议 /diff ${outcome.changeId} 审查后再 /apply。`));
		return true;
	}
	if (/^\/workflow(?:\s|$)/.test(line)) {
		const [, action = "status", extra] = line.split(/\s+/);
		if (extra || !["status", "pause", "resume"].includes(action)) throw new Error("/workflow status|pause|resume");
		if (action !== "status" && terminalConversation && String(terminalConversation.id) !== String(root.id)) throw new Error("请先 /main 返回总控控制协作流程。");
		const state = await app.workflow(action as "status" | "pause" | "resume", context);
		log(state.paused ? "自动协作已暂停；现有派工继续收尾，不启动后续派工。/workflow resume 恢复。" : "自动协作已启用；仅推进显式授权的任务。/ready 查看，/workflow pause 暂停。"); return true;
	}
	if (line === "/ready") {
		const board = await harness.snapshot(Board, context);
		const queue = board ? readyTasks(board, String((terminalConversation ?? root).id)).filter((state) => board.tasks[state.id]!.status === "todo") : [];
		if (!queue.length) log("当前没有待派发任务；/tasks 查看执行、复核和受阻记录。");
		for (const state of queue) {
			log(`${state.id} · ${state.ready ? "就绪" : state.reasons.join("；")} · ${board!.tasks[state.id]!.automation ? "已授权自动派发" : "等待总控派发"}`);
		}
		return true;
	}
	if (line === "/history") {
		if (terminalUI) await terminalUI.loadEarlier();
		else log("请通过 npm start 打开终端，使用滚轮或 PgUp 翻阅历史。");
		return true;
	}
	if (line === "/thinking") {
		if (terminalUI) terminalUI.toggleThinking();
		else log("请通过 npm start 打开终端，使用 /thinking 或 Alt+T 切换思考记录。");
		return true;
	}
	if (await taskCommand(line, { app, config, context, log, async assertIdle() {
		if (configuring || switchingSession || closing) throw new Error("当前正在配置、切换或退出。");
		if ((await harness.snapshot(LiveDoc, root.id, context))?.run) throw new Error("总控正在运行，请先等待或 /abort 再恢复任务。");
	} })) return true;
	if (line === "/progress") {
		const state = resourceSnapshot(await harness.snapshot(Resources, context));
		log(`运行 ${state.running.length} · 排队 ${state.queued.length} · 预留 $${state.reservedUsd.toFixed(4)}（估计）`);
		for (const claim of state.queued) log(`${claim.id} · ${claim.member} · ${claim.reason}`);
		log("/tasks 查看依赖、验收和结果；/operations 查看待核对外部操作。"); return true;
	}
	if (/^\/operations(?:\s|$)/.test(line)) {
		const [, action, id, outcome, ...parts] = line.trim().split(/\s+/);
		if (!action || action === "list") {
			for (const item of operationList(await harness.snapshot(Operations, context))) log(`${item.id} · ${item.member}/${item.tool} · ${item.status} · ${item.result?.failure?.kind ?? ""}${item.result?.failure ? ` · ${item.result.failure.message}` : ""}${item.result?.failure?.retryAt ? ` · 重试时间 ${new Date(item.result.failure.retryAt).toISOString()}` : ""}${item.resolution ? ` · 核对 ${item.resolution.outcome}：${item.resolution.evidence}` : ""}`);
			log("核对远端后：/operations resolve <ID> succeeded|not_applied <依据>；此命令只记录核对结论，不执行外部操作。"); return true;
		}
		if (action !== "resolve" || !id || !["succeeded", "not_applied"].includes(outcome ?? "") || !parts.length) throw new Error("用法：/operations resolve <ID> succeeded|not_applied <人工核对依据>");
		await assertConfigIdle();
		log(await harness.commit((tx) => resolveOperation(tx, id, outcome as "succeeded" | "not_applied", parts.join(" "), Date.now()), context)); return true;
	}
	if (/^\/export(?:\s|$)/.test(line)) {
		const arg = line.slice(7).trim().toLowerCase();
		if (arg && arg !== "md" && arg !== "json") throw new Error("用法：/export [md|json]");
		const fmt = arg === "json" ? "json" : "md";
		const page = await root.entries({}, 500, undefined, context);
		const items = page.items.map((e) => toViewItem(e)).filter((x): x is NonNullable<typeof x> => Boolean(x));
		const budgetDoc = (await harness.snapshot(RunBudget, context)) as { spent?: number } | undefined;
		const exportInput = {
			conversationId: String(root.id),
			workdir: config.workdir,
			profile: config.profile ?? "economy",
			spentUsd: budgetDoc?.spent ?? 0,
			budgetLimitUsd: config.budget.perRunUsd,
			items: items as any[],
			changes: app.changes.list(),
			cards: app.jobs.recentCards(),
		};
		const exportDir = resolve(config.workdir, ".pi-agent", "exports");
		mkdirSync(exportDir, { recursive: true });
		const outFile = resolve(exportDir, `session-${Date.now()}.${fmt}`);
		const content = fmt === "json" ? JSON.stringify(buildPortableSessionJson(exportInput), null, 2) : renderPortableSessionMarkdown(exportInput);
		writeFileSync(outFile, content, "utf8");
		log(c.green(`✓ 已导出可移植会话记录（${fmt.toUpperCase()}）：${outFile}`));
		return true;
	}
	if (line === "/help" || line === "/help all") {
		if (line === "/help") {
			log(c.cyan("核心高频命令（输入 /help all 查看完整命令与快捷键）："));
			log("  /fast [成员|readonly] <任务>  单跳快路直连     /race <任务>        多 Worktree 并行竞速");
			log("  /diff [编号] · /apply <编号>  审阅与确认合并   /changes            查看待审隔离分支");
			log("  /context                      上下文与缓存透视 /fork · /rewind [n] 会话分叉与无损回退");
			log("  /handoff [原因]               里程碑阶段接力   /export [md|json]   导出可移植会话");
			log("  /web                          打开工作区地址   /model · /exit      切换模型或退出");
			log(c.dim("  快捷键：Enter 发送 · Ctrl+J 换行 · Ctrl+K 切换会话 · Ctrl+L 模型 · Ctrl+T 任务 · Ctrl+C 中止"));
			return true;
		}
		log(MEMBER_HELP); log(TASK_HELP); log("/fast [成员ID|readonly] <任务> 单跳快路直连 · /context 上下文与缓存透视 · /fork [#条目] 分叉会话 · /rewind [轮数] 无损回退 · /export [md|json] 导出可移植会话 · /projects 项目管理 · /clear 新空会话 · /resume 恢复会话 · /sessions 管理会话 · /tasks 分工 · /jobs 后台任务 · /model 选择模型 · /web 网页 · /exit 退出"); log("/ready 就绪队列 · /workflow status|pause|resume 协作控制 · Enter 发送 · Ctrl+J 换行 · 滚轮/PgUp/PgDn 翻阅 · Ctrl+Home/End 到顶/最新 · Alt+End 最新 · Ctrl+K 会话 · Alt+C 关系树 · Ctrl+L 模型 · Ctrl+T 任务面板 · Ctrl+E 工具详情 · Alt+T 思考"); log("/history 补载更早记录 · /thinking 展开/收起思考 · Ctrl+Shift+F 搜索已加载记录；思考仅展示服务实际返回的内容。"); return true;
	}
	if (/^\/projects?(?:\s|$)/.test(line)) {
		const [, sub = "list", ...rest] = line.split(/\s+/);
		const targetQuery = rest.join(" ").trim();
		if (sub === "list" || !sub || line.trim() === "/projects") {
			const list = projectCatalog.list();
			if (!list.length) {
				log("暂无全局项目记录；在任意项目目录下运行 lemma 即可自动纳管。");
			} else {
				list.forEach((p, idx) => {
					const active = (process.platform === "win32" ? p.path.toLowerCase() === resolve(config.workdir).toLowerCase() : p.path === resolve(config.workdir)) ? "●" : "○";
					log(`${active} [${idx + 1}] ${p.name} · ${p.path}`);
				});
			}
			log("/project use <编号|名称|路径> 切换项目 · /project init 为当前项目生成独立配置（自动侦测栈，零污染运行库） · /project remove <编号|名称>");
			return true;
		}
		if (sub === "init") {
			const force = rest.includes("--force");
			const created = initProjectConfig(config.workdir, { force });
			log(`已生成项目配置文件：${created.path}（自动探测 ${created.checks} 条验收检查，linkDirs=${created.linkDirs.join("、")}；运行库继续保留于集中目录，不会污染仓库）`);
			return true;
		}
		if (sub === "remove" || sub === "rm") {
			if (!targetQuery) throw new Error("用法：/project remove <编号|名称|路径>");
			const removed = projectCatalog.remove(targetQuery);
			if (!removed) throw new Error(`找不到项目记录：${targetQuery}`);
			log(`已从全局项目列表移除 ${removed.name}（${removed.path}），源码未受影响。`);
			return true;
		}
		if (sub === "use" || sub === "switch" || sub === "open") {
			if (!targetQuery) throw new Error("用法：/project use <编号|名称|路径>");
			const hit = projectCatalog.resolve(targetQuery);
			const rawPath = hit?.path ?? resolve(config.workdir, targetQuery.replace(/^["']|["']$/g, ""));
			const targetRoot = findRepoRoot(rawPath);
			const id = `proj-${projectIdForPath(targetRoot)}`;
			projectCatalog.touch(targetRoot);
			if (sessionCatalog.list().some((s) => s.id === id)) await sessionCommand(`/session use ${id}`);
			else await sessionCommand(`/session new ${id} "${targetRoot}"`);
			return true;
		}
		throw new Error("用法：/projects | /project use <编号|名称|路径> | /project init [--force] | /project remove <编号|名称>");
	}
	if (/^\/(?:agent|setup|tool|limits|mcp)(?:\s|$)/.test(line)) {
		if (configuring) throw new Error("配置正在进行中。");
		configuring = true;
		try { return await memberSettingsCommand(line, { path: configPath, config: () => config, question: settingQuestion, assertIdle: assertConfigIdle, commit: commitSettings, log }); }
		finally { configuring = false; }
	}
	if (/^\/sessions?(?:\s|$)/.test(line)) { await sessionCommand(line); return true; }
	if (line === "/clear" || line.startsWith("/clear ")) {
		const rest = line.slice(6).trim();
		await sessionCommand(rest ? `/session new ${rest}` : "/session new");
		return true;
	}
	if (line === "/resume" || line.startsWith("/resume ")) {
		const target = line.slice(7).trim();
		if (target) await sessionCommand(`/session use ${target}`);
		else await showTerminalConversations();
		return true;
	}
	if (line === "/conversations") { await showTerminalConversations(); return true; }
	if (line === "/tree") { await showTerminalConversations(true); return true; }
	if (line === "/model" || line.startsWith("/model ")) { await modelCommand(line.slice(6).trim()); return true; }
	if (line === "/main") { await selectTerminalConversation(String(root.id)); return true; }
	if (line === "/taskgraph") {
		if (terminalUI) terminalUI.toggleTasks();
		else {
			const graph = await harness.watchTaskGraph(context);
			try {
				const tasks = Object.values(graph.value.tasks);
				if (!tasks.length) log("当前没有活动的原生任务。");
				for (const task of tasks) log(`${task.id} · ${task.kind} · ${task.state.status} · 对话 ${task.conversationId}${task.owner ? ` · 父任务 ${task.owner}` : ""}`);
			} finally { await graph.stop(); }
		}
		return true;
	}
	if (line === "/conversation" || line === "/id") {
		log(`会话编号：${sessionId}（可读名称，不是模型对话 ID）`);
		log(`总控 conversation_id：${root.id}（Pi Durable ID，仅在本会话存储内唯一）`);
		log(`会话存储：${config.storage}`);
		log(terminalConversation && String(terminalConversation.id) !== String(root.id)
			? `当前只读查看子对话 CID:${terminalConversation.id}，消息不会发送。/main 返回总控；成员历史仍由其原任务管理。`
			: "当前输入发送给总控；成员分别持有自己的上下文，仅接收派工说明、项目背景与显式交接内容。总控只收到派工结果，不自动复制成员完整聊天记录。");
		log("重启默认恢复上次选中的会话；--session=编号 可指定恢复。Ctrl+N / /session new 新建独立聊天；/new 只重置当前总控上下文，保留任务与成员登记。");
		return true;
	}
	if (line === "/members") {
		const records = (await harness.snapshot(AgentSessions, context))?.sessions ?? {};
		log(`所属会话：${sessionId} · 总控 conversation_id=${root.id}；成员 ID 只可在所属会话续接。`);
		for (const [id, record] of Object.entries(records)) log(`${config.agents[record.agent]?.name ?? record.agent} · session_id=${id} · 总控=${record.controllerId ?? String(root.id)} · ${record.model ?? "默认模型"} · ${record.rounds ?? 0} 轮 · ${record.lastTask ?? ""}`);
		if (!Object.keys(records).length) log("当前会话还没有成员上下文；任务派工后会显示在这里。");
		return true;
	}
	if (/^\/result(?:\s|$)/.test(line)) {
		const [, id, selection = "0", fieldOffset, extra] = line.trim().split(/\s+/);
		const field = /^\d+$/.test(selection) ? undefined : selection;
		if (!id || extra || (fieldOffset !== undefined && (!field || !/^\d+$/.test(fieldOffset)))) throw new Error("用法：/result <result_id> [字符偏移或结构化字段] [字段内字符偏移]");
		const report = (await harness.snapshot(Results, root.id, id, context))?.result;
		if (!report) throw new Error("当前总控没有这个结果。");
		const page = !field ? resultPage(report, Number(selection), 4000) : { ...resultExcerpt(report, { field, offset: Number(fieldOffset ?? 0), limit: 8000 }), id: report.id, member: report.member, status: report.status };
		log(`${page.id} · ${page.member} · ${page.status} · ${page.offset}/${page.totalChars}\n${page.text}`);
		if (page.nextOffset !== null) log(`下一页：/result ${id} ${field ? `${field} ` : ""}${page.nextOffset}`);
		return true;
	}
	if (line === "/learn" || line.startsWith("/learn ") || line === "/repair") {
		const learning = await harness.snapshot(Learning, context);
		if (line.startsWith("/learn promote")) {
			const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
			const candidates = distillReviewLessons({ lessons: learning?.lessons, board: boardDoc });
			const promoted = promoteLessonsToRules(config.workdir, candidates);
			log(promoted.added.length ? c.green(promoted.message) : c.dim(promoted.message));
			for (const entry of promoted.added) log(c.cyan(`  ${entry}`));
			if (line.includes("--sync") && promoted.added.length) {
				const synced = syncRules(config.workdir);
				log(synced.ok ? c.green(synced.message) : c.yellow(synced.message));
			}
			return true;
		}
		log(`自动验收与修复：${config.autonomy.enabled ? "开启" : "关闭"} · 最多 ${config.autonomy.maxRepairAttempts} 次 · 检查 ${config.autonomy.checks.map((c) => c.name).join("、") || "未配置"}`);
		for (const event of learning?.events.slice(-8) ?? []) log(`${event.agent} 修复 ${event.attempt} · ${event.status} · ${event.task}`);
		for (const lesson of learning?.lessons.slice(-5) ?? []) log(`已验证记录：${lesson.task} · ${lesson.checks.join("、")} · ${lesson.repairs} 次修复 · 改动 ${lesson.changeId ?? "未知"}${lesson.resolution ? `\n  ${lesson.resolution.slice(0, 200)}` : ""}`);
		return true;
	}
	if (line === "/memory" || line.startsWith("/memory ")) {
		const tokens = line.slice(7).trim().split(/\s+/).filter(Boolean);
		const sub = tokens[0] ?? "list";
		if (sub === "list") {
			const doc = loadRepoMemory(config.workdir);
			if (!doc.entries.length) {
				log(c.dim("当前仓库暂无跨会话长期记忆（可通过 /memory add <说明> 手动记录，或由自动修复通过验证后自动沉淀）。"));
				return true;
			}
			log(c.cyan(`跨会话仓库记忆（${doc.entries.length} 条）：`));
			doc.entries.forEach((e, i) => {
				const files = e.files?.length ? c.dim(` (${e.files.slice(0, 3).join(", ")})`) : "";
				log(`  ${i + 1}. [${e.kind}] ${c.dim(e.id)} · ${e.summary}${files}`);
			});
			return true;
		}
		if (sub === "add") {
			const restTokens = tokens.slice(1);
			const maybeKind = restTokens[0];
			const hasKind = maybeKind === "command" || maybeKind === "pitfall" || maybeKind === "convention";
			const kind: RepoMemoryKind = hasKind ? maybeKind : "convention";
			const text = (hasKind ? restTokens.slice(1) : restTokens).join(" ").trim();
			if (!text) throw new Error("用法：/memory add [command|pitfall|convention] <内容>");
			const entry = addRepoMemory(config.workdir, { kind, summary: text, source: "manual" });
			log(c.green(`已记住 [${entry.kind}] ${entry.id} · ${entry.summary}`));
			return true;
		}
		if (sub === "forget" || sub === "del" || sub === "rm") {
			const target = tokens[1] ?? "";
			if (!target) throw new Error("用法：/memory forget <编号或ID>");
			const ok = removeRepoMemory(config.workdir, target);
			log(ok ? c.yellow(`已遗忘记忆 ${target}。`) : c.red(`未找到记忆 ${target}。`));
			return true;
		}
		if (sub === "clear") {
			const removed = clearRepoMemory(config.workdir);
			log(c.yellow(`已清空当前仓库的 ${removed} 条跨会话记忆。`));
			return true;
		}
		throw new Error("用法：/memory [list | add [command|pitfall|convention] <内容> | forget <编号或ID> | clear]");
	}
	if (await changeCommand(line)) return true;
	const [head, ...rest] = line.split(/\s+/);
	const arg = rest.join(" ").trim();
	if (head === "/queue") {
		if (!arg) {
			log(c.red("用法：/queue <任务>（排到当前这一轮之后）"));
			return true;
		}
		log(c.dim("已提交：当前会话忙时排到下一轮，空闲时直接开始。"));
		void ask(arg, "followUp").catch((error) => log(c.red(`出错：${error instanceof Error ? error.message : String(error)}`)));
		return true;
	}
	if (head === "/goal") {
		const goal = app.project.goal();
		if (!goal) log(c.dim(`还没有项目目标。可以自己写 ${app.project.goalPath}，或者把项目目标告诉总调度，让它起草（会标明待你确认）。`));
		else log(`${c.dim(app.project.goalPath)}\n${goal}`);
		return true;
	}
	if (head === "/tasks") {
		const board = (await harness.snapshot(Board, context)) as BoardState | undefined;
		const tasks = boardTasks(board);
		if (!tasks.length) {
			log(c.dim("还没有分工表。项目级、多步骤的任务，总调度会先拆成任务（plan_tasks）。"));
			return true;
		}
		const color: Record<string, (s: string) => string> = { done: c.green, doing: c.cyan, review: c.yellow, blocked: c.red, dropped: c.dim, todo: (s) => s };
		for (const t of tasks) {
			const tint = color[t.status] ?? ((s: string) => s);
			log(
				`  ${tint(`${t.id} ${STATUS_LABEL[t.status]}`.padEnd(8))} ${t.title}${c.dim(`${t.role ? ` ·${t.role}` : ""}${t.owner ? ` ·${t.owner}` : ""}${t.deps.length ? ` ·依赖 ${t.deps.join(",")}` : ""}${t.changes.length ? ` ·改动 ${t.changes.map((x) => `#${x}`).join(",")}` : ""}`)}`,
			);
			if (t.latestResult) log(c.dim(`    结果：${t.latestResult} · /result ${t.latestResult}`));
			const state = taskReadiness(board!, t); if (t.status === "todo") log(`    ${state.ready ? "就绪" : state.reasons.join("；")} · ${t.automation ? "自动派发已授权" : "等待派发"}`);
			if (t.reviewer) { const check = t.checksByMember?.at(-1); log(`    独立复核：${t.reviewer.member} · ${check?.status ?? "等待交付"}${check?.evidence ? ` · ${check.evidence.slice(0, 200)}` : ""}`); }
			if (t.verification) log(`    机器检查：${t.verification.passed ? "通过，仍需复核" : "未通过"} · ${t.verification.checks.map((check) => `${check.name}:${check.passed ? "通过" : "失败"}`).join("、")}`);
			if (t.review) log(`    复核：${t.review.verdict} · ${t.review.evidence.slice(0, 250)}`);
			const recovery = t.recoveries?.at(-1); if (recovery) log(`    恢复：${recovery.action} → ${recovery.member} · ${recovery.status} · ${recovery.note.slice(0, 180)}`);
			if (["todo", "blocked"].includes(t.status) && t.lastAttempt) log(c.dim(`    /task inspect ${t.id} · /task resume ${t.id} <依据> · /task supply ${t.id} <资料> · /task reassign ${t.id} <成员> <依据>`));
		}
		log(c.dim(`  完整分工表：${app.project.assignPath}${admin ? `　后台：${admin.url}/#/project` : ""}`));
		return true;
	}
	if (head === "/rules") {
		if (arg === "init") {
			const r = initRules(config.workdir);
			log(r.ok ? c.green(r.message) : c.yellow(r.message));
			return true;
		}
		if (arg === "sync") {
			const r = syncRules(config.workdir);
			if (!r.ok) log(c.yellow(r.message));
			else {
				log(c.green(r.message));
				const word = { created: "新建", updated: "更新", unchanged: "未变" } as const;
				for (const x of r.results) log(`  ${x.action === "unchanged" ? c.dim(word[x.action]) : c.green(word[x.action])} ${x.file}`);
				log(c.dim("  记得把这些文件提交进 git（还没提交时，新派工的 worktree 也会带上它们）"));
			}
			return true;
		}
		const scan = scanConventions(config.workdir);
		const label = { claude: "Claude", codex: "Codex", gemini: "Gemini" } as const;
		for (const k of ["claude", "codex", "gemini"] as const) {
			const m = scan.members[k];
			const instr = m.instructions.map((f) => `${f.scope === "user" ? "~/" : ""}${f.rel}${f.size === 0 ? c.dim("(空)") : ""}${f.rules === "synced" ? c.green("✓规则") : f.rules ? c.yellow("✗规则") : ""}`);
			log(
				`  ${c.cyan(label[k].padEnd(7))} 说明：${instr.join("、") || c.red("无")}${c.dim(`  设置 ${m.settings.length} · 技能 ${m.skills} · 命令 ${m.commands} · 子 agent ${m.subagents}`)}`,
			);
		}
		for (const ch of scan.checks) {
			const mark = ch.level === "warn" ? c.yellow("!") : ch.level === "ok" ? c.green("✓") : c.dim("i");
			log(`  ${mark} ${ch.title}${ch.detail ? c.dim(`　${ch.detail}`) : ""}`);
		}
		log(c.dim(`  /rules init 生成共同规则模板、/rules sync 同步到各家说明文件${admin ? `；完整视图：${admin.url}/#/conventions` : ""}`));
		return true;
	}
	if (head === "/jobs") {
		await jobsCommand(arg);
		return true;
	}
	if (head === "/continue") {
		await continueRun();
		return true;
	}
	if (head === "/compact") {
		await compactNow(arg || undefined);
		return true;
	}
	if (head === "/context") {
		const snap = await app.inspectContext(context);
		log(formatContextLens(snap));
		return true;
	}
	if (head === "/fork" || head === "/rewind") {
		await assertConfigIdle();
		let opts: { rewindTurns?: number; atEntryId?: number; switchToFork: boolean };
		if (head === "/rewind") {
			const turns = arg ? Number.parseInt(arg, 10) : 1;
			if (!Number.isInteger(turns) || turns < 1 || turns > 50) throw new Error("用法：/rewind [回退轮数]，例如 /rewind 或 /rewind 2");
			opts = { rewindTurns: turns, switchToFork: true };
		} else {
			const clean = arg.replace(/^#/, "").trim();
			const atEntryId = clean ? Number.parseInt(clean, 10) : undefined;
			if (clean && (!Number.isInteger(atEntryId) || (atEntryId ?? 0) < 1)) throw new Error("用法：/fork [#条目编号]，例如 /fork 或 /fork #12");
			opts = { ...(atEntryId !== undefined ? { atEntryId } : {}), switchToFork: true };
		}
		const res = await app.forkConversation(opts, context);
		root = app.root;
		terminalConversation = undefined;
		if (terminalUI) {
			await startTui();
		} else {
			await stopFollowing();
			stopFollowing = await follow(root, context, { replay: true });
		}
		if (admin) await startWeb();
		const actionLabel = head === "/rewind" ? `已无损回退并切换至分支对话 CID:${res.toId}` : `已从 CID:${res.fromId} 分叉并切换至分支对话 CID:${res.toId}`;
		log(c.green(`✓ ${actionLabel}（锚点 #${res.entryId}：${res.preview}）`));
		log(c.dim(`原对话 CID:${res.fromId} 完整保留，随时可通过 Ctrl+K 或 /conversations 查看。`));
		if (res.pendingChanges.length) {
			log(c.yellow(`注意：当前仍有 ${res.pendingChanges.length} 项未合入隔离改动（${res.pendingChanges.slice(0, 3).map((x) => `#${x.id}`).join("、")}），代码分支不会自动丢弃，请按需 /diff 或 /drop。`));
		}
		return true;
	}
	if (head === "/handoff") {
		const out = await app.handoff(arg || undefined, { autoContinue: false }, context);
		log(c.green(`已生成阶段接力简报（${out.path}）并重置总控上下文（分工表与成果完整保留）。`));
		return true;
	}
	if (head === "/issue") {
		if (!arg) {
			log(c.yellow("用法：/issue <GitHub Issue URL | owner/repo#42 | #42> [--no-strict] | /issue batch <ref1> <ref2> ... [--draft-pr]"));
			return true;
		}
		const parts = arg.split(/\s+/).filter(Boolean);
		if (parts[0] === "batch") {
			const strict = !parts.includes("--no-strict");
			const draftPr = parts.includes("--draft-pr");
			const forceIssue = parts.includes("--force-issue");
			const refs = parseBatchIssueRefs(parts.slice(1).join(" "));
			if (!refs.length) {
				log(c.yellow("请至少指定 1 个 Issue 编号或链接，例如：/issue batch 12 15 --draft-pr"));
				return true;
			}
			log(c.cyan(`开始批量夜间闭环队列（共 ${refs.length} 项：${refs.join("、")}）…`));
			const results = await runIssueBatchQueue({
				refs,
				runSingle: async (issueRef, idx, total) => {
					if (draftPr && !forceIssue) {
						const policy = checkRepoContributionPolicy(issueRef, { cwd: config.workdir });
						if (policy.blockedReason) {
							log(c.yellow(`[${idx + 1}/${total}] 前置预检跳过 ${issueRef}：${policy.blockedReason}（加 --force-issue 可忽略）`));
							return {
								status: "skipped",
								blindReworks: 0,
								message: `前置预检跳过：${policy.blockedReason}`,
							};
						}
					}
					log(c.cyan(`\n[${idx + 1}/${total}] 正在拉取与执行 Issue ${issueRef}…`));
					const issue = await fetchGithubIssue(issueRef, { cwd: config.workdir });
					lastIngestedIssue = issue;
					const beforeChangeUpdated = new Map(app.changes.list().map((ch) => [ch.id, ch.updatedAt]));
					const beforeBoard = (await harness.snapshot(Board, context)) as BoardState | undefined;
					const beforeTaskUpdated = new Map(Object.entries(beforeBoard?.tasks ?? {}).map(([id, t]) => [id, t.updatedAt]));
					app.project.writeGoal(formatIssueGoal(issue), true);
					const prompt = buildIssueAutonomousPrompt(issue, { strict });
					const settled = await ask(prompt);
					await untilSettled();
					const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
					const outcome = evaluateBatchIssueOutcome({
						settledStatus: settled.status,
						settledDetail: (settled as { detail?: string }).detail,
						changes: app.changes.list(),
						beforeChangeUpdated,
						board: boardDoc,
						beforeTaskUpdated,
					});
					const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
					let prUrl: string | undefined;
					if (draftPr && outcome.status === "passed" && outcome.primary) {
						const prRes = createDraftPr({ change: outcome.primary, board: boardDoc, issue, costUsd: ledger?.totalUsd });
						if (prRes.ok) prUrl = prRes.prUrl;
					}
					return {
						issue,
						status: outcome.status,
						changeId: outcome.primary?.id,
						branch: outcome.primary?.branch,
						prUrl,
						blindReworks: outcome.blindReworks,
						message: outcome.message,
					};
				},
			});
			const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
			const brief = buildBatchMorningBrief({ results, costUsd: ledger?.totalUsd });
			const { path } = app.project.writeMorningBrief(brief);
			log(c.green(`\n批量队列执行结束（${results.filter((r) => r.status === "passed").length}/${results.length} 成功），已生成汇总晨间简报：${path}`));
			return true;
		}
		const ref = parts[0]!;
		const strict = !parts.includes("--no-strict");
		try {
			log(c.dim(`正在拉取 GitHub Issue ${ref}…`));
			const issue = await fetchGithubIssue(ref, { cwd: config.workdir });
			lastIngestedIssue = issue;
			app.project.writeGoal(formatIssueGoal(issue), true);
			log(c.green(`已导入 Issue #${issue.number}：${issue.title}（${issue.url}，来源：${issue.source}），已写入 ${app.project.goalPath}`));
			const prompt = buildIssueAutonomousPrompt(issue, { strict });
			await ask(prompt);
		} catch (err) {
			log(c.red(`导入 Issue 失败：${err instanceof Error ? err.message : String(err)}`));
		}
		return true;
	}
	if (head === "/brief") {
		const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
		const jobsDoc = (await harness.snapshot(Jobs, context)) as JobsState | undefined;
		const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
		const stalls = boardDoc ? detectWorkflowStalls(boardDoc, jobsDoc, String(root.id), Date.now()) : [];
		const content = buildMorningBrief({
			goal: app.project.goal(),
			board: boardDoc,
			changes: app.changes.list(),
			stalls,
			costUsd: ledger?.totalUsd,
			issue: lastIngestedIssue,
		});
		const { path } = app.project.writeMorningBrief(content);
		log(c.green(`已生成晨间简报：${path}\n`));
		log(content);
		return true;
	}
	if (head === "/pr") {
		const parts = arg ? arg.split(/\s+/).filter(Boolean) : [];
		if (parts[0] === "sync") {
			const rest = parts.slice(1);
			const dryRun = rest.includes("--dry-run");
			const pushIdx = rest.indexOf("--push");
			const pushEq = rest.find((p) => p.startsWith("--push="))?.slice(7);
			const pushId = pushEq || (pushIdx >= 0 && rest[pushIdx + 1] && !rest[pushIdx + 1]!.startsWith("-") ? rest[pushIdx + 1] : undefined);
			const prArg = rest.find((p, i) => !p.startsWith("--") && i !== (pushIdx >= 0 ? pushIdx + 1 : -1));
			if (!prArg) {
				log(c.yellow("用法：/pr sync <PR编号或URL> [--dry-run] [--push <改动ID>]"));
				return true;
			}
			log(c.cyan(`正在读取 GitHub PR ${prArg} 的 Review 意见与 CI 日志…`));
			try {
				const feedback = await fetchPrFeedback(prArg, { cwd: config.workdir });
				log(c.green(`✓ PR #${feedback.number}（${feedback.title} · ${feedback.headRefName || "-"} → ${feedback.baseRefName}）：Review ${feedback.reviews.length} 条 · 评论 ${feedback.comments.length} 条 · 失败 CI ${feedback.failedChecks.length} 项`));
				if (pushId) {
					const target = app.changes.get(pushId);
					if (!target) {
						log(c.red(`找不到改动 #${pushId}`));
						return true;
					}
					const pushed = pushPrBranchFix({
						change: target,
						headBranch: feedback.headRefName,
						prNumber: feedback.number,
						dryRun,
					});
					log(pushed.ok ? c.green(pushed.message) : c.red(pushed.message));
					return true;
				}
				const prompt = buildPrSyncPrompt(feedback);
				if (dryRun) {
					log(c.cyan(`\n[dry-run PR Sync 指令预览]\n${prompt}`));
					return true;
				}
				await ask(prompt);
			} catch (err) {
				log(c.red(`读取 PR 反馈失败：${err instanceof Error ? err.message : String(err)}`));
			}
			return true;
		}
		const dryRun = parts.includes("--dry-run");
		const idArg = parts.find((p) => !p.startsWith("--"));
		const all = app.changes.list();
		const target = idArg
			? app.changes.get(idArg)
			: (all.findLast((ch) => ch.integration?.status === "passed" && ch.status !== "dropped") ?? all.findLast((ch) => ch.status === "pending" && ch.files.length > 0));
		if (!target) {
			log(c.yellow("找不到可用的代码改动分支；请指定改动编号，例如 /pr <改动ID> [--dry-run] 或 /pr sync <PR编号>"));
			return true;
		}
		const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
		const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
		const prRes = createDraftPr({
			change: target,
			board: boardDoc,
			issue: lastIngestedIssue,
			costUsd: ledger?.totalUsd,
			dryRun,
		});
		if (!prRes.ok) {
			log(c.red(prRes.message));
		} else if (prRes.dryRun) {
			log(c.cyan(`${prRes.message}\n标题：${prRes.title}\n分支：${prRes.branch}\n\n${prRes.body}`));
		} else {
			log(c.green(prRes.message));
		}
		return true;
	}
	if (head === "/doctor") {
		const report = runDoctorCheck(config);
		log(formatDoctorReport(report));
		return true;
	}
	if (head === "/profile") {
		const target = arg.trim();
		if (!target) {
			const cur = config.profile ?? "economy";
			log(c.cyan(`当前研发档位：${WORKFLOW_PROFILES[cur].label}（${cur}）`));
			for (const spec of Object.values(WORKFLOW_PROFILES)) {
				const mark = spec.id === cur ? c.green("● ") : "  ";
				log(`${mark}${c.cyan(spec.id)} — ${spec.label}：${spec.summary}`);
			}
			log(c.dim("切换用法：/profile economy | strict | overnight"));
			return true;
		}
		if (!isWorkflowProfileId(target)) {
			log(c.red(`无效档位：${target}（可选：economy、strict、overnight）`));
			return true;
		}
		applyWorkflowProfile(config, target);
		log(c.green(`已切换至 ${WORKFLOW_PROFILES[target].label}（${target}）：${WORKFLOW_PROFILES[target].summary}`));
		return true;
	}
	switch (line) {
		case "/exit":
		case "/quit":
			await shutdown(0);
			return true;
		case "/agents":
			await printBanner();
			for (const a of agents.filter((item) => item.available)) {
				log(`  ${c.green("●")} ${a.label ?? a.kind} (${a.kind})`);
			}
			log(MEMBER_HELP);
			return true;
		case "/web":
			log(admin ? `工作区（主入口）：${c.cyan(`${admin.url}/workspace`)}\n运维后台（观测）：${c.dim(`${admin.url}/ops`)}` : c.dim("后台网页没有开启（--no-web 或配置 web.enabled=false）"));
			return true;
		case "/usage": {
			const usage = (await harness.usage(context)) as any;
			const entries = Object.values((await harness.snapshot(CostLedger, context))?.entries ?? {});
			for (const category of ["member", "repair"] as const) { const items = entries.filter((entry) => entry.category === category); log(`${category === "member" ? "成员派工" : "自动返工"}：已知 $${items.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0).toFixed(4)} · ${items.filter((entry) => entry.costUsd === null).length} 次费用未知`); }
			const resources = resourceSnapshot(await harness.snapshot(Resources, context)); log(`并行预留 $${resources.reservedUsd.toFixed(4)}（不是已花费）；总控/子调度用量见模型统计，角色费用尚不可完全分摊。`);
			for (const [name, u] of Object.entries<any>(usage.models ?? {})) {
				log(`  ${name}: 输入 ${u.input ?? 0} / 输出 ${u.output ?? 0} tokens`);
			}
			return true;
		}
		case "/abort":
		case "/abort all": {
			const target = root, targetApp = app, targetHarness = harness;
			await target.abort(context);
			log(c.yellow("已中止。"));
			const running = (await jobList(targetHarness)).filter((j) => j.status === "running");
			if (line === "/abort all") {
				for (const j of running) await targetApp.jobs.cancel(j.id, "user", context);
				if (running.length) log(c.yellow(`后台派工 ${running.map((j) => j.id).join("、")} 也已取消。`));
			} else if (running.length) {
				log(c.dim(`后台还有 ${running.length} 个派工在跑（${running.map((j) => j.id).join("、")}），做完后结果会发回总调度。/abort all 连它们一起停。`));
			}
			return true;
		}
		case "/new":
			await root.reset(undefined, context);
			log(c.yellow("已开始新的上下文（历史仍保存在存储里）。"));
			return true;
		default:
			return false;
	}
}

async function startRepl() {
	await printBanner();
	log(c.dim("\n输入任务开始协作。/sessions 管理隔离会话；/agents /web /usage /abort /new /exit；运行中 Ctrl+C 中止本轮。"));
	log(c.dim("运行中：直接输入 = 插话（当前这一轮就能看到），/queue <任务> 排到下一轮；/continue 续跑中断的一轮，/compact 压缩上下文"));
	log(c.dim("项目：/goal 最终目标、/issue <#42|URL> 导入 Issue 异步闭环、/brief 晨间简报、/tasks 分工表、/rules 各成员规范"));
	log(c.dim("后台：/jobs 后台派工（/jobs <编号>、/jobs cancel <编号|all>），/abort all 连后台派工一起停"));
	log(c.dim("改动：/changes 待合并的改动、/diff <编号>、/apply <编号>、/pr [编号] Draft PR、/drop <编号>、/clean\n"));
	if (pendingChanges(app.changes).length) {
		log(c.yellow(`有 ${pendingChanges(app.changes).length} 个改动等你确认合并：`));
		printChanges(false);
		log();
	}
	const terminalOutput = new Writable({ write(chunk, _encoding, callback) { if (!plainQuestion?.secret) process.stdout.write(chunk); callback(); } });
	const repl = createInterface({ input: process.stdin, output: terminalOutput, terminal: !!process.stdin.isTTY && !!process.stdout.isTTY, prompt: `${c.cyan("你 ›")} ` });
	rl = repl;
	let busy = 0;
	replIdle = () => busy === 0 && !closing;

	repl.on("SIGINT", async () => {
		if (plainQuestion) { const question = plainQuestion; plainQuestion = undefined; question.reject(new Error("配置已取消，未保存。")); return; }
		if (busy === 0) return shutdown(0);
		log(c.yellow("\n正在中止本轮…"));
		await root.abort(context);
		repl.prompt();
	});

	// 命令按输入顺序一个一个执行（一次粘贴多行时，/apply 之后的 /clean 要等 /apply 做完）；
	// /abort 和 /exit 不排队，随时生效。任务不排在这里：总调度自己有输入队列。
	let commands = Promise.resolve();
	const immediate = new Set(["/abort", "/abort all", "/exit", "/quit"]);
	repl.on("line", async (raw) => {
		if (plainQuestion) { const question = plainQuestion; plainQuestion = undefined; if (question.secret && "history" in repl) (repl as Interface & { history: string[] }).history.splice(0); log(); question.resolve(raw); return; }
		const line = raw.trim();
		if (!line) return repl.prompt();
		if (line.startsWith("/")) {
			const run = async () => {
				try {
					if (!(await command(line))) log(c.red(`未知命令：${line}`));
				} catch (error) {
					log(c.red(`出错：${error instanceof Error ? error.message : String(error)}`));
				}
				if (!closing) repl.prompt();
			};
			if (immediate.has(line)) await run();
			else commands = commands.then(run);
			return;
		}
		// 总调度正在干活：这句话插进当前这一轮（steer），它在这一轮工具做完后就能看到；
		// 想排到下一轮用 /queue。插话和原来那一轮一起结束，提示符由原来那一轮负责打印。
		// 先同步占位，避免多行粘贴时两个 line 事件同时通过下面的“是否正在运行”检查。
		busy++;
		let running = false;
		try {
			running = (await liveState())?.run !== undefined;
		} finally {
			busy--;
		}
		if (running) {
			log(c.dim("↪ 已插入当前这一轮，总调度在下一步就会看到（想排到这一轮之后，用 /queue <任务>）"));
			repl.prompt();
			try {
				await ask(line, "steer");
			} catch (error) {
				log(c.red(`出错：${error instanceof Error ? error.message : String(error)}`));
			}
			return;
		}
		busy++;
		try {
			await ask(line);
		} catch (error) {
			log(c.red(`出错：${error instanceof Error ? error.message : String(error)}`));
		} finally {
			busy--;
			if (!closing) {
				log();
				repl.prompt();
			}
		}
	});

	repl.on("close", () => { plainQuestion?.reject(new Error("终端已关闭，配置未保存。")); plainQuestion = undefined; void shutdown(0); });
	repl.prompt();
}

/** 选择器只读取已有会话；查看成员不会复制历史，也不会触发模型。 */
async function showTerminalConversations(tree = false) {
	if (configuring) throw new Error("请先完成或取消配置。");
	if (!terminalUI) { await sessionCommand("/sessions"); return; }
	if (closing || switchingSession) return;
	const activeId = sessionId;
	const generation = terminalGeneration;
	const native = await listNativeConversations(harness, root, context);
	const sessionSummaries = await conversationList();
	const summaryById = new Map(sessionSummaries.map((item) => [item.id, item.digest]));
	if (closing || switchingSession || activeId !== sessionId || generation !== terminalGeneration) return;
	const items = [
		...sessionCatalog.list().map((info) => ({
			id: `session:${info.id}`, title: info.title, createdAt: summaryById.get(info.id)?.firstAt ?? info.createdAt, workdir: info.workdir,
			lastAt: summaryById.get(info.id)?.lastAt,
			messageCount: summaryById.get(info.id)?.messageCount,
			searchText: summaryById.get(info.id)?.text,
			detail: `${info.id} · ${sessions.has(info.id) ? "已打开" : "历史已保存"} · ${info.workdir}`,
			current: info.id === sessionId && (!terminalConversation || String(terminalConversation.id) === String(root.id)),
		})),
		...native.map((info) => ({ ...info, id: `conversation:${info.id}`,
			parentId: info.parentId ? `conversation:${info.parentId}` : `session:${sessionId}`,
			detail: `${String(root.id) === info.id ? "返回总控" : "只读查看 · " + info.detail}`,
			current: info.id === String(terminalConversation?.id ?? root.id),
		})),
	];
	if (tree) terminalUI.showConversationTree(items);
	else terminalUI.showConversations(items);
}

/** Model catalogs are views; only Durable commits change the selected controller model. */
async function modelCommand(id = "") {
	if (configuring) throw new Error("请先完成或取消配置。");
	if (closing || switchingSession) throw new Error("正在切换会话，请稍后。");
	if (terminalConversation && String(terminalConversation.id) !== String(root.id)) throw new Error("子对话为只读查看；请先 /main 返回总控再切换模型。");
	const target = root, targetHarness = harness, models = orchestrator.models, provider = orchestrator.ref.provider;
	const activeId = sessionId, generation = terminalGeneration;
	const current = () => !closing && !switchingSession && sessionId === activeId && terminalGeneration === generation;
	const apply = async (selected: { provider: string; id: string }) => {
		if (!current()) return;
		activeTerminalCommands++;
		try { await selectControllerModel(targetHarness, target, models, provider, selected, context); }
		finally { activeTerminalCommands--; }
		if (!current()) return;
		terminalUI?.setModel(`${selected.provider}/${selected.id}`);
		log(`已切换总控模型：${selected.provider}/${selected.id}（当前会话保存，历史与后台任务保留）。`);
	};
	if (id) { await apply({ provider, id }); return; }
	const agent = await target.agent(context);
	if (!terminalUI) {
		log(`当前总控模型：${agent.model?.provider}/${agent.model?.modelId}`);
		for (const model of controllerModels(models, provider)) log(`${model.id}${model.id === agent.model?.modelId ? " ●" : ""}`);
		log("/model <模型ID> 切换；中转站可在 orchestrator.modelIds 配置更多模型。");
		return;
	}
	const catalog = await nativeModelCatalog(models, provider, config.orchestrator.discoverModels === true);
	if (!current()) return;
	const available = catalog.getAvailableSnapshot();
	if (!available.length) throw new Error("当前总控 provider 没有可用模型，请检查配置和密钥。");
	terminalUI.showModels(catalog, agent.model ? models.getModel(agent.model.provider, agent.model.modelId) : undefined, config.orchestrator.discoverModels ? [] : available, (selected) => {
		terminalCommands = terminalCommands.then(() => apply(selected)).catch((error) => { if (current()) log(c.red(error instanceof Error ? error.message : String(error))); });
	});
}

async function selectTerminalConversation(id: string) {
	if (!terminalUI) { log("子对话查看请使用新版终端（npm start）。"); return; }
	if (closing || switchingSession) throw new Error("正在切换会话，请稍后。");
	if (activeTerminalCommands) throw new Error("当前控制命令尚未完成，请稍后再查看子对话。");
	switchingSession = true;
	try {
		const target = await harness.conversation(Number(id) as any, context);
		if (!target) throw new Error("当前会话中没有这个子对话。");
		if (closing || String(target.id) === String(terminalConversation?.id ?? root.id)) return;
		drafts.set(terminalDraftKey(), terminalUI.editor.getExpandedText());
		terminalConversation = target;
		await startTui();
		if (String(target.id) !== String(root.id)) log("正在只读查看子对话；/main 返回总控。成员继续在原任务中执行。");
	} finally { switchingSession = false; }
}

/** 同一个 Pi TUI 一直存在，切换仅替换 Durable 订阅和界面绑定。 */
async function startTui() {
	const report = (error: unknown) => { if (!closing) log(c.red(`出错：${error instanceof Error ? error.message : String(error)}`)); };
	const creating = !terminalUI;
	const readyAgents = () => agents.filter((a) => a.available).map((a) => a.kind);
	if (!terminalUI) {
		const ui = new AgentTerminal({
			workdir: config.workdir,
			model: orchestrator.describe,
			web: admin?.url,
			session: sessionId,
			conversationId: String(root.id),
			version: APP_VERSION,
			keySource: orchestrator.info?.keySource,
			agents: readyAgents(),
			proxyEnabled: Boolean(config.proxy?.enabled),
			onSubmit(text) {
				if (closing) return;
				const generation = terminalGeneration;
				const readingChild = !!terminalConversation && String(terminalConversation.id) !== String(root.id);
				if (text.startsWith("/")) {
					const run = async () => {
						if (closing || generation !== terminalGeneration) return;
						if (switchingSession && text !== "/exit" && text !== "/quit") return log(c.dim("正在切换，命令未执行，请稍后重试。"));
						// Task-owned 子对话由原派工管理，只允许查看或返回，不改变它的执行。
						const readCommand = /^(?:\/help|\/context|\/history|\/thinking|\/ready|\/main|\/clear|\/resume|\/conversations|\/tree|\/taskgraph|\/conversation|\/id|\/projects?|\/sessions?|\/members|\/tasks|\/goal|\/jobs|\/changes|\/diff|\/usage|\/agents|\/web|\/learn|\/memory(?:\s+list)?|\/repair|\/exit|\/quit)(?:\s|$)/.test(text) && !/^\/jobs\s+(?:cancel|respond)/.test(text);
						if (readingChild && !readCommand) return log(c.yellow("子对话为只读查看；请先 /main 返回总控再执行控制命令。"));
						const bindsView = /^\/(?:sessions?|conversations|tree|main|clear|resume|fork|rewind)(?:\s|$)/.test(text);
						if (!bindsView) activeTerminalCommands++;
						try { if (!(await command(text))) log(c.red(`未知命令：${text}`)); } catch (error) { report(error); }
						finally { if (!bindsView) activeTerminalCommands--; }
					};
					if (["/abort", "/abort all", "/exit", "/quit"].includes(text)) void run();
					else terminalCommands = terminalCommands.then(run).catch(report);
				} else {
					if (switchingSession) return log(c.dim("正在切换，消息未发送，请稍后重试。"));
					if (readingChild) return log(c.yellow("子对话为只读查看，消息未发送。/main 返回总控继续对话。"));
					const activeId = sessionId;
					void ask(text, "steer").catch((error) => { if (sessionId === activeId) report(error); });
				}
			},
			onInterrupt() {
				void (async () => {
					if (closing || switchingSession) return;
					if (terminalConversation && String(terminalConversation.id) !== String(root.id)) return log(c.dim("正在只读查看子对话；/main 返回总控，/exit 退出。"));
					const target = root, targetHarness = harness, generation = terminalGeneration;
					const live = await targetHarness.snapshot(LiveDoc, target.id, context);
					if (closing || switchingSession || generation !== terminalGeneration) return;
					if (live?.run !== undefined) { log(c.yellow("正在中止本轮…（后台任务继续；/abort all 全部中止）")); await target.abort(context); }
					else await shutdown(0);
				})().catch(report);
			},
			onExit: () => { void shutdown(0).catch(report); },
			onSessionNext: () => {
				if (closing || switchingSession) return;
				const ids = sessionCatalog.list().map((s) => s.id);
				void sessionCommand(`/session use ${ids[(ids.indexOf(sessionId) + 1) % ids.length]!}`).catch(report);
			},
			onSessionNew: () => { if (!switchingSession) void sessionCommand("/session new").catch(report); },
			onConversations: () => { void showTerminalConversations().catch(report); },
			onTree: () => { void showTerminalConversations(true).catch(report); },
			onModels: () => { void modelCommand().catch(report); },
			onConversationSelect: (id) => {
				if (id.startsWith("session:")) {
					const target = id.slice(8);
					void (target === sessionId ? selectTerminalConversation(String(root.id)) : sessionCommand(`/session use ${target}`)).catch(report);
				} else if (id.startsWith("conversation:")) void selectTerminalConversation(id.slice(13)).catch(report);
			},
		});
		terminalUI = ui;
		setOutputSink((text) => ui.write(text));
		ui.start();
	}
	const ui = terminalUI;
	const generation = ++terminalGeneration;
	stopTerminalStatus();
	await stopFollowing();
	stopFollowing = async () => {};
	if (closing || generation !== terminalGeneration) return;
	const activeId = sessionId;
	const activeApp = app;
	const conversation = terminalConversation ?? root;
	const currentAgent = await conversation.agent(context);
	if (closing || generation !== terminalGeneration) return;
	terminalConversation = conversation;
	const current = () => !closing && activeId === sessionId && generation === terminalGeneration;
	ui.bind({
		workdir: currentAgent.cwd ?? config.workdir,
		model: currentAgent.model ? `${currentAgent.model.provider}/${currentAgent.model.modelId}` : orchestrator.describe,
		web: admin?.url,
		session: sessionId,
		conversationId: String(conversation.id),
		conversationLabel: String(conversation.id) === String(root.id) ? "总控 CID" : "子对话 CID · 只读",
		version: APP_VERSION,
		keySource: orchestrator.info?.keySource,
		agents: readyAgents(),
		proxyEnabled: Boolean(config.proxy?.enabled),
	}, drafts.get(terminalDraftKey()) ?? "");
	if (creating) log(c.dim(`${orchestrator.info?.type ?? config.orchestrator.type} · 会话存储：${config.storage}`));
	const authWarn = orchestratorKeyWarning(config.orchestrator);
	if (authWarn) log(c.yellow(`⚠ ${authWarn}（可执行 /onboarding 快速初始化）`));
	if (pendingChanges(activeApp.changes).length) printChanges(false);
	let busy = false;
	let refreshing = false;
	let refreshAgain = false;
	async function refresh() {
		if (!current()) return;
		if (refreshing) { refreshAgain = true; return; }
		refreshing = true;
		try {
			do {
				refreshAgain = false;
				const [jobs, budget, usage] = await Promise.all([
					activeApp.harness.snapshot(Jobs, context),
					activeApp.harness.snapshot(RunBudget, context),
					activeApp.harness.usage(context).catch(() => undefined) as Promise<any>,
				]);
				if (!current()) return;
				const models = Object.entries<any>(usage?.models ?? {}).filter(([m]) => !m.startsWith("member-"));
				const totalIn = models.reduce((s, [, u]) => s + Number(u?.input ?? 0), 0);
				const totalCacheRead = models.reduce((s, [, u]) => s + Number(u?.cacheRead ?? 0), 0);
				const cacheHitRate = totalCacheRead > 0 && totalIn + totalCacheRead > 0 ? Math.round((totalCacheRead / (totalIn + totalCacheRead)) * 100) : null;
				const proxySnap = activeApp.proxy.snapshot();
				ui.setStatus({
					busy,
					jobs: Object.values(jobs?.jobs ?? {})
						.filter((j) => j.status === "running")
						.map((j) => {
							const rt = activeApp.jobs.runtimeState(j.id)?.state;
							const tag = rt === "waiting_input" ? " [等输入]" : rt === "auth_expired" ? " [需登录]" : rt === "rate_limited" ? " [限流]" : "";
							return `${j.id} ${j.agent}${tag}`;
						}),
					spent: budget?.spent ?? 0,
					budget: config.budget.perRunUsd,
					pending: pendingChanges(activeApp.changes).length,
					profile: config.profile ?? "economy",
					cacheHitRate,
					proxy: {
						enabled: proxySnap.enabled,
						cooled: proxySnap.pool.cooledKeys.length,
						retries: proxySnap.totals.retries,
						blocked: proxySnap.totals.blocked,
					},
				});
			} while (refreshAgain && current());
		} catch (error) { if (current()) report(error); }
		finally { refreshing = false; }
	}
	const refreshStatus = () => { void refresh(); };
	activeApp.jobs.on("change", refreshStatus);
	activeApp.changes.on("change", refreshStatus);
	stopTerminalStatus = () => { activeApp.jobs.off("change", refreshStatus); activeApp.changes.off("change", refreshStatus); };
	try {
		const stop = await watchTerminalState({ harness: activeApp.harness, conversation, context,
			onConversation(view) { if (!current()) return; busy = view.live.busy; ui.applyConversation(view); refreshStatus(); },
			onTasks(tasks) { if (current()) ui.applyTasks(tasks); },
			onError(error) { if (current()) report(error); },
		});
		if (!current()) { await stop(); return; }
		stopFollowing = stop;
		await refresh();
	} catch (error) {
		stopTerminalStatus();
		if (creating) { ui.stop(); terminalUI = undefined; terminalConversation = undefined; setOutputSink(undefined); }
		if (!closing) throw error;
	}
}

const issueEq = argv.find((a) => a.startsWith("--issue="))?.slice(8);
const issueFlagIdx = argv.indexOf("--issue");
const issueValIdx = issueFlagIdx >= 0 && argv[issueFlagIdx + 1] && !argv[issueFlagIdx + 1]!.startsWith("-") ? issueFlagIdx + 1 : -1;
const issueArg = issueEq || (issueValIdx >= 0 ? argv[issueValIdx] : undefined);
const issuesEq = argv.find((a) => a.startsWith("--issues="))?.slice(9);
const issuesFlagIdx = argv.indexOf("--issues");
const issuesValIdx = issuesFlagIdx >= 0 && argv[issuesFlagIdx + 1] && !argv[issuesFlagIdx + 1]!.startsWith("-") ? issuesFlagIdx + 1 : -1;
const issuesArg = issuesEq || (issuesValIdx >= 0 ? argv[issuesValIdx] : undefined);
const prSyncEq = argv.find((a) => a.startsWith("--pr-sync="))?.slice(10);
const prSyncFlagIdx = argv.indexOf("--pr-sync");
const prSyncValIdx = prSyncFlagIdx >= 0 && argv[prSyncFlagIdx + 1] && !argv[prSyncFlagIdx + 1]!.startsWith("-") ? prSyncFlagIdx + 1 : -1;
const prSyncArg = prSyncEq || (prSyncValIdx >= 0 ? argv[prSyncValIdx] : undefined);
const oneShot = argv
	.filter((a, idx) => !a.startsWith("--") && idx !== configValIdx && idx !== projectValIdx && idx !== resumeValIdx && idx !== sessionValIdx && idx !== issueValIdx && idx !== issuesValIdx && idx !== prSyncValIdx && idx !== profileValIdx)
	.join(" ")
	.trim();
async function runBatchRequest(req: BatchRequest, onLog?: (line: string) => void): Promise<BatchResult> {
	if (batchRunning) throw new Error("已有批处理任务正在执行，请稍后重试。");
	batchRunning = true;
	const restoreSink = onLog ? captureLog(onLog) : undefined;
	try {
		if (!admin) {
			// 独立无头进程：自己起代理、跟读输出、从断点续跑
			await ensureProxyServer();
			stopFollowing = await follow(root, context);
			harness.resume();
			await printBanner();
		}
		if (req.kind === "issues") {
			const issuesArg = req.issues;
			const strict = req.strict !== false;
			const draftPr = !!req.draftPr;
			const forceIssue = !!req.forceIssue;
			const refs = parseBatchIssueRefs(issuesArg);
			if (!refs.length) {
				log(c.red(`未解析到有效 Issue 编号：${issuesArg}`));
				return { ok: false, exitCode: 1, message: `未解析到有效 Issue 编号：${issuesArg}` };
			}
			log(c.cyan(`\n正在启动批量无人值守队列（共 ${refs.length} 个 Issue：${refs.join("、")}）…`));
		const results = await runIssueBatchQueue({
			refs,
			runSingle: async (ref, idx, total) => {
				if (draftPr && !forceIssue) {
					const policy = checkRepoContributionPolicy(ref, { cwd: config.workdir });
					if (policy.blockedReason) {
						log(c.yellow(`\n[${idx + 1}/${total}] 前置预检跳过 ${ref}：${policy.blockedReason}（加 --force-issue 可忽略）`));
						return {
							status: "skipped",
							blindReworks: 0,
							message: `前置预检跳过：${policy.blockedReason}`,
						};
					}
				}
				log(c.cyan(`\n[${idx + 1}/${total}] 导入 Issue ${ref}…`));
				const issue = await fetchGithubIssue(ref, { cwd: config.workdir });
				lastIngestedIssue = issue;
				const beforeChangeUpdated = new Map(app.changes.list().map((ch) => [ch.id, ch.updatedAt]));
				const beforeBoard = (await harness.snapshot(Board, context)) as BoardState | undefined;
				const beforeTaskUpdated = new Map(Object.entries(beforeBoard?.tasks ?? {}).map(([id, t]) => [id, t.updatedAt]));
				app.project.writeGoal(formatIssueGoal(issue), true);
				const prompt = buildIssueAutonomousPrompt(issue, { strict });
				const settled = await ask(prompt);
				await untilSettled();
				const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
				const outcome = evaluateBatchIssueOutcome({
					settledStatus: settled.status,
					settledDetail: (settled as { detail?: string }).detail,
					changes: app.changes.list(),
					beforeChangeUpdated,
					board: boardDoc,
					beforeTaskUpdated,
				});
				const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
				let prUrl: string | undefined;
				if (draftPr && outcome.status === "passed" && outcome.primary) {
					const prRes = createDraftPr({ change: outcome.primary, board: boardDoc, issue, costUsd: ledger?.totalUsd });
					if (prRes.ok) prUrl = prRes.prUrl;
				}
				return {
					issue,
					status: outcome.status,
					changeId: outcome.primary?.id,
					branch: outcome.primary?.branch,
					prUrl,
					blindReworks: outcome.blindReworks,
					message: outcome.message,
				};
			},
		});
			const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
			const brief = buildBatchMorningBrief({ results, costUsd: ledger?.totalUsd });
			const { path } = app.project.writeMorningBrief(brief);
			log(c.cyan(`\n已生成批量晨间简报：${path}`));
			const failed = results.some((r) => r.status === "failed");
			return { ok: !failed, exitCode: failed ? 1 : 0, message: `批量队列执行结束（${results.filter((r) => r.status === "passed").length}/${results.length} 成功）。`, briefPath: path };
		} else if (req.kind === "issue") {
			const issueArg = req.issue;
			const strict = req.strict !== false;
			const draftPr = !!req.draftPr;
			const forceIssue = !!req.forceIssue;
			try {
				const policy = draftPr && !forceIssue
					? checkRepoContributionPolicy(issueArg, { cwd: config.workdir })
					: undefined;
				if (policy?.blockedReason) {
					log(c.yellow(`\n前置预检已拦截 Issue ${issueArg}：${policy.blockedReason}（如只做本地研究，可去掉 --draft-pr 或加 --force-issue）`));
					return { ok: true, exitCode: 0, message: `前置预检已拦截 Issue ${issueArg}：${policy.blockedReason}` };
				}
				log(c.cyan(`\n正在导入 GitHub Issue ${issueArg} 并启动无人值守闭环…`));
				const issue = await fetchGithubIssue(issueArg, { cwd: config.workdir });
				lastIngestedIssue = issue;
				app.project.writeGoal(formatIssueGoal(issue), true);
				log(c.green(`✓ 已导入 Issue #${issue.number}：${issue.title}（${issue.url}）`));
				const prompt = buildIssueAutonomousPrompt(issue, { strict });
			const settled = await ask(prompt);
			await untilSettled();
			const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
			const jobsDoc = (await harness.snapshot(Jobs, context)) as JobsState | undefined;
			const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
			const stalls = boardDoc ? detectWorkflowStalls(boardDoc, jobsDoc, String(root.id), Date.now()) : [];
			let prResult: ReturnType<typeof createDraftPr> | undefined;
			if (draftPr) {
				const all = app.changes.list();
				const primary = all.findLast((ch) => ch.integration?.status === "passed" && ch.status !== "dropped") ?? all.findLast((ch) => ch.status === "pending" && ch.files.length > 0);
				if (primary) {
					prResult = createDraftPr({ change: primary, board: boardDoc, issue, costUsd: ledger?.totalUsd });
					log(prResult.ok ? c.green(prResult.message) : c.yellow(prResult.message));
				}
			}
			const brief = buildMorningBrief({
				goal: app.project.goal(),
				board: boardDoc,
				changes: app.changes.list(),
				stalls,
				costUsd: ledger?.totalUsd,
				issue,
				pr: prResult?.ok ? prResult : undefined,
			});
			const { path } = app.project.writeMorningBrief(brief);
			log(c.cyan(`\n已生成晨间简报：${path}`));
			return { ok: settled.status === "done", exitCode: settled.status === "done" ? 0 : 1, message: settled.status === "done" ? "Issue 无人值守闭环完成。" : `Issue 执行未完成：${settled.status}`, briefPath: path, prUrl: prResult?.ok ? prResult.prUrl : undefined };
		} catch (err) {
		log(c.red(`Issue 无人值守运行失败：${err instanceof Error ? err.message : String(err)}`));
		return { ok: false, exitCode: 1, message: `Issue 无人值守运行失败：${err instanceof Error ? err.message : String(err)}` };
	}
} else if (req.kind === "pr-sync") {
	const prSyncArg = req.pr;
	const pushFix = !!req.pushFix;
	try {
		log(c.cyan(`\n正在拉取 GitHub PR ${prSyncArg} 的 Review 意见与失败 CI 日志…`));
		const feedback = await fetchPrFeedback(prSyncArg, { cwd: config.workdir });
		log(c.green(`✓ 已获取 PR #${feedback.number}（${feedback.title} · ${feedback.headRefName || "-"}）：Review ${feedback.reviews.length} 条 · 评论 ${feedback.comments.length} 条 · 失败 CI ${feedback.failedChecks.length} 项`));
		const prompt = buildPrSyncPrompt(feedback);
		const settled = await ask(prompt);
		await untilSettled();
		if (pushFix && feedback.headRefName) {
			const all = app.changes.list();
			const primary = all.findLast((ch) => ch.integration?.status === "passed" && ch.status !== "dropped") ?? all.findLast((ch) => ch.status === "pending" && ch.files.length > 0);
			if (primary) {
				const pushed = pushPrBranchFix({ change: primary, headBranch: feedback.headRefName, prNumber: feedback.number });
				log(pushed.ok ? c.green(pushed.message) : c.red(pushed.message));
			}
		}
		return { ok: settled.status === "done", exitCode: settled.status === "done" ? 0 : 1, message: settled.status === "done" ? "PR 反馈同步完成。" : `PR 反馈同步未完成：${settled.status}` };
	} catch (err) {
		log(c.red(`PR 反馈同步运行失败：${err instanceof Error ? err.message : String(err)}`));
		return { ok: false, exitCode: 1, message: `PR 反馈同步运行失败：${err instanceof Error ? err.message : String(err)}` };
	}
} else if (req.kind === "task") {
	const oneShot = req.task;
	log(`\n${c.cyan("你 ›")} ${oneShot}`);
	const settled = await ask(oneShot);
	await untilSettled();
	return { ok: settled.status === "done", exitCode: settled.status === "done" ? 0 : 1, message: settled.status === "done" ? "任务完成。" : `任务未完成：${settled.status}` };
} else {
	throw new Error(`不支持的批处理类型：${String((req as { kind?: unknown }).kind)}`);
}
} finally {
	batchRunning = false;
	restoreSink?.();
}
}

const batchRequest: BatchRequest | undefined = issuesArg
	? { kind: "issues", issues: issuesArg, strict: !flags.has("--no-strict"), draftPr: flags.has("--draft-pr"), forceIssue: flags.has("--force-issue") }
	: issueArg
		? { kind: "issue", issue: issueArg, strict: !flags.has("--no-strict"), draftPr: flags.has("--draft-pr"), forceIssue: flags.has("--force-issue") }
		: prSyncArg
			? { kind: "pr-sync", pr: prSyncArg, pushFix: flags.has("--push-fix") }
			: oneShot
				? { kind: "task", task: oneShot }
				: undefined;
if (batchRequest) {
	const result = await runBatchRequest(batchRequest);
	await shutdown(result.exitCode);
} else {
	await startWeb();
	if (overrides?.webOnly) {
		harness.resume();
		const webUrl = admin?.url;
		overrides.onWebReady?.({
			url: webUrl ?? "",
			port: webUrl ? Number(new URL(webUrl).port) : 0,
			sessionId,
			configPath,
			workdir: config.workdir,
			needsOnboarding: needsFirstRunOnboarding(config, flags),
			stop: () => shutdown(0),
		});
		if (flags.has("--open") && webUrl) openDefaultBrowser(`${webUrl}/workspace`);
		// 驻留直到宿主调用 stop()（shutdown → serviceRelease）
		await new Promise<void>((resolve) => { serviceRelease = resolve; });
		return;
	}
	if (needsFirstRunOnboarding(config, flags)) {
		const prompter = createBootPrompter();
		configuring = true;
		try {
			await runTerminalOnboarding({
				config,
				draftFactory: () => editSettings(configPath),
				ask: ({ title, secret }) => prompter.question(title, secret),
				commit: commitSettings,
				log,
			});
		} catch (error) {
			log(c.yellow(`引导未完成：${error instanceof Error ? error.message : String(error)}（稍后可执行 /onboarding 继续）`));
		} finally {
			configuring = false;
			prompter.close();
		}
	}
	const useTui = flags.has("--tui") && !flags.has("--plain") && process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb";
	if (useTui) {
		await startTui().catch(async (error) => {
			log(c.yellow(`新版终端启动失败，回到普通模式：${error instanceof Error ? error.message : String(error)}`));
			stopFollowing = await follow(root, context);
			await startRepl();
		});
	} else {
		if (flags.has("--tui") && !flags.has("--plain")) log(c.dim("当前不是交互终端，使用普通文本模式。"));
		stopFollowing = await follow(root, context);
		await startRepl();
	}
	harness.resume();
}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await startMain();
}
