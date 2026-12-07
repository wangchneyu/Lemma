// 把本机 CLI 包装成 Pi Durable 工具：ask_claude / ask_codex / ask_gemini。
// 每次派工可以：由总调度选模型；在独立的 git worktree 里干活（改动等用户在终端确认后才合并）；
// 受单次运行的花费上限约束；同步等结果，或者放到后台（background: true）由 wait_jobs 收结果。
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTask, defineTool, hook, ToolTask, section, type Extension, type JsonObject, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { agentAdapter } from "./agents.ts";
import { createMemberTools, memberAvailability, pathRefusal } from "./api-member.ts";
import { createCodeReadTools } from "./code-tools.ts";
import { appendBoardMessage, Board, boardMessagesForTask, boardSummary, buildMilestoneHandoff, readProjectReviewRules, STATUS_LABEL, type BoardMessageKind, type BoardState, type BoardTask, type IntegrityMode, type ProjectFiles, type TaskStatus } from "./board.ts";
import type { ChangeStore } from "./changes.ts";
import { resolveCommand, autonomyChecksForRoot, type AgentKind, type AppConfig } from "./config.ts";
import { applyChange, dropChange } from "./change-ops.ts";
import type { ApplyPromptDecision, ApplyPromptItem, ApplyPromptRequest } from "./terminal.ts";
import {
	checkBudget,
	commitBoard,
	defined,
	finishChange,
	runDispatch,
	validateDispatch,
	type DispatchArgs,
	type DispatchDeps,
	type DispatchIO,
	type DispatchResult,
} from "./dispatch.ts";
import { clip, JOB_REPORT_ENTRY, JOB_REQUEST_PREFIX, JobDone, jobReport, Jobs, type JobHub, type JobRecord, type JobsState } from "./jobs.ts";
import { managedDispatch } from "./repair.ts";
import { createLeadTool, LEAD_TOOL } from "./lead.ts";
import { conversationIdentity, CONVERSATION_POLICY } from "./conversation.ts";
import { createReadResultTool, Results } from "./results.ts";
import { completionRefusal, manualTransitionRefusal, recordReview } from "./task-lifecycle.ts";
import { validateAcceptanceChecks, type AcceptanceCheck } from "./acceptance.ts";
import type { LocalProxy } from "./proxy.ts";
import { validateTaskScope, type TaskScope } from "./scope.ts";
import { createTaskReviewTool } from "./task-review.ts";
import { admit, releaseClaim } from "./resources.ts";
import { RunBudget } from "./dispatch.ts";
import { createTaskRecoveryTool, pendingRecovery, prepareRecovery, type RecoveryRequest } from "./task-recovery.ts";
import { createRepoGitTool } from "./git-workbench.ts";
import { readyTasks } from "./task-readiness.ts";
import { adversarialProbePromptNote, checkerVerdict, collectReadOnlyTestSnapshot, createTaskWorkflow, detectWorkflowStalls, inlineDiffForReview, isSameModelFamily, verifyCheckerVerdictWithProbe } from "./task-workflow.ts";
import { createIntegrations, type IntegrationHooks } from "./integrations.ts";
import { getWorkflowGuide, WORKFLOW_GUIDE_CATALOG } from "./workflow-guides.ts";
import { profilePromptLine } from "./profiles.ts";
import { appendUxEvent } from "./ux-telemetry.ts";
import { recommendCodingRoute, type CodingRouteBudgetMode, type CodingRouteRecommendation } from "./lagrangian-router.ts";
import { extractVerbatimTail } from "./view.ts";
import { buildHandoffExtra } from "./workbench-cards.ts";

export { AgentSessions, estimateCost, RunBudget } from "./dispatch.ts";

export interface AgentAvailability {
	kind: AgentKind;
	label?: string;
	transport?: "api" | "cli";
	command?: string[];
	available: boolean;
	reason?: string;
}

export function detectAgents(config: AppConfig): AgentAvailability[] {
	return Object.keys(config.agents).map((kind): AgentAvailability => {
		const agent = config.agents[kind];
		const identity = { kind, label: agentAdapter(kind, agent).label, transport: agent.api ? "api" as const : "cli" as const };
		if (!agent.enabled) return { ...identity, available: false, reason: "配置中已禁用" };
		// API 成员：不需要 CLI，看模型和密钥
		if (agent.api) {
			const a = memberAvailability(agent);
			return { ...identity, command: [], available: a.available, reason: a.reason };
		}
		const command = resolveCommand(kind, agent);
		if (!command) return { ...identity, available: false, reason: "本机未安装（未找到 CLI）" };
		return { ...identity, command, available: true };
	});
}

const TIER_LABEL = { economy: "经济", standard: "标准", premium: "强力" } as const;

function text(message: string) {
	return { output: [{ type: "text" as const, text: message }], isError: true };
}

/** 工具调用提供的持久化能力 */
function toolIO(api: any, context: any): DispatchIO {
	return {
		callId: api.callId,
		taskId: String(api.taskId),
		conversationId: api.conversationId,
		signal: context.abortSignal,
		now: () => api.now(),
		commit: (change) => api.commit(change, BACKGROUND_CONTEXT),
		memo: (name, candidate) => (candidate === undefined ? api.memo(name, context) : api.memo(name, candidate, context)),
		output: (chunk) => api.output(chunk),
		details: (value) => api.details(value, context),
	};
}

type JobInput = { job: string; kind: AgentKind; callId: string; args: DispatchArgs };

/** 后台派工任务：在 Pi Durable 里作为后台任务运行，做完后把结果交给总调度 */
function createJobTask(deps: DispatchDeps, commands: Map<AgentKind, string[]>, onSettled?: (controller: ConversationId) => Promise<void>) {
	const { hub, changes } = deps;
	/** 后台任务提供的持久化能力 */
	const jobIO = (runtime: any, context: Context, input: JobInput, signal: AbortSignal): DispatchIO => ({
		callId: input.callId,
		taskId: String(runtime.taskId),
		conversationId: runtime.conversationId,
		signal,
		now: () => runtime.now(),
		commit: async (change) => {
			let out: any;
			await runtime.commit(async (tx: any) => {
				out = await change(tx);
				return undefined;
			}, context);
			return out;
		},
		memo: (name, candidate) => (candidate === undefined ? runtime.memo(name, context) : runtime.memo(name, candidate, context)),
		output: (chunk) => hub.output(input.job, chunk),
		onRuntimeState: (state, detail) => hub.setRuntimeState(input.job, state, detail),
		onStdinReady: (writer) => hub.attachStdin(input.job, writer),
		details: async (value) => {
			await runtime.commit(async (tx: any) => {
				const job = ((await tx.doc(Jobs)) as JobsState).jobs[input.job];
				if (!job) return undefined;
				if (typeof value.changeId === "string") job.changeId = value.changeId;
				if (typeof value.model === "string") job.model = value.model;
				if (typeof value.sessionId === "string") job.sessionId = value.sessionId;
				return undefined;
			}, context);
			hub.changed();
		},
	});

	return defineTask<JobInput, { phase: "run" }, { job: string; status: string }>({
		name: "pi-agent.job",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, context) => {
				const input = task.input;
				const command = commands.get(input.kind);
				const cancel = hub.register(input.job);
				const signal = AbortSignal.any([runtime.signal, cancel]);
				const io = jobIO(runtime, context, input, signal);
				const stored = await runtime.snapshot(Results, runtime.conversationId, `dispatch:${runtime.taskId}`, context);
				const receipt = stored?.result?.dispatch;
				const admission = receipt ? { state: "ready" as const } : await io.commit(async (tx) => { const budget = await tx.doc(RunBudget); return admit(tx, deps.config, { id: String(runtime.taskId), member: input.kind, runKey: budget.runKey, spent: budget.spent, at: runtime.now() }); });
				if (admission.state === "queued" && !signal.aborted) { hub.output(input.job, admission.reason + "\n"); await runtime.sleepUntil(runtime.now() + 250, { phase: "run" }, context); hub.release(input.job); return; }
				let result: Awaited<ReturnType<typeof runDispatch>>;
				let cancelledBy: "user" | "orchestrator" | undefined;
				try {
					result = signal.aborted ? { text: "后台派工在执行前已取消，未启动成员。", isError: true, aborted: true } : admission.state === "budget" ? { text: admission.reason!, isError: true } : command
						? await managedDispatch(input.kind, command, deps, input.args, io, `后台派工 ${input.job}`)
						: { text: `${input.kind} 现在不可用（没有找到 CLI 或已禁用）。`, isError: true };
				} catch (error) {
					// 进程关闭或被 Pi Durable 中止：交给重启后的续接 / abort 收尾
					if (runtime.signal.aborted) return;
					result = { text: `后台派工出错：${error instanceof Error ? error.message : String(error)}`, isError: true };
				} finally {
					cancelledBy = hub.release(input.job);
				}
				if (runtime.signal.aborted) return;

				const status: JobRecord["status"] = result.aborted ? "cancelled" : result.isError ? "failed" : "done";
				const conversation = await runtime.conversation(runtime.conversationId, context);
				await runtime.commit(async (tx) => {
					const doc = (await tx.doc(Jobs)) as JobsState;
					await releaseClaim(tx, String(runtime.taskId));
					const boardTask = input.args.task_id ? (await tx.doc(Board)).tasks[input.args.task_id] : undefined;
					if (boardTask?.activeDispatch === input.callId) {
						boardTask.status = result.aborted ? "todo" : "blocked"; delete boardTask.activeDispatch;
						boardTask.notes.push(`派工未产生成功回执：${result.text.slice(0, 1500)}`); boardTask.updatedAt = runtime.now();
					}
					const recovery = boardTask ? pendingRecovery(boardTask) : undefined;
					if (recovery?.callId === input.callId) { recovery.status = "finished"; if (boardTask && !recovery.resultId) { boardTask.status = result.aborted ? "todo" : "blocked"; boardTask.notes.push(result.text.slice(0, 1500)); } }
					const current = doc.jobs[input.job];
					if (!current) return { status: "terminal", outcome: { status: "completed", result: { job: input.job, status } } };
					const s = result.summary;
					const next: JobRecord = defined({
						...current,
						status,
						endedAt: runtime.now(),
						durationMs: s?.durationMs ?? runtime.now() - current.startedAt,
						result: s?.body || result.text,
						isError: result.isError,
						sessionId: s?.sessionId ?? current.sessionId,
						changeId: s?.changeId ?? current.changeId,
						model: s?.model ?? current.model,
						costUsd: s?.costUsd,
						costEstimated: s?.costEstimated || undefined,
						cancelledBy: status === "cancelled" ? (cancelledBy ?? "user") : undefined,
						waiter: undefined,
					}) as JobRecord;
					// 交付结果：有 wait_jobs 在等就叫醒它；否则作为一条消息发回总调度（总调度自己取消的不发）
					const waiter = current.waiter;
					const waiterTask = waiter ? await tx.task(Number(waiter.task) as any) : undefined;
					if (waiter && waiterTask && waiterTask.state.status !== "terminal" && waiterTask.state.status !== "completing") {
						await tx.signal(Number(waiter.task) as any, JobDone, waiter.key, { id: input.job });
					} else if (current.workflow) {
						next.delivered = "workflow";
					} else if (!(status === "cancelled" && next.cancelledBy === "orchestrator") && conversation) {
						await conversation.submit(tx, {
							type: "input",
							content: `${jobReport(next)}\n\n（这是后台派工的结果，由系统自动发来，不是用户的新要求。请验收、更新分工表，继续推进依赖它的任务；全部结束后再向用户汇报。）`,
							whenBusy: "steer",
							onAbort: "keep",
							requestId: `${JOB_REQUEST_PREFIX}${input.job}`,
							entry: { kind: JOB_REPORT_ENTRY, data: { job: input.job, agent: input.kind, status } },
						});
						next.delivered = "report";
					}
					doc.jobs[input.job] = next;
					return { status: "terminal", outcome: { status: "completed", result: { job: input.job, status } } };
				}, context);
				if (!hub.closing) await onSettled?.(runtime.conversationId);
				hub.changed();
			},
		},
		// 被 Pi Durable 中止（比如 /abort all 连后台一起停）：提交已有改动，任务退回待办，不再发消息
		abort: async (task, runtime, context) => {
			const input = task.input;
			const io = jobIO(runtime, context, input, new AbortController().signal);
			const job = await io.commit(async (tx) => {
				const j = ((await tx.doc(Jobs)) as JobsState).jobs[input.job];
				return j ? (JSON.parse(JSON.stringify(j)) as JobRecord) : undefined;
			});
			const change = job?.changeId ? changes.get(job.changeId) : undefined;
			const finished = change?.status === "running" ? await finishChange(deps, change, input.kind, job?.model, input.args.task) : change;
			await runtime.commit(async (tx) => {
				const doc = (await tx.doc(Jobs)) as JobsState;
				const current = doc.jobs[input.job];
				await releaseClaim(tx, String(runtime.taskId));
				const resultId = `dispatch:${runtime.taskId}`;
				const report = await tx.doc(Results, runtime.conversationId, resultId, null);
				const board = await tx.doc(Board);
				const task = input.args.task_id ? board.tasks[input.args.task_id] : undefined;
				const recovery = task ? pendingRecovery(task) : undefined; if (recovery?.callId === input.callId) { recovery.status = "finished"; recovery.resultId = resultId; }
				if (!report.result) {
					report.result = { id: resultId, member: input.kind, conversationId: job?.sessionId ?? "", submissionId: null, taskId: String(runtime.taskId), status: "unanswered", text: "后台派工被中止，结果和已有工作保留；外部写操作须先核对远端状态。", createdAt: runtime.now() };
					if (task && (!task.activeDispatch || task.activeDispatch === input.callId)) {
						task.status = "todo"; task.latestResult = resultId; delete task.activeDispatch; delete task.review; delete task.verification;
						if (finished?.files.length && !task.changes.includes(finished.id)) task.changes.push(finished.id);
						task.notes.push("后台派工被中止，保留结果并退回待办"); task.updatedAt = runtime.now(); board.updatedAt = runtime.now();
					}
				}
				if (current && current.status === "running") {
					doc.jobs[input.job] = defined({ ...current, status: "cancelled", cancelledBy: current.cancelledBy ?? "user", endedAt: runtime.now(), waiter: undefined }) as JobRecord;
				}
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
			const board = await runtime.snapshot(Board, context);
			if (board) { try { deps.project.writeAssign(board as BoardState); } catch { hub.output(input.job, "分工已保存，文件导出暂时失败。\n"); } }
			hub.changed();
		},
	});
}

