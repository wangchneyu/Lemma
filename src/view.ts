// 把 Pi Durable 的条目和 pi.live 文档转换成前端直接能渲染的简单 JSON。
import type { EntryRecord } from "@earendil-works/pi-durable";
import { JOB_REPORT_ENTRY } from "./jobs.ts";

export const WORKBENCH_TURN_ENTRY = "lemma.workbench.turn";

export type ViewItem =
	| { id: number; type: "user"; text: string; at?: number }
	| {
			id: number;
			type: "assistant";
			text: string;
			toolCalls: { id: string; name: string; args: Record<string, unknown> }[];
			error?: string;
			stopReason?: string;
			at?: number;
	  }
	| { id: number; type: "tool"; callId: string; name: string; text: string; isError: boolean; details?: unknown; at?: number }
	| { id: number; type: "divider"; label: string }
	/** 后台派工的结果发回总调度 */
	| { id: number; type: "job"; job: string; agent: string; status: string; text: string; at?: number }
	/** 工作台快路 / 智能路由 / 并行竞速持久化回合 */
	| {
			id: number;
			type: "workbench";
			mode: string;
			task: string;
			answer: string;
			member?: string;
			changeId?: string;
			route?: string;
			blindReview?: { member: string; verdict: string; reworks: number; evidence: string };
			race?: { winnerChangeId: string | null; candidatesCount: number; droppedCount: number };
			isError?: boolean;
			at?: number;
	  };

export interface ViewLive {
	busy: boolean;
	turns: number;
	partial: string;
	retry?: { at: number; error: string };
	tools: { callId: string; name: string; status: string; output: string; details?: unknown }[];
	runFailure?: { reason: string; detail?: string };
	/** 收件箱里还没放进对话的输入：插话（这一轮工具做完后放入）和排队（这一轮结束后处理） */
	inbox: { mode: "steer" | "followUp"; text: string }[];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: any) => b?.type === "text")
		.map((b: any) => String(b.text ?? ""))
		.join("");
}

export function toViewItem(entry: EntryRecord): ViewItem | undefined {
	const id = Number(entry.id);
	const message = entry.model?.[0] as any;
	switch (entry.kind) {
		case "pi.user":
			return { id, type: "user", text: textOf(message?.content), at: message?.timestamp };
		case "pi.assistant": {
			const blocks: any[] = message?.content ?? [];
			const failed = message?.stopReason === "error" || message?.stopReason === "aborted";
			return {
				id,
				type: "assistant",
				text: textOf(blocks),
				toolCalls: blocks
					.filter((b) => b.type === "toolCall")
					.map((b) => ({ id: String(b.id), name: String(b.name), args: (b.arguments ?? {}) as Record<string, unknown> })),
				error: failed ? (message?.errorMessage ?? (message?.stopReason === "aborted" ? "已中止" : "出错")) : undefined,
				stopReason: message?.stopReason,
				at: message?.timestamp,
			};
		}
		case "pi.tool-result":
			return {
				id,
				type: "tool",
				callId: String(message?.toolCallId ?? ""),
				name: String(message?.toolName ?? ""),
				text: textOf(message?.content),
				isError: !!message?.isError,
				details: message?.details,
				at: message?.timestamp,
			};
		case JOB_REPORT_ENTRY: {
			const data = (entry as any).data ?? {};
			return { id, type: "job", job: String(data.job ?? ""), agent: String(data.agent ?? ""), status: String(data.status ?? ""), text: textOf(message?.content), at: message?.timestamp };
		}
		case WORKBENCH_TURN_ENTRY: {
			const data = (entry as any).data ?? {};
			return {
				id,
				type: "workbench",
				mode: String(data.mode ?? "fast"),
				task: String(data.task ?? ""),
				answer: String(data.answer ?? ""),
				...(data.member ? { member: String(data.member) } : {}),
				...(data.changeId ? { changeId: String(data.changeId) } : {}),
				...(data.route ? { route: String(data.route) } : {}),
				...(data.blindReview ? { blindReview: data.blindReview } : {}),
				...(data.race ? { race: data.race } : {}),
				...(data.isError ? { isError: true } : {}),
				at: typeof data.at === "number" ? data.at : undefined,
			};
		}
		case "pi.reset":
			return { id, type: "divider", label: "新的上下文" };
		case "pi.compaction":
			return { id, type: "divider", label: "较早的对话已压缩为摘要" };
		default:
			return undefined;
	}
}

