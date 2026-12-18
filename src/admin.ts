// 后台管理网页：嵌在终端进程里，和终端共用同一个 Harness，所以终端里的每一步都能实时看到。
// 网页只看 + 控制（中止本轮、开始新上下文），任务只从终端下发。
// 只监听 127.0.0.1：这个进程能驱动 agent 改文件、执行命令，绝不能暴露给局域网。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot, ProjectCatalog, type ProjectEntry } from "./projects.ts";
import type { Context } from "@earendil-works/chord/context";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { agentAdapter } from "./agents.ts";
import { memberKey, memberToolNames } from "./api-member.ts";
import { applyChange, buildChangeDeliveryDraft, cleanChanges, dropChange, formatChangeRevisionPrompt } from "./change-ops.ts";
import { buildPortableSessionJson, buildWorkbenchSnapshot, renderPortableSessionMarkdown, WORKBENCH_SCHEMA_VERSION } from "./workbench-cards.ts";
import {
	buildIssueAutonomousPrompt,
	buildMorningBrief,
	buildPrSyncPrompt,
	createDraftPr,
	fetchGithubIssue,
	fetchPrFeedback,
	formatIssueGoal,
	pushPrBranchFix,
	summarizeChangeQuality,
	type ChangeQualitySummary,
	type GithubIssue,
} from "./issue-workflow.ts";
import {
	commitManagedRepo,
	fetchManagedRepo,
	GitWorkbench,
	inspectRepoCommit,
	inspectRepoGraph,
	listManagedRepos,
	pullManagedRepo,
	pushManagedRepo,
	resolvePushGate,
	setGitPushPolicy,
	type GitActionError,
} from "./git-workbench.ts";
import { Operations, operationList, resolveOperation } from "./operations.ts";
import { CostLedger, Resources, resourceSnapshot } from "./resources.ts";
import type { App } from "./app.ts";
import type { AgentKind, AppConfig } from "./config.ts";
import { applyApiMemberDraft, applyAutonomyDraft, applyLimitsDraft, applyOrchestratorDraft, applyQuickMemberDraft } from "./member-settings.ts";
import type { OrchestratorModel } from "./models.ts";
import { appendBoardMessage, Board, boardMessagesForTask, boardTasks, type BoardMessageKind, type BoardState } from "./board.ts";
import { promoteLessonsToRules, readConvention, scanConventions, syncRules } from "./conventions.ts";
import { diffText } from "./git.ts";
import { Jobs, type JobRecord, type JobsState } from "./jobs.ts";
import { LEAD_TOOL } from "./lead.ts";
import { editSettings, type SettingsDraft } from "./settings.ts";
import { prepareRecovery, type RecoveryRequest } from "./task-recovery.ts";
import { AgentSessions, RunBudget } from "./tools.ts";
import { UxTelemetry, appendUxEvent, computeUxMetrics } from "./ux-telemetry.ts";
import { distillReviewLessons, Learning } from "./learning.ts";
import { runDoctorCheck } from "./doctor.ts";
import { applyWorkflowProfile, isWorkflowProfileId, profileToRoutingBudgetMode, WORKFLOW_PROFILES } from "./profiles.ts";
import { addRepoMemory, loadRepoMemory, removeRepoMemory, type RepoMemoryKind } from "./repo-memory.ts";
import { Integrations, integrationSummary } from "./integrations.ts";
import { readyTasks } from "./task-readiness.ts";
import { detectWorkflowStalls, Workflow } from "./task-workflow.ts";
import { discoverLocalAccounts } from "./account-discovery.ts";
import { applyOnboardingPlan, ONBOARDING_PRESETS } from "./onboarding.ts";
import { applyProxySettingsDraft, type ProxySettingsPatch } from "./proxy-settings.ts";
import { applyProxyRoutesDraft, type ProxyRoutesPatch } from "./proxy-routes.ts";
import { parseBatchRequest, type BatchRequest, type BatchResult } from "./batch-api.ts";
import { probeConfiguredEndpoint, type ProbeInput } from "./proxy-probe.ts";
import { resolveKeyPool } from "./proxy.ts";
import { orchestratorKeyWarning } from "./models.ts";
import { controllerModels, selectControllerModel } from "./model-selection.ts";
import { buildPortableThreadContext } from "./portable-handoff.ts";
import { parseToolResult, toViewItem, toViewLive, WORKBENCH_TURN_ENTRY, type Dispatch, type ViewItem, type ViewLive } from "./view.ts";

/** 判断用户输入是否为纯只读问答（无修改/实现/重构/修复意图），避免 auto 模式误建空 Worktree */
function isReadOnlyWorkbenchQuestion(text: string): boolean {
	const t = text.trim();
	if (!t || t.length > 180) return false;
	const editIntent = /(?:修改|改动|改一下|重构|新增|添加|实现|修复|补齐|补充|删除|移除|替换|升级|优化|编写|写一个|写个|创建|生成|fix|add|update|edit|refactor|implement|create|delete|remove|write|patch|change)/i;
	if (editIntent.test(t)) return false;
	const questionIntent = /(?:[?？]$|在哪|什么目录|当前目录|什么项目|干什么|做什么|介绍|解释|说明|列出|查看|看看|有哪些|怎么用|为什么|hello|hi|你好|在吗)/i;
	return questionIntent.test(t);
}

const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const HOST = "127.0.0.1";

/** 返回本机常用根目录列表（Windows 探测可用盘符 + 用户目录；POSIX 返回用户目录与 /） */
function listLocalRoots(): string[] {
	const out: string[] = [];
	const home = homedir();
	if (home && existsSync(home)) out.push(home);
	if (process.platform === "win32") {
		for (const letter of ["C", "D", "E", "F", "G", "H"]) {
			const drive = `${letter}:\\`;
			try {
				if (existsSync(drive)) out.push(drive);
			} catch {}
		}
	} else {
		out.push("/");
	}
	return [...new Set(out)];
}

class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** 安全只读列举指定目录下的子文件夹（绝不读取任何文件内容，仅返回目录名与是否为 Git 仓库） */
function listLocalSubdirs(rawPath: string | null | undefined, fallbackDir: string) {
	const target = rawPath?.trim() ? resolve(rawPath.trim().replace(/^["']|["']$/g, "")) : resolve(fallbackDir);
	if (!existsSync(target)) throw new HttpError(404, `目录不存在：${target}`);
	let st;
	try {
		st = statSync(target);
	} catch {
		throw new HttpError(403, `无法访问目录：${target}`);
	}
	if (!st.isDirectory()) throw new HttpError(400, `该路径不是文件夹：${target}`);
	const parent = dirname(target);
	const dirs: Array<{ name: string; path: string; isGit: boolean }> = [];
	try {
		for (const entry of readdirSync(target, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (entry.name === "." || entry.name === ".." || entry.name === "node_modules" || entry.name === "$RECYCLE.BIN" || entry.name === "System Volume Information") continue;
			const full = join(target, entry.name);
			let isGit = false;
			try { isGit = existsSync(join(full, ".git")); } catch {}
			dirs.push({ name: entry.name, path: full, isGit });
		}
	} catch {
		throw new HttpError(403, `没有权限读取目录：${target}`);
	}
	dirs.sort((a, b) => Number(b.isGit) - Number(a.isGit) || a.name.localeCompare(b.name));
	let isGit = false;
	try { isGit = existsSync(join(target, ".git")); } catch {}
	return {
		path: target,
		parent: parent !== target ? parent : null,
		isGit,
		roots: listLocalRoots(),
		dirs: dirs.slice(0, 150),
	};
}

export interface AdminOptions {
	projects?: {
		list(): ProjectEntry[];
		open(targetPath: string): Promise<{ id: string; path: string; name: string }>;
		remove(idOrPath: string): boolean;
	};
	conversations?: {
		list(): Promise<unknown[]>;
		create(title: string): Promise<{ id: string }>;
		select(id: string): Promise<void>;
		rename(id: string, title: string): Promise<void>;
		busy(): boolean;
	};
	settings?: {
		path: string;
		config(): AppConfig;
		assertIdle(): Promise<void>;
		commit(draft: SettingsDraft, next: AppConfig, controller: boolean): Promise<void>;
	};
	session?: { id: string; title: string; controllerId?: string };
	/** 无头批处理执行器：`lemma --headless` 通过 HTTP 投递到运行中的实例 */
	batch?: (req: BatchRequest, onLog: (line: string) => void) => Promise<BatchResult>;
	app: App;
	config: AppConfig;
	configPath: string;
	orchestrator: OrchestratorModel;
	port: number;
	context: Context;
	/** 网页上做了控制操作时，通知终端 */
	notify?: (line: string) => void;
}

export interface AdminServer {
	url: string;
	/** 切换数据绑定，监听端口和 HTTP 服务不重启。 */
	rebind(options: AdminOptions): Promise<void>;
	close(): Promise<void>;
}

interface AdminBinding {
	handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
	dispose(): Promise<void>;
}

const RESUME_COMMAND: Record<AgentKind, (id: string) => string> = {
	claude: (id) => `claude --resume ${id}`,
	codex: (id) => `codex resume ${id}`,
	gemini: (id) => `gemini --resume ${id}`,
	deepseek: () => "（Pi 子对话，由 Lemma 续接）",
};

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".svg": "image/svg+xml",
};

export async function startAdmin(options: AdminOptions): Promise<AdminServer> {
	const startedAt = Date.now();
	let port = options.port;
	let activeApp = options.app;
	let binding: AdminBinding | undefined;
	let closing = false;
	let operations = Promise.resolve();
	let closed: Promise<void> | undefined;
	const server: Server = createServer((req, res) => {
		// 请求开始时固定绑定，await 期间不会误读另一个会话。
		const current = binding;
		if (!current || closing) {
			res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
			res.end(JSON.stringify({ error: "后台正在切换或关闭，请稍后重试" }));
			return;
		}
		void current.handle(req, res).catch((error) => {
			if (res.destroyed || res.writableEnded) return;
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		});
	});
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(port, HOST, () => { server.off("error", reject); resolve(); });
				});
				port = (server.address() as { port: number }).port;
				break;
			} catch (error: any) {
				if (error?.code !== "EADDRINUSE" || attempt >= 9) throw error;
				port++;
			}
		}
		binding = await createAdminBinding({ ...options, port }, startedAt);
		activeApp.proxy.setListenUrl(`http://${HOST}:${port}`);
	} catch (error) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		throw error;
	}
	return {
		url: "http://" + HOST + ":" + port,
		rebind(nextOptions) {
			if (closing) return Promise.reject(new Error("后台已关闭，不能切换会话"));
			const operation = operations.then(async () => {
				if (closing) throw new Error("后台已关闭，不能切换会话");
				// 先准备新视图，失败时保留旧绑定。
				const next = await createAdminBinding({ ...nextOptions, port }, startedAt);
				if (closing) { await next.dispose(); throw new Error("后台正在关闭"); }
				const previous = binding;
				const previousApp = activeApp;
				binding = next;
				activeApp = nextOptions.app;
				if (previousApp !== activeApp) previousApp.proxy.setListenUrl(undefined);
				activeApp.proxy.setListenUrl(`http://${HOST}:${port}`);
				await previous?.dispose();
			});
			operations = operation.catch(() => {});
			return operation;
		},
		close() {
			if (closed) return closed;
			closing = true;
			closed = operations.then(async () => {
				activeApp.proxy.setListenUrl(undefined);
				await binding?.dispose();
				binding = undefined;
				const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
				server.closeAllConnections();
				await stopped;
			});
			return closed;
		},
	};
}