async function enqueueJob(tx: Tx, jobTask: ReturnType<typeof createJobTask>, controller: ConversationId, callId: string, kind: string, args: DispatchArgs, model: string | undefined, at: number): Promise<JobRecord> {
	const doc = await tx.doc(Jobs), existing = doc.byCall[callId];
	if (existing && doc.jobs[existing]) return JSON.parse(JSON.stringify(doc.jobs[existing])) as JobRecord;
	const task = args.task_id ? (await tx.doc(Board)).tasks[args.task_id] : undefined, recovery = task ? pendingRecovery(task) : undefined;
	if (recovery) {
		if (recovery.id !== args.recovery_id || recovery.member !== kind || (recovery.callId && recovery.callId !== callId)) throw new Error("恢复计划已被其他派工占用。");
		recovery.status = "running"; recovery.callId = callId;
	}
	const id = `J${doc.nextId++}`;
	const piTask = await tx.createTask(jobTask, { job: id, kind, callId, args: defined(args) } as JobInput, { ownership: { kind: "conversation" }, conversationId: controller, background: true });
	const record = defined({ id, agent: kind, callId, piTask: String(piTask), conversation: String(controller), task: args.task, taskId: args.task_id, model, resume: args.session_id, basedOn: args.based_on, status: "running", startedAt: at }) as JobRecord;
	doc.jobs[id] = record; doc.byCall[callId] = id; return JSON.parse(JSON.stringify(record)) as JobRecord;
}

function createAgentTool(kind: AgentKind, command: string[], deps: DispatchDeps, jobTask: ReturnType<typeof createJobTask>) {
	const { config } = deps;
	const adapter = agentAdapter(kind, config.agents[kind]);
	const agent = config.agents[kind];
	const models = agent.models;
	const resumeHint = adapter.canResume
		? "返回结果末尾会带上 session_id；想让它在同一上下文里继续（追问、修改），下次调用时传入这个 session_id。"
		: "这个 agent 不支持续接会话，每次调用都是全新上下文，请把必要背景写进 task。";
	const modelHint = models.length
		? `可选 model：${models.map((m) => `${m.id}（${TIER_LABEL[m.tier]}${m.note ? `，${m.note}` : ""}）`).join("；")}。不传则用 ${agent.defaultModel ?? "CLI 默认"}。`
		: "";

	return defineTool({
		name: `ask_${kind}`,
		description:
			`把一个任务交给成员 ${adapter.label} 去完成。${agent.description}\n` +
			(agent.workspace === "none" ? "这是独立会话的领域 Agent，只能使用配置中明确授予的工具，不创建 Git 改动。" : "这是编码成员，按配置使用工作目录、工具和代码隔离流程。") +
			"task 要写清楚目标、范围、必要资料和验收标准。" +
			"续接会话时会自动回到会话当初的目录，不必再传 cwd。" +
			"background: true 时放到后台执行、立刻返回后台编号（Jn），结果之后自动发回或用 wait_jobs 收取；不传则等它做完再返回结果。" +
			resumeHint +
			modelHint,
		parameters: obj({
			task: str({ description: "交给它的完整任务说明" }),
			cwd: opt(str({ description: "工作目录，默认是项目的 workdir" })),
			...(models.length ? { model: opt(str({ description: `用哪个模型：${models.map((m) => m.id).join(" / ")}` })) } : {}),
			based_on: opt(str({ description: "在某次改动（改动编号）的基础上开工，比如审查或接着修改另一个成员刚做的改动" })),
			task_id: opt(str({ description: "这次派工对应分工表里的哪项任务（如 T3）；会把目标和任务上下文一起交给成员，并更新任务状态" })),
			recovery_id: opt(str({ description: "recover_task 返回的恢复计划 ID；沿用其 session_id/based_on" })),
			context_mode: opt(oneOf(["auto", "full"], { description: "auto 续接只传变更和必要任务约束；full 重发相关项目上下文" })),
			inputs: opt(arr(obj({ result_id: str(), field: opt(str({ description: "结构化字段，如 data.total 或 evidence；不填交接原文" })), offset: opt(num({ minimum: 0 })), limit: opt(num({ minimum: 1, maximum: 8000 })) }), { maxItems: 8, description: "显式交接已成功的成员结果片段；保留来源，不复制完整聊天" })),
			structured: opt(bool({ description: "要求 lemma.delivery.v1 JSON 交付：conclusion、data、evidence、artifacts、incomplete" })),
			readonly: opt(bool({ description: "只读分析/审查模式：跳过 Git snapshot 与新建 worktree，禁止修改文件（可搭配 based_on 只读检查已有分支）" })),
			fast_path: opt(bool({ description: "单文件低风险快路：跳过冗长目标/分工表上下文注入；若实际改动超过 2 个文件将自动升级保留在独立分支" })),
			background: opt(bool({ description: "放到后台执行，不等结果（耗时长、可以和别的工作并行的任务用）" })),
			...(adapter.canResume ? { session_id: opt(str({ description: "续接之前的会话（之前返回的 session_id）" })) } : {}),
		}),
		// 崩溃重启后允许重新执行：靠记下来的会话 ID 和 worktree 续接，而不是从头再跑
		replay: "safe",
		execute: async (raw: DispatchArgs & { background?: boolean }, api, context) => {
			const { background, ...args } = raw;
			const io = toolIO(api, context);
			if (!background) {
				const stored = (await api.snapshot(Results, api.conversationId, `dispatch:${api.taskId}`, context))?.result?.dispatch;
				if (stored) { const result = await managedDispatch(kind, command, deps, args, io); return { output: [{ type: "text", text: result.text }], isError: result.isError, ...(result.details ? { details: result.details } : {}) }; }
				const over = await checkBudget(io, config);
				if (over) return text(over);
				const invalid = await validateDispatch(kind, deps, args, io); if (invalid) return text(invalid);
				const admission = await io.commit(async (tx) => { const budget = await tx.doc(RunBudget); return admit(tx, config, { id: String(api.taskId), member: kind, runKey: budget.runKey, spent: budget.spent, at: api.now() }); });
				if (admission.state === "queued") { api.output(admission.reason + "\n"); return { sleep: { until: api.now() + 250 } } as any; }
				if (admission.state === "budget") return text(admission.reason!);
				const r = await managedDispatch(kind, command, deps, args, io);
				return { output: [{ type: "text", text: r.text }], isError: r.isError, ...(r.details ? { details: r.details } : {}) };
			}

			// ---- 后台派工：先把能查的错误报出来，再建后台任务，立刻返回 ----
			const invalid = await validateDispatch(kind, deps, args, io);
			if (invalid) return text(invalid);
			const over = await checkBudget(io, config);
			if (over) return text(over);
			const model = args.model ?? agent.defaultModel;
			const job = await api.commit((tx) => enqueueJob(tx, jobTask, api.conversationId, api.callId, kind, args, model, api.now()), context);
			deps.hub.changed();
			api.output(`⇢ 已在后台开工 ${job.id}\n`);
			return {
				output: [
					{
						type: "text",
						text:
							`已在后台开工 ${job.id}：${adapter.label}${model ? `（模型 ${model}）` : ""}${args.task_id ? `，任务 ${args.task_id}` : ""}${args.session_id ? `，续接会话 ${args.session_id}` : ""}。\n` +
							`结果出来后会自动发给你（以【后台结果 ${job.id}】开头）。这期间可以继续派不依赖它的任务；需要它的结果才能往下走时，调用 wait_jobs。`,
					},
				],
				details: defined({ agent: kind, job: job.id, background: true, model: model ?? null, taskId: args.task_id ?? null }) as JsonObject,
			};
		},
	});
}

