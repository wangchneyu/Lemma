// Pi 风格玻璃箱上下文透视（/context）与会话树分叉/回退（/fork、/rewind）核心逻辑。
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, EntryId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { Board, boardTasks, type BoardState, type ProjectFiles } from "./board.ts";
import type { ChangeStore } from "./changes.ts";
import type { AppConfig } from "./config.ts";
import { RunBudget } from "./dispatch.ts";
import { toViewItem } from "./view.ts";

export const CONTEXT_LENS_SCHEMA = "lemma.context.v1" as const;

export interface ContextLensSnapshot {
	schema: typeof CONTEXT_LENS_SCHEMA;
	conversationId: string;
	model: string;
	profile: string;
	tools: {
		activeCount: number;
		deferredCount: number;
		activeNames: string[];
		deferredNames: string[];
	};
	projectDocs: {
		goalChars: number;
		boardTasks: number;
		handoffChars: number;
	};
	transcript: {
		activeEntries: number;
		messageCount: number;
		userTurns: number;
		assistantTurns: number;
		toolResults: number;
		estimatedTokens: number;
		hasResetOrCompactionHead: boolean;
		headKind?: string;
	};
	cache: {
		inputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		outputTokens: number;
		hitRate: number | null;
		spentUsd: number;
		limitUsd: number | null;
	};
	pendingChanges: Array<{
		id: string;
		agent: string;
		branch: string;
		status: string;
		add: number;
		del: number;
	}>;
}

export interface ForkTargetResolution {
	entryId: EntryId;
	entryNum: number;
	preview: string;
}

function estimateCharsOfMessage(msg: unknown): number {
	if (!msg || typeof msg !== "object") return 0;
	try {
		return JSON.stringify(msg).length;
	} catch {
		return 0;
	}
}

/** 采集当前总控对话的完整上下文构成、工具激活状态、缓存命中率与待合并改动 */
export async function inspectConversationContext(input: {
	conversation: Conversation;
	harness: Harness;
	project: ProjectFiles;
	changes: ChangeStore;
	config: AppConfig;
	context: Context;
}): Promise<ContextLensSnapshot> {
	const { conversation, harness, project, changes, config, context } = input;
	const [agent, ctxView, usage, budgetDoc, boardDoc] = await Promise.all([
		conversation.agent(context),
		conversation.context(context),
		harness.usage(context).catch(() => undefined) as Promise<any>,
		harness.snapshot(RunBudget, context).catch(() => undefined) as Promise<{ spent?: number } | undefined>,
		harness.snapshot(Board, context).catch(() => undefined) as Promise<BoardState | undefined>,
	]);

	const activeNames = agent.tools.map((t) => t.name);
	const deferredNames = agent.deferred.map((t) => t.name);
	const model = agent.model ? `${agent.model.provider}/${agent.model.modelId}` : config.orchestrator.modelId;

	let userTurns = 0;
	let assistantTurns = 0;
	let toolResults = 0;
	let totalChars = 0;
	for (const msg of ctxView.messages as any[]) {
		if (msg?.role === "user") userTurns++;
		else if (msg?.role === "assistant") assistantTurns++;
		else if (msg?.role === "toolResult") toolResults++;
		totalChars += estimateCharsOfMessage(msg);
	}

	const models = Object.entries<any>(usage?.models ?? {}).filter(([m]) => !m.startsWith("member-"));
	const inputTokens = models.reduce((s, [, u]) => s + Number(u?.input ?? 0), 0);
	const cacheReadTokens = models.reduce((s, [, u]) => s + Number(u?.cacheRead ?? 0), 0);
	const cacheWriteTokens = models.reduce((s, [, u]) => s + Number(u?.cacheWrite ?? 0), 0);
	const outputTokens = models.reduce((s, [, u]) => s + Number(u?.output ?? 0), 0);
	const denom = inputTokens + cacheReadTokens;
	const hitRate = cacheReadTokens > 0 && denom > 0 ? Math.round((cacheReadTokens / denom) * 100) : null;

	const goalChars = project.goal()?.length ?? 0;
	const handoffChars = project.handoff()?.length ?? 0;
	const activeBoardTasks = boardTasks(boardDoc).filter(
		(t) => t.status !== "dropped" && (!t.controllerId || t.controllerId === String(conversation.id)),
	).length;

	const pendingChanges = changes
		.list()
		.filter((ch) => ch.status === "pending" || ch.status === "conflict")
		.slice(0, 8)
		.map((ch) => ({
			id: ch.id,
			agent: ch.agent,
			branch: ch.branch,
			status: ch.status,
			add: ch.add,
			del: ch.del,
		}));

	return {
		schema: CONTEXT_LENS_SCHEMA,
		conversationId: String(conversation.id),
		model,
		profile: config.profile ?? "economy",
		tools: {
			activeCount: activeNames.length,
			deferredCount: deferredNames.length,
			activeNames,
			deferredNames,
		},
		projectDocs: {
			goalChars,
			boardTasks: activeBoardTasks,
			handoffChars,
		},
		transcript: {
			activeEntries: ctxView.entries.length,
			messageCount: ctxView.messages.length,
			userTurns,
			assistantTurns,
			toolResults,
			estimatedTokens: Math.ceil(totalChars / 3.5),
			hasResetOrCompactionHead: Boolean(ctxView.head),
			...(ctxView.head ? { headKind: ctxView.head.kind } : {}),
		},
		cache: {
			inputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			outputTokens,
			hitRate,
			spentUsd: Number((budgetDoc?.spent ?? 0).toFixed(4)),
			limitUsd: config.budget.perRunUsd,
		},
		pendingChanges,
	};
}

