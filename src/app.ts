// 打开 Pi Durable Harness：SQLite 持久化 + 本机 agent 工具 + 总调度模型。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, type Conversation, type Extension, type HarnessSettings } from "@earendil-works/pi-durable";
import { restoreControllerModel } from "./model-selection.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { registerApiMembers } from "./api-member.ts";
import { appendBoardMessage, Board, buildMilestoneHandoff, ProjectFiles, type BoardState } from "./board.ts";
import { ChangeStore } from "./changes.ts";
import { RunBudget } from "./dispatch.ts";
import { JobHub } from "./jobs.ts";
import { writeLine } from "./printer.ts";
import { LocalProxy } from "./proxy.ts";
import { CostLedger } from "./resources.ts";
import type { AppConfig } from "./config.ts";
import { createLocalAgentsExtension, type AgentAvailability, type ConfirmApplyFn } from "./tools.ts";
import { Workflow } from "./task-workflow.ts";
import { Integrations } from "./integrations.ts";
import { extractVerbatimTail } from "./view.ts";
import { buildHandoffExtra } from "./workbench-cards.ts";
import { inspectConversationContext, resolveForkEntryId, type ContextLensSnapshot } from "./context-lens.ts";

export interface ForkConversationResult {
	conversation: Conversation;
	fromId: string;
	toId: string;
	entryId: number;
	preview: string;
	pendingChanges: Array<{ id: string; agent: string; branch: string; status: string; add: number; del: number }>;
}

export interface App {
	integrate: ReturnType<typeof createLocalAgentsExtension>["integrations"]["start"];
	rerunIntegration: ReturnType<typeof createLocalAgentsExtension>["integrations"]["startRerun"];
	repairIntegration: ReturnType<typeof createLocalAgentsExtension>["integrations"]["startRepair"];
	cancelIntegration: ReturnType<typeof createLocalAgentsExtension>["integrations"]["cancel"];
	workflow(action: "status" | "pause" | "resume", context: Context): Promise<{ paused: boolean }>;
	handoff(reason?: string, opts?: { autoContinue?: boolean }, context?: Context): Promise<{ path: string; summary: string }>;
	checkAutoHandoff(turns: number, opts?: { autoContinue?: boolean; minIntervalMs?: number }, context?: Context): Promise<{ triggered: boolean; path?: string; threshold: number }>;
	inspectContext(context?: Context): Promise<ContextLensSnapshot>;
	forkConversation(opts?: { rewindTurns?: number; atEntryId?: number; switchToFork?: boolean }, context?: Context): Promise<ForkConversationResult>;
	recoverTask: ReturnType<typeof createLocalAgentsExtension>["recover"];
	fastDispatch: ReturnType<typeof createLocalAgentsExtension>["fastDispatch"];
	raceDispatch: ReturnType<typeof createLocalAgentsExtension>["raceDispatch"];
	/** 可选交互终端确认回调：供 request_apply 弹出同意合并确认 */
	confirmApply?: ConfirmApplyFn;
	/** Stage an idle-host update; applying retains the same Harness and conversation IDs. */
	prepareMembers(config: AppConfig): () => void;
	harness: Harness;
	root: Conversation;
	agents: AgentAvailability[];
	/** 隔离派工的改动记录（worktree、分支、是否已合并） */
	changes: ChangeStore;
	/** 项目目标（GOAL.md）和分工表文件（ASSIGN.md） */
	project: ProjectFiles;
	/** 后台派工的运行时状态：取消、实时输出 */
	jobs: JobHub;
	/** 本地统一代理网关 */
	proxy: LocalProxy;
}

/**
 * Pi Durable 要求一个存储同一时间只有一个进程写入（没有跨进程锁）。
 * 同一个存储只能开一个终端进程，这里用 pid 锁文件防止两边同时打开。
 */
function acquireLock(storagePath: string): () => void {
	const lock = `${storagePath}.lock`;
	if (existsSync(lock)) {
		const pid = Number(readFileSync(lock, "utf8"));
		let alive = false;
		if (pid > 0 && pid !== process.pid) {
			try {
				process.kill(pid, 0);
				alive = true;
			} catch (error) {
				alive = (error as NodeJS.ErrnoException).code === "EPERM";
			}
		}
		if (alive) {
			throw new Error(`会话存储 ${storagePath} 正被进程 ${pid} 使用（同一个存储只能开一个 Lemma 终端）。`);
		}
	}
	writeFileSync(lock, String(process.pid));
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		try {
			if (readFileSync(lock, "utf8") === String(process.pid)) rmSync(lock);
		} catch {
			/* 已删除 */
		}
	};
	process.once("exit", release);
	return release;
}