/** 后台派工的等待和取消 */
function createJobTools(hub: JobHub) {
	const waitJobs = defineTool<any, JsonObject, { round: number; deadline: number; ids: string[] }>({
		name: "wait_jobs",
		description:
			"等后台派工（Jn）的结果：mode any（默认）是有一个做完就返回，all 是全部做完才返回。不传 ids 就等所有还在进行的后台派工。" +
			"等待期间不占用任何资源；已经自动发回过的结果不会重复给全文。",
		parameters: obj({
			ids: opt(arr(str(), { description: "要等的后台编号，如 [\"J1\",\"J3\"]" })),
			mode: opt(oneOf(["any", "all"])),
			timeout_minutes: opt(num({ description: "最多等多久（分钟），默认 30" })),
		}),
		replay: "safe",
		execute: async (args: { ids?: string[]; mode?: "any" | "all"; timeout_minutes?: number }, api, context) => {
			const mode = args.mode ?? "any";
			const round = api.checkpoint ? api.checkpoint.round + 1 : 0;
			const deadline = api.checkpoint?.deadline ?? api.now() + Math.max(0.1, args.timeout_minutes ?? 30) * 60_000;
			const expired = api.now() >= deadline;
			const state = await api.commit(async (tx) => {
				const doc = (await tx.doc(Jobs)) as JobsState;
				const ids = api.checkpoint?.ids ?? (args.ids?.length ? args.ids : Object.values(doc.jobs).filter((j) => j.status === "running").map((j) => j.id));
				const unknown = ids.filter((id) => !doc.jobs[id]);
				if (unknown.length) return { kind: "error" as const, message: `没有后台派工 ${unknown.join("、")}。` };
				if (!ids.length) return { kind: "none" as const };
				const running = ids.filter((id) => doc.jobs[id]!.status === "running");
				const fresh = ids.filter((id) => doc.jobs[id]!.status !== "running" && !doc.jobs[id]!.delivered);
				const ready = mode === "any" ? fresh.length > 0 || running.length === 0 : running.length === 0;
				if (ready || expired) {
					const jobs = ids.map((id) => JSON.parse(JSON.stringify(doc.jobs[id])) as JobRecord);
					for (const id of ids) {
						const j = doc.jobs[id]!;
						if (j.waiter?.task === String(api.taskId)) delete j.waiter;
						if (j.status !== "running" && !j.delivered) j.delivered = "wait";
					}
					return { kind: "done" as const, jobs, expired: expired && !ready };
				}
				for (const id of running) doc.jobs[id]!.waiter = { task: String(api.taskId), key: `${id}.${round}` };
				return { kind: "wait" as const, ids, running };
			}, context);
			if (state.kind === "error") return text(state.message);
			if (state.kind === "none") return { output: [{ type: "text", text: "现在没有进行中的后台派工。" }] };
			if (state.kind === "wait") {
				await api.details({ waiting: state.running }, context);
				return { sleep: { signals: state.running.map((id) => JobDone.key(`${id}.${round}`)), until: deadline, checkpoint: { round, deadline, ids: state.ids } } } as any;
			}
			const blocks = state.jobs.map((j) => {
				if (j.delivered === "workflow") return `【后台结果 ${j.id}】已由 Durable 协作流程处理；/tasks 或 ready_tasks 查看任务与复核状态。`;
				if (j.status === "running") return `【${j.id} · 进行中】${j.agent}${j.taskId ? ` · 任务 ${j.taskId}` : ""}：${clip(j.task, 60)}`;
				if (j.delivered === "report") return `【后台结果 ${j.id}】已经自动发给过你（见前面的消息），这里不重复全文。`;
				return jobReport(j);
			});
			const running = state.jobs.filter((j) => j.status === "running").map((j) => j.id);
			const footer = state.expired
				? `\n\n等待超时，${running.join("、")} 还在进行。可以先汇报进度，或再次 wait_jobs。`
				: running.length
					? `\n\n还在进行：${running.join("、")}。`
					: "\n\n这些后台派工都结束了。";
			return { output: [{ type: "text", text: blocks.join("\n\n———\n\n") + footer }], details: { jobs: state.jobs.map((j) => j.id) } };
		},
		// 等待中被中止（比如用户 /abort）：撤掉登记，之后做完的结果改为自动发回
		cancel: async (_args, api, context) => {
			await api.commit(async (tx) => {
				const doc = (await tx.doc(Jobs)) as JobsState;
				for (const j of Object.values(doc.jobs)) if (j.waiter?.task === String(api.taskId)) delete j.waiter;
			}, context);
		},
	});

	const cancelJob = defineTool({
		name: "cancel_job",
		description: "取消一个还在进行的后台派工（比如方向错了、不再需要）。已有的改动会保留在它的分支里，对应任务退回待办。",
		parameters: obj({ id: str({ description: "后台编号，如 J2" }) }),
		replay: "safe",
		execute: async (args: { id: string }, _api, context) => {
			const r = await hub.cancel(args.id, "orchestrator", context);
			if (r === "not_found") return text(`没有后台派工 ${args.id}。`);
			if (r === "not_running") return { output: [{ type: "text", text: `${args.id} 已经结束了，不用取消。` }] };
			return { output: [{ type: "text", text: `已取消 ${args.id}。` }] };
		},
	});
	return [waitJobs, cancelJob];
}

const TASK_STATUSES = ["todo", "doing", "review", "done", "blocked", "dropped"] as const;