/** 将上下文透视快照渲染为克制、直观的 Pi 风格终端面板 */
export function formatContextLens(snap: ContextLensSnapshot, opts?: { plain?: boolean }): string {
	const c = opts?.plain
		? { cyan: (s: string) => s, dim: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s }
		: {
				cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
				dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
				green: (s: string) => `\x1b[32m${s}\x1b[0m`,
				yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
			};
	const fmtNum = (n: number) => n.toLocaleString("en-US");
	const cacheLine =
		snap.cache.hitRate !== null
			? `${c.green(`${snap.cache.hitRate}%`)}（读缓存 ${fmtNum(snap.cache.cacheReadTokens)} / 新输入 ${fmtNum(snap.cache.inputTokens)} / 写缓存 ${fmtNum(snap.cache.cacheWriteTokens)}）`
			: `尚无缓存命中数据（新输入 ${fmtNum(snap.cache.inputTokens)} / 输出 ${fmtNum(snap.cache.outputTokens)}）`;
	const budgetText =
		snap.cache.limitUsd !== null
			? `$${snap.cache.spentUsd.toFixed(4)} / $${snap.cache.limitUsd.toFixed(2)}`
			: `$${snap.cache.spentUsd.toFixed(4)}（无上限）`;
	const changesText = snap.pendingChanges.length
		? `${snap.pendingChanges.length} 项（${snap.pendingChanges.slice(0, 3).map((ch) => `#${ch.id} +${ch.add}/-${ch.del}`).join("、")}${snap.pendingChanges.length > 3 ? "…" : ""}）`
		: "0 项";
	const headTag = snap.transcript.hasResetOrCompactionHead ? ` · 锚点=${snap.transcript.headKind}` : "";
	return [
		c.cyan("┌─ [上下文透视 /context] ───────────────────────────────────"),
		`│ 会话：CID:${snap.conversationId} · model=${snap.model} · profile=${snap.profile}`,
		`│ 工具：常驻 ${snap.tools.activeCount} 个 · 延迟待载 ${snap.tools.deferredCount} 个${snap.tools.deferredCount ? "（不占首轮 Prefix）" : ""}`,
		`│ 项目：GOAL.md ${fmtNum(snap.projectDocs.goalChars)} 字 · 分工 ${snap.projectDocs.boardTasks} 项 · HANDOFF.md ${fmtNum(snap.projectDocs.handoffChars)} 字`,
		`│ 对话：活跃 ${snap.transcript.activeEntries} 条（用户 ${snap.transcript.userTurns} · 总控 ${snap.transcript.assistantTurns} · 工具结果 ${snap.transcript.toolResults}${headTag}）≈ ${fmtNum(snap.transcript.estimatedTokens)} tok`,
		`│ 缓存：${cacheLine}`,
		`│ 费用：${budgetText} · 待合并改动：${changesText}`,
		c.dim("│ 提示：/fork 从当前或指定节点分叉探索 · /rewind [轮数] 无损回退上下文 · /handoff 里程碑接力"),
		c.cyan("└──────────────────────────────────────────────────────────"),
	].join("\n");
}

function previewEntry(entry: EntryRecord): string {
	const item = toViewItem(entry);
	if (!item) return `${entry.kind} #${entry.id}`;
	if (item.type === "user") return `[用户] ${item.text.replace(/\s+/g, " ").trim().slice(0, 80)}`;
	if (item.type === "assistant") return `[总控] ${(item.text || "(工具调用)").replace(/\s+/g, " ").trim().slice(0, 80)}`;
	if (item.type === "tool") return `[工具:${item.name}] ${item.text.replace(/\s+/g, " ").trim().slice(0, 60)}`;
	return `${entry.kind} #${entry.id}`;
}

/**
 * 解析 /fork 或 /rewind 的目标 EntryId（基于当前会话可见历史，正序排列）：
 * - 显式指定 atEntryId：精准匹配该条目；
 * - 指定 rewindTurns >= 1：回退最近 N 个用户轮次，落点在倒数第 N 条用户消息之前的最后一条条目；
 * - 默认：落点在当前最新条目（从此刻起分叉新分支）。
 */
export function resolveForkEntryId(
	entries: readonly EntryRecord[],
	opts?: { rewindTurns?: number; atEntryId?: number },
): ForkTargetResolution | undefined {
	if (!entries.length) return undefined;
	const sorted = [...entries].sort((a, b) => Number(a.id) - Number(b.id));

	if (opts?.atEntryId !== undefined) {
		const hit = sorted.find((e) => Number(e.id) === opts.atEntryId);
		if (!hit) return undefined;
		return { entryId: hit.id, entryNum: Number(hit.id), preview: previewEntry(hit) };
	}

	if (opts?.rewindTurns !== undefined && opts.rewindTurns > 0) {
		const userIndices: number[] = [];
		for (let i = 0; i < sorted.length; i++) {
			if (sorted[i]!.kind === "pi.user") userIndices.push(i);
		}
		if (!userIndices.length) return undefined;
		const cutIdx = userIndices.length - opts.rewindTurns;
		if (cutIdx <= 0) {
			// 最多回退到第一条条目之前无法 fork 时，锚定到第一条之前的可见条目不可用 -> 返回 undefined 提示改用 /new
			return undefined;
		}
		const targetIndex = userIndices[cutIdx]! - 1;
		if (targetIndex < 0) return undefined;
		const target = sorted[targetIndex]!;
		return { entryId: target.id, entryNum: Number(target.id), preview: previewEntry(target) };
	}

	const latest = sorted.at(-1)!;
	return { entryId: latest.id, entryNum: Number(latest.id), preview: previewEntry(latest) };
}