/** 一次派工（一个 ask_* 工具调用）从发出到结束的汇总 */
export interface Dispatch {
	/** 唯一键：发出派工的消息 id + callId（callId 本身不保证跨运行唯一） */
	key: string;
	callId: string;
	agent: string;
	task: string;
	/** 调用时传入的 session_id（续接） */
	resume: string | null;
	at?: number;
	/** 发出派工的那条总调度消息 */
	entryId?: number;
	/** open：还没有结果（正在执行，或进程中断后还没续上） */
	status: "open" | "done" | "error" | "aborted" | "interrupted";
	endAt?: number;
	resultEntryId?: number;
	durationMs?: number;
	cost?: number;
	sessionId?: string;
	cwd?: string;
	exitCode?: number | null;
	preview?: string;
	/** 实际用的模型（CLI 报告的，或派工时选的） */
	model?: string;
	/** 花费是按单价估算的（CLI 没自报） */
	costEstimated?: boolean;
	/** 隔离派工的改动编号 */
	changeId?: string;
	/** 只读免隔离派工 */
	readonly?: boolean;
	/** 单跳快路派工 */
	fastPath?: boolean;
	/** 快路改动超范围已自动升级 */
	escalated?: boolean;
	/** 基于哪次改动开工 */
	basedOn?: string;
	/** 分工表任务 */
	taskId?: string;
	/** 后台派工的编号（background: true） */
	job?: string;
	/** 由哪个子调度派出（子调度那次调用的键）；总调度直接派的没有 */
	lead?: string;
}

/** 解析工具结果：去掉末尾的 [agent: … | 耗时: … | 花费: …]，识别 Pi Durable 写入的 <harness> 说明 */
export function parseToolResult(text: string, isError: boolean, details: any) {
	let body = text;
	const meta: Record<string, string> = {};
	const footer = text.match(/\n*\[(agent: [^\]]+)\]\s*$/);
	if (footer) {
		body = text.slice(0, footer.index);
		for (const part of footer[1]!.split("|")) {
			const [k, ...v] = part.split(":");
			meta[k!.trim()] = v.join(":").trim();
		}
	}
	let status: Dispatch["status"] = isError ? "error" : "done";
	const harness = text.match(/<harness>([\s\S]*?)<\/harness>\s*$/);
	if (harness) {
		const note = harness[1]!;
		if (/aborted/i.test(note)) status = "aborted";
		else if (/interrupted/i.test(note)) status = "interrupted";
		body = note
			.split("\n")
			.map((l) => l.trim().replace(/^\[(error|info|warning)\]\s*/, ""))
			.filter(Boolean)
			.join("\n");
	}
	const seconds = meta["耗时"] ? Number.parseFloat(meta["耗时"]) : undefined;
	const cost = meta["花费"] ? Number.parseFloat(meta["花费"].replace("$", "")) : undefined;
	return {
		status,
		body: body.trim(),
		sessionId: (details?.sessionId as string | undefined) ?? meta["session_id"],
		durationMs: (details?.durationMs as number | undefined) ?? (seconds !== undefined ? seconds * 1000 : undefined),
		cost: Number.isFinite(cost) ? cost : undefined,
		cwd: details?.cwd as string | undefined,
		exitCode: details?.exitCode as number | null | undefined,
	};
}

export function toViewLive(live: any, inbox?: any): ViewLive {
	const partialBlocks = live?.generation?.message?.content;
	return {
		busy: live?.run !== undefined,
		turns: Number(live?.run?.turns ?? 0),
		partial: textOf(partialBlocks),
		retry: live?.generation?.retry,
		tools: (live?.tools ?? []).map((t: any) => ({
			callId: String(t.callId),
			name: String(t.name),
			status: String(t.status),
			output: String(t.output ?? ""),
			details: t.details,
		})),
		runFailure: live?.runFailure ? { reason: String(live.runFailure.reason), detail: live.runFailure.detail } : undefined,
		inbox: (inbox?.items ?? [])
			.filter((i: any) => i.mode === "steer" || i.mode === "followUp")
			// content 通常就是字符串；也兼容内容块数组和 { content } 的形式
			.map((i: any) => ({ mode: i.mode, text: typeof i.content === "string" ? i.content : textOf(i.content?.content ?? i.content) })),
	};
}

/** 提取最近若干轮用户与总控的非空对话原文（跳过历史阶段接力信封，避免递归嵌套） */
export function extractVerbatimTail(
	entries: readonly EntryRecord[],
	maxTurns = 6,
	maxCharsPerTurn = 360,
): Array<{ role: "user" | "assistant"; text: string }> {
	const sorted = [...entries].sort((a, b) => Number(a.id) - Number(b.id));
	const out: Array<{ role: "user" | "assistant"; text: string }> = [];
	for (const entry of sorted) {
		const item = toViewItem(entry);
		if (!item || (item.type !== "user" && item.type !== "assistant")) continue;
		const text = item.text.trim();
		if (!text || text.startsWith("【里程碑阶段接力】")) continue;
		out.push({ role: item.type, text: text.slice(0, maxCharsPerTurn) });
	}
	return out.slice(-maxTurns);
}