/** 总调度维护分工表的工具：拆任务、改状态、起草目标 */
function createBoardTools(config: AppConfig, project: ProjectFiles, changes: ChangeStore, hub?: JobHub) {
	const roleNames = config.roles.map((r) => r.name);
	const memberPolicySchema = obj({ member: str(), model: opt(str()), maxReworks: opt(num({ minimum: 0, maximum: 3 })), escalateTo: opt(obj({ member: str(), model: opt(str()) }, { description: "连续返工死循环或达返工上限时，由 Monitor 自动保留分支升档接管的更强成员" })) }, { description: "明确授权依赖就绪后自动派发；maxReworks 限制独立复核/对抗返工次数，默认 0" });
	const reviewerSchema = obj({ member: str(), model: opt(str()), blind: opt(bool({ description: "代码盲审模式：为 true 时不向复核员传递执行者的自述文本，仅基于需求与 git_diff 客观代码变更做盲审，消除迎合偏见" })) }, { description: "交付后自动派给另一独立成员复核；首次派工后锁定" });
	const challengerSchema = obj({ member: str(), model: opt(str()) }, { description: "对抗测试员（Challenger）：在最终通过前攻击边界输入与不变式，输出可复现反例" });
	const modeSchema = oneOf(["fast", "standard", "strict"], { description: "验收严格度档位：fast / standard / strict（strict 强制盲审与严格依据检查）" });
	type TaskInputSpec = { title: string; acceptance?: string; checks?: AcceptanceCheck[]; mode?: IntegrityMode; role?: string; owner?: string; automation?: { member: string; model?: string; maxReworks?: number; escalateTo?: { member: string; model?: string } }; reviewer?: { member: string; model?: string; blind?: boolean }; challenger?: { member: string; model?: string }; scope?: TaskScope; deps?: string[]; detail?: string; parent?: string };
	type ShardGroupSpec = { title_prefix: string; acceptance?: string; role?: string; owner?: string; mode?: IntegrityMode; deps?: string[]; automation?: { member: string; model?: string; maxReworks?: number; escalateTo?: { member: string; model?: string } }; reviewer?: { member: string; model?: string; blind?: boolean }; challenger?: { member: string; model?: string }; slices: { label: string; detail?: string; allow?: string[]; forbid?: string[] }[] };
	const planTasks = defineTool({
		name: "plan_tasks",
		description:
			"把项目拆成任务，写进分工表（.pi-agent/ASSIGN.md 会自动更新）。每项写清楚标题、验收标准、角色和依赖；可用 shards 一键批量拆分互不重叠的并行分片任务。" +
			"deps 写已有任务编号（如 T2），或写 +序号 指本次新增的第几项（+1 是第一项）。" +
			(roleNames.length ? `角色可选：${roleNames.join("、")}。` : ""),
		parameters: obj({
			tasks: opt(
				arr(
					obj({
						title: str({ description: "任务标题，一句话" }),
						acceptance: opt(str({ description: "验收标准：做到什么程度算完成，尽量可检验（比如测试通过、接口可调用）" })),
						checks: opt(arr(obj({ name: str(), kind: oneOf(["contains", "json_exists", "json_equals"]), path: opt(str()), value: opt(str({ description: "contains 用文本；json_equals 用 JSON 文本" })) }), { maxItems: 20, description: "可选：仅对成员的文本汇报做字面/JSON 校验（不检查代码仓库文件）；编码任务请留空，改用 acceptance + reviewer / 测试验收，切勿把函数签名或代码片段填入 contains" })),
						mode: opt(modeSchema),
						role: opt(str({ description: "角色" })),
						owner: opt(str({ description: "指定成员：claude / codex / gemini；不填按角色" })),
						automation: opt(memberPolicySchema),
						reviewer: opt(reviewerSchema),
						challenger: opt(challengerSchema),
						scope: opt(obj({ allow: opt(arr(str(), { minItems: 1, maxItems: 16, description: "仅允许修改的相对路径前缀或文件" })), forbid: opt(arr(str(), { minItems: 1, maxItems: 16, description: "禁止修改的相对路径前缀或文件（如契约文件或测试目录）" })) }, { description: "任务级代码路径契约（硬性边界，首次派工后锁定）" })),
						deps: opt(arr(str(), { description: "依赖的任务" })),
						detail: opt(str({ description: "补充说明" })),
						parent: opt(str({ description: "属于哪项上级任务（子调度拆子任务时传它负责的任务编号）" })),
					}),
				),
			),
			shards: opt(
				obj({
					title_prefix: str({ description: "同构分片统一标题前缀" }),
					acceptance: opt(str({ description: "所有分片共用的验收标准" })),
					mode: opt(modeSchema),
					role: opt(str()),
					owner: opt(str()),
					deps: opt(arr(str())),
					automation: opt(memberPolicySchema),
					reviewer: opt(reviewerSchema),
					challenger: opt(challengerSchema),
					slices: arr(
						obj({
							label: str({ description: "分片名称或模块标签" }),
							detail: opt(str({ description: "该分片的专属约束或接口说明" })),
							allow: opt(arr(str(), { minItems: 1, maxItems: 16, description: "该分片允许修改的路径边界" })),
							forbid: opt(arr(str(), { minItems: 1, maxItems: 16, description: "该分片禁止修改的路径边界" })),
						}),
						{ minItems: 1, maxItems: 12 },
					),
				}, { description: "一键创建多个同构但文件边界互不重叠的并行子任务" }),
			),
		}),
		replay: "safe",
		execute: async (args: { tasks?: TaskInputSpec[]; shards?: ShardGroupSpec }, api, context) => {
			const shardTasks: TaskInputSpec[] = (args.shards?.slices ?? []).map((slice) => ({
				title: `${args.shards!.title_prefix}：${slice.label}`,
				...(args.shards!.acceptance ? { acceptance: args.shards!.acceptance } : {}),
				...(args.shards!.mode ? { mode: args.shards!.mode } : {}),
				...(args.shards!.role ? { role: args.shards!.role } : {}),
				...(args.shards!.owner ? { owner: args.shards!.owner } : {}),
				...(args.shards!.automation ? { automation: args.shards!.automation } : {}),
				...(args.shards!.reviewer ? { reviewer: args.shards!.reviewer } : {}),
				...(args.shards!.challenger ? { challenger: args.shards!.challenger } : {}),
				...(args.shards!.deps ? { deps: args.shards!.deps } : {}),
				...(slice.detail ? { detail: slice.detail } : {}),
				...(slice.allow?.length || slice.forbid?.length ? { scope: defined({ allow: slice.allow, forbid: slice.forbid }) as TaskScope } : {}),
			}));
			const allTasks = [...(args.tasks ?? []), ...shardTasks];
			if (!allTasks.length) throw new Error("plan_tasks 需要提供 tasks 或 shards.slices。");
			for (const task of allTasks) {
				validateAcceptanceChecks(task.checks ?? []);
				validateTaskScope(task.scope);
				if (task.mode === "strict" && task.reviewer) {
					task.reviewer = { ...task.reviewer, blind: true };
				}
				if (task.mode === "strict" && (!task.acceptance || task.acceptance.trim().length < 8)) {
					throw new Error(`严格模式（strict）任务「${task.title}」必须填写明确具体的 acceptance 验收标准（至少 8 个字符）。`);
				}
				for (const policy of [task.automation, task.automation?.escalateTo, task.reviewer, task.challenger]) if (policy) {
					const member = config.agents[policy.member];
					if (!member?.enabled || policy.model && !member.models.some((model) => model.id === policy.model) && policy.model !== member.defaultModel) throw new Error("自动执行、升档、复核或对抗测试成员未启用，或指定模型不在清单中。");
				}
				if (task.automation && (!Number.isInteger(task.automation.maxReworks ?? 0) || (task.automation.maxReworks ?? 0) < 0 || (task.automation.maxReworks ?? 0) > 3)) throw new Error("maxReworks 必须为 0–3 的整数。");
				const executor = task.automation?.member ?? task.owner;
				if (task.automation?.escalateTo && task.automation.escalateTo.member === task.automation.member) throw new Error("升档接管成员（escalateTo）不能与原执行成员相同。");
				if (task.automation?.escalateTo && (task.automation.escalateTo.member === task.reviewer?.member || task.automation.escalateTo.member === task.challenger?.member)) throw new Error("升档接管成员（escalateTo）不能与复核或对抗测试成员相同。");
				if (task.reviewer && executor && task.reviewer.member === executor) throw new Error("执行成员与独立复核成员不能相同。");
				if (task.challenger && executor && task.challenger.member === executor) throw new Error("执行成员与对抗测试成员不能相同。");
			}
			let capturedOriginPrompt: string | undefined;
			if (!project.goal() && hub?.harness) {
				try {
					const conv = await hub.harness.conversation(api.conversationId, context);
					const recent = conv ? (await conv.entries({ order: "descending" }, 12, undefined, context)).items : [];
					for (const e of recent) {
						if (e.kind === "pi.input") {
							const rawText = (e.model?.[0] as any)?.content;
							const text = typeof rawText === "string" ? rawText : Array.isArray(rawText) ? rawText.map((b: any) => String(b?.text ?? "")).join("") : "";
							if (text.trim()) {
								capturedOriginPrompt = text.trim().slice(0, 2500);
								break;
							}
						}
					}
				} catch {}
			}
			const { result } = await commitBoard(project, toolIO(api, context), (b) => {
				// 同一次调用重放时不重复建任务
				const done = (b as any).calls?.[api.callId] as string[] | undefined;
				if (done) return done;
				if (!b.originPrompt && capturedOriginPrompt) b.originPrompt = capturedOriginPrompt;
				const ids = allTasks.map((_, index) => `T${b.nextId + index}`);
				const dependencies = allTasks.map((task) => [...new Set((task.deps ?? []).map((id) => /^\+\d+$/.test(id) ? ids[Number(id.slice(1)) - 1] ?? "" : id))]);
				const graph = new Map(Object.values(b.tasks).map((task) => [task.id, task.deps]));
				for (const [index, deps] of dependencies.entries()) {
					if (deps.some((id) => !id || id === ids[index] || (!ids.includes(id) && !b.tasks[id]))) throw new Error("任务依赖不存在、引用自己或新增序号无效，未创建任务。");
					graph.set(ids[index]!, deps);
				}
				const visiting = new Set<string>(), visited = new Set<string>();
				const visit = (id: string): void => { if (visiting.has(id)) throw new Error("任务依赖存在循环，未创建任务。"); if (visited.has(id)) return; visiting.add(id); for (const dependency of graph.get(id) ?? []) visit(dependency); visiting.delete(id); visited.add(id); };
				for (const id of ids) visit(id);
				b.nextId += ids.length;
				for (const [index, t] of allTasks.entries()) {
					const id = ids[index]!, deps = dependencies[index]!;
					b.tasks[id] = defined({
						id,
						controllerId: String(api.conversationId),
						mode: t.mode,
						automation: t.automation ? defined({ ...t.automation, maxReworks: t.automation.maxReworks ?? 0 }) : undefined,
						reviewer: t.reviewer ? defined(t.reviewer) : undefined,
						challenger: t.challenger ? defined(t.challenger) : undefined,
						scope: t.scope && (t.scope.allow?.length || t.scope.forbid?.length) ? defined(t.scope) : undefined,
						title: t.title,
						detail: t.detail,
						role: t.role,
						owner: t.owner,
						status: "todo" as TaskStatus,
						deps,
						parent: t.parent,
						acceptance: t.acceptance,
						checks: t.checks,
						notes: [],
						dispatches: [],
						changes: [],
						createdAt: api.now(),
						updatedAt: api.now(),
					}) as BoardTask;
					b.order.push(id);
				}
				(b as any).calls ??= {}; (b as any).calls[api.callId] = ids;
				return ids;
			});
			const board = await api.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(Board))) as BoardState, context);
			const unknownRoles = allTasks.map((t) => t.role).filter((r) => r && roleNames.length && !roleNames.includes(r));
			return {
				output: [
					{
						type: "text",
						text:
							`已写入分工表：${result.map((id) => `${id} ${board.tasks[id]?.title ?? ""}`).join("；")}。\n` +
							(unknownRoles.length ? `注意：角色 ${[...new Set(unknownRoles)].join("、")} 不在配置里。\n` : "") +
							`当前分工：\n${boardSummary(board)}\n派工时传 task_id。`,
					},
				],
			};
		},
	});

	const updateTask = defineTool({
		name: "update_task",
		description: "更新分工表里的一项任务：标完成（done）、打回（todo，写明原因）、受阻（blocked）、取消（dropped），改负责人或补充记录。",
		parameters: obj({
			id: str({ description: "任务编号，如 T3" }),
			status: opt(oneOf([...TASK_STATUSES])),
			owner: opt(str()),
			role: opt(str()),
			title: opt(str()),
			acceptance: opt(str()),
			note: opt(str({ description: "记录：验收结论、打回原因、决定等" })),
		}),
		replay: "safe",
		execute: async (args: { id: string; status?: TaskStatus; owner?: string; role?: string; title?: string; acceptance?: string; note?: string }, api, context) => {
			const { result, board } = await commitBoard(project, toolIO(api, context), async (b, tx) => {
				const t = b.tasks[args.id];
				if (!t) return false;
				if (t.controllerId && t.controllerId !== String(api.conversationId)) return "不能跨总控修改任务。";
				if (t.checksByMember?.some((check) => check.status === "running") && args.status && !["blocked", "dropped"].includes(args.status)) return "独立复核正在进行，等待结论或明确标为受阻/取消。";
				if (pendingRecovery(t) && (args.status || args.owner || args.acceptance || args.title)) return "任务已有恢复计划，请执行或 /task cancel 取消后再调整。";
				if (args.acceptance !== undefined && args.acceptance !== t.acceptance && t.dispatches.length) return "首次派工后验收标准已锁定；请保留失败证据，需求变化时新建任务。";
				if (args.status === "done" && t.checks?.length && t.status !== "done") return "该任务配置了机器验收规则，请使用 review_task 对最新结果验收，不能直接标完成。";
				const invalid = manualTransitionRefusal(t, args.status, args.note); if (invalid) return invalid;
				if (args.status === "done") {
					const report = t.latestResult ? (await tx.doc(Results, api.conversationId, t.latestResult, null)).result : null;
					const refusal = completionRefusal(b, t, report, args.note ?? "", config, changes); if (refusal) return refusal;
					recordReview(t, report!, "accept", args.note!, api.now());
				}
				Object.assign(t, defined({ status: args.status, owner: args.owner, role: args.role, title: args.title, acceptance: args.acceptance }));
				const note = args.note ? `${new Date(api.now()).toLocaleString("zh-CN", { hour12: false })} 总调度：${args.status ? `[${STATUS_LABEL[args.status]}] ` : ""}${args.note}` : undefined;
				if (note && t.notes.at(-1) !== note) t.notes.push(note);
				t.updatedAt = api.now();
				return true;
			});
			if (!result) return { output: [{ type: "text", text: `分工表里没有任务 ${args.id}。` }], isError: true };
			if (typeof result === "string") return text(result);
			return { output: [{ type: "text", text: `已更新 ${args.id}。当前分工：\n${boardSummary(board)}` }] };
		},
	});

	const setGoal = defineTool({
		name: "set_goal",
		description:
			"起草项目的最终目标（.pi-agent/GOAL.md）：要做成什么、验收标准、约束和不做什么。只在还没有 GOAL.md、用户明确要求开展项目且给出具体目标时使用；问候、身份确认、使用咨询或仅说想做项目时不用此工具。" +
			"GOAL.md 以用户写的为准，已经存在时不要改，除非用户明确要求（overwrite: true）。",
		parameters: obj({
			content: str({ description: "GOAL.md 的 Markdown 内容" }),
			overwrite: opt(bool()),
		}),
		replay: "safe",
		execute: async (args: { content: string; overwrite?: boolean }) => {
			const r = project.writeGoal(args.content, args.overwrite === true);
			return { output: [{ type: "text", text: r.ok ? `${r.message}。告诉用户：目标是你起草的，请他确认或修改。` : r.message }], isError: !r.ok };
		},
	});
	const ready = defineTool({ name: "ready_tasks", description: "读取当前总控的就绪队列、依赖等待原因与已验收结果引用，不调用成员。自动执行只对 plan_tasks 中显式声明 automation 的任务启用。", parameters: obj({}), replay: "safe", execute: async (_args, api, context) => {
		const board = await api.snapshot(Board, context);
		const jobs = (await api.snapshot(Jobs, context)) as JobsState | undefined;
		const list = board ? readyTasks(board, String(api.conversationId)) : [];
		const stalls = board ? detectWorkflowStalls(board, jobs, String(api.conversationId), api.now()) : [];
		return { output: [{ type: "text" as const, text: JSON.stringify(stalls.length ? { tasks: list, stalls } : list) }] };
	} });
	const postBoardMsg = defineTool({
		name: "post_board_message",
		description: "在团队协作公告板广播契约变更、跨分支对齐通知、交接重点或阻塞警告；相关任务在下次派工时自动看到该公告。",
		parameters: obj({
			kind: oneOf(["contract", "handoff", "review", "blocker"]),
			text: str({ description: "简洁明确的团队公告正文（例如接口字段变更、契约约定）" }),
			task_id: opt(str({ description: "关联任务编号，如 T1" })),
			to: opt(str({ description: "目标任务编号（如 T2）或 all（全员广播）" })),
		}),
		replay: "safe",
		execute: async (args: { kind: BoardMessageKind; text: string; task_id?: string; to?: string }, api, context) => {
			if (!args.text.trim()) return { output: [{ type: "text" as const, text: "公告内容不能为空。" }], isError: true };
			const { result } = await commitBoard(project, toolIO(api, context), (b) => {
				const msg = appendBoardMessage(b, {
					controllerId: String(api.conversationId),
					...(args.task_id ? { taskId: args.task_id } : {}),
					from: "orchestrator",
					...(args.to ? { to: args.to } : { to: "all" }),
					kind: args.kind,
					text: args.text,
					at: api.now(),
				});
				b.updatedAt = api.now();
				return msg;
			});
			return { output: [{ type: "text" as const, text: `已发布团队公告 ${result.id}（${result.kind}${result.to ? ` -> ${result.to}` : ""}）。` }] };
		},
	});
	const saveHandoff = defineTool({
		name: "save_handoff",
		description: "将当前阶段已完成成果、受阻项与就绪队列固化写入 .pi-agent/HANDOFF.md（Sentinel 里程碑接力），便于随后 /handoff 清空冗余上下文轻装续跑。",
		parameters: obj({
			reason: opt(str({ description: "阶段总结或切换原因，如“完成后端模块，准备前端集成”" })),
		}),
		replay: "safe",
		execute: async (args: { reason?: string }, api, context) => {
			const board = await api.snapshot(Board, context);
			const conv = hub?.harness ? await hub.harness.conversation(api.conversationId, context).catch(() => undefined) : undefined;
			const entriesPage = conv ? await conv.entries({}, 60, undefined, context).catch(() => undefined) : undefined;
			const extra = buildHandoffExtra({
				changes: changes.list(),
				cards: hub?.recentCards() ?? [],
				verbatimTail: extractVerbatimTail(entriesPage?.items ?? []),
			});
			const md = buildMilestoneHandoff(project.goal(), board ?? undefined, String(api.conversationId), args.reason, extra);
			const { path } = project.writeHandoff(md);
			await commitBoard(project, toolIO(api, context), (b) => {
				appendBoardMessage(b, {
					controllerId: String(api.conversationId),
					from: "sentinel",
					to: "all",
					kind: "handoff",
					text: args.reason?.trim() || "已生成里程碑阶段接力简报（.pi-agent/HANDOFF.md）",
					at: api.now(),
				});
				b.updatedAt = api.now();
			});
			return { output: [{ type: "text" as const, text: `已固化阶段接力简报到 ${path}。用户或后台可执行 /handoff（或「里程碑接力」）清零冗余上下文并自动续跑。` }] };
		},
	});
	return [planTasks, updateTask, setGoal, ready, postBoardMsg, saveHandoff];
}

export type ConfirmApplyFn = (req: ApplyPromptRequest) => Promise<ApplyPromptDecision>;