async function createAdminBinding(options: AdminOptions, startedAt: number): Promise<AdminBinding> {
	let disposed = false;
	const cleanup: (() => unknown | Promise<unknown>)[] = [];
	const dispose = async () => {
		if (disposed) return;
		disposed = true;
		await Promise.allSettled(cleanup.map((fn) => Promise.resolve().then(fn)));
	};
	try {
	const { app, config, orchestrator, context } = options;
	const { harness, root, agents, changes, project } = app;
	let lastIngestedIssue: GithubIssue | undefined;

	// ---------- 派工汇总：启动时扫一遍全部历史，之后随新条目增量更新 ----------
	const dispatches = new Map<string, Dispatch>(); // key -> 派工
	const latestByCall = new Map<string, string>(); // callId -> 最近一次使用它的派工 key
	let entryCount = 0;
	// ---------- 子调度：总调度交出去的子目标，以及子调度在自己子对话里派的工 ----------
	type Lead = { key: string; callId: string; name: string; goal: string; taskId?: string; at?: number; endAt?: number; status: Dispatch["status"]; conversationId?: string; dispatches?: number };
	const leads = new Map<string, Lead>();
	const latestLeadByCall = new Map<string, string>();
	const childWatches: { stop(): Promise<unknown> }[] = [];
	cleanup.push(async () => { await Promise.allSettled(childWatches.map((watch) => watch.stop())); });
	const attached = new Set<string>();

	/** lead：这条记录来自哪个子调度的子对话（总调度自己的记录不传） */
	function ingest(entry: EntryRecord, lead?: string) {
		if (!lead) entryCount++;
		const item = toViewItem(entry);
		if (!item) return;
		const scope = lead ? `${lead}>` : "";
		if (item.type === "assistant") {
			for (const call of item.toolCalls) {
				if (!lead && call.name === LEAD_TOOL) {
					const key = `${item.id}:${call.id}`;
					if (leads.has(key)) continue;
					latestLeadByCall.set(call.id, key);
					leads.set(key, {
						key,
						callId: call.id,
						name: typeof call.args.name === "string" ? call.args.name : "子调度",
						goal: typeof call.args.goal === "string" ? call.args.goal : "",
						taskId: typeof call.args.task_id === "string" ? call.args.task_id : undefined,
						at: item.at,
						status: "open",
					});
					continue;
				}
				if (!call.name.startsWith("ask_")) continue; // 只有派给成员的才算派工（分工表工具不算）
				const key = `${scope}${item.id}:${call.id}`;
				if (dispatches.has(key)) continue;
				latestByCall.set(`${scope}${call.id}`, key);
				dispatches.set(key, {
					key,
					...(lead ? { lead } : {}),
					callId: call.id,
					agent: call.name.replace(/^ask_/, ""),
					task: typeof call.args.task === "string" ? call.args.task : JSON.stringify(call.args),
					resume: typeof call.args.session_id === "string" ? call.args.session_id : null,
					at: item.at,
					entryId: item.id,
					status: "open",
					model: typeof call.args.model === "string" ? call.args.model : config.agents[call.name.replace(/^ask_/, "") as AgentKind]?.defaultModel,
					basedOn: typeof call.args.based_on === "string" ? call.args.based_on : undefined,
					taskId: typeof call.args.task_id === "string" ? call.args.task_id : undefined,
				});
			}
		} else if (item.type === "tool") {
			if (!lead && item.name === LEAD_TOOL) {
				const l = leads.get(latestLeadByCall.get(item.callId) ?? "");
				if (!l) return;
				const details = item.details as any;
				l.status = item.isError ? (/<harness>[\s\S]*aborted/i.test(item.text) ? "aborted" : "error") : "done";
				l.endAt = item.at;
				if (typeof details?.dispatches === "number") l.dispatches = details.dispatches;
				if (typeof details?.conversationId === "string") attachLead(l, details.conversationId);
				return;
			}
			if (!item.name.startsWith("ask_")) return;
			const known = latestByCall.get(`${scope}${item.callId}`);
			let d = known ? dispatches.get(known) : undefined;
			if (!d) {
				// 派工消息不在历史里（不应发生，兜底）
				const key = `${scope}r${item.id}:${item.callId}`;
				d = { key, ...(lead ? { lead } : {}), callId: item.callId, agent: item.name.replace(/^ask_/, ""), task: "", resume: null, status: "open" };
				dispatches.set(key, d);
			}
			const details = item.details as any;
			const parsed = parseToolResult(item.text, item.isError, details);
			d.status = parsed.status;
			d.endAt = item.at;
			d.resultEntryId = item.id;
			d.durationMs = parsed.durationMs;
			d.cost = typeof details?.costUsd === "number" ? details.costUsd : parsed.cost;
			d.sessionId = parsed.sessionId ?? undefined;
			d.cwd = parsed.cwd;
			d.exitCode = parsed.exitCode;
			d.preview = parsed.body.slice(0, 280);
			if (typeof details?.model === "string") d.model = details.model;
			d.costEstimated = details?.costEstimated === true || undefined;
			if (typeof details?.changeId === "string") d.changeId = details.changeId;
			if (details?.readonly === true) d.readonly = true;
			if (details?.fastPath === true) d.fastPath = true;
			if (details?.escalated === true) d.escalated = true;
			// 后台派工：这条结果只是「已开工」，真正的结果在后台派工记录里（见 withJob）
			if (typeof details?.job === "string") {
				d.job = details.job;
				d.status = "open";
				d.endAt = undefined;
				d.durationMs = undefined;
			}
		}
	}

	/** 找到子调度的子对话后：读它已有的记录，再跟着它的新记录（派工汇总、拓扑都会算上） */
	let onLeadActivity = () => {};
	function attachLead(l: Lead, conversationId: string) {
		l.conversationId = conversationId;
		if (disposed || attached.has(conversationId)) return;
		attached.add(conversationId);
		void (async () => {
			const child = await harness.conversation(Number(conversationId) as any, context);
			if (!child || disposed) return;
			let cursor: any;
			do {
				const page = await child.entries({ order: "ascending" } as any, 500, cursor, context);
				if (disposed) return;
				for (const entry of page.items) ingest(entry, l.key);
				cursor = page.next;
			} while (cursor);
			const watch = await child.watch(context);
			if (disposed) { await watch.stop(); return; }
			const seenChild = new Set(watch.value.entries.map((e) => String(e.id)));
			watch.start(async (call) => {
				if (disposed || call.kind !== "value") return;
				let fresh = false;
				for (const entry of call.value.entries) {
					if (seenChild.has(String(entry.id))) continue;
					seenChild.add(String(entry.id));
					ingest(entry, l.key);
					fresh = true;
				}
				if (fresh) onLeadActivity();
			});
			childWatches.push(watch);
			onLeadActivity();
		})().catch(() => {});
	}

	// ---------- 后台派工：Pi Durable 文档里的记录，叠加到派工汇总上 ----------
	let jobs: Record<string, JobRecord> = {};
	async function refreshJobs() {
		jobs = ((await harness.snapshot(Jobs, context)) as JobsState | undefined)?.jobs ?? {};
	}
	await refreshJobs();
	/** 后台派工以后台记录为准（状态、会话、花费、结束时间） */
	function withJob(d: Dispatch): Dispatch {
		const j = d.job ? jobs[d.job] : undefined;
		if (!j) return d;
		const status: Dispatch["status"] = j.status === "running" ? "open" : j.status === "done" ? "done" : j.status === "failed" ? "error" : "aborted";
		return {
			...d,
			status,
			at: j.startedAt,
			endAt: j.endedAt,
			durationMs: j.durationMs,
			cost: j.costUsd,
			costEstimated: j.costEstimated,
			sessionId: j.sessionId,
			model: j.model ?? d.model,
			changeId: j.changeId,
			preview: j.result ? j.result.slice(0, 280) : d.preview,
		};
	}
	function jobToDispatch(j: JobRecord): Dispatch {
		const status: Dispatch["status"] = j.status === "running" ? "open" : j.status === "done" ? "done" : j.status === "failed" ? "error" : "aborted";
		const checkerMatch = j.callId.match(/^checker:(T\d+):/);
		return {
			key: `job:${j.id}`,
			callId: j.callId,
			job: j.id,
			agent: j.agent,
			task: j.task,
			taskId: j.taskId ?? checkerMatch?.[1],
			basedOn: j.basedOn,
			resume: j.resume ?? null,
			at: j.startedAt,
			endAt: j.endedAt,
			durationMs: j.durationMs,
			status,
			model: j.model ?? config.agents[j.agent as AgentKind]?.defaultModel,
			cost: j.costUsd,
			costEstimated: j.costEstimated,
			sessionId: j.sessionId,
			changeId: j.changeId,
			preview: j.result ? j.result.slice(0, 280) : undefined,
		};
	}
	const allDispatches = () => {
		const explicit = [...dispatches.values()].map(withJob);
		const seenJobs = new Set(explicit.map((d) => d.job).filter(Boolean));
		const seenCalls = new Set(explicit.map((d) => d.callId));
		const internal = Object.values(jobs)
			.filter((j) => (!j.conversation || j.conversation === String(root.id)) && !seenJobs.has(j.id) && !seenCalls.has(j.callId))
			.map(jobToDispatch);
		return [...explicit, ...internal];
	};
	let cursor: any;
	do {
		const page = await root.entries({ order: "ascending" }, 500, cursor, context);
		for (const entry of page.items) ingest(entry);
		cursor = page.next;
	} while (cursor);

	function agentStats() {
		const stats: Record<string, { total: number; done: number; error: number; aborted: number; open: number; durationMs: number; timed: number; cost: number; lastAt?: number }> = {};
		for (const d of allDispatches()) {
			const s = (stats[d.agent] ??= { total: 0, done: 0, error: 0, aborted: 0, open: 0, durationMs: 0, timed: 0, cost: 0 });
			s.total++;
			if (d.status === "done") s.done++;
			else if (d.status === "error") s.error++;
			else if (d.status === "aborted" || d.status === "interrupted") s.aborted++;
			else s.open++;
			if (d.durationMs !== undefined) {
				s.durationMs += d.durationMs;
				s.timed++;
			}
			s.cost += d.cost ?? 0;
			const at = d.endAt ?? d.at;
			if (at && (!s.lastAt || at > s.lastAt)) s.lastAt = at;
		}
		return stats;
	}

	/** 按 成员 × 模型 汇总：用来对比不同模型的花费和成功率 */
	function modelStats() {
		const rows = new Map<string, { agent: string; model: string; total: number; done: number; error: number; durationMs: number; timed: number; cost: number; estimated: boolean }>();
		for (const d of allDispatches()) {
			const model = d.model ?? "（CLI 默认）";
			const key = `${d.agent}|${model}`;
			let r = rows.get(key);
			if (!r) rows.set(key, (r = { agent: d.agent, model, total: 0, done: 0, error: 0, durationMs: 0, timed: 0, cost: 0, estimated: false }));
			r.total++;
			if (d.status === "done") r.done++;
			else if (d.status === "error") r.error++;
			if (d.durationMs !== undefined) {
				r.durationMs += d.durationMs;
				r.timed++;
			}
			r.cost += d.cost ?? 0;
			if (d.costEstimated) r.estimated = true;
		}
		return [...rows.values()].sort((a, b) => a.agent.localeCompare(b.agent) || b.total - a.total);
	}

	// ---------- 实时状态：一个 watch，广播给所有浏览器 ----------
	const clients = new Set<ServerResponse>();
	// 网页重连时恢复正在运行的快路/竞速输出，仅是实时视图投影。
	let workbenchStream: { id: string; mode: string; task: string; status: "running"; startedAt: number; output: string } | null = null;
	cleanup.push(() => { for (const res of clients) res.end(); clients.clear(); });
	const broadcast = (event: string, data: unknown) => {
		if (disposed) return;
		if (event === "workbench_stream") {
			const update = data as { id: string; mode?: string; task?: string; status: string; startedAt?: number; delta?: string };
			if (update.status === "running") {
				if (workbenchStream?.id !== update.id) workbenchStream = { id: update.id, mode: update.mode ?? "auto", task: update.task ?? "", status: "running", startedAt: update.startedAt ?? Date.now(), output: "" };
				if (update.delta) workbenchStream.output = `${workbenchStream.output}${update.delta}`.slice(-12000);
			} else if (workbenchStream?.id === update.id) workbenchStream = null;
		}
		const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of clients) res.write(payload);
	};
	const resourceChanges = harness.observeCommits({ advance(publication) {
		if (publication.changes.some((change) => change.type === "document" && ["lemma.resources", "lemma.cost-ledger", "lemma.business-operations"].includes(change.record.kind))) broadcast("resources", null);
		if (publication.changes.some((change) => change.type === "document" && ["lemma.integrations", "lemma.task-workflow", "pi-agent.board"].includes(change.record.kind))) broadcast("project", null);
		if (publication.changes.some((change) => change.type === "document" && change.record.kind === "pi-agent.jobs")) onJobs();
	}, end() {} });
	cleanup.push(() => resourceChanges.detach());
	const watch = await root.watch(context);
	cleanup.push(() => watch.stop());
	const seen = new Set(watch.value.entries.map((e) => Number(e.id)));
	let lastLive: ViewLive = toViewLive(watch.value.docs["pi.live"], watch.value.docs["pi.inbox"]);
	let lastLiveJson = JSON.stringify(lastLive);
	watch.start(async (call) => {
		if (disposed || call.kind !== "value") return;
		const fresh: ViewItem[] = [];
		for (const entry of call.value.entries) {
			const id = Number(entry.id);
			if (seen.has(id)) continue;
			seen.add(id);
			ingest(entry);
			const item = toViewItem(entry);
			if (item) fresh.push(item);
		}
		if (fresh.length > 0) broadcast("items", fresh);
		const live = toViewLive(call.value.docs["pi.live"], call.value.docs["pi.inbox"]);
		for (const slot of live.tools) {
			const conv = (slot.details as any)?.conversationId;
			if (slot.name !== LEAD_TOOL || typeof conv !== "string") continue;
			const l = leads.get(latestLeadByCall.get(slot.callId) ?? "");
			if (l && !l.conversationId) attachLead(l, conv);
		}
		const json = JSON.stringify(live);
		if (json !== lastLiveJson) {
			lastLive = live;
			lastLiveJson = json;
			broadcast("live", live);
		}
	});
	// 改动记录变了（派工收尾、终端里 /apply /drop）：通知页面刷新
	const onChange = (record: unknown) => broadcast("change", record);
	changes.on("change", onChange);
	cleanup.push(() => changes.off("change", onChange));
	// 目标或分工表变了：通知页面刷新「项目」
	const onProject = () => broadcast("project", null);
	project.on("change", onProject);
	cleanup.push(() => project.off("change", onProject));
	// 后台派工开工 / 结束：刷新记录并通知页面；成员的实时输出直接转发
	onLeadActivity = () => broadcast("lead", null);
	const onJobs = () => {
		if (disposed) return;
		void refreshJobs().then(() => broadcast("jobs", Object.values(jobs))).catch(() => {});
	};
	const onJobOutput = (id: string, line: string) => broadcast("job-output", { id, line });
	const onCard = (card: unknown) => broadcast("workbench_card", card);
	app.jobs.on("change", onJobs);
	app.jobs.on("output", onJobOutput);
	app.jobs.on("card", onCard);
	cleanup.push(() => { app.jobs.off("change", onJobs); app.jobs.off("output", onJobOutput); app.jobs.off("card", onCard); });
	const ping = setInterval(() => {
		for (const res of clients) res.write(": ping\n\n");
	}, 20_000);
	ping.unref();
	cleanup.push(() => clearInterval(ping));

	// ---------- 数据 ----------
	/** 往前取 limit 条能显示的条目（系统提示更新等不显示的条目不占名额） */
	async function history(limit: number, before?: number) {
		const query = before ? { maxEntryId: (before - 1) as any } : {};
		const items: ViewItem[] = [];
		let cursor: any;
		let hasMore = false;
		do {
			const page = await root.entries(query, limit, cursor, context);
			for (const entry of page.items) {
				const item = toViewItem(entry);
				if (!item) continue;
				if (items.length === limit) {
					hasMore = true;
					break;
				}
				items.push(item);
			}
			cursor = page.next;
			if (!hasMore && items.length === limit && cursor) hasMore = true;
		} while (cursor && items.length < limit);
		items.sort((a, b) => a.id - b.id);
		return { items, hasMore };
	}

	/** 后台派工列表：进行中的在前，带最近的实时输出与运行子状态 */
	function jobList() {
		return Object.values(jobs)
			.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt)
			.map((j) => {
				const rt = j.status === "running" ? app.jobs.runtimeState(j.id) : undefined;
				const canInput = j.status === "running" ? app.jobs.canSendInput(j.id) : false;
				return {
					...j,
					waiter: undefined,
					output: j.status === "running" ? app.jobs.recent(j.id).slice(-20) : undefined,
					canInput,
					...(rt ? { runtimeState: rt.state, runtimeDetail: rt.detail } : {}),
				};
			});
	}

	/**
	 * 协作拓扑：总调度 → 成员 → 会话（泳道）→ 每次派工（时间条），加上「基于某次改动」的依赖。
	 * 同一个成员的多条泳道 = 它同时 / 先后开的多个会话；时间条重叠 = 并行。
	 */
	async function topology(limit = 80) {
		await refreshJobs();
		const controller = await root.agent(context);
		const sessions = ((await harness.snapshot(AgentSessions, context)) as any)?.sessions ?? {};
		const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
		const integrationsDoc = await harness.snapshot(Integrations, context);
		const live = lastLive;
		const now = Date.now();
		const list = allDispatches()
			.filter((d) => d.at !== undefined)
			.sort((a, b) => a.at! - b.at!)
			.slice(-limit);
		type Lane = { id: string; agent: string; session: string | null; rounds: number; first: number; last: number; running: boolean; model?: string; lastTask?: string; tasks: string[] };
		const lanes = new Map<string, Lane>();
		// 真的在跑：同步派工有实时槽位，后台派工的记录在跑，子调度派的工要它的子调度还在跑。
		// 没有结果、也不在跑的（比如进程中途退出过），只是「中断」，不能画成一直在执行。
		const slotRunning = (callId: string) => live.busy && live.tools.some((t) => t.callId === callId && t.status !== "done");
		const leadRunning = (key: string) => {
			const l = leads.get(key);
			return !!l && l.status === "open" && slotRunning(l.callId);
		};
		const isRunning = (d: Dispatch) => {
			if (d.status !== "open") return false;
			if (d.job) return jobs[d.job]?.status === "running";
			if (d.lead) return leadRunning(d.lead);
			return slotRunning(d.callId);
		};
		const bars = list.map((d) => {
			const running = isRunning(d);
			if (d.status === "open" && !running) d = { ...d, status: "interrupted" };
			// 同步派工还在跑时，会话 ID 在实时槽位的 details 里
			const slot = running && !d.job ? live.tools.find((t) => t.callId === d.callId) : undefined;
			const session = d.resume ?? d.sessionId ?? ((slot?.details as any)?.sessionId as string | undefined) ?? null;
			const laneId = session ?? `solo:${d.key}`;
			const end = d.endAt ?? (running ? now : d.at!);
			let lane = lanes.get(laneId);
			if (!lane) lanes.set(laneId, (lane = { id: laneId, agent: d.agent, session, rounds: 0, first: d.at!, last: end, running: false, tasks: [] }));
			lane.rounds++;
			lane.last = Math.max(lane.last, end);
			lane.running ||= running;
			if (d.model) lane.model = d.model;
			lane.lastTask = d.task.replace(/\s+/g, " ").trim().slice(0, 80);
			if (d.taskId && !lane.tasks.includes(d.taskId)) lane.tasks.push(d.taskId);
			return {
				key: d.key,
				lane: laneId,
				callId: d.callId,
				agent: d.agent,
				start: d.at!,
				end,
				running,
				status: d.status,
				mode: d.job ? "async" : "sync",
				lead: d.lead,
				job: d.job ?? null,
				task: d.task.replace(/\s+/g, " ").trim().slice(0, 140),
				taskId: d.taskId ?? null,
				changeId: d.changeId ?? null,
				basedOn: d.basedOn ?? null,
				resume: d.resume,
				model: d.model ?? null,
				cost: d.cost ?? null,
				reviewRole: d.callId.startsWith("checker:"),
			};
		});
		// 联合集成：合并多成员分支并运行检查
		const integrationRecords = Object.values(integrationsDoc?.records ?? {})
			.filter((r) => r.integration?.controllerId === String(root.id))
			.sort((a, b) => a.createdAt - b.createdAt)
			.slice(-Math.max(10, Math.floor(limit / 2)));
		const integrationBars = integrationRecords.map((r) => {
			const current = changes.get(r.id) ?? r;
			const st = current.integration!.status;
			const running = ["preparing", "merging", "repairing", "testing"].includes(st);
			const end = running ? now : Math.max(current.createdAt + 80, current.updatedAt);
			const laneId = `integration:${current.id}`;
			lanes.set(laneId, { id: laneId, agent: "integration", session: current.id, rounds: current.integration!.checks.length || 1, first: current.createdAt, last: end, running, lastTask: current.task.slice(0, 80), tasks: [], model: st });
			const barStatus: Dispatch["status"] = running ? "open" : st === "passed" ? "done" : st === "cancelled" ? "aborted" : "error";
			return {
				key: `integration:${current.id}`,
				lane: laneId,
				agent: "integration",
				lead: undefined as string | undefined,
				start: current.createdAt,
				end,
				running,
				status: barStatus,
				mode: "integration" as const,
				job: null,
				task: `${current.task} · ${st}`,
				taskId: null,
				changeId: current.id,
				basedOn: current.integration!.repair?.fromId ?? null,
				resume: null,
				model: `${current.integration!.reports.filter((rep) => rep.passed).length}/${current.integration!.checks.length} 检查`,
				cost: null,
				reviewRole: false,
			};
		});
		// 子调度：每个一条泳道，时间条覆盖它从接手到汇报的整段
		const leadBars = [...leads.values()]
			.filter((l) => l.at !== undefined && (l.at >= (list[0]?.at ?? 0) || bars.some((b) => b.lead === l.key)))
			.map((l) => {
				const running = leadRunning(l.key);
				const end = l.endAt ?? (running ? now : l.at!);
				const laneId = `lead:${l.key}`;
				lanes.set(laneId, { id: laneId, agent: "lead", session: l.conversationId ?? null, rounds: 1, first: l.at!, last: end, running, lastTask: l.goal.slice(0, 80), tasks: l.taskId ? [l.taskId] : [], model: l.name });
				return {
					key: l.key,
					lane: laneId,
					agent: "lead",
					lead: undefined as string | undefined,
					start: l.at!,
					end,
					running,
					status: l.status === "open" && !running ? "interrupted" : l.status,
					mode: "lead",
					job: null,
					task: `${l.name}：${l.goal.replace(/\s+/g, " ").trim().slice(0, 120)}`,
					taskId: l.taskId ?? null,
					changeId: null,
					basedOn: null,
					resume: null,
					model: null,
					cost: null,
					reviewRole: false,
				};
			});
		// 依赖：基于某次改动开工的派工 ← 产出那次改动的派工 / 联合集成
		const byChange = new Map<string, string>([
			...bars.filter((b) => b.changeId).map((b) => [b.changeId!, b.key] as const),
			...integrationBars.map((b) => [b.changeId!, b.key] as const),
		]);
		const byJob = new Map(bars.filter((b) => b.job).map((b) => [b.job!, b]));
		const reviewLinks: { from: string; to: string; change?: string | null; type: "review" }[] = [];
		for (const t of Object.values(boardDoc?.tasks ?? {})) {
			const execBars = bars.filter((b) => b.taskId === t.id && !b.reviewRole);
			for (const check of t.checksByMember ?? []) {
				const checkerBar = check.jobId ? byJob.get(check.jobId) : undefined;
				const sourceBar = (check.sourceChangeId ? bars.find((b) => b.changeId === check.sourceChangeId) : undefined) ?? execBars.filter((b) => b.end <= (checkerBar?.start ?? Infinity)).at(-1) ?? execBars[0];
				if (sourceBar && checkerBar && !sourceBar.basedOn) {
					reviewLinks.push({ from: sourceBar.key, to: checkerBar.key, change: check.sourceChangeId ?? t.id, type: "review" });
				}
			}
		}
		const links: { from: string; to: string; change?: string | null; type: "based_on" | "spawn" | "integrate" | "review" }[] = [
			...bars.filter((b) => b.basedOn && byChange.has(b.basedOn)).map((b) => ({ from: byChange.get(b.basedOn!)!, to: b.key, change: b.basedOn, type: "based_on" as const })),
			...integrationRecords.flatMap((r) => r.integration!.sources.filter((s) => byChange.has(s.id)).map((s) => ({ from: byChange.get(s.id)!, to: `integration:${r.id}`, change: s.id, type: "integrate" as const }))),
			...reviewLinks,
			// 子调度 → 它派的工
			...bars.filter((b) => b.lead && leads.has(b.lead)).map((b) => ({ from: b.lead!, to: b.key, type: "spawn" as const })),
		];
		bars.push(...(integrationBars as any[]), ...(leadBars as any[]));
		// 同一时刻最多有几个派工在跑
		const edges = bars.flatMap((b) => [
			{ t: b.start, d: 1 },
			{ t: b.end, d: -1 },
		]);
		edges.sort((a, b) => a.t - b.t || a.d - b.d);
		let current = 0;
		let peak = 0;
		for (const e of edges) peak = Math.max(peak, (current += e.d));
		return {
			now,
			orchestrator: { model: controller.model?.modelId ?? config.orchestrator.modelId, busy: live.busy, turns: live.turns },
			members: [
				...agents.map((a) => ({ kind: a.kind, label: agentAdapter(a.kind, config.agents[a.kind]).label, available: a.available })),
				...(integrationBars.length ? [{ kind: "integration", label: "联合集成", available: true }] : []),
				...(leads.size ? [{ kind: "lead", label: "子调度", available: true }] : []),
			],
			lanes: [...lanes.values()].map((l) => ({ ...l, known: l.session ? !!sessions[l.session] : false })),
			bars,
			links,
			tasks: boardTasks(boardDoc),
			readyTasks: boardDoc ? readyTasks(boardDoc, String(root.id)) : [],
			boardEvents: boardMessagesForTask(boardDoc, String(root.id), undefined, 24).filter((m) => m.kind === "handoff" || m.kind === "contract" || m.from === "monitor"),
			integrations: integrationRecords.map((r) => integrationSummary(changes.get(r.id) ?? r)),
			stats: { running: bars.filter((b) => b.running).length, peak, async: bars.filter((b) => b.mode === "async").length, total: bars.length },
		};
	}

	async function state() {
		await refreshJobs();
		const controller = await root.agent(context);
		const usage = (await harness.usage(context)) as any;
		const sessions = ((await harness.snapshot(AgentSessions, context)) as any)?.sessions ?? {};
		const useCount = new Map<string, number>();
		for (const d of allDispatches()) if (d.sessionId) useCount.set(d.sessionId, (useCount.get(d.sessionId) ?? 0) + 1);
		const o = config.orchestrator;
		const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
		const jobsDoc = (await harness.snapshot(Jobs, context)) as JobsState | undefined;
		const workflowDoc = await harness.snapshot(Workflow, context);
		const integrationsDoc = await harness.snapshot(Integrations, context);
		return {
			canEditSettings: !!options.settings,
			workflow: { paused: workflowDoc?.controllers[String(root.id)]?.paused ?? false },
			workflowStalls: boardDoc ? detectWorkflowStalls(boardDoc, jobsDoc, String(root.id), Date.now()) : [],
			boardMessages: boardMessagesForTask(boardDoc, String(root.id), undefined, 16),
			hasHandoff: Boolean(project.handoff()),
			handoffPreview: project.handoff()?.slice(0, 4000) ?? null,
			hasMorningBrief: Boolean(project.morningBrief()),
			morningBriefPreview: project.morningBrief()?.slice(0, 5000) ?? null,
			handoffThresholdTurns: Math.max(8, Math.floor((o.maxTurns ?? 40) * 0.75)),
			readyTasks: boardDoc ? readyTasks(boardDoc, String(root.id)) : [],
			integrations: Object.values(integrationsDoc?.records ?? {})
				.filter((r) => r.integration?.controllerId === String(root.id))
				.sort((a, b) => b.createdAt - a.createdAt)
				.map((r) => integrationSummary(changes.get(r.id) ?? r)),
			operations: operationList(await harness.snapshot(Operations, context)).map(({ id, member, tool, method, status, createdAt, updatedAt, result, resolution }) => ({ id, member, tool, method, status, createdAt, updatedAt, failure: result?.failure, resolution })),
			gitWorkbench: await (async () => {
				const wb = await harness.snapshot(GitWorkbench, context);
				return {
					requireHumanPush: wb?.requireHumanPush ?? false,
					pendingGates: Object.values(wb?.gates ?? {}).filter((g) => g.status === "pending").sort((a, b) => b.createdAt - a.createdAt),
				};
			})(),
			pid: process.pid,
			startedAt,
			configPath: options.configPath,
			workdir: config.workdir,
			storage: config.storage,
			profile: config.profile ?? "economy",
			profiles: Object.values(WORKFLOW_PROFILES),
			conversation: { ...(options.session ?? { id: "default", title: "默认会话" }), controllerId: String(root.id) },
			autonomy: { ...config.autonomy, learning: await harness.snapshot(Learning, context) },
			repoMemoryCount: loadRepoMemory(config.workdir).entries.length,
			lead: config.lead,
			execution: { maxConcurrent: 8, perMember: 4, perService: 8, ...config.execution },
			entries: entryCount,
			jobs: jobList(),
			orchestrator: {
				describe: controller.model ? `${controller.model.provider}/${controller.model.modelId}` : orchestrator.describe,
				type: orchestrator.info?.type ?? o.type,
				modelId: controller.model?.modelId ?? o.modelId,
				currentModel: controller.model?.modelId ?? o.modelId,
				modelProvider: controller.model?.provider ?? orchestrator.ref?.provider ?? null,
				models: controllerModels(orchestrator.models, orchestrator.ref.provider).map((item) => item.id),
				baseUrl: o.baseUrl ?? null,
				host: orchestrator.info?.host,
				keySource: orchestrator.info?.keySource ?? "",
				hasCredential: !!o.credential,
				maxTurns: o.maxTurns ?? 40,
				price: o.price ?? null,
			},
			stripEnv: config.stripEnv,
			isolation: config.isolation,
			budget: { ...config.budget, ...((await harness.snapshot(RunBudget, context)) as any) },
			resources: resourceSnapshot(await harness.snapshot(Resources, context)),
			costLedger: Object.values((await harness.snapshot(CostLedger, context))?.entries ?? {}),
			proxyStatus: {
				...app.proxy.snapshot(),
				discoveredAccounts: discoverLocalAccounts(config),
				redactAction: config.proxy?.redact.action ?? "mask",
				redactEnabled: Boolean(config.proxy?.redact.enabled),
				captureCli: config.proxy?.captureCli ?? { claude: true, codex: true, gemini: true },
				compactModel: config.proxy?.compactModel ?? null,
				modelMapCount: Object.keys(config.proxy?.modelMap ?? {}).length,
				modelMap: config.proxy?.modelMap ?? {},
				upstreams: Object.fromEntries(
					(["anthropic", "openai", "gemini"] as const).map((protocol) => {
						const up = config.proxy?.upstreams?.[protocol];
						return [protocol, { baseUrl: up?.baseUrl ?? null, keyCount: up ? resolveKeyPool(up).length : 0 }];
					}),
				),
				relayUrl: config.proxy?.mode === "relay" ? (config.proxy?.relay.url ?? null) : null,
				groups: Object.fromEntries(
					Object.entries(config.proxy?.groups ?? {}).map(([key, g]) => [
						key,
						{
							strategy: g.strategy,
							targets: g.targets.map((t) => {
								let host = t.baseUrl;
								try { host = new URL(t.baseUrl).host; } catch {}
								return {
									name: t.name ?? host,
									protocol: t.protocol ?? (key === "anthropic" || key === "openai" || key === "gemini" ? key : "openai"),
									host,
									baseUrl: t.baseUrl,
									model: t.model ?? null,
									keyCount: resolveKeyPool(t).length,
								};
							}),
						},
					]),
				),
			},
			needsOnboarding: Boolean(orchestratorKeyWarning(config.orchestrator)),
			onboardingPresets: ONBOARDING_PRESETS,
			uxTelemetry: computeUxMetrics(((await harness.snapshot(UxTelemetry, context))?.events ?? []) as any),
			modelStats: modelStats(),
			project: {
				goal: project.goal() ?? null,
				goalPath: project.goalPath,
				assignPath: project.assignPath,
				tasks: boardTasks(boardDoc),
				roles: config.roles,
			},
			changeCounts: changes.list().reduce<Record<string, number>>((m, ch) => ((m[ch.status] = (m[ch.status] ?? 0) + 1), m), {}),
			changeQuality: Object.fromEntries(changes.list().map((ch) => [ch.id, summarizeChangeQuality(ch, boardDoc)])),
			agents: agents.map((a) => {
				const c = config.agents[a.kind];
				return {
					kind: a.kind,
					label: agentAdapter(a.kind, c).label,
					transport: c.api ? "api" : "cli",
					workspace: c.workspace ?? "code",
					available: a.available,
					reason: a.reason,
					enabled: c.enabled,
					description: c.description,
					instructions: c.instructions ?? "",
					command: a.command ?? c.command ?? null,
					extraArgs: c.extraArgs,
					timeoutMinutes: c.timeoutMinutes,
					maxOutputChars: c.maxOutputChars,
					canResume: agentAdapter(a.kind, c).canResume,
					models: c.models,
					modelCount: c.models.length,
					defaultModel: c.defaultModel ?? null,
					price: (c.models.find((m) => m.id === (c.defaultModel ?? "")) ?? c.models[0])?.price ?? null,
					api: c.api
						? {
								type: c.api.type,
								baseUrl: c.api.baseUrl,
								host: hostOf(c.api.baseUrl),
								keySource: memberKey(c.api).source,
								keyCount: resolveKeyPool(c.api).length,
								hasCredential: !!c.api.credential || Boolean(c.api.credentials?.length) || Boolean(c.api.apiKeys?.length),
								builtinTools: memberToolNames(c.api),
								bash: c.api.bash,
								bashAllow: c.api.bashAllow,
								tools: [...memberToolNames(c.api), ...(c.api.httpTools ?? []).map((tool) => tool.id), ...(c.api.mcpServers ?? []).flatMap((grant) => grant.tools.map((tool) => `mcp_${grant.id}_${tool.name}`))],
								codeTools: (c.workspace ?? "code") !== "none" && memberToolNames(c.api).includes("read") ? ["list_files", "search_code", "git_diff", "outline_file", "find_symbol", "check_diagnostics", "repo_map"] : [],
							}
						: null,
				};
			}),
			agentStats: agentStats(),
			sessions: Object.entries<any>(sessions)
				.map(([id, s]) => ({
					id,
					agent: s.agent,
					cwd: s.cwd,
					updatedAt: s.updatedAt,
					uses: useCount.get(id) ?? 0,
					rounds: s.rounds ?? null,
					createdAt: s.createdAt ?? null,
					lastTask: s.lastTask ?? null,
					model: s.model ?? null,
					change: s.change ?? null,
					resume: config.agents[s.agent]?.api ? "（Pi 子对话，由 Lemma 续接）" : RESUME_COMMAND[s.agent as AgentKind]?.(id) ?? null,
				}))
				.sort((a, b) => b.updatedAt - a.updatedAt),
			// 只算总调度（含子调度）自己的模型；API 成员（member-*）的子对话用量已经算在成员花费里，不能再算一遍
			usage: Object.entries<any>(usage?.models ?? {}).filter(([model]) => !model.startsWith("member-")).map(([model, u]) => ({
				model,
				input: u.input ?? 0,
				output: u.output ?? 0,
				cacheRead: u.cacheRead ?? 0,
				cacheWrite: u.cacheWrite ?? 0,
				cost: u.cost?.total ?? 0,
			})),
		};
	}

	/** 按 key 查；也接受 callId（取最近一次） */
	async function dispatchDetail(id: string) {
		const raw = dispatches.get(id) ?? dispatches.get(latestByCall.get(id) ?? "");
		let d = raw ? withJob(raw) : undefined;
		if (!d) {
			const jobKey = id.startsWith("job:") ? id.slice(4) : Object.values(jobs).find((j) => j.callId === id)?.id;
			const j = jobKey ? jobs[jobKey] : undefined;
			if (j && (!j.conversation || j.conversation === String(root.id))) d = jobToDispatch(j);
		}
		if (!d) return undefined;
		let result: string | undefined;
		if (d.resultEntryId !== undefined) {
			const page = await root.entries({ minEntryId: d.resultEntryId as any, maxEntryId: d.resultEntryId as any }, 1, undefined, context);
			const item = page.items[0] ? toViewItem(page.items[0]) : undefined;
			if (item?.type === "tool") result = parseToolResult(item.text, item.isError, item.details).body;
		}
		const job = d.job ? jobs[d.job] : undefined;
		if (job) result = job.result ?? (job.status === "running" ? undefined : result);
		return { ...d, result, output: job?.status === "running" ? app.jobs.recent(job.id) : undefined };
	}

	// ---------- HTTP ----------
	const port = options.port;
	const allowed = () => ({
		hosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`]),
		origins: new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]),
	});
	function forbidden(req: IncomingMessage): string | undefined {
		const { hosts, origins } = allowed();
		// Host 校验防 DNS 重绑定；Origin 校验防其他网站跨站发起控制操作
		if (!hosts.has(String(req.headers.host ?? ""))) return "bad host";
		if (req.method !== "GET" && req.method !== "HEAD") {
			const origin = req.headers.origin;
			if (origin !== undefined && !origins.has(origin)) return "bad origin";
			if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return "json required";
		}
		return undefined;
	}
	const sendJson = (res: ServerResponse, status: number, body: unknown) => {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
		res.end(JSON.stringify(body));
	};
	// HttpError 已提升至模块顶层供辅助函数复用
	async function readJson(req: IncomingMessage, maxBytes = 4096): Promise<Record<string, unknown>> {
		let size = 0;
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += bytes.length;
			if (size > maxBytes) throw new HttpError(400, "请求内容过长");
			chunks.push(bytes);
		}
		let value: unknown;
		try { value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw new HttpError(400, "需要有效的 JSON"); }
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "需要 JSON 对象");
		return value as Record<string, unknown>;
	}
	async function readControlBody(req: IncomingMessage, maxBytes = 4096): Promise<Record<string, unknown>> {
		const body = await readJson(req, maxBytes);
		if (disposed) throw new HttpError(409, "对话已切换，未执行操作");
		if (body.expectedSession !== undefined && body.expectedSession !== (options.session?.id ?? "default")) throw new HttpError(409, "对话已切换，未执行操作");
		return body;
	}
	let configuring = false;
	async function mutateSettings(req: IncomingMessage, controller: boolean, fn: (body: Record<string, unknown>, draft: SettingsDraft, current: AppConfig) => { next: AppConfig; notify: string; result?: unknown }) {
		if (!options.settings) throw new HttpError(503, "当前运行入口不支持在网页修改配置");
		const body = await readControlBody(req, 32768);
		if (configuring) throw new HttpError(409, "正在保存其他配置，请稍后重试");
		configuring = true;
		try {
			try { await options.settings.assertIdle(); } catch (error) { throw new HttpError(409, error instanceof Error ? error.message : String(error)); }
			const draft = editSettings(options.settings.path);
			const current = options.settings.config();
			const { next, notify, result } = fn(body, draft, current);
			await options.settings.commit(draft, next, controller);
			options.notify?.(notify);
			return { ok: true, ...(result && typeof result === "object" ? result : {}) };
		} catch (error) {
			if (error instanceof HttpError) throw error;
			const msg = error instanceof Error ? error.message : String(error);
			throw new HttpError(/正在执行|请先|切换|退出/.test(msg) ? 409 : /没有成员/.test(msg) ? 404 : 400, msg);
		} finally {
			configuring = false;
		}
	}
	const afterResponse = (res: ServerResponse, id: string) => {
		// 先响应再切换数据绑定；HTTP 监听器始终保留。
		res.once("finish", () => setImmediate(() => {
			if (disposed) return;
			void options.conversations!.select(id).catch((error) => options.notify?.(`切换对话失败：${error instanceof Error ? error.message : String(error)}`)).finally(() => { changingConversation = false; });
		}));
	};
	let changingConversation = false;
	let batchInFlight = false;
	async function serveStatic(req: IncomingMessage, pathname: string, res: ServerResponse) {
		const rel =
			pathname === "/" || pathname === "/ops" || pathname === "/ops/"
				? "index.html"
				: pathname === "/workspace" || pathname === "/workspace/"
					? "workspace.html"
					: pathname === "/home" || pathname === "/home/"
						? "home.html"
						: decodeURIComponent(pathname).slice(1);
		const file = normalize(join(WEB_DIR, rel));
		if (!file.startsWith(normalize(WEB_DIR))) return sendJson(res, 403, { error: "forbidden" });
		try {
			const info = await stat(file);
			const etag = `"W/\"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}\""`;
			const headers: Record<string, string> = {
				"content-type": MIME[extname(file)] ?? "application/octet-stream",
				"cache-control": "no-cache",
				etag,
				"x-content-type-options": "nosniff",
				"referrer-policy": "no-referrer",
				"x-frame-options": "DENY",
				"content-security-policy": [
					"default-src 'self'",
					"script-src 'self'",
					"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
					"font-src 'self' https://fonts.gstatic.com data:",
					"img-src 'self' data: blob:",
					"connect-src 'self'",
					"object-src 'none'",
					"base-uri 'none'",
					"frame-ancestors 'none'",
				].join("; "),
			};
			if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); res.end(); return; }
			const body = await readFile(file);
			res.writeHead(200, headers);
			res.end(body);
		} catch {
			sendJson(res, 404, { error: "not found" });
		}
	}

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
		if (url.pathname.startsWith("/proxy/")) {
			if (!allowed().hosts.has(String(req.headers.host ?? ""))) return sendJson(res, 403, { error: "bad host" });
			await app.proxy.handle(req, res);
			return;
		}
		const denied = forbidden(req);
		if (denied) return sendJson(res, 403, { error: denied });
		try {
			const requestedConversation = url.searchParams.get("conversation");
			if (requestedConversation && requestedConversation !== (options.session?.id ?? "default")) return sendJson(res, 409, { error: "对话已切换，不能读取另一个对话的数据" });
			if (url.pathname === "/api/conversations" && req.method === "GET") {
				return sendJson(res, 200, { current: options.session?.id ?? "default", conversations: options.conversations ? await options.conversations.list() : [] });
			}
			if (url.pathname === "/api/projects" && req.method === "GET") {
				const catalog = options.projects ? undefined : new ProjectCatalog();
				const list = options.projects ? options.projects.list() : catalog!.list();
				const curNorm = process.platform === "win32" ? resolve(config.workdir).toLowerCase() : resolve(config.workdir);
				return sendJson(res, 200, {
					current: resolve(config.workdir),
					roots: listLocalRoots(),
					projects: list.map((p) => ({
						...p,
						active: (process.platform === "win32" ? resolve(p.path).toLowerCase() : resolve(p.path)) === curNorm,
					})),
				});
			}
			if (url.pathname === "/api/fs/dirs" && req.method === "GET") {
				return sendJson(res, 200, listLocalSubdirs(url.searchParams.get("path"), config.workdir));
			}
			if (url.pathname === "/api/ping" && req.method === "GET") {
				return sendJson(res, 200, { ok: true, name: "lemma", session: options.session?.id ?? "default", needsOnboarding: Boolean(orchestratorKeyWarning(config.orchestrator)) });
			}
			if (url.pathname === "/api/workflow" && req.method === "POST") {
				const body = await readControlBody(req, 1024);
				if (body.action !== "pause" && body.action !== "resume") throw new HttpError(400, "action 需要为 pause 或 resume");
				const stateDoc = await app.workflow(body.action, context);
				return sendJson(res, 200, { paused: stateDoc.paused });
			}
			if (url.pathname === "/api/batch" && req.method === "POST") {
				if (!options.batch) return sendJson(res, 503, { error: "batch_unavailable" });
				if (batchInFlight) return sendJson(res, 409, { error: "batch_busy" });
				let requestInput: BatchRequest;
				try {
					requestInput = parseBatchRequest(await readJson(req, 16384));
				} catch (error) {
					return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
				batchInFlight = true;
				res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
				try {
					const result = await options.batch(requestInput, (line) => { if (!res.writableEnded) res.write(`${JSON.stringify({ log: line })}\n`); });
					if (!res.writableEnded) res.write(`${JSON.stringify({ result })}\n`);
				} catch (error) {
					if (!res.writableEnded) res.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
				} finally {
					batchInFlight = false;
					res.end();
				}
				return;
			}
			if (url.pathname === "/api/projects/open" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const rawPath = typeof body.path === "string" ? body.path.trim().replace(/^["']|["']$/g, "") : "";
				if (!rawPath) throw new HttpError(400, "请输入或选择本机项目目录路径");
				const resolved = resolve(rawPath);
				if (!existsSync(resolved)) throw new HttpError(404, `找不到该目录：${resolved}`);
				let st;
				try { st = statSync(resolved); } catch { throw new HttpError(403, `无法访问目录：${resolved}`); }
				if (!st.isDirectory()) throw new HttpError(400, `目标不是目录：${resolved}`);
				const targetRoot = body.exact === true ? resolved : findRepoRoot(resolved);
				if (options.projects) {
					if (changingConversation || options.conversations?.busy()) {
						throw new HttpError(409, "当前正在切换会话或配置中，请稍后重试");
					}
					changingConversation = true;
					res.once("finish", () => setImmediate(() => {
						if (disposed) return;
						void options.projects!.open(targetRoot)
							.catch((error) => options.notify?.(`切换项目失败：${error instanceof Error ? error.message : String(error)}`))
							.finally(() => { changingConversation = false; });
					}));
					options.notify?.(`工作台：正在切换项目到 ${targetRoot}`);
					return sendJson(res, 202, { ok: true, path: targetRoot, name: basename(targetRoot) || targetRoot, reload: true });
				}
				// 独立测试/预览模式：就地切换 workdir 并同步到总控与项目列表
				config.workdir = targetRoot;
				await app.root.configure({ cwd: targetRoot }, context).catch(() => {});
				try { new ProjectCatalog().touch(targetRoot); } catch {}
				options.notify?.(`工作台：已切换当前工作目录为 ${targetRoot}`);
				return sendJson(res, 200, { ok: true, path: targetRoot, name: basename(targetRoot) || targetRoot, reload: false });
			}
			if (url.pathname === "/api/projects/remove" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const target = typeof body.id === "string" ? body.id.trim() : typeof body.path === "string" ? body.path.trim() : "";
				if (!target) throw new HttpError(400, "缺少要移除的项目标识");
				const removed = options.projects ? options.projects.remove(target) : Boolean(new ProjectCatalog().remove(target));
				if (!removed) throw new HttpError(404, "项目列表中找不到该项目");
				return sendJson(res, 200, { ok: true });
			}
			if (url.pathname === "/api/doctor" && req.method === "GET") {
				return sendJson(res, 200, runDoctorCheck(config));
			}
			if (url.pathname === "/api/profile" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const profileRaw = typeof body.profile === "string" ? body.profile.trim() : "";
				if (!isWorkflowProfileId(profileRaw)) {
					throw new HttpError(400, `无效的研发档位：${profileRaw || "空"}（支持 economy、strict、overnight）`);
				}
				applyWorkflowProfile(config, profileRaw);
				if (options.settings && body.persist !== false) {
					try {
						await options.settings.assertIdle();
						const draft = editSettings(options.settings.path);
						const next = applyWorkflowProfile(draft.apply((raw) => { raw.profile = profileRaw; }), profileRaw);
						await options.settings.commit(draft, next, false);
					} catch {
						// 运行中或非持久化入口下仅应用到当前内存配置
					}
				}
				options.notify?.(`后台网页：已切换研发档位为 ${WORKFLOW_PROFILES[profileRaw].label}`);
				return sendJson(res, 200, { ok: true, profile: profileRaw, spec: WORKFLOW_PROFILES[profileRaw] });
			}
			const conversationAction = url.pathname.match(/^\/api\/conversations\/([a-z0-9_-]+)\/(select|title)$/);
			if ((url.pathname === "/api/conversations" || conversationAction) && req.method === "POST") {
				if (!options.conversations) return sendJson(res, 503, { error: "当前运行入口未启用对话管理" });
				let body: Record<string, unknown>;
				try { body = await readJson(req); } catch (error) { return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
				if (disposed) return sendJson(res, 409, { error: "对话已切换，请刷新后重试" });
				if (body.expectedSession !== (options.session?.id ?? "default")) return sendJson(res, 409, { error: "当前对话已变化，请刷新后重试" });
				if (changingConversation || options.conversations.busy()) return sendJson(res, 409, { error: "正在切换对话，请稍后重试" });
				changingConversation = true;
				try {
					if (conversationAction?.[2] === "title") {
						changingConversation = false;
						if (typeof body.title !== "string") return sendJson(res, 400, { error: "需要对话标题" });
						await options.conversations.rename(conversationAction[1]!, body.title);
						if (options.session && options.session.id === conversationAction[1]) options.session.title = body.title.trim();
						return sendJson(res, 200, { ok: true });
					}
					let id: string;
					if (conversationAction) {
						id = conversationAction[1]!;
						const list = await options.conversations.list() as { id: string }[];
						if (disposed) return sendJson(res, 409, { error: "对话已切换，未执行切换" });
						if (!list.some((item) => item.id === id)) { changingConversation = false; return sendJson(res, 404, { error: "没有这个对话" }); }
					} else {
						if (body.title !== undefined && typeof body.title !== "string") { changingConversation = false; return sendJson(res, 400, { error: "标题需要是文字" }); }
						({ id } = await options.conversations.create((body.title as string | undefined) ?? ""));
					}
					afterResponse(res, id);
					return sendJson(res, 202, { ok: true, id, preserved: true });
				} catch (error) { changingConversation = false; return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
			}
			if (url.pathname === "/api/events" && req.method === "GET") {
				res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
				const { items, hasMore } = await history(400);
				if (disposed || res.destroyed) { res.end(); return; }
				res.write(`event: snapshot\ndata: ${JSON.stringify({ items, hasMore, live: lastLive, workbenchStream, conversation: { id: options.session?.id ?? "default", controllerId: String(root.id), storage: config.storage } })}\n\n`);
				clients.add(res);
				req.on("close", () => clients.delete(res));
				return;
			}
			if (url.pathname === "/api/state" && req.method === "GET") return sendJson(res, 200, await state());
			if (url.pathname === "/api/workbench/snapshot" && req.method === "GET") {
				return sendJson(
					res,
					200,
					buildWorkbenchSnapshot({
						controllerId: String(app.root.id),
						workdir: config.workdir,
						profile: config.profile ?? "economy",
						changes: changes.list(),
						cards: app.jobs.recentCards(),
					}),
				);
			}
			if (url.pathname === "/api/workbench/context" && req.method === "GET") {
				return sendJson(res, 200, await app.inspectContext(context));
			}
			if (url.pathname === "/api/workbench/fork" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const rewindTurns =
					typeof body.rewindTurns === "number" && Number.isInteger(body.rewindTurns) && body.rewindTurns >= 1 && body.rewindTurns <= 50
						? body.rewindTurns
						: undefined;
				const atEntryId =
					typeof body.atEntryId === "number" && Number.isInteger(body.atEntryId) && body.atEntryId >= 1
						? body.atEntryId
						: undefined;
				const switchToFork = body.switchToFork === true;
				try {
					const forked = await app.forkConversation({ rewindTurns, atEntryId, switchToFork }, context);
					options.notify?.(`工作台：已从 CID:${forked.fromId} 分叉至 CID:${forked.toId}（锚点 #${forked.entryId}）`);
					return sendJson(res, 200, {
						ok: true,
						fromId: forked.fromId,
						toId: forked.toId,
						entryId: forked.entryId,
						preview: forked.preview,
						pendingChanges: forked.pendingChanges,
					});
				} catch (error) {
					throw new HttpError(409, error instanceof Error ? error.message : String(error));
				}
			}
			if (url.pathname === "/api/workbench/export" && req.method === "GET") {
				const format = url.searchParams.get("format") === "json" ? "json" : "md";
				const [{ items }, budgetDoc, usage] = await Promise.all([
					history(500),
					harness.snapshot(RunBudget, context) as Promise<{ spent?: number } | undefined>,
					harness.usage(context) as Promise<any>,
				]);
				const models = Object.entries<any>(usage?.models ?? {}).filter(([m]) => !m.startsWith("member-"));
				const totalIn = models.reduce((s, [, u]) => s + Number(u?.input ?? 0), 0);
				const totalCacheRead = models.reduce((s, [, u]) => s + Number(u?.cacheRead ?? 0), 0);
				const cacheHitRate = totalCacheRead > 0 && totalIn + totalCacheRead > 0 ? Math.round((totalCacheRead / (totalIn + totalCacheRead)) * 100) : null;
				const exportInput = {
					conversationId: String(root.id),
					sessionTitle: options.session?.title,
					workdir: config.workdir,
					profile: config.profile ?? "economy",
					spentUsd: budgetDoc?.spent ?? 0,
					budgetLimitUsd: config.budget.perRunUsd,
					cacheHitRate,
					items: items as any[],
					changes: changes.list(),
					cards: app.jobs.recentCards(),
				};
				const safeId = (options.session?.id ?? String(root.id)).replace(/[^a-z0-9_-]/gi, "_");
				if (format === "json") {
					const payload = JSON.stringify(buildPortableSessionJson(exportInput), null, 2);
					res.writeHead(200, {
						"content-type": "application/json; charset=utf-8",
						"content-disposition": `attachment; filename="lemma-session-${safeId}.json"`,
						"cache-control": "no-store",
					});
					res.end(payload);
					return;
				}
				const md = renderPortableSessionMarkdown(exportInput);
				res.writeHead(200, {
					"content-type": "text/markdown; charset=utf-8",
					"content-disposition": `attachment; filename="lemma-session-${safeId}.md"`,
					"cache-control": "no-store",
				});
				res.end(md);
				return;
			}
			const workbenchChangeMatch = url.pathname.match(/^\/api\/workbench\/changes\/([^/]+)$/);
			if (workbenchChangeMatch && req.method === "GET") {
				const ch = changes.get(decodeURIComponent(workbenchChangeMatch[1]!));
				if (!ch) return sendJson(res, 404, { error: "没有这个改动" });
				const boardDoc = await harness.snapshot(Board, context);
				const [from, to] = ch.status === "applied" ? [ch.base, ch.head] : changes.range(ch);
				const diff = from === to
					? { text: "", truncated: false }
					: await diffText(ch.root, from, to).catch((error) => ({ text: "", truncated: false, error: error instanceof Error ? error.message : String(error) }));
				return sendJson(res, 200, {
					schema: WORKBENCH_SCHEMA_VERSION,
					change: ch,
					quality: summarizeChangeQuality(ch, boardDoc),
					diff,
				});
			}
			if (url.pathname === "/api/workbench/message" && req.method === "POST") {
				const body = await readControlBody(req, 32768);
				const text = typeof body.text === "string" ? body.text.trim().slice(0, 8000) : "";
				if (!text) throw new HttpError(400, "请输入补充说明");
				if (body.intent !== "steer" && body.intent !== "followUp") throw new HttpError(400, "消息处理方式需要为 steer 或 followUp");
				if (workbenchStream) throw new HttpError(409, "独立成员正在执行，请等待当前任务结束后再发送");
				await app.root.submit({ type: "input", content: text, whenBusy: body.intent }, context);
				return sendJson(res, 200, { ok: true, accepted: true, intent: body.intent });
			}
			if (url.pathname === "/api/workbench/run" && req.method === "POST") {
				const body = await readControlBody(req, 32768);
				const taskText = typeof body.task === "string" ? body.task.trim().slice(0, 8000) : "";
				if (!taskText) throw new HttpError(400, "请输入要执行的任务描述");
				const modeRaw = typeof body.mode === "string" ? body.mode.trim() : "auto";
				if (!["auto", "orchestrate", "fast", "race"].includes(modeRaw)) {
					throw new HttpError(400, `无效的运行模式：${modeRaw}（支持 auto、fast、race、orchestrate）`);
				}
				const mode = modeRaw as "auto" | "fast" | "race" | "orchestrate";
				const member = typeof body.member === "string" && body.member.trim() ? body.member.trim() : undefined;
				const requestedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : undefined;
				const includeThreadContext = body.includeThreadContext === true;
				let handoffContext = "";
				if (includeThreadContext) {
					try { handoffContext = buildPortableThreadContext((await history(40)).items); } catch {}
				}
				const dispatchTask = handoffContext ? `${taskText}\n\n${handoffContext}` : taskText;
				// 全量编排 或 auto 模式下的纯只读问答：直接走总控原生对话流（流式输出 + 只读感知，绝不建空 Worktree）
				if (mode === "orchestrate" || (mode === "auto" && isReadOnlyWorkbenchQuestion(taskText))) {
					await app.root.submit({ type: "input", content: taskText, whenBusy: "followUp" }, context);
					options.notify?.(mode === "orchestrate" ? "工作台：已下发全量编排任务" : "工作台：已转入总控只读直答");
					return sendJson(res, 200, { ok: true, mode, accepted: true, directChat: mode === "auto" });
				}
				const runId = `wb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
				const writeWorkbenchTurn = async (data: Record<string, unknown>) => {
					await app.root.submit(
						{ type: "write", entry: { kind: WORKBENCH_TURN_ENTRY, data: data as any } },
						context,
					).catch(() => {});
				};
				broadcast("workbench_stream", { id: runId, mode, task: taskText, status: "running", startedAt: Date.now() });
				try {
					if (mode === "race") {
						const rawCandidates = Array.isArray(body.candidates) ? body.candidates : undefined;
						const resolvedCandidates = rawCandidates
							? rawCandidates
									.map((c) => {
										if (!c || typeof c !== "object") return undefined;
										const rec = c as Record<string, unknown>;
										const candMember = typeof rec.member === "string" ? rec.member.trim() : "";
										if (!candMember) return undefined;
										return {
											member: candMember,
											...(typeof rec.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
											...(typeof rec.hint === "string" && rec.hint.trim() ? { hint: rec.hint.trim() } : {}),
										};
									})
									.filter((x): x is NonNullable<typeof x> => Boolean(x))
							: agents
									.filter((a) => a.available && config.agents[a.kind]?.workspace !== "none")
									.slice(0, 2)
									.map((a, idx) => ({
										member: a.kind,
										hint: idx === 0 ? "侧重稳健与严格边界处理" : "侧重最小局部修改与快速通过验收",
									}));
						if (resolvedCandidates.length < 2) {
							broadcast("workbench_stream", { id: runId, status: "done" });
							throw new HttpError(400, "并行竞速至少需要 2 个可用编码成员（或显式传入 candidates）");
						}
						const outcome = await app.raceDispatch(app.root.id, dispatchTask, {
							candidates: resolvedCandidates.slice(0, 3),
							dropLosers: body.dropLosers !== false,
							onOutput: (chunk) => broadcast("workbench_stream", { id: runId, status: "running", delta: chunk }),
						});
						const winner = outcome.winner;
						const answerText = winner
							? `并行 ${outcome.ranked.length} 路竞速完成：胜出成员 **${winner.member}**（改动 \`#${winner.changeId}\`，${winner.filesCount} 文件 +${winner.add}/-${winner.del}），已自动清理 ${outcome.droppedIds.length} 路落选分支。\n\n${winner.summary.slice(0, 1200)}`
							: `并行 ${outcome.ranked.length} 路竞速未产生通过全部自动验收的候选，请检查各候选结果。`;
						await writeWorkbenchTurn({
							mode,
							task: taskText,
							answer: answerText,
							member: winner?.member,
							changeId: winner?.changeId,
							race: {
								winnerChangeId: winner?.changeId ?? null,
								candidatesCount: outcome.ranked.length,
								droppedCount: outcome.droppedIds.length,
							},
							at: Date.now(),
						});
						broadcast("workbench_stream", { id: runId, status: "done" });
						options.notify?.(`工作台：并行竞速完成${winner?.changeId ? `（胜出 #${winner.changeId}）` : ""}`);
						return sendJson(res, 200, { ok: true, mode, outcome });
					}
					const autoRoute = mode === "auto";
					const blindReview = mode === "auto" ? body.blindReview !== false : body.blindReview === true;
					const outcome = await app.fastDispatch(app.root.id, dispatchTask, {
						...(member ? { member } : {}),
						...(requestedModel ? { model: requestedModel } : {}),
						autoRoute,
						blindReview,
						budgetMode: profileToRoutingBudgetMode(config.profile),
						autoConfirmApply: false,
						onOutput: (chunk) => broadcast("workbench_stream", { id: runId, status: "running", delta: chunk }),
					});
					if (autoRoute && outcome.escalated && outcome.routing?.route === "full_orchestration") {
						broadcast("workbench_stream", { id: runId, status: "done" });
						await app.root.submit({ type: "input", content: taskText, whenBusy: "followUp" }, context);
						options.notify?.(`工作台：Ego-Graph 路由升级为全量编排并已启动`);
						return sendJson(res, 200, { ok: true, mode, escalatedToOrchestrator: true, outcome });
					}
					await writeWorkbenchTurn({
						mode,
						task: taskText,
						answer: outcome.result.text || "执行已完成。",
						member: outcome.member,
						...(outcome.changeId && outcome.filesCount > 0 ? { changeId: outcome.changeId } : {}),
						...(outcome.routing ? { route: outcome.routing.route } : {}),
						...(outcome.blindReview ? { blindReview: outcome.blindReview } : {}),
						...(outcome.result.isError ? { isError: true } : {}),
						at: Date.now(),
					});
					broadcast("workbench_stream", { id: runId, status: "done" });
					options.notify?.(`工作台：${mode === "auto" ? "智能路由" : "单跳快路"}执行完成${outcome.changeId ? `（改动 #${outcome.changeId}）` : ""}`);
					return sendJson(res, 200, { ok: true, mode, escalatedToOrchestrator: false, outcome });
				} catch (error) {
					broadcast("workbench_stream", { id: runId, status: "done" });
					throw error;
				}
			}
			if (url.pathname === "/api/history" && req.method === "GET") {
				const before = Number(url.searchParams.get("before"));
				const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 400, 1), 1000);
				return sendJson(res, 200, await history(limit, Number.isFinite(before) && before > 0 ? before : undefined));
			}
			if (url.pathname === "/api/dispatches" && req.method === "GET") {
				const list = allDispatches().sort((a, b) => (b.entryId ?? b.resultEntryId ?? 0) - (a.entryId ?? a.resultEntryId ?? 0));
				return sendJson(res, 200, { dispatches: list });
			}
			const detail = url.pathname.match(/^\/api\/dispatches\/([^/]+)$/);
			if (detail && req.method === "GET") {
				const d = await dispatchDetail(decodeURIComponent(detail[1]!));
				return d ? sendJson(res, 200, d) : sendJson(res, 404, { error: "没有这次派工" });
			}
			// Agent 规范文件：扫描结果（不含内容）；按编号读单个文件（打码）
			if (url.pathname === "/api/conventions" && req.method === "GET") {
				const scan = scanConventions(config.workdir);
				return sendJson(res, 200, { ...scan, files: scan.files.map(({ path: _p, ...f }) => f) });
			}
			if (url.pathname === "/api/conventions/file" && req.method === "GET") {
				const scan = scanConventions(config.workdir);
				const file = readConvention(scan, url.searchParams.get("id") ?? "");
				if (!file) return sendJson(res, 404, { error: "没有这个文件" });
				const { path: _p, ...meta } = file.file;
				return sendJson(res, 200, { file: meta, text: file.text, truncated: file.truncated });
			}
			if (url.pathname === "/api/topology" && req.method === "GET") return sendJson(res, 200, await topology(Math.min(Math.max(Number(url.searchParams.get("limit")) || 40, 5), 200)));
			if (url.pathname === "/api/memory" && req.method === "GET") {
				return sendJson(res, 200, loadRepoMemory(config.workdir));
			}
			if (url.pathname === "/api/memory" && req.method === "POST") {
				const body = await readControlBody(req, 16384);
				const kind = String(body.kind ?? "convention").trim() as RepoMemoryKind;
				if (!["command", "pitfall", "convention"].includes(kind)) {
					throw new HttpError(400, "kind 需要为 command、pitfall 或 convention");
				}
				const summary = typeof body.summary === "string" ? body.summary.trim() : "";
				if (!summary) throw new HttpError(400, "summary 不能为空");
				const files = Array.isArray(body.files) ? body.files.map((x) => String(x).trim()).filter(Boolean) : undefined;
				const entry = addRepoMemory(config.workdir, { kind, summary, files, source: "manual" });
				options.notify?.(`后台网页：已保存仓库记忆 ${entry.id}`);
				return sendJson(res, 200, { ok: true, entry });
			}
			const memDel = url.pathname.match(/^\/api\/memory\/([^/]+)$/);
			if (memDel && req.method === "DELETE") {
				const id = decodeURIComponent(memDel[1]!);
				const ok = removeRepoMemory(config.workdir, id);
				if (!ok) throw new HttpError(404, `找不到记忆 ${id}`);
				options.notify?.(`后台网页：已删除仓库记忆 ${id}`);
				return sendJson(res, 200, { ok: true });
			}
			if (url.pathname === "/api/jobs" && req.method === "GET") return sendJson(res, 200, { jobs: jobList() });
			// 取消后台派工（控制操作，和「中止本轮」同级）
			const jobCancel = url.pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
			if (jobCancel && req.method === "POST") {
				const body = await readJson(req);
				if (disposed) return sendJson(res, 409, { error: "对话已切换，未执行取消" });
				if (body.expectedSession !== undefined && body.expectedSession !== (options.session?.id ?? "default")) return sendJson(res, 409, { error: "对话已切换，未执行取消" });
				const id = decodeURIComponent(jobCancel[1]!);
				const r = await app.jobs.cancel(id, "user", context);
				if (r === "cancelled") options.notify?.(`后台网页：已取消后台派工 ${id}`);
				return sendJson(res, r === "not_found" ? 404 : 200, { ok: r === "cancelled", result: r });
			}
			const jobRespond = url.pathname.match(/^\/api\/jobs\/([^/]+)\/respond$/);
			if (jobRespond && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const id = decodeURIComponent(jobRespond[1]!);
				const action = String(body.action ?? "").trim();
				if (!["approve", "deny", "input", "cancel"].includes(action)) {
					throw new HttpError(400, "action 需要为 approve、deny、input 或 cancel");
				}
				if (action === "cancel") {
					const r = await app.jobs.cancel(id, "user", context);
					if (r === "not_found") throw new HttpError(404, `找不到后台派工 ${id}`);
					if (r === "cancelled") options.notify?.(`后台网页：已取消受阻派工 ${id}`);
					return sendJson(res, 200, { ok: r === "cancelled", action, result: r });
				}
				const payload = action === "approve" ? "y\n" : action === "deny" ? "n\n" : `${String(body.text ?? "").replace(/\r?\n/g, " ")}\n`;
				if (action === "input" && !payload.trim()) throw new HttpError(400, "action=input 需要提供 text");
				const sent = app.jobs.sendInput(id, payload);
				if (!sent) {
					throw new HttpError(409, "该成员当前为非交互模式（stdin 已关闭），无法直接写入确认；可点击中止后调整 permissionMode 重试。");
				}
				options.notify?.(`后台网页：已向后台派工 ${id} 发送交互响应（${action}）`);
				return sendJson(res, 200, { ok: true, action });
			}
			if (url.pathname === "/api/changes" && req.method === "GET") {
				const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
				return sendJson(res, 200, {
					changes: changes.list().map((ch) => ({ ...ch, quality: summarizeChangeQuality(ch, boardDoc) })),
				});
			}
			if (url.pathname === "/api/git/repos" && req.method === "GET") {
				const wb = await harness.snapshot(GitWorkbench, context);
				return sendJson(res, 200, {
					repos: await listManagedRepos(config, changes),
					workbench: {
						requireHumanPush: wb?.requireHumanPush ?? false,
						gates: Object.values(wb?.gates ?? {}).sort((a, b) => b.createdAt - a.createdAt),
					},
				});
			}
			if (url.pathname === "/api/git/graph" && req.method === "GET") {
				const repo = url.searchParams.get("repo") ?? undefined;
				const limitParam = Number(url.searchParams.get("limit") ?? 60);
				const data = await inspectRepoGraph(config, changes, repo, Number.isFinite(limitParam) ? limitParam : 60);
				const wb = await harness.snapshot(GitWorkbench, context);
				return sendJson(res, 200, {
					...data,
					workbench: {
						requireHumanPush: wb?.requireHumanPush ?? false,
						gates: Object.values(wb?.gates ?? {}).sort((a, b) => b.createdAt - a.createdAt),
					},
				});
			}
			if (url.pathname === "/api/git/commit" && req.method === "GET") {
				const repo = url.searchParams.get("repo") ?? undefined;
				const sha = url.searchParams.get("sha") ?? "";
				const file = url.searchParams.get("file") ?? undefined;
				if (!sha) return sendJson(res, 400, { error: "缺少 sha 参数" });
				return sendJson(res, 200, await inspectRepoCommit(config, changes, repo, sha, file));
			}
			if (url.pathname === "/api/git/fetch" && req.method === "POST") {
				const body = await readControlBody(req);
				const out = await fetchManagedRepo(config, changes, typeof body.repo === "string" ? body.repo : undefined, typeof body.remote === "string" ? body.remote : undefined);
				broadcast("changes", changes.list());
				options.notify?.(`后台网页：已刷新远端状态（${out.repo.name}）`);
				return sendJson(res, 200, { ok: true, ...out });
			}
			if (url.pathname === "/api/git/pull" && req.method === "POST") {
				const body = await readControlBody(req);
				const out = await pullManagedRepo({ config, changes, harness, context }, {
					repo: typeof body.repo === "string" ? body.repo : undefined,
					remote: typeof body.remote === "string" ? body.remote : undefined,
					branch: typeof body.branch === "string" ? body.branch : undefined,
					actor: "human",
				});
				broadcast("changes", changes.list());
				options.notify?.(`后台网页：已拉取更新（${out.repo.name}）`);
				return sendJson(res, 200, { ok: true, ...out });
			}
			if (url.pathname === "/api/git/commit" && req.method === "POST") {
				const body = await readControlBody(req, 65536);
				const files = Array.isArray(body.files) ? body.files.map(String) : undefined;
				const out = await commitManagedRepo({ config, changes, harness, context }, {
					repo: typeof body.repo === "string" ? body.repo : undefined,
					message: typeof body.message === "string" ? body.message : "",
					files,
					actor: "human",
				});
				broadcast("changes", changes.list());
				options.notify?.(`后台网页：已提交 ${out.repo.name}@${out.sha.slice(0, 7)}（${out.committedFiles} 个文件）`);
				return sendJson(res, 200, { ok: true, ...out });
			}
			if (url.pathname === "/api/git/push" && req.method === "POST") {
				const body = await readControlBody(req);
				const out = await pushManagedRepo({ config, changes, harness, context }, {
					repo: typeof body.repo === "string" ? body.repo : undefined,
					branch: typeof body.branch === "string" ? body.branch : undefined,
					remote: typeof body.remote === "string" ? body.remote : undefined,
					forceWithLease: body.forceWithLease === true,
					setUpstream: body.setUpstream === true,
					actor: "human",
				});
				broadcast("changes", changes.list());
				options.notify?.(`后台网页：已推送 ${out.repo.name} (${out.remote}/${out.branch})`);
				return sendJson(res, 200, { ok: true, ...out });
			}
			if (url.pathname === "/api/git/policy" && req.method === "POST") {
				const body = await readControlBody(req);
				if (typeof body.requireHumanPush !== "boolean") throw new HttpError(400, "requireHumanPush 需要为布尔值");
				const wb = await setGitPushPolicy(harness, context, body.requireHumanPush);
				broadcast("state", await state());
				options.notify?.(`后台网页：${wb.requireHumanPush ? "已切换为“推送前须人工确认”" : "已允许 Agent 执行无分叉快进推送"}`);
				return sendJson(res, 200, { ok: true, requireHumanPush: wb.requireHumanPush });
			}
			const gitGateMatch = url.pathname.match(/^\/api\/git\/gates\/([^/]+)\/resolve$/);
			if (gitGateMatch && req.method === "POST") {
				const body = await readControlBody(req);
				const id = decodeURIComponent(gitGateMatch[1]!);
				const action = body.action;
				if (action !== "approve" && action !== "reject") throw new HttpError(400, "action 需要为 approve 或 reject");
				const note = typeof body.note === "string" ? body.note : undefined;
				const out = await resolvePushGate({ config, changes, harness, context }, id, action, note);
				broadcast("changes", changes.list());
				broadcast("state", await state());
				options.notify?.(`后台网页：${action === "approve" ? "已批准并执行" : "已驳回"} Git 确认单 #${id}`);
				return sendJson(res, 200, { ok: true, ...out });
			}
			const changeDiff = url.pathname.match(/^\/api\/changes\/([^/]+)\/diff$/);
			if (changeDiff && req.method === "GET") {
				const ch = changes.get(decodeURIComponent(changeDiff[1]!));
				if (!ch) return sendJson(res, 404, { error: "没有这个改动" });
				// 已合并的看完整改动，其余看还没合并的部分
				const [from, to] = ch.status === "applied" ? [ch.base, ch.head] : changes.range(ch);
				if (from === to) return sendJson(res, 200, { text: "", truncated: false });
				try {
					return sendJson(res, 200, await diffText(ch.root, from, to));
				} catch (error) {
					return sendJson(res, 200, { text: "", truncated: false, error: error instanceof Error ? error.message : String(error) });
				}
			}
			if (url.pathname === "/api/model" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
				if (!modelId) throw new HttpError(400, "请提供要切换的模型 ID");
				const provider = orchestrator.ref.provider;
				try {
					await selectControllerModel(harness, root, orchestrator.models, provider, { provider, id: modelId }, context);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					throw new HttpError(/运行中/.test(message) ? 409 : /目录/.test(message) ? 404 : 400, message);
				}
				broadcast("state", await state());
				options.notify?.(`后台网页：已切换总控模型为 ${provider}/${modelId}（当前会话保存，历史与后台任务保留）`);
				return sendJson(res, 200, { ok: true, provider, modelId });
			}
			if (url.pathname === "/api/proxy/routes" && req.method === "POST") {
				const out = await mutateSettings(req, false, (body, draft, current) => {
					const action = body.action;
					if (action !== "set-strategy" && action !== "save-target" && action !== "remove-target") {
						throw new Error("action 需要为 set-strategy、save-target 或 remove-target。");
					}
					if (body.target !== undefined && (!body.target || typeof body.target !== "object" || Array.isArray(body.target))) {
						throw new Error("target 需要为对象。");
					}
					const patch: ProxyRoutesPatch = {
						action,
						protocol: body.protocol as ProxyRoutesPatch["protocol"],
						...(body.strategy !== undefined ? { strategy: body.strategy as ProxyRoutesPatch["strategy"] } : {}),
						...(body.index !== undefined ? { index: Number(body.index) } : {}),
						...(body.target !== undefined ? { target: body.target as ProxyRoutesPatch["target"] } : {}),
					};
					const { next, summary } = applyProxyRoutesDraft(draft, current, patch);
					return { next, notify: `后台网页：${summary}`, result: { summary } };
				});
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/proxy/probe" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const input: ProbeInput = {
					kind: typeof body.kind === "string" ? body.kind : undefined,
					protocol: typeof body.protocol === "string" ? body.protocol : undefined,
					index: body.index === undefined ? undefined : Number(body.index),
					member: typeof body.member === "string" ? body.member : undefined,
					baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
					type: typeof body.type === "string" ? body.type : undefined,
					secret: typeof body.secret === "string" ? body.secret : undefined,
					model: typeof body.model === "string" ? body.model : undefined,
				};
				const result = await probeConfiguredEndpoint(config, input);
				return sendJson(res, 200, result);
			}
			if (url.pathname === "/api/proxy" && req.method === "POST") {
				const out = await mutateSettings(req, false, (body, draft, current) => {
					const capture = body.captureCli;
					if (capture !== undefined && (!capture || typeof capture !== "object" || Array.isArray(capture))) throw new Error("captureCli 需要为对象");
					const capturePatch: Partial<Record<"claude" | "codex" | "gemini", boolean>> = {};
					if (capture && typeof capture === "object") {
						for (const key of ["claude", "codex", "gemini"] as const) {
							const value = (capture as Record<string, unknown>)[key];
							if (value !== undefined) {
								if (typeof value !== "boolean") throw new Error(`captureCli.${key} 需要为布尔值`);
								capturePatch[key] = value;
							}
						}
					}
					const patch: ProxySettingsPatch = {
						enabled: body.enabled === undefined ? undefined : (body.enabled as boolean),
						redactEnabled: body.redactEnabled === undefined ? undefined : (body.redactEnabled as boolean),
						redactAction: body.redactAction === undefined ? undefined : (body.redactAction as "mask" | "warn" | "block"),
						compactModel: body.compactModel === undefined ? undefined : body.compactModel === null ? null : String(body.compactModel),
						captureCli: capture === undefined ? undefined : capturePatch,
					};
					const { next } = applyProxySettingsDraft(draft, current, patch);
					const nextProxy = next.proxy!;
					const captured = Object.entries(nextProxy.captureCli).filter(([, enabled]) => enabled).map(([key]) => key).join(" / ") || "无";
					return {
						next,
						notify: `后台网页：本地网关已${nextProxy.enabled ? "启用" : "停用"}（CLI 接管：${captured}）`,
						result: { enabled: nextProxy.enabled, captureCli: nextProxy.captureCli, redactAction: nextProxy.redact.action },
					};
				});
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/agents" && req.method === "POST") {
				const out = await mutateSettings(req, false, (body, draft, current) => {
					const { id, member, next } = applyApiMemberDraft(draft, options.settings!.path, current, {
						mode: "add",
						id: String(body.id ?? ""),
						name: typeof body.name === "string" ? body.name : undefined,
						description: typeof body.description === "string" ? body.description : undefined,
						instructions: typeof body.instructions === "string" ? body.instructions : undefined,
						enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
						workspace: body.workspace === "none" || body.workspace === "code" ? body.workspace : undefined,
						type: typeof body.type === "string" ? body.type : undefined,
						baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
						defaultModel: typeof body.defaultModel === "string" ? body.defaultModel : undefined,
						tools: Array.isArray(body.tools) ? body.tools.map(String) : undefined,
						bashAllow: Array.isArray(body.bashAllow) ? body.bashAllow.map(String) : undefined,
						secret: typeof body.secret === "string" ? body.secret : undefined,
					});
					return { next, notify: `后台网页：已新增成员 ${member.name ?? id}（${id}）`, result: { id } };
				});
				return sendJson(res, 200, out);
			}
			const agentEdit = url.pathname.match(/^\/api\/agents\/([^/]+)$/);
			if (agentEdit && req.method === "POST") {
				const id = decodeURIComponent(agentEdit[1]!);
				const out = await mutateSettings(req, false, (body, draft, current) => {
					const existing = current.agents[id];
					if (!existing) throw new Error(`没有成员 ${id}`);
					const fullEdit = existing.api && body.quick !== true && ["name", "description", "instructions", "workspace", "type", "baseUrl", "tools", "bashAllow"].some((k) => body[k] !== undefined);
					const { next, member } = fullEdit
						? applyApiMemberDraft(draft, options.settings!.path, current, {
							mode: "edit",
							id,
							name: typeof body.name === "string" ? body.name : undefined,
							description: typeof body.description === "string" ? body.description : undefined,
							instructions: typeof body.instructions === "string" ? body.instructions : undefined,
							enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
							workspace: body.workspace === "none" || body.workspace === "code" ? body.workspace : undefined,
							type: typeof body.type === "string" ? body.type : undefined,
							baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
							defaultModel: typeof body.defaultModel === "string" ? body.defaultModel : undefined,
							tools: Array.isArray(body.tools) ? body.tools.map(String) : undefined,
							bashAllow: Array.isArray(body.bashAllow) ? body.bashAllow.map(String) : undefined,
							secret: typeof body.secret === "string" ? body.secret : undefined,
						})
						: applyQuickMemberDraft(draft, current, id, {
							enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
							defaultModel: typeof body.defaultModel === "string" ? body.defaultModel : undefined,
							secret: typeof body.secret === "string" ? body.secret : undefined,
						});
					return { next, notify: `后台网页：已更新成员 ${member.name ?? id}（${id}）`, result: { id } };
				});
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/limits" && req.method === "POST") {
				const out = await mutateSettings(req, false, (body, draft, current) => ({
					next: applyLimitsDraft(draft, current, {
						maxConcurrent: body.maxConcurrent === undefined ? undefined : Number(body.maxConcurrent),
						perMember: body.perMember === undefined ? undefined : Number(body.perMember),
						perService: body.perService === undefined ? undefined : Number(body.perService),
						perRunUsd: body.perRunUsd === null || body.perRunUsd === "" ? null : body.perRunUsd === undefined ? undefined : Number(body.perRunUsd),
						reservePerDispatchUsd: body.reservePerDispatchUsd === undefined ? undefined : Number(body.reservePerDispatchUsd),
					}),
					notify: "后台网页：已更新并发与预算配额",
				}));
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/orchestrator" && req.method === "POST") {
				const out = await mutateSettings(req, true, (body, draft, current) => ({
					next: applyOrchestratorDraft(draft, current, {
						type: typeof body.type === "string" ? body.type : "",
						baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : "",
						modelId: typeof body.modelId === "string" ? body.modelId : "",
						secret: typeof body.secret === "string" ? body.secret : undefined,
					}),
					notify: `后台网页：已更新总控模型为 ${String(body.modelId ?? "").trim()}`,
				}));
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/onboarding" && req.method === "POST") {
				const out = await mutateSettings(req, true, (body, draft, current) => {
					const mode = body.mode;
					if (mode !== "native" && mode !== "byok" && mode !== "relay") throw new Error("mode 需要为 native、byok 或 relay");
					const { next, summary } = applyOnboardingPlan(draft, current, {
						mode,
						preset: typeof body.preset === "string" ? body.preset : undefined,
						type: body.type === "anthropic-compatible" || body.type === "openai-compatible" ? body.type : undefined,
						baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
						modelId: typeof body.modelId === "string" ? body.modelId : undefined,
						secret: typeof body.secret === "string" ? body.secret : undefined,
						relayUrl: typeof body.relayUrl === "string" ? body.relayUrl : undefined,
						strategy: body.strategy === "order" || body.strategy === "rotate" ? body.strategy : undefined,
						enableBridge: typeof body.enableBridge === "boolean" ? body.enableBridge : undefined,
						enableProxy: typeof body.enableProxy === "boolean" ? body.enableProxy : undefined,
						redactAction: body.redactAction === "mask" || body.redactAction === "warn" || body.redactAction === "block" ? body.redactAction : undefined,
						compactModel: typeof body.compactModel === "string" ? body.compactModel : undefined,
						perRunUsd: body.perRunUsd === null || body.perRunUsd === "" ? null : body.perRunUsd === undefined ? undefined : Number(body.perRunUsd),
					});
					return { next, notify: `后台网页：${summary}`, result: { summary } };
				});
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/autonomy" && req.method === "POST") {
				const out = await mutateSettings(req, false, (body, draft, current) => {
					const checks = body.checks === undefined ? undefined : Array.isArray(body.checks) ? body.checks.map((item) => {
						if (!item || typeof item !== "object") return item;
						const row = item as Record<string, unknown>;
						return {
							name: row.name,
							command: row.command,
							args: row.args,
							...(row.timeoutSeconds === undefined || row.timeoutSeconds === null || row.timeoutSeconds === "" ? {} : { timeoutSeconds: Number(row.timeoutSeconds) }),
						};
					}) : body.checks;
					return {
						next: applyAutonomyDraft(draft, current, {
							enabled: body.enabled as boolean | undefined,
							maxRepairAttempts: body.maxRepairAttempts === undefined ? undefined : Number(body.maxRepairAttempts),
							resultMaxChars: body.resultMaxChars === undefined ? undefined : Number(body.resultMaxChars),
							checks: checks as AppConfig["autonomy"]["checks"] | undefined,
						}),
						notify: "后台网页：已更新自动验收设置",
					};
				});
				return sendJson(res, 200, out);
			}
			if (url.pathname === "/api/workflow" && req.method === "POST") {
				const body = await readControlBody(req);
				if (body.action !== "pause" && body.action !== "resume") throw new HttpError(400, "action 需要为 pause 或 resume");
				const wf = await app.workflow(body.action, context);
				broadcast("project", null);
				options.notify?.(`后台网页：${wf.paused ? "已暂停自动协作" : "已恢复自动协作"}`);
				return sendJson(res, 200, { ok: true, ...wf });
			}
			if (url.pathname === "/api/changes/clean" && req.method === "POST") {
				await readControlBody(req);
				const r = await cleanChanges(changes);
				options.notify?.(`后台网页：${r.message}`);
				return sendJson(res, r.ok ? 200 : 409, r);
			}
			const changeDraft = url.pathname.match(/^\/api\/changes\/([^/]+)\/draft$/);
			if (changeDraft && req.method === "GET") {
				const id = decodeURIComponent(changeDraft[1]!);
				const change = changes.get(id);
				if (!change) throw new HttpError(404, `找不到改动 ${id}`);
				return sendJson(res, 200, buildChangeDeliveryDraft(change));
			}
			const changeDraftPr = url.pathname.match(/^\/api\/changes\/([^/]+)\/draft-pr$/);
			if (changeDraftPr && req.method === "POST") {
				const body = await readControlBody(req, 8192);
				const id = decodeURIComponent(changeDraftPr[1]!);
				const change = changes.get(id);
				if (!change) throw new HttpError(404, `找不到改动 ${id}`);
				const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
				const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
				const issueNum = Number(body.issueNumber);
				const issue = Number.isFinite(issueNum) && issueNum > 0
					? {
							number: issueNum,
							title: typeof body.issueTitle === "string" && body.issueTitle.trim() ? body.issueTitle.trim() : `Issue #${issueNum}`,
							url: typeof body.issueUrl === "string" && body.issueUrl.trim() ? body.issueUrl.trim() : "",
						}
					: lastIngestedIssue;
				const prRes = createDraftPr({
					change,
					board: boardDoc,
					issue,
					costUsd: ledger?.totalUsd,
					remote: typeof body.remote === "string" ? body.remote.trim() : undefined,
					dryRun: body.dryRun === true,
				});
				if (prRes.ok && !prRes.dryRun) {
					await harness.commit(async (tx) => {
						const doc = await tx.doc(Board);
						appendBoardMessage(doc, {
							controllerId: String(root.id),
							from: "user",
							to: "all",
							kind: "handoff",
							text: `已为改动 #${change.id}（分支 ${change.branch}）创建 Draft PR：${prRes.prUrl ?? prRes.title}`,
							at: Date.now(),
						});
						doc.updatedAt = Date.now();
					}, context).catch(() => {});
					options.notify?.(`后台网页：${prRes.message}`);
				}
				return sendJson(res, prRes.ok ? 200 : 409, prRes);
			}
			if (url.pathname === "/api/pr/sync" && req.method === "POST") {
				const body = await readControlBody(req, 16384);
				const prRef = typeof body.pr === "string" || typeof body.pr === "number" ? String(body.pr).trim() : "";
				if (!prRef) throw new HttpError(400, "缺少 pr 参数（支持 PR 编号、#123、owner/repo#123 或 GitHub PR URL）");
				if (body.push === true) {
					const cid = typeof body.changeId === "string" ? body.changeId.trim() : "";
					if (!cid) throw new HttpError(400, "缺少 changeId 参数，无法执行 PR 分支同步推送");
					const change = changes.get(cid);
					if (!change) throw new HttpError(404, `找不到改动 ${cid}`);
					let headBranch = typeof body.headBranch === "string" ? body.headBranch.trim() : "";
					let prNumber = Number(prRef.replace(/^#/, ""));
					if (!headBranch || !Number.isFinite(prNumber) || prNumber <= 0) {
						try {
							const fb = await fetchPrFeedback(prRef, { cwd: config.workdir });
							headBranch = headBranch || fb.headRefName;
							prNumber = fb.number;
						} catch (err) {
							throw new HttpError(502, err instanceof Error ? err.message : String(err));
						}
					}
					const pushed = pushPrBranchFix({
						change,
						headBranch,
						prNumber,
						remote: typeof body.remote === "string" ? body.remote.trim() : undefined,
						dryRun: body.dryRun === true,
					});
					if (pushed.ok && !pushed.dryRun) {
						options.notify?.(`后台网页：${pushed.message}`);
					}
					return sendJson(res, pushed.ok ? 200 : 409, pushed);
				}
				let feedback;
				try {
					feedback = await fetchPrFeedback(prRef, { cwd: config.workdir });
				} catch (err) {
					throw new HttpError(502, err instanceof Error ? err.message : String(err));
				}
				const prompt = buildPrSyncPrompt(feedback);
				const submit = body.submit !== false;
				if (submit) {
					await root.submit({ type: "input", content: prompt, whenBusy: "followUp" }, context);
					await harness.commit(async (tx) => {
						const doc = await tx.doc(Board);
						appendBoardMessage(doc, {
							controllerId: String(root.id),
							from: "user",
							to: "all",
							kind: "handoff",
							text: `已导入 PR #${feedback.number}（${feedback.title}）的 ${feedback.reviews.length} 条 Review 意见与 ${feedback.failedChecks.length} 项失败 CI 日志，开始同步修复。`,
							at: Date.now(),
						});
						doc.updatedAt = Date.now();
					}, context).catch(() => {});
					options.notify?.(`后台网页：已导入 PR #${feedback.number} 反馈并下发同步修复`);
				}
				return sendJson(res, 200, { ok: true, submitted: submit, feedback, prompt });
			}
			const changeAction = url.pathname.match(/^\/api\/changes\/([^/]+)\/(apply|drop|revise)$/);
			if (changeAction && req.method === "POST") {
				const body = await readControlBody(req, 32768);
				const id = decodeURIComponent(changeAction[1]!);
				if (changeAction[2] === "revise") {
					const target = changes.get(id);
					if (!target) throw new HttpError(404, `找不到改动 ${id}`);
					if (target.status !== "pending" && target.status !== "conflict") {
						throw new HttpError(409, `改动 #${id} 当前状态为 ${target.status}，无法打回修改`);
					}
					const rawComments = Array.isArray(body.comments) ? body.comments.slice(0, 50) : [];
					const comments = rawComments
						.map((item) => {
							if (!item || typeof item !== "object") return undefined;
							const rec = item as Record<string, unknown>;
							const noteText = typeof rec.note === "string" ? rec.note.trim().slice(0, 1000) : "";
							if (!noteText) return undefined;
							const file = typeof rec.file === "string" ? rec.file.trim().slice(0, 300) || undefined : undefined;
							const line = typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0 ? Math.trunc(rec.line) : undefined;
							return { file, line, note: noteText };
						})
						.filter((x): x is NonNullable<typeof x> => Boolean(x));
					const overallNote = typeof body.note === "string" ? body.note.trim().slice(0, 2000) : "";
					if (!comments.length && !overallNote) {
						throw new HttpError(400, "请至少填写一条修改意见或行级批注");
					}
					const prompt = formatChangeRevisionPrompt(target, comments, overallNote);
					await root.submit({ type: "input", content: prompt, whenBusy: "followUp" }, context);
					options.notify?.(`后台网页：已将改动 #${id} 打回修改（${comments.length} 条批注）`);
					return sendJson(res, 200, { ok: true, changeId: id, commentCount: comments.length });
				}
				const r = changeAction[2] === "apply" ? await applyChange(changes, id) : await dropChange(changes, id);
				if (!r.ok) throw new HttpError(r.message.startsWith("找不到") ? 404 : 409, r.message);
				if (changeAction[2] === "apply") {
					const applied = changes.get(id);
					await harness.commit((tx) =>
						appendUxEvent(tx, {
							sessionId: String(root.id),
							eventType: "APPLIED",
							payload: { changeId: id, lines: (applied?.add ?? 0) + (applied?.del ?? 0), via: "web" },
							createdAt: Date.now(),
						}),
						context,
					);
				}
				options.notify?.(`后台网页：${r.message}`);
				return sendJson(res, 200, r);
			}
			if (url.pathname === "/api/integrations" && req.method === "POST") {
				const body = await readControlBody(req);
				const changeIds = Array.isArray(body.changeIds) ? body.changeIds.map((x) => String(x).trim()).filter(Boolean) : [];
				if (changeIds.length < 2) throw new HttpError(400, "联合集成至少需要选择 2 个改动 ID");
				const record = await app.integrate(root.id, changeIds, context);
				options.notify?.(`后台网页：已发起联合集成 #${record.id}（${changeIds.map((x) => `#${x}`).join(" + ")}）`);
				return sendJson(res, 200, { ok: true, integration: integrationSummary(record) });
			}
			const integrationAction = url.pathname.match(/^\/api\/integrations\/([^/]+)\/(rerun|repair|cancel)$/);
			if (integrationAction && req.method === "POST") {
				const body = await readControlBody(req);
				const id = decodeURIComponent(integrationAction[1]!);
				const act = integrationAction[2]!;
				if (act === "cancel") {
					await app.cancelIntegration(root.id, id, context);
					options.notify?.(`后台网页：已取消集成 #${id}`);
					return sendJson(res, 200, { ok: true });
				}
				if (act === "rerun") {
					const record = await app.rerunIntegration(root.id, id, context);
					options.notify?.(`后台网页：已重跑集成检查 #${record.id}`);
					return sendJson(res, 200, { ok: true, integration: integrationSummary(record) });
				}
				const member = typeof body.member === "string" ? body.member.trim() : "";
				if (!member) throw new HttpError(400, "需要指定修复成员 ID");
				const note = typeof body.note === "string" ? body.note.trim() || undefined : undefined;
				const record = await app.repairIntegration(root.id, id, member, note, context);
				options.notify?.(`后台网页：已派 ${member} 修复集成 #${record.id}`);
				return sendJson(res, 200, { ok: true, integration: integrationSummary(record) });
			}
			const taskRecover = url.pathname.match(/^\/api\/tasks\/([^/]+)\/recover$/);
			if (taskRecover && req.method === "POST") {
				const body = await readControlBody(req, 16384);
				const id = decodeURIComponent(taskRecover[1]!);
				const action = body.action;
				if (!["resume", "supply", "reassign", "cancel"].includes(String(action))) throw new HttpError(400, "action 需要为 resume、supply、reassign 或 cancel");
				const args: RecoveryRequest = {
					id,
					action: action as RecoveryRequest["action"],
					note: typeof body.note === "string" ? body.note : "",
					...(typeof body.member === "string" && body.member.trim() ? { member: body.member.trim() } : {}),
					...(typeof body.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
				};
				if (args.action === "cancel") {
					const board = await harness.commit(async (tx) => {
						await prepareRecovery(tx, root.id, config, changes, args, randomUUID(), Date.now());
						return JSON.parse(JSON.stringify(await tx.doc(Board))) as BoardState;
					}, context);
					try { app.project.writeAssign(board); } catch {}
					options.notify?.(`后台网页：已取消任务 ${id} 的恢复计划`);
					return sendJson(res, 200, { ok: true, cancelled: true });
				}
				const job = await app.recoverTask(root.id, args, randomUUID(), context);
				options.notify?.(`后台网页：恢复任务 ${id} 已交给 ${job.agent}（后台 ${job.id}）`);
				return sendJson(res, 200, { ok: true, jobId: job.id, agent: job.agent });
			}
			const opResolve = url.pathname.match(/^\/api\/operations\/([^/]+)\/resolve$/);
			if (opResolve && req.method === "POST") {
				const body = await readControlBody(req, 8192);
				const id = decodeURIComponent(opResolve[1]!);
				const outcome = body.outcome;
				if (outcome !== "succeeded" && outcome !== "not_applied") throw new HttpError(400, "outcome 需要为 succeeded 或 not_applied");
				const evidence = typeof body.evidence === "string" ? body.evidence : "";
				const message = await harness.commit((tx) => resolveOperation(tx, id, outcome, evidence, Date.now()), context);
				options.notify?.(`后台网页：已核对外部操作 ${id}（${outcome}）`);
				return sendJson(res, 200, { ok: true, message });
			}
			if (url.pathname === "/api/abort" && req.method === "POST") {
				await readControlBody(req);
				await root.abort(context);
				options.notify?.("后台网页：已中止本轮");
				return sendJson(res, 200, { ok: true });
			}
			if (url.pathname === "/api/reset" && req.method === "POST") {
				await readControlBody(req);
				await root.reset(undefined, context);
				options.notify?.("后台网页：已开始新的上下文");
				return sendJson(res, 200, { ok: true });
			}
			if (url.pathname === "/api/handoff" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const reason = typeof body.reason === "string" ? body.reason.trim() : undefined;
				const autoContinue = body.autoContinue === true;
				const out = await app.handoff(reason, { autoContinue }, context);
				options.notify?.(`后台网页：已执行里程碑阶段接力（${out.path}）`);
				return sendJson(res, 200, { ok: true, path: out.path, summary: out.summary });
			}
			if (url.pathname === "/api/issue/ingest" && req.method === "POST") {
				const body = await readControlBody(req, 8192);
				const ref = typeof body.ref === "string" ? body.ref.trim() : "";
				if (!ref) throw new HttpError(400, "请提供 GitHub Issue 链接或编号（如 #42 或完整 URL）");
				const strict = body.strict !== false;
				const start = body.start !== false;
				let issue: GithubIssue;
				try {
					issue = await fetchGithubIssue(ref, { cwd: config.workdir });
				} catch (err) {
					throw new HttpError(400, err instanceof Error ? err.message : String(err));
				}
				lastIngestedIssue = issue;
				project.writeGoal(formatIssueGoal(issue), true);
				await harness.commit(async (tx) => {
					const doc = await tx.doc(Board);
					appendBoardMessage(doc, {
						controllerId: String(root.id),
						from: "user",
						to: "all",
						kind: "contract",
						text: `已导入 GitHub Issue #${issue.number}：${issue.title}（${issue.url}）`,
						at: Date.now(),
					});
					doc.updatedAt = Date.now();
				}, context).catch(() => {});
				const prompt = buildIssueAutonomousPrompt(issue, { strict });
				if (start) {
					await root.submit({ type: "input", content: prompt, whenBusy: "followUp" }, context);
				}
				options.notify?.(`后台网页：已导入 GitHub Issue #${issue.number}${start ? " 并启动异步闭环" : ""}`);
				return sendJson(res, 200, { ok: true, issue, started: start, goalPath: project.goalPath });
			}
			if (url.pathname === "/api/morning-brief" && req.method === "POST") {
				await readControlBody(req, 4096);
				const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
				const jobsDoc = (await harness.snapshot(Jobs, context)) as JobsState | undefined;
				const ledger = (await harness.snapshot(CostLedger, context)) as { totalUsd?: number } | undefined;
				const stalls = boardDoc ? detectWorkflowStalls(boardDoc, jobsDoc, String(root.id), Date.now()) : [];
				const content = buildMorningBrief({
					goal: project.goal(),
					board: boardDoc,
					changes: changes.list(),
					stalls,
					costUsd: ledger?.totalUsd,
					issue: lastIngestedIssue,
				});
				const { path } = project.writeMorningBrief(content);
				options.notify?.(`后台网页：已生成晨间简报（${path}）`);
				return sendJson(res, 200, { ok: true, path, content });
			}
			if (url.pathname === "/api/learn/promote" && req.method === "POST") {
				const body = await readControlBody(req, 4096);
				const learning = await harness.snapshot(Learning, context);
				const boardDoc = (await harness.snapshot(Board, context)) as BoardState | undefined;
				const candidates = distillReviewLessons({ lessons: learning?.lessons, board: boardDoc });
				const promoted = promoteLessonsToRules(config.workdir, candidates);
				const synced = body.sync === true && promoted.added.length ? syncRules(config.workdir) : undefined;
				if (promoted.added.length) {
					options.notify?.(`后台网页：${promoted.message}`);
				}
				return sendJson(res, 200, { ...promoted, totalCandidates: candidates.length, ...(synced ? { synced } : {}) });
			}
			if (url.pathname === "/api/board/message" && req.method === "POST") {
				const body = await readControlBody(req, 8192);
				const kindRaw = typeof body.kind === "string" ? body.kind.trim() : "contract";
				if (!["contract", "handoff", "review", "blocker"].includes(kindRaw)) throw new HttpError(400, "kind 需要为 contract、handoff、review 或 blocker");
				const text = typeof body.text === "string" ? body.text.trim() : "";
				if (!text) throw new HttpError(400, "公告内容不能为空");
				const to = typeof body.to === "string" && body.to.trim() ? body.to.trim() : "all";
				const taskId = typeof body.taskId === "string" && body.taskId.trim() ? body.taskId.trim() : undefined;
				const { msg, board } = await harness.commit(async (tx) => {
					const doc = await tx.doc(Board);
					const created = appendBoardMessage(doc, {
						controllerId: String(root.id),
						...(taskId ? { taskId } : {}),
						from: "user",
						to,
						kind: kindRaw as BoardMessageKind,
						text,
						at: Date.now(),
					});
					doc.updatedAt = Date.now();
					return { msg: created, board: JSON.parse(JSON.stringify(doc)) as BoardState };
				}, context);
				try { app.project.writeAssign(board); } catch {}
				options.notify?.(`后台网页：已发布团队公告（${msg.kind} → ${msg.to ?? "all"}）`);
				return sendJson(res, 200, { ok: true, message: msg });
			}
			const taskUnlock = url.pathname.match(/^\/api\/tasks\/([^/]+)\/unlock$/);
			if (taskUnlock && req.method === "POST") {
				await readControlBody(req, 4096);
				const id = decodeURIComponent(taskUnlock[1]!);
				const { board } = await harness.commit(async (tx) => {
					const doc = await tx.doc(Board);
					const jobsDoc = await tx.doc(Jobs);
					const task = doc.tasks[id];
					if (!task) throw new HttpError(404, `找不到任务 ${id}`);
					const execJobId = task.workflowJobs?.findLast((j) => j.kind === "execute")?.jobId;
					const runningJob = execJobId ? jobsDoc.jobs[execJobId] : undefined;
					if (runningJob?.status === "running") throw new HttpError(409, `任务 ${id} 的后台作业 ${runningJob.id} 仍在运行，请先取消作业再解锁。`);
					delete task.activeDispatch;
					if (task.challenge?.status === "running") task.challenge.status = "failed";
					if (task.status === "doing") task.status = "blocked";
					const note = `人工解锁：已释放任务 ${id} 的过时占用锁，可继续恢复或重派。`;
					task.notes.push(note);
					task.updatedAt = Date.now();
					appendBoardMessage(doc, { controllerId: String(root.id), taskId: id, from: "user", to: id, kind: "blocker", text: note, at: Date.now() });
					doc.updatedAt = Date.now();
					return { board: JSON.parse(JSON.stringify(doc)) as BoardState };
				}, context);
				try { app.project.writeAssign(board); } catch {}
				options.notify?.(`后台网页：已解锁任务 ${id}`);
				return sendJson(res, 200, { ok: true });
			}
			if (url.pathname.startsWith("/api/")) return sendJson(res, 404, { error: "unknown api" });
			if (req.method === "GET") return serveStatic(req, url.pathname, res);
			sendJson(res, 405, { error: "method not allowed" });
		} catch (error) {
			if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
			const ge = error as GitActionError;
			if (ge && typeof ge.statusCode === "number") {
				return sendJson(res, ge.statusCode, {
					error: ge.message,
					...(ge.code ? { code: ge.code } : {}),
					...(ge.ahead !== undefined ? { ahead: ge.ahead } : {}),
					...(ge.behind !== undefined ? { behind: ge.behind } : {}),
					...(ge.gate ? { gate: ge.gate } : {}),
				});
			}
			const message = error instanceof Error ? error.message : String(error);
			const status = /找不到|没有这个/.test(message) ? 404 : /仍在运行|已有恢复计划|已暂停|busy|冲突/i.test(message) ? 409 : /需要|无效|不能|不可用|不能为空/.test(message) ? 400 : 500;
			sendJson(res, status, { error: message });
		}
	};
	return { handle, dispose };
	} catch (error) {
		await dispose();
		throw error;
	}
}