export async function openApp(
	config: AppConfig,
	orchestrator: { models: MutableModels; ref: { provider: string; modelId: string } },
	context: Context,
	options: { memory?: boolean; readOnly?: boolean; extensions?: Extension[]; settings?: Pick<HarnessSettings, "retry" | "stream" | "compaction" | "afterFailedRun"> } = {},
): Promise<App> {
	if (!options.memory) mkdirSync(dirname(config.storage), { recursive: true });
	const changes = new ChangeStore(`${config.storage}.changes.json`);
	const project = new ProjectFiles(config.workdir, config.projectStateDir);
	const jobs = new JobHub();
	let harnessRef: Harness | undefined;
	const proxy = new LocalProxy({
		getConfig: () => config,
		affinityFile: options.memory || options.readOnly ? undefined : `${config.storage}.affinity.json`,
		async checkBudget() {
			const perRunUsd = config.budget.perRunUsd;
			if (perRunUsd === null || !harnessRef) return { allowed: true };
			const doc = await harnessRef.snapshot(RunBudget, context).catch(() => undefined);
			const spent = doc?.spent ?? 0;
			if (spent >= perRunUsd) {
				return { allowed: false, message: `本轮已花费 $${spent.toFixed(4)}，达到预算上限 $${perRunUsd.toFixed(2)}，本地代理已熔断。` };
			}
			return { allowed: true };
		},
		async onUsage(event) {
			if (!harnessRef || options.readOnly || !event.costUsd || event.costUsd <= 0) return;
			await harnessRef.commit(async (tx) => {
				(await tx.doc(RunBudget)).spent += event.costUsd!;
				const entryId = `proxy:${event.callId ?? randomUUID()}`;
				const ledger = await tx.doc(CostLedger);
				const prev = ledger.entries[entryId];
				ledger.entries[entryId] = {
					member: event.agent,
					category: event.taskId?.includes(":repair:") ? "repair" : "member",
					costUsd: (prev?.costUsd ?? 0) + event.costUsd!,
					at: Date.now(),
				};
			}, BACKGROUND_CONTEXT).catch(() => {});
		},
	});
	let confirmApply: ConfirmApplyFn | undefined;
	const getConfirmApply = () => confirmApply;
	let { extension, agents, memberExtensions, recover, fastDispatch, raceDispatch, ensureWorkflow, integrations } = createLocalAgentsExtension(config, changes, project, jobs, getConfirmApply, proxy);
	const registry = createRegistry();
	registry.install(extension);
	for (const extra of options.extensions ?? []) registry.install(extra);
	for (const ext of memberExtensions) registry.install(ext);
	// API 成员（如 DeepSeek）的模型和总调度放在同一个模型目录里
	registerApiMembers(orchestrator.models, config, proxy);

	const releaseLock = options.memory || options.readOnly ? () => {} : acquireLock(config.storage);
	const storage = options.memory ? new MemoryStorage() : await openNodeSqliteStorage(config.storage);

	const harness = await Harness.open(
		storage,
		{
			models: orchestrator.models,
			registry,
			// API 成员的读写工具通过执行环境访问文件和命令（工作目录 = 子对话的 cwd，即它的 worktree）
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.workdir }),
			readOnly: options.readOnly,
			identity: { attribution: null },
			settings: {
				toolExecution: "parallel", // 同一轮里派给多个 agent 的任务并行执行
				// 默认只选派工扩展：API 成员的读写工具不给总调度（它只派活，不自己改代码）
				extensions: [extension],
				retry: { maxRetries: 4, baseDelayMs: 3000, maxAgentDelayMs: 30_000 },
				afterFailedRun: "continue",
				...options.settings,
			},
			onReport: (report) => {
				const message = report.error instanceof Error ? report.error.message : String(report.error ?? "");
				writeLine(`\n[pi-durable] ${report.kind}${message ? `: ${message}` : ""}`);
			},
		},
		context,
	);
	harnessRef = harness;
	const unsubscribeProxy = proxy.subscribeUrl(() => registerApiMembers(orchestrator.models, config, proxy, true));
	void harness.closed.then(
		() => { unsubscribeProxy(); releaseLock(); },
		() => { unsubscribeProxy(); releaseLock(); },
	);

	let activeRoot = await harness.root(context, {
		agent: { model: orchestrator.ref, maxTurns: config.orchestrator.maxTurns ?? 40, cwd: config.workdir },
	});
	if (!options.readOnly) {
		// 配置文件改了模型时，让已存在的会话跟着更新
		await restoreControllerModel(harness, activeRoot, orchestrator.models, orchestrator.ref, context);
		await activeRoot.configure({ maxTurns: config.orchestrator.maxTurns ?? 40, cwd: config.workdir }, context);
		const board = await harness.snapshot(Board, context);
		if (board) try { project.writeAssign(board); } catch { writeLine("分工数据已恢复，ASSIGN.md 暂时无法导出。"); }
	}
	jobs.harness = harness;
	if (!options.readOnly) for (const record of Object.values((await harness.snapshot(Integrations, context))?.records ?? {})) {
		if (!["applied", "dropped"].includes(changes.get(record.id)?.status ?? "")) try { changes.upsert(record); } catch { writeLine("集成状态已保存，改动索引暂时无法导出。"); }
	}
	if (!options.readOnly) await harness.commit((tx) => ensureWorkflow(tx, activeRoot.id), context);
	let lastAutoHandoffAt = 0;
	const doHandoff = async (reason?: string, opts?: { autoContinue?: boolean }, ctx = BACKGROUND_CONTEXT) => {
		const boardBefore = (await harness.snapshot(Board, ctx)) as BoardState | undefined;
		const entriesPage = await activeRoot.entries({}, 60, undefined, ctx).catch(() => ({ items: [] }));
		const extra = buildHandoffExtra({
			changes: changes.list(),
			cards: jobs.recentCards(),
			verbatimTail: extractVerbatimTail(entriesPage.items),
		});
		const md = buildMilestoneHandoff(project.goal(), boardBefore, String(activeRoot.id), reason, extra);
		const { path } = project.writeHandoff(md);
		await harness.commit(async (tx) => {
			const doc = await tx.doc(Board);
			appendBoardMessage(doc, {
				controllerId: String(activeRoot.id),
				from: "sentinel",
				to: "all",
				kind: "handoff",
				text: reason?.trim() || "Sentinel 阶段接力：已保留分工与成果并重置总控上下文。",
				at: Date.now(),
			});
			doc.updatedAt = Date.now();
		}, ctx);
		const boardAfter = (await harness.snapshot(Board, ctx)) as BoardState | undefined;
		if (boardAfter) try { project.writeAssign(boardAfter); } catch {}
		await activeRoot.reset(undefined, ctx);
		if (opts?.autoContinue) {
			await activeRoot.submit(
				{ type: "input", content: `【里程碑阶段接力】旧上下文已重置，以下是最新的固化简报，请接续推进：\n\n${md}` },
				ctx,
			);
		}
		return { path, summary: md };
	};
	const inspectContext = (ctx = BACKGROUND_CONTEXT) =>
		inspectConversationContext({ conversation: activeRoot, harness, project, changes, config, context: ctx });
	const forkConversation = async (
		opts?: { rewindTurns?: number; atEntryId?: number; switchToFork?: boolean },
		ctx = BACKGROUND_CONTEXT,
	): Promise<ForkConversationResult> => {
		const ctxView = await activeRoot.context(ctx);
		const entries = ctxView.entries.length
			? ctxView.entries
			: (await activeRoot.entries({}, 200, undefined, ctx)).items;
		const target = resolveForkEntryId(entries, { rewindTurns: opts?.rewindTurns, atEntryId: opts?.atEntryId });
		if (!target) {
			if (opts?.rewindTurns) {
				throw new Error(`当前活跃历史不足以回退 ${opts.rewindTurns} 轮；若要清空全部上下文请使用 /new。`);
			}
			if (opts?.atEntryId !== undefined) {
				throw new Error(`找不到条目 #${opts.atEntryId}，无法从该节点分叉。`);
			}
			throw new Error("当前会话还没有可分叉的对话记录。");
		}
		const prevId = String(activeRoot.id);
		const forked = await activeRoot.fork(target.entryId, { ownership: { kind: "ownerless" } }, ctx);
		if (opts?.switchToFork !== false) {
			activeRoot = forked;
			if (!options.readOnly) {
				await harness.commit((tx) => ensureWorkflow(tx, forked.id), ctx);
			}
		}
		const pendingChanges = changes
			.list()
			.filter((ch) => ch.status === "pending" || ch.status === "conflict")
			.slice(0, 8)
			.map((ch) => ({ id: ch.id, agent: ch.agent, branch: ch.branch, status: ch.status, add: ch.add, del: ch.del }));
		return {
			conversation: forked,
			fromId: prevId,
			toId: String(forked.id),
			entryId: target.entryNum,
			preview: target.preview,
			pendingChanges,
		};
	};
	return { harness,
		get root() { return activeRoot; },
		agents, changes, project, jobs, proxy,
		get confirmApply() { return confirmApply; },
		set confirmApply(fn) { confirmApply = fn; },
		integrate: (...args) => integrations.start(...args), rerunIntegration: (...args) => integrations.startRerun(...args), repairIntegration: (...args) => integrations.startRepair(...args), cancelIntegration: (...args) => integrations.cancel(...args), recoverTask: (...args) => recover(...args), fastDispatch: (...args) => fastDispatch(...args), raceDispatch: (...args) => raceDispatch(...args), async workflow(action, context) {
		if (action === "status") return { paused: (await harness.snapshot(Workflow, context))?.controllers[String(activeRoot.id)]?.paused ?? false };
		await harness.commit(async (tx) => {
			const state = await tx.doc(Workflow); state.controllers[String(activeRoot.id)] ??= {}; state.controllers[String(activeRoot.id)]!.paused = action === "pause";
			if (action === "resume") await ensureWorkflow(tx, activeRoot.id);
		}, context);
		harness.resume(); return { paused: action === "pause" };
	}, handoff: doHandoff, inspectContext, forkConversation, async checkAutoHandoff(turns, opts, ctx = BACKGROUND_CONTEXT) {
		const maxTurns = config.orchestrator.maxTurns ?? 40;
		const threshold = Math.max(8, Math.floor(maxTurns * 0.75));
		const now = Date.now();
		const minInterval = opts?.minIntervalMs ?? 5 * 60_000;
		if (turns < threshold || (lastAutoHandoffAt > 0 && now - lastAutoHandoffAt < minInterval)) {
			return { triggered: false, threshold };
		}
		const board = (await harness.snapshot(Board, ctx)) as BoardState | undefined;
		const hasPending = Object.values(board?.tasks ?? {}).some((t) => (!t.controllerId || t.controllerId === String(activeRoot.id)) && ["todo", "doing", "review", "blocked"].includes(t.status));
		if (!hasPending) return { triggered: false, threshold };
		lastAutoHandoffAt = now;
		const out = await doHandoff(`轮次达到 ${turns}/${maxTurns}（自动阶段接力）`, { autoContinue: opts?.autoContinue !== false }, ctx);
		return { triggered: true, path: out.path, threshold };
	}, prepareMembers(next) {
		const prepared = createLocalAgentsExtension(next, changes, project, jobs, getConfirmApply, proxy);
		return () => {
			for (const old of memberExtensions) registry.uninstall(old);
			for (const [id, member] of Object.entries(config.agents)) if (member.api) orchestrator.models.deleteProvider(`member-${id}`);
			registerApiMembers(orchestrator.models, next, proxy);
			registry.install(prepared.extension);
			for (const member of prepared.memberExtensions) registry.install(member);
			extension = prepared.extension; memberExtensions = prepared.memberExtensions;
			recover = prepared.recover;
			fastDispatch = prepared.fastDispatch;
			raceDispatch = prepared.raceDispatch;
			ensureWorkflow = prepared.ensureWorkflow;
			integrations = prepared.integrations;
			agents.splice(0, agents.length, ...prepared.agents);
			Object.assign(config, next);
		};
	} };
}