function createRequestApplyTool(config: AppConfig, changes: ChangeStore, getConfirmApply?: () => ConfirmApplyFn | undefined) {
	return defineTool({
		name: "request_apply",
		description:
			"向用户在交互终端弹出合并确认弹窗（请求同意合并已筛选的有效改动或通过检查的联合集成到工作区，不自动 commit）。调用前必须先排除被替代、作废或未通过检查的改动。若当前处于无交互终端环境，会温和返回 deferred 提示。",
		parameters: obj({
			changes: arr(str(), { description: "确认请求合并的改动或集成编号列表（1–8 项）" }),
			summary: opt(str({ description: "向用户简要说明这些改动包含什么、为何建议保留这几项" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const ids = [...new Set(args.changes.map((x) => x.trim()).filter(Boolean))];
			const fail = (message: string) => ({ output: [{ type: "text" as const, text: message }], isError: true });
			if (!ids.length || ids.length > 8) return fail("request_apply 需要提供 1–8 个不重复的改动编号。");
			const items: ApplyPromptItem[] = [];
			const all = changes.list();
			for (const id of ids) {
				const ch = changes.get(id);
				if (!ch) return fail(`找不到改动 #${id}。`);
				if (!["pending", "conflict"].includes(ch.status)) return fail(`改动 #${id} 当前状态为 ${ch.status}，不能发起合并。`);
				const parent = all.find((b) => b.integration && !b.integration.supersededBy && !["applied", "dropped"].includes(b.status) && (b.integration.sources.some((s) => s.id === ch.id) || b.integration.repair?.changeId === ch.id));
				if (parent) return fail(`改动 #${id} 已包含在联合集成 #${parent.id} 中，请改为申请集成编号 #${parent.id}。`);
				if (ch.integration) {
					if (ch.integration.supersededBy) return fail(`集成 #${id} 已被 #${ch.integration.supersededBy} 替代。`);
					if (ch.integration.status !== "passed" || !ch.verification?.passed || ch.verification.head !== ch.head) return fail(`联合集成 #${id} 尚未通过完整检查，不能发起合并。`);
				} else if (config.autonomy.enabled && autonomyChecksForRoot(ch.root, config).length > 0 && (!ch.verification?.passed || ch.verification.head !== ch.head)) {
					return fail(`改动 #${id} 尚未通过配置的代码验收检查，不能发起合并。`);
				}
				const previewDiff = ch.files.length ? inlineDiffForReview(ch.root, changes.range(ch)[0], ch.head, 2400) : undefined;
				items.push({
					id: ch.id,
					agent: ch.agent,
					branch: ch.branch,
					root: ch.root,
					filesCount: ch.files.length,
					add: ch.add,
					del: ch.del,
					task: ch.task,
					isIntegration: !!ch.integration,
					...(previewDiff?.text ? { diffPreview: previewDiff.text } : {}),
				});
			}
			const confirm = getConfirmApply?.();
			if (!confirm) {
				return {
					output: [{ type: "text" as const, text: JSON.stringify({ status: "deferred", approved: [], pending: ids, message: `当前没有交互终端弹窗入口，请提示用户在终端执行 ${ids.map((id) => `/apply ${id}`).join("、")} 或在后台网页「改动」页确认合并。` }) }],
				};
			}
			const decision = await confirm({ summary: args.summary?.trim() || undefined, items });
			if (decision.deferred) {
				return { output: [{ type: "text" as const, text: JSON.stringify({ status: "deferred", approved: [], pending: ids, reason: decision.reason ?? "当前不可弹窗确认" }) }] };
			}
			const allowed = new Set(ids);
			const chosen = decision.approvedIds.filter((id) => allowed.has(id));
			if (!chosen.length) {
				return { output: [{ type: "text" as const, text: JSON.stringify({ status: "rejected", approved: [], rejected: ids, message: "用户在终端选择了暂不合并，已保留为待合并改动。" }) }] };
			}
			const results: { id: string; ok: boolean; message: string }[] = [];
			for (const id of chosen) {
				const r = await applyChange(changes, id);
				results.push({ id, ok: r.ok, message: r.message });
				if (r.ok) {
					const ch = changes.get(id);
					await api.commit((tx) => appendUxEvent(tx, {
						sessionId: String(api.conversationId),
						eventType: "APPLIED",
						payload: { changeId: id, lines: (ch?.add ?? 0) + (ch?.del ?? 0) },
						createdAt: api.now(),
					}), context);
				}
			}
			const unchosen = ids.filter((id) => !chosen.includes(id));
			const anyFailed = results.some((r) => !r.ok);
			return {
				output: [{ type: "text" as const, text: JSON.stringify({ status: anyFailed ? "partial" : "applied", results, unchosen }) }],
				isError: anyFailed && results.every((r) => !r.ok),
			};
		},
	});
}

export interface FastDispatchOptions {
	member?: AgentKind;
	model?: string;
	cwd?: string;
	readonly?: boolean;
	blindReview?: boolean;
	autoRoute?: boolean;
	budgetMode?: CodingRouteBudgetMode;
	reviewer?: AgentKind;
	maxReworks?: number;
	signal?: AbortSignal;
	onOutput?: (chunk: string) => void;
	autoConfirmApply?: boolean;
}

export interface FastDispatchOutcome {
	member: AgentKind;
	result: DispatchResult;
	changeId?: string;
	filesCount: number;
	escalated: boolean;
	blindReview?: { member: AgentKind; verdict: "accept" | "rework" | "block" | "skipped"; evidence: string; reworks: number };
	routing?: CodingRouteRecommendation;
	applied?: boolean;
	applyMessage?: string;
}

export interface RaceCandidateSpec {
	member: AgentKind;
	model?: string;
	hint?: string;
}

export interface RaceCandidateOutcome {
	index: number;
	member: AgentKind;
	model?: string;
	hint?: string;
	changeId?: string;
	branch?: string;
	isError: boolean;
	filesCount: number;
	add: number;
	del: number;
	checksConfigured: boolean;
	verificationPassed?: boolean;
	costUsd?: number;
	dropped?: boolean;
	summary: string;
}

export interface RaceDispatchOptions {
	candidates: RaceCandidateSpec[];
	cwd?: string;
	basedOn?: string;
	dropLosers?: boolean;
	signal?: AbortSignal;
	onOutput?: (chunk: string) => void;
}

export interface RaceDispatchOutcome {
	winner?: RaceCandidateOutcome;
	ranked: RaceCandidateOutcome[];
	droppedIds: string[];
	summary: string;
}

/** 对并行 Best-of-N 竞速候选结果按客观信号确定性排序：验收通过 > 非空无错交付 > 最小 Diff（add+del）> 低费用 */
export function rankRaceCandidates(candidates: RaceCandidateOutcome[]): { winner?: RaceCandidateOutcome; ranked: RaceCandidateOutcome[] } {
	const hasDeliverable = (c: RaceCandidateOutcome) => !c.isError && Boolean(c.changeId) && c.filesCount > 0;
	const isPassing = (c: RaceCandidateOutcome) => hasDeliverable(c) && (!c.checksConfigured || c.verificationPassed === true);
	const ranked = [...candidates].sort((a, b) => {
		const passDiff = Number(isPassing(b)) - Number(isPassing(a));
		if (passDiff !== 0) return passDiff;
		const delivDiff = Number(hasDeliverable(b)) - Number(hasDeliverable(a));
		if (delivDiff !== 0) return delivDiff;
		const diffSizeDiff = a.add + a.del - (b.add + b.del);
		if (diffSizeDiff !== 0) return diffSizeDiff;
		const costA = a.costUsd ?? Number.POSITIVE_INFINITY;
		const costB = b.costUsd ?? Number.POSITIVE_INFINITY;
		if (costA !== costB) return costA - costB;
		return a.index - b.index;
	});
	const top = ranked[0];
	return { winner: top && isPassing(top) ? top : undefined, ranked };
}

function createRouteCodingTaskTool(config: AppConfig, hub?: JobHub) {
	return defineTool({
		name: "route_coding_task",
		description:
			"零 Token 静态依赖图（1-hop Ego-Graph）路由决策工具：不调用模型、不花费用，根据任务描述和仓库拓扑返回推荐档位（fast_path / fast_path_blind_review / full_orchestration）与结构风险明细。",
		parameters: obj({
			task: str({ description: "待评估的编码任务描述" }),
			cwd: opt(str({ description: "目标仓库目录，默认主工作目录" })),
			budget_mode: opt(oneOf(["economy", "balanced", "quality"], { description: "预算倾向：economy 省费优先 / balanced 均衡（默认）/ quality 质量优先" })),
		}),
		replay: "safe",
		execute: async (args: { task: string; cwd?: string; budget_mode?: CodingRouteBudgetMode }) => {
			const targetDir = args.cwd?.trim() || config.workdir;
			const budgetMode = args.budget_mode ?? "balanced";
			const rec = recommendCodingRoute(targetDir, args.task, { budgetMode });
			hub?.recordCard({
				kind: "route",
				at: Date.now(),
				task: clip(args.task, 160),
				route: rec.route,
				complexityScore: rec.complexityScore,
				budgetMode,
				reasons: rec.reasons,
				riskSignals: rec.riskSignals,
				astProbe: {
					cyclomaticDensity: rec.astProbe.probeCyclomaticDensity,
					maxNestingNorm: rec.astProbe.probeMaxNestingNorm,
				},
			});
			const summary = [
				`[Ego-Graph Zero-Token Route] ${rec.route} (score=${rec.complexityScore.toFixed(4)}, budget=${budgetMode})`,
				`理由：${rec.reasons.join("；")}`,
				`信号：${rec.riskSignals.join(", ") || "none"}`,
				`JSON: ${JSON.stringify(rec)}`,
			].join("\n");
			return {
				output: [{ type: "text" as const, text: summary }],
				details: { ...rec, budgetMode, task: clip(args.task, 160) } as unknown as JsonObject,
			};
		},
	});
}

function createRaceCodingTaskTool(
	runRace: (task: string, options: RaceDispatchOptions, io: DispatchIO) => Promise<RaceDispatchOutcome>,
) {
	return defineTool({
		name: "race_coding_task",
		description:
			"并行 Best-of-N 隔离竞速（2~3 个独立 worktree 候选方案）：在同一编码任务上并行运行多个干净上下文成员或异构模型/不同思路提示，按自动验收通过优先与最小 Diff 选出唯一胜出分支保留待人工 /apply，默认自动清理落选 worktree。",
		parameters: obj({
			task: str({ description: "待竞速的编码任务描述" }),
			candidates: arr(
				obj({
					member: str({ description: "可用编码成员名称（如 claude / codex / gemini / deepseek 等）" }),
					model: opt(str({ description: "可选指定模型 ID（默认使用该成员默认模型）" })),
					hint: opt(str({ description: "可选给该候选分支的差异化实现思路或策略提示" })),
				}),
				{ description: "2~3 个并行候选成员（支持异构模型或不同实现思路 hint）" },
			),
			cwd: opt(str({ description: "目标仓库目录，默认主工作目录" })),
			based_on: opt(str({ description: "可选基线改动 ID，所有候选从同一改动快照分叉" })),
			drop_losers: opt(bool({ description: "选出胜者后自动清理落选 worktree，默认 true" })),
		}),
		replay: "safe",
		execute: async (
			args: { task: string; candidates: RaceCandidateSpec[]; cwd?: string; based_on?: string; drop_losers?: boolean },
			api,
			context,
		) => {
			try {
				const outcome = await runRace(
					args.task,
					{
						candidates: args.candidates,
						cwd: args.cwd,
						basedOn: args.based_on,
						dropLosers: args.drop_losers,
					},
					toolIO(api, context),
				);
				return {
					output: [{ type: "text" as const, text: outcome.summary }],
					details: {
						winnerChangeId: outcome.winner?.changeId ?? null,
						droppedIds: outcome.droppedIds,
						candidates: outcome.ranked,
					} as unknown as JsonObject,
				};
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error));
			}
		},
	});
}

export const DEFERRED_TOOL_GROUPS = {
	git: ["repo_git"],
	recovery: ["recover_task"],
	integration: ["repair_integration", "read_integration"],
	jobs: ["list_jobs", "cancel_job"],
	handoff: ["post_board_message", "save_handoff"],
	diagnostics: ["check_diagnostics"],
} as const;
export type DeferredToolGroup = keyof typeof DEFERRED_TOOL_GROUPS;
const DEFERRED_TOOL_SET = new Set<string>(Object.values(DEFERRED_TOOL_GROUPS).flat());

const GUIDE_AUTO_LOAD_TOOLS: Partial<Record<string, readonly string[]>> = {
	git: DEFERRED_TOOL_GROUPS.git,
	recovery: DEFERRED_TOOL_GROUPS.recovery,
	integration: DEFERRED_TOOL_GROUPS.integration,
	handoff: DEFERRED_TOOL_GROUPS.handoff,
};

function createLoadToolsTool() {
	return defineTool({
		name: "load_tools",
		description: "按需加载延迟注册的高阶工具组（尾部追加，保护 Prompt Cache 前缀不失效）。可选 group：git / recovery / integration / jobs / handoff / diagnostics / all，或按 names 指定工具。",
		parameters: obj({
			group: opt(oneOf(["git", "recovery", "integration", "jobs", "handoff", "diagnostics", "all"], { description: "要激活的高阶工具分组" })),
			names: opt(arr(str({ description: "可选指定延迟工具名" }))),
		}),
		replay: "safe",
		execute: async (args: { group?: DeferredToolGroup | "all"; names?: string[] }) => {
			const picked = new Set<string>();
			if (args.group === "all") {
				for (const name of DEFERRED_TOOL_SET) picked.add(name);
			} else if (args.group && Object.prototype.hasOwnProperty.call(DEFERRED_TOOL_GROUPS, args.group)) {
				for (const name of DEFERRED_TOOL_GROUPS[args.group]) picked.add(name);
			}
			for (const raw of args.names ?? []) {
				const name = String(raw).trim();
				if (DEFERRED_TOOL_SET.has(name)) picked.add(name);
			}
			const loaded = [...picked];
			return {
				output: [{
					type: "text" as const,
					text: loaded.length
						? `已按需加载高阶工具：${loaded.join("、")}（下一轮可直接调用）。`
						: `未匹配到延迟工具；可用分组：${Object.keys(DEFERRED_TOOL_GROUPS).join(" / ")}。`,
				}],
				...(loaded.length ? { control: { addTools: loaded } } : {}),
			};
		},
	});
}

function createWorkflowGuideTool() {
	return defineTool({
		name: "get_workflow_guide",
		description: `按需加载 Lemma 协作、盲审、恢复、联合集成、Git 推送或分级路由详细规范，并自动激活对应高阶工具。可选主题：${WORKFLOW_GUIDE_CATALOG}`,
		parameters: obj({
			topic: oneOf(["handoff", "recovery", "review", "integration", "git", "routing"], {
				description: "指南主题名称",
			}),
		}),
		replay: "safe",
		execute: async (args: { topic: string }) => {
			const autoLoad = GUIDE_AUTO_LOAD_TOOLS[args.topic];
			return {
				output: [{ type: "text" as const, text: getWorkflowGuide(args.topic) }],
				...(autoLoad?.length ? { control: { addTools: [...autoLoad] } } : {}),
			};
		},
	});
}

export function createLocalAgentsExtension(
	config: AppConfig,
	changes: ChangeStore,
	project: ProjectFiles,
	hub: JobHub,
	getConfirmApply?: () => ConfirmApplyFn | undefined,
	proxy?: LocalProxy,
): {
	extension: Extension;
	agents: AgentAvailability[];
	memberExtensions: Extension[];
	integrations: ReturnType<typeof createIntegrations>;
	ensureWorkflow(tx: Tx, controller: ConversationId): Promise<void>;
	recover(controller: ConversationId, args: RecoveryRequest, key: string, context: Context): Promise<JobRecord>;
	fastDispatch(controller: ConversationId, task: string, options?: FastDispatchOptions): Promise<FastDispatchOutcome>;
	raceDispatch(controller: ConversationId, task: string, options: RaceDispatchOptions): Promise<RaceDispatchOutcome>;
} {
	const agents = detectAgents(config);
	// API 成员的工具扩展：只装给它们自己的子对话，总调度看不到
	const memberTools = new Map<AgentKind, Extension>();
	for (const a of agents) {
		const api = config.agents[a.kind].api;
		if (a.available && api) memberTools.set(a.kind, createMemberTools(a.kind, api, { workspace: config.agents[a.kind].workspace ?? "code", changes, project, sandbox: config.isolation.sandbox, shell: config.shell }));
	}
	const deps: DispatchDeps = { config, changes, project, hub, memberTools, ...(proxy ? { proxy } : {}) };
	const integrationHooks: IntegrationHooks = {};
	const integrations = createIntegrations(deps, integrationHooks);
	deps.integrations = integrations;
	const commands = new Map(agents.filter((a) => a.available).map((a) => [a.kind, a.command!] as const));
	const enqueueInternal = async (tx: Tx, controller: ConversationId, key: string, member: string, args: DispatchArgs, model?: string) => {
		const job = await enqueueJob(tx, jobTask, controller, key, member, args, model, Date.now());
		(await tx.doc(Jobs)).jobs[job.id]!.workflow = true; return job;
	};
	const jobTask = createJobTask(deps, commands, async (controller) => { if (hub.harness) await hub.harness.commit((tx) => workflow.ensure(tx, controller), BACKGROUND_CONTEXT); });
	const availableSet = new Set(commands.keys());
	const workflow = createTaskWorkflow(deps, availableSet, enqueueInternal);
	integrationHooks.available = availableSet;
	integrationHooks.enqueue = enqueueInternal;
	integrationHooks.ensureWorkflow = workflow.ensure;
	const hasCodeMembers = agents.some((a) => a.available && config.agents[a.kind].workspace !== "none");
	const runRace = async (task: string, options: RaceDispatchOptions, baseIo: DispatchIO): Promise<RaceDispatchOutcome> => {
		const trimmed = task.trim();
		if (!trimmed) throw new Error("请输入要竞速的编码任务描述。");
		if (!config.isolation.enabled) throw new Error("并行竞速需要开启隔离工作区（isolation.enabled = true）。");
		if (!Array.isArray(options.candidates) || options.candidates.length < 2 || options.candidates.length > 3) {
			throw new Error("并行竞速需要提供 2~3 个候选方案（candidates 数量须为 2 或 3）。");
		}
		for (const spec of options.candidates) {
			if (!commands.has(spec.member) || config.agents[spec.member]?.workspace === "none") {
				throw new Error(`候选成员 ${spec.member} 不可用或不是编码工作区成员。`);
			}
		}
		const over = await checkBudget(baseIo, config);
		if (over) throw new Error(over);

		const targetDir = options.cwd?.trim()
			? (isAbsolute(options.cwd.trim()) ? options.cwd.trim() : resolve(config.workdir, options.cwd.trim()))
			: config.workdir;
		const checksConfigured = config.autonomy.enabled && autonomyChecksForRoot(targetDir, config).length > 0;

		const outcomes = await Promise.all(
			options.candidates.map(async (spec, index): Promise<RaceCandidateOutcome> => {
				const candidateIo: DispatchIO = {
					...baseIo,
					callId: `${baseIo.callId}:race:${index}`,
					taskId: `${baseIo.taskId}:race:${index}`,
					memo: (name, candidate) => baseIo.memo(`race:${index}:${name}`, candidate),
					output: (chunk) => baseIo.output(`[race#${index + 1} ${spec.member}] ${chunk}`),
					details: async () => {},
				};
				const hintText = spec.hint?.trim();
				const candidateTask = hintText ? `${trimmed}\n\n[并行探索方案提示]\n${hintText}` : trimmed;
				const label = agentAdapter(spec.member, config.agents[spec.member]).label;
				const result = await managedDispatch(
					spec.member,
					commands.get(spec.member)!,
					deps,
					{
						task: candidateTask,
						...(spec.model ? { model: spec.model } : {}),
						...(options.cwd ? { cwd: options.cwd } : {}),
						...(options.basedOn ? { based_on: options.basedOn } : {}),
					},
					candidateIo,
					label,
				);
				const changeId = typeof result.details?.changeId === "string" ? result.details.changeId : undefined;
				const ch = changeId ? changes.get(changeId) : undefined;
				const costUsd = typeof result.details?.costUsd === "number" ? result.details.costUsd : undefined;
				return {
					index,
					member: spec.member,
					model: ch?.model ?? spec.model,
					...(hintText ? { hint: hintText } : {}),
					...(changeId ? { changeId } : {}),
					...(ch?.branch ? { branch: ch.branch } : {}),
					isError: Boolean(result.isError),
					filesCount: ch?.files.length ?? 0,
					add: ch?.add ?? 0,
					del: ch?.del ?? 0,
					checksConfigured,
					...(ch?.verification ? { verificationPassed: ch.verification.passed && ch.verification.head === ch.head } : {}),
					...(costUsd !== undefined ? { costUsd } : {}),
					summary: clip(result.text, 240),
				};
			}),
		);

		const { winner, ranked } = rankRaceCandidates(outcomes);
		const droppedIds: string[] = [];
		if (winner && options.dropLosers !== false) {
			for (const c of ranked) {
				if (!c.changeId || c.changeId === winner.changeId) continue;
				try {
					const r = await dropChange(changes, c.changeId);
					if (r.ok) {
						c.dropped = true;
						droppedIds.push(c.changeId);
					}
				} catch {
					/* 清理失败不影响胜出结果保留 */
				}
			}
			hub.changed();
		}

		const header = winner
			? `🏁 并行竞速胜出方案：改动 #${winner.changeId}（成员 ${winner.member}${winner.model ? ` / ${winner.model}` : ""}，分支 ${winner.branch ?? "-"}，${winner.filesCount} 文件 +${winner.add} −${winner.del}${winner.checksConfigured ? `，自动验收=${winner.verificationPassed ? "通过" : "未通过"}` : ""}）。主目录未修改，可 /diff ${winner.changeId} 审查或 /apply ${winner.changeId} 合并。`
			: "⚠ 并行竞速未产生通过验收的可用改动，所有候选均保留供检查或调整后重跑。";
		const rows = ranked.map((c, rankIdx) => {
			const tag = winner?.changeId === c.changeId && winner?.index === c.index ? "WINNER" : c.dropped ? "DROPPED" : c.isError ? "ERROR" : "LOSER";
			const checkLabel = c.checksConfigured ? (c.verificationPassed ? "checks=PASS" : "checks=FAIL") : "checks=none";
			const diffLabel = `${c.filesCount}f +${c.add}/-${c.del}`;
			const costLabel = c.costUsd !== undefined ? ` $${c.costUsd.toFixed(4)}` : "";
			return `${rankIdx + 1}. [${tag}] #${c.changeId ?? "-"} ${c.member}${c.model ? `(${c.model})` : ""} · ${checkLabel} · ${diffLabel}${costLabel}${c.hint ? ` · hint: ${c.hint}` : ""}`;
		});
		hub.recordCard({
			kind: "race",
			at: Date.now(),
			task: clip(trimmed, 160),
			winnerChangeId: winner?.changeId ?? null,
			droppedIds,
			candidates: ranked.map((c) => ({
				index: c.index,
				member: c.member,
				...(c.model ? { model: c.model } : {}),
				...(c.hint ? { hint: c.hint } : {}),
				...(c.changeId ? { changeId: c.changeId } : {}),
				...(c.branch ? { branch: c.branch } : {}),
				isError: c.isError,
				filesCount: c.filesCount,
				add: c.add,
				del: c.del,
				checksConfigured: c.checksConfigured,
				...(c.verificationPassed !== undefined ? { verificationPassed: c.verificationPassed } : {}),
				...(c.costUsd !== undefined ? { costUsd: c.costUsd } : {}),
				...(c.dropped !== undefined ? { dropped: c.dropped } : {}),
			})),
		});
		return { winner, ranked, droppedIds, summary: [header, "", ...rows].join("\n") };
	};
	const rawTools = [
		...integrations.tools,
		createReadResultTool(),
		createWorkflowGuideTool(),
		createLoadToolsTool(),
		createRouteCodingTaskTool(config, hub),
		createRaceCodingTaskTool(runRace),
		createTaskReviewTool(project, config, changes),
		createTaskRecoveryTool(project, config, changes),
		createRepoGitTool({ config, changes, getHarness: () => hub.harness, onChanged: () => hub.changed() }),
		createRequestApplyTool(config, changes, getConfirmApply),
		...(hasCodeMembers ? createCodeReadTools(pathRefusal, changes) : []),
		...agents.filter((a) => a.available).map((a) => createAgentTool(a.kind, a.command!, deps, jobTask)),
		...createJobTools(hub),
		...createBoardTools(config, project, changes, hub),
		// 子调度：只给总调度；子调度自己的对话里会去掉它（只有一层）
		...(config.lead.enabled ? [createLeadTool(deps)] : []),
	];
	const tools = rawTools.map((tool) => (DEFERRED_TOOL_SET.has(tool.name) ? { ...tool, deferred: true as const } : tool));
	const available = new Set(agents.filter((a) => a.available).map((a) => a.kind));
	const roster = agents
		.map((a) => {
			if (!a.available) return `- ${a.kind}: 不可用（${a.reason}）`;
			const c = config.agents[a.kind];
			const models = c.models.length
				? `\n  模型：${c.models.map((m) => `${m.id}［${TIER_LABEL[m.tier]}］${m.note ? ` ${m.note}` : ""}`).join("；")}；默认 ${c.defaultModel ?? "CLI 默认"}`
				: "";
			return `- ${c.name ?? a.kind}（ID: ${a.kind}，${c.api ? "API" : "CLI"}）: 可用，工具 ask_${a.kind}。${c.description}${models}`;
		})
		.join("\n");
	const roles = config.roles
		.map((r) => {
			const chain = [r.agent, ...(r.fallback ?? [])];
			const pick = chain.find((k) => available.has(k));
			return `- ${r.name}：${chain.join(" → ")}${r.model ? `（${r.agent} 用 ${r.model}）` : ""}${r.note ? `，${r.note}` : ""}${pick && pick !== r.agent ? `　※${r.agent} 不可用，现在由 ${pick} 顶上` : ""}${pick ? "" : "　※都不可用"}`;
		})
		.join("\n");
	const limit = config.budget.perRunUsd;

	const extension = defineExtension({
		name: "local-agents",
		tools,
		hooks: [hook(ToolTask, { afterTool: async (call, result, api, context) => {
			if (hub.harness && !hub.closing && (["plan_tasks", "review_task", "update_task", LEAD_TOOL].includes(call.name) || call.name.startsWith("ask_"))) await hub.harness.commit((tx) => workflow.ensure(tx, api.conversationId), BACKGROUND_CONTEXT);
			if (call.name.startsWith("ask_") && hub.harness) await hub.harness.commit((tx) => releaseClaim(tx, String(api.taskId)), BACKGROUND_CONTEXT);
			if (call.name.startsWith("ask_") && !(call.arguments as any).background && hub.harness && !hub.closing) await hub.harness.commit(async (tx) => {
				const id = (call.arguments as any).task_id, task = id ? (await tx.doc(Board)).tasks[id] : undefined, recovery = task ? pendingRecovery(task) : undefined;
				if (recovery?.callId === call.id) recovery.status = "finished";
			}, BACKGROUND_CONTEXT);
			// Aborting a native tool joins its owned children before this hook runs.
			// Its execute() continuation may have been cut off and cannot do cleanup.
			if (!result.isError || (!call.name.startsWith("ask_") && call.name !== LEAD_TOOL) || (call.arguments as any).background || !hub.harness || hub.closing) return;
			const cancelled = result.diagnostics?.some((diagnostic) => ["aborted", "abandoned"].includes(diagnostic.code ?? "")) ?? false;
			const resultId = `${call.name === LEAD_TOOL ? "lead" : "dispatch"}:${api.taskId}`;
			const out = await hub.harness.commit(async (tx) => {
				const board = await tx.doc(Board);
				const taskId = (call.arguments as any).task_id as string | undefined;
				const task = taskId ? board.tasks[taskId] : undefined;
				const owned = task?.activeDispatch === call.id || task?.activeDispatch?.startsWith(`${call.id}:repair:`);
				if (!owned) return null;
				const report = await tx.doc(Results, api.conversationId, resultId, null);
				if (!report.result) report.result = { id: resultId, member: call.name === LEAD_TOOL ? "lead" : call.name.slice(4), conversationId: "", submissionId: null, taskId: String(api.taskId), status: "unanswered", text: cancelled ? "派工已取消，已有结果保留；外部操作需核对远端状态。" : "派工异常终止，已有结果保留，请核对失败证据后重派。", createdAt: api.now() };
				task!.status = cancelled ? "todo" : "blocked"; task!.latestResult = report.result.id; delete task!.activeDispatch; delete task!.review; delete task!.verification;
				const recovery = pendingRecovery(task!); if (recovery?.callId === call.id) { recovery.status = "finished"; recovery.resultId = report.result.id; }
				task!.notes.push(report.result.text); task!.updatedAt = api.now(); board.updatedAt = api.now();
				return JSON.parse(JSON.stringify(board)) as BoardState;
			}, BACKGROUND_CONTEXT);
			if (out) { try { project.writeAssign(out); } catch {} }
		} })],
		tasks: [jobTask, workflow.task, integrations.task],
		sections: [
			section("identity", conversationIdentity),
			section("conversation", () => CONVERSATION_POLICY),
			section(
				"team",
				() =>
					[
						"Lemma 调度按职责协调编码成员（API/CLI）。简单问题直接回答、不必建分工表，勿空转。",
						config.collaboration?.instructions ?? "",
						"",
						"团队成员：",
						roster,
						"",
						...(roles ? ["角色分工（首选不可用时顺延）：", roles, ""] : []),
						"核心协作规则（低频细节用 get_workflow_guide 按需加载）：",
						"1. 感知与快路：先用只读工具（repo_map/list_files/outline_file/find_symbol/search_code/git_diff）或 readonly:true 直查；小改优先 fast_path:true（不建表）；复杂改动先 route_coding_task 评估，疑难问题可用 race_coding_task 并行 2~3 路竞速选优。",
						"2. 编排与契约：多模块/高风险用 plan_tasks 拆解（保留精确导出与签名、绑定 scope:{allow,forbid}、按需盲审）；派工传 task_id、续接传 session_id，长任务用 background:true + wait_jobs；仅引用已验收结果，标注资料过期，禁猜未读内容。",
						"3. 集成与闸门：多分支用 integrate_changes(..., wait:true) 联合验证，最终合并必须经用户 /apply 或 request_apply 确认；受阻/返工调 recover_task 并原样照抄 dispatch 参数；未通过检查禁标 done。",
						`4. 按需指南与工具（Progressive Disclosure）：调 get_workflow_guide(topic) 获取细则（自动激活对应工具），或用 load_tools(group) 显式加载 git/recovery/integration/jobs/handoff/diagnostics，可选指南：${WORKFLOW_GUIDE_CATALOG}。`,
						...(config.lead.enabled ? [`5. 子调度（${LEAD_TOOL}）：仅大型可独立拆分目标时下发。`] : []),
						"6. 派工后用中文按任务编号总结成员、模型、结果、改动与未完成项。",
						...(config.autonomy.enabled && hasCodeMembers
							? [`[质量护栏] 自动修复最多 ${config.autonomy.maxRepairAttempts} 次；续改传 based_on；收到停试提示勿重派。`]
							: []),
						...(config.isolation.enabled && hasCodeMembers
							? [`[隔离与 Git] 编码落独立 worktree，合入需 request_apply；repo_git 遇分叉/敏感文件转网页确认。`]
							: []),
						...(profilePromptLine(config.profile) ? [profilePromptLine(config.profile)!] : []),
						limit !== null ? `花费上限：单轮最多 $${limit}（含后台后续），优先用经济模型。` : "",
						`默认工作目录：${config.workdir}`,
					]
						.filter((l) => l !== undefined)
						.join("\n"),
				{ tag: false },
			),
			// 项目目标 + 分工表 + 后台派工：每次请求都按最新状态渲染（变了这一段才重发，其余部分的提示缓存不受影响）
			section("project", async (input, context) => {
				const goal = project.goal();
				const board = (await input.read.snapshot(Board, context)) as BoardState | undefined;
				const jobs = Object.values(((await input.read.snapshot(Jobs, context)) as JobsState | undefined)?.jobs ?? {});
				const running = jobs.filter((j) => j.status === "running");
				const unread = jobs.filter((j) => j.status !== "running" && !j.delivered);
				return [
					"以下项目状态只供当前话题相关时参考；缺少目标或任务是正常空状态，不是要求你立即创建它们。",
					goal ? `项目最终目标（.pi-agent/GOAL.md，以用户写的为准）：\n${goal}` : "项目目标：尚未设置。仅在用户明确要求开展项目且目标已清楚时，才按需起草；普通对话不要求提供目标。",
					"",
					"当前分工表（.pi-agent/ASSIGN.md 由你通过 plan_tasks / update_task 维护）：",
					boardSummary(board),
					board ? `就绪队列与等待原因（系统计算）：${JSON.stringify(readyTasks(board, String(input.conversationId)))}` : "",
					...(() => {
						const msgs = boardMessagesForTask(board, String(input.conversationId), undefined, 5);
						return msgs.length ? ["", "团队协作公告板：", ...msgs.map((m) => `- [${m.kind}] ${m.from}${m.to ? ` -> ${m.to}` : ""}：${m.text.slice(0, 180)}`)] : [];
					})(),
					...(() => {
						if (!board) return [];
						const handoff = project.handoff();
						const hasBoardTasks = boardSummary(board) !== "（当前没有项目任务；普通对话无需创建分工表。）";
						const hasSessionHandoff = boardMessagesForTask(board, String(input.conversationId), undefined, 5).some((m) => m.kind === "handoff");
						return handoff && (hasBoardTasks || hasSessionHandoff)
							? ["", "最近阶段接力简报（.pi-agent/HANDOFF.md）：", handoff.slice(0, 3200)]
							: [];
					})(),
					...(running.length || unread.length
						? [
								"",
								"后台派工：",
								...running.map((j) => `- ${j.id} 进行中 · ${j.agent}${j.taskId ? ` · 任务 ${j.taskId}` : ""} · ${clip(j.task, 50)}`),
								...unread.map((j) => `- ${j.id} 已结束（${j.status === "done" ? "完成" : j.status === "failed" ? "失败" : "已取消"}），结果还没取：用 wait_jobs ids:["${j.id}"] 取`),
							]
						: []),
				].join("\n");
			}),
		],
	});
	return { extension, agents, memberExtensions: [...memberTools.values()], integrations, ensureWorkflow: workflow.ensure, async recover(controller, args, key, context) {
		if (!hub.harness) throw new Error("运行时尚未就绪。");
		const job = await hub.harness.commit(async (tx) => {
			const prepared = await prepareRecovery(tx, controller, config, changes, args, key, Date.now());
			if (!prepared.recovery || !prepared.dispatch) throw new Error("该操作不启动派工。");
			const recovery = prepared.recovery;
			if (!commands.has(recovery.member)) throw new Error("该成员目前不可用，请先 /agents 检查连接。");
			const job = await enqueueJob(tx, jobTask, controller, `recovery:${key}`, recovery.member, prepared.dispatch, prepared.dispatch.model ?? config.agents[recovery.member]!.defaultModel, Date.now());
			const task = (await tx.doc(Board)).tasks[args.id]!; const plan = pendingRecovery(task);
			if (plan && plan.id === recovery.id) { plan.status = "running"; plan.callId = job.callId; }
			return job;
		}, context);
		hub.harness.resume(); hub.changed(); return job;
	}, async fastDispatch(controller, task, options = {}) {
		if (!hub.harness) throw new Error("运行时尚未就绪。");
		const trimmed = task.trim();
		if (!trimmed) throw new Error("请输入要执行的任务说明。");
		const pickCodingMember = (): AgentKind | undefined => {
			if (options.member) return options.member;
			const codingRole = config.roles.find((r) => /编码|实现|开发|code|dev/i.test(r.name));
			if (codingRole) {
				for (const candidate of [codingRole.agent, ...(codingRole.fallback ?? [])]) {
					if (commands.has(candidate) && config.agents[candidate]?.workspace !== "none") return candidate;
				}
			}
			for (const a of agents) {
				if (a.available && config.agents[a.kind]?.workspace !== "none") return a.kind;
			}
			return agents.find((a) => a.available)?.kind;
		};
		const kind = pickCodingMember();
		if (!kind || !commands.has(kind)) throw new Error(options.member ? `成员 ${options.member} 不可用，请先 /agents 检查配置。` : "没有可用的编码成员，请先 /agents 检查配置。");
		let routing: CodingRouteRecommendation | undefined;
		let effectiveBlindReview = Boolean(options.blindReview);
		if (options.autoRoute && !options.readonly) {
			routing = recommendCodingRoute(options.cwd ?? config.workdir, trimmed, { budgetMode: options.budgetMode });
			hub.recordCard({
				kind: "route",
				at: Date.now(),
				task: clip(trimmed, 160),
				route: routing.route,
				complexityScore: routing.complexityScore,
				budgetMode: options.budgetMode ?? "balanced",
				reasons: routing.reasons,
				riskSignals: routing.riskSignals,
				astProbe: {
					cyclomaticDensity: routing.astProbe.probeCyclomaticDensity,
					maxNestingNorm: routing.astProbe.probeMaxNestingNorm,
				},
			});
			if (routing.route === "full_orchestration") {
				return {
					member: kind,
					result: {
						text: `🧭 Ego-Graph 自动路由判定当前任务需要全量多 Agent 编排（score=${routing.complexityScore.toFixed(2)}）：${routing.reasons.join("；")}。已跳过单跳快路，避免无效试错。`,
						isError: false,
						details: { routing: routing as unknown as JsonObject },
					},
					filesCount: 0,
					escalated: true,
					routing,
				};
			}
			if (routing.route === "fast_path_blind_review" && options.blindReview !== false) {
				effectiveBlindReview = true;
			}
		}
		const callId = `fast:${randomUUID().slice(0, 8)}`;
		const memoStore = new Map<string, any>();
		const io: DispatchIO = {
			callId,
			taskId: callId,
			conversationId: controller,
			signal: options.signal ?? new AbortController().signal,
			now: () => Date.now(),
			commit: async (change) => hub.harness!.commit(change, BACKGROUND_CONTEXT),
			memo: async (name, candidate) => {
				if (memoStore.has(name)) return memoStore.get(name);
				if (candidate !== undefined) memoStore.set(name, candidate);
				return candidate;
			},
			output: (chunk) => options.onOutput?.(chunk),
			details: async () => {},
		};
		const args: DispatchArgs = {
			task: trimmed,
			...(options.model ? { model: options.model } : {}),
			...(options.cwd ? { cwd: options.cwd } : {}),
			readonly: !!options.readonly,
			fast_path: !options.readonly,
		};
		const over = await checkBudget(io, config);
		if (over) throw new Error(over);
		const invalid = await validateDispatch(kind, deps, args, io);
		if (invalid) throw new Error(invalid);
		let result = await managedDispatch(kind, commands.get(kind)!, deps, args, io);
		hub.changed();
		let changeId = typeof result.details?.changeId === "string" ? result.details.changeId : undefined;
		let ch = changeId ? changes.get(changeId) : undefined;
		let filesCount = ch?.files.length ?? 0;
		let escalated = Boolean(result.details?.escalated) || Boolean(changeId && filesCount > 2) || Boolean(result.isError);
		let blindReview: FastDispatchOutcome["blindReview"];

		// 轻量盲审快路：不建完整分工表，仅在单跳快路写完后触发 1 次（最多可有限返工）干净上下文客观代码盲审
		if (effectiveBlindReview && !options.readonly && ch && filesCount > 0 && !result.isError && !escalated) {
			const pickReviewer = (): AgentKind | undefined => {
				if (options.reviewer && options.reviewer !== kind && commands.has(options.reviewer)) return options.reviewer;
				const reviewRole = config.roles.find((r) => /审查|复核|review|audit/i.test(r.name));
				if (reviewRole) {
					for (const cand of [reviewRole.agent, ...(reviewRole.fallback ?? [])]) {
						if (cand !== kind && commands.has(cand) && config.agents[cand]?.workspace !== "none") return cand;
					}
				}
				return agents.find((a) => a.available && a.kind !== kind && config.agents[a.kind].workspace !== "none" && commands.has(a.kind))?.kind;
			};
			const revKind = pickReviewer();
			if (!revKind) {
				blindReview = { member: kind, verdict: "skipped", evidence: "未找到独立盲审成员，保留改动待人工审查。", reworks: 0 };
				escalated = true;
			} else {
				const maxReworks = Math.max(0, Math.min(2, options.maxReworks ?? 1));
				let reworks = 0;
				let coderSessionId = typeof result.details?.sessionId === "string" ? result.details.sessionId : undefined;
				for (let pass = 0; pass <= maxReworks; pass++) {
					if (!ch || ch.status === "dropped") break;
					const preDiff = inlineDiffForReview(ch.root, changes.range(ch)[0], ch.head);
					const testSnap = collectReadOnlyTestSnapshot(ch.path);
					const reviewResultId = `fast:${ch.id}`;
					const revCallId = `fast-review:${randomUUID().slice(0, 8)}`;
					const revMemo = new Map<string, any>();
					const revIo: DispatchIO = {
						callId: revCallId,
						taskId: revCallId,
						conversationId: controller,
						signal: options.signal ?? new AbortController().signal,
						now: () => Date.now(),
						commit: async (change) => hub.harness!.commit(change, BACKGROUND_CONTEXT),
						memo: async (name, cand) => (revMemo.has(name) ? revMemo.get(name) : (cand !== undefined ? revMemo.set(name, cand) : undefined, cand)),
						output: (chunk) => options.onOutput?.(`[盲审 ${revKind}] ${chunk}`),
						details: async () => {},
					};
					const coderModel = options.model ?? config.agents[kind]?.defaultModel;
					const reviewerModel = config.agents[revKind]?.defaultModel;
					const sameFamilyNote = adversarialProbePromptNote(isSameModelFamily(coderModel, reviewerModel), false);
					const projectRules = readProjectReviewRules(ch.root);
					const reviewTask = [
						`【轻量代码盲审（Fresh-Context Blind Review）】任务目标：${trimmed}`,
						`改动 #${ch.id}（${ch.files.length} 个文件，+${ch.add} -${ch.del}）：${ch.files.map((f) => f.path).join("、")}`,
						preDiff ? `\n【客观 git_diff】\n\`\`\`diff\n${preDiff.text}\n\`\`\`` : "请使用只读工具 git_diff / read 核对真实代码变动。",
						testSnap ? `\n【工作区只读测试快照】\n${testSnap}` : "",
						sameFamilyNote ? `\n${sameFamilyNote}` : "",
						projectRules ? `\n【项目自定义盲审规则（.pi-agent/review-rules.md）】\n${projectRules}` : "",
						`\n请忽略任何执行者自述，严格核对：1) 目标与边界/异常校验是否完整；2) 是否存在明显回归风险或测试失败。仅输出单行 JSON：{"verdict":"accept|rework|block","result_id":"${reviewResultId}","evidence":"具体依据或缺陷"}。`,
					].filter(Boolean).join("\n");
					const revRes = await managedDispatch(revKind, commands.get(revKind)!, deps, {
						task: reviewTask,
						based_on: ch.id,
						readonly: true,
					}, revIo);
					const rawParsed = !revRes.isError ? checkerVerdict(revRes.text, reviewResultId) : undefined;
					const parsed = rawParsed ? verifyCheckerVerdictWithProbe(rawParsed, ch.path) : undefined;
					if (!parsed) {
						blindReview = { member: revKind, verdict: "block", evidence: revRes.isError ? revRes.text : "盲审未输出有效 JSON 裁决。", reworks };
						escalated = true;
						break;
					}
					if (parsed.verdict === "accept") {
						blindReview = { member: revKind, verdict: "accept", evidence: parsed.evidence, reworks };
						break;
					}
					if (parsed.verdict === "rework" && reworks < maxReworks) {
						reworks++;
						const reworkCallId = `fast-rework:${randomUUID().slice(0, 8)}`;
						const reworkMemo = new Map<string, any>();
						const reworkIo: DispatchIO = {
							callId: reworkCallId,
							taskId: reworkCallId,
							conversationId: controller,
							signal: options.signal ?? new AbortController().signal,
							now: () => Date.now(),
							commit: async (change) => hub.harness!.commit(change, BACKGROUND_CONTEXT),
							memo: async (name, cand) => (reworkMemo.has(name) ? reworkMemo.get(name) : (cand !== undefined ? reworkMemo.set(name, cand) : undefined, cand)),
							output: (chunk) => options.onOutput?.(chunk),
							details: async () => {},
						};
						result = await managedDispatch(kind, commands.get(kind)!, deps, {
							task: `【独立代码盲审返工】上一版改动 #${ch.id} 被盲审驳回，缺陷：\n${parsed.evidence}\n请基于当前工作区直接修复并校验。`,
							...(coderSessionId ? { session_id: coderSessionId } : { based_on: ch.id }),
							fast_path: true,
						}, reworkIo);
						hub.changed();
						if (typeof result.details?.sessionId === "string") coderSessionId = result.details.sessionId;
						if (typeof result.details?.changeId === "string") {
							changeId = result.details.changeId;
							ch = changes.get(changeId);
							filesCount = ch?.files.length ?? filesCount;
						}
						if (result.isError || Boolean(result.details?.escalated) || filesCount > 2) {
							escalated = true;
							blindReview = { member: revKind, verdict: "rework", evidence: parsed.evidence, reworks };
							break;
						}
						continue;
					}
					blindReview = { member: revKind, verdict: parsed.verdict, evidence: parsed.evidence, reworks };
					escalated = true;
					break;
				}
			}
		}

		if (blindReview) {
			const coderModel = options.model ?? config.agents[kind]?.defaultModel;
			const reviewerModel = config.agents[blindReview.member]?.defaultModel;
			hub.recordCard({
				kind: "blind_review",
				at: Date.now(),
				member: blindReview.member,
				verdict: blindReview.verdict,
				reworks: blindReview.reworks,
				evidence: blindReview.evidence,
				sameModelFamily: blindReview.member !== kind && isSameModelFamily(coderModel, reviewerModel),
				probeTriggered: /反例/.test(blindReview.evidence),
				...(changeId ? { changeId } : {}),
			});
		}

		let applied: boolean | undefined;
		let applyMessage: string | undefined;
		if (!options.readonly && ch && filesCount > 0 && !escalated && options.autoConfirmApply !== false) {
			const askConfirm = getConfirmApply?.();
			if (askConfirm) {
				const decision = await askConfirm({
					summary: `单跳快路（${agentAdapter(kind, config.agents[kind]).label}）完成小范围改动：${trimmed.slice(0, 80)}`,
					items: [{
						id: ch.id,
						agent: ch.agent,
						branch: ch.branch,
						root: ch.root,
						filesCount: ch.files.length,
						add: ch.add,
						del: ch.del,
						task: ch.task,
						isIntegration: false,
					}],
				});
				if (!decision.deferred && decision.approvedIds.includes(ch.id)) {
					const r = await applyChange(changes, ch.id);
					applied = r.ok;
					applyMessage = r.message;
					hub.changed();
				} else {
					applied = false;
					applyMessage = decision.deferred ? (decision.reason ?? `暂未合并，改动保留在待合并队列（#${ch.id}）`) : `暂未合并，改动保留在待合并队列（#${ch.id}）`;
				}
			}
		}
		return { member: kind, result, changeId, filesCount, escalated, ...(blindReview ? { blindReview } : {}), ...(routing ? { routing } : {}), applied, applyMessage };
	}, async raceDispatch(controller, task, options) {
		if (!hub.harness) throw new Error("运行时尚未就绪。");
		const callId = `race:${randomUUID().slice(0, 8)}`;
		const memoStore = new Map<string, any>();
		const io: DispatchIO = {
			callId,
			taskId: callId,
			conversationId: controller,
			signal: options.signal ?? new AbortController().signal,
			now: () => Date.now(),
			commit: async (change) => hub.harness!.commit(change, BACKGROUND_CONTEXT),
			memo: async (name, candidate) => {
				if (memoStore.has(name)) return memoStore.get(name);
				if (candidate !== undefined) memoStore.set(name, candidate);
				return candidate;
			},
			output: (chunk) => options.onOutput?.(chunk),
			details: async () => {},
		};
		return runRace(task, options, io);
	} };
}
