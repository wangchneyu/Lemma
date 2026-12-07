// 项目的共同目标 + 分工表。
// - GOAL.md：最终目标、验收标准、约束。以文件为准（人写，AI 读；没有时总调度可以起草，标明待确认）。
// - 分工表：以 Pi Durable 里的数据为准（总调度通过工具维护，和派工在同一个事务里），
//   每次变化后写出 .pi-agent/ASSIGN.md 给人和任何 AI 看。ASSIGN.md 由 AI 写；有人手动改过时不覆盖，先另存。
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";
import type { AcceptanceCheck, TaskVerification } from "./acceptance.ts";
import { formatScopeSummary, type TaskScope } from "./scope.ts";

export type TaskStatus = "todo" | "doing" | "review" | "done" | "blocked" | "dropped";
export type IntegrityMode = "fast" | "standard" | "strict";
export type BoardMessageKind = "contract" | "handoff" | "review" | "blocker";
export type BoardMessage = {
	id: string;
	controllerId?: string;
	taskId?: string;
	from: string;
	to?: string;
	kind: BoardMessageKind;
	text: string;
	at: number;
};

export type BoardTask = {
	/** Controller that planned this task; omitted in legacy boards. */
	controllerId?: string;
	/** Integrity preset controlling review/challenger strictness. */
	mode?: IntegrityMode;
	/** Explicit opt-in: the Durable coordinator may dispatch this task when dependencies are accepted. */
	automation?: { member: string; model?: string; maxReworks: number; escalateTo?: { member: string; model?: string } };
	/** Auto-escalation record when Monitor reassigns a stuck/looping task to a stronger member. */
	escalated?: { from: string; to: string; model?: string; reason: string; at: number };
	/** Independent checker, locked after the first dispatch. */
	reviewer?: { member: string; model?: string; blind?: boolean };
	/** Adversarial tester that probes edge cases before final acceptance. */
	challenger?: { member: string; model?: string };
	challenge?: { sourceResultId: string; sourceChangeId?: string; sourceHead?: string; resultId?: string; jobId?: string; member: string; status: "running" | "passed" | "rework" | "blocked" | "failed"; evidence?: string; at: number };
	/** Enforced file path contract (allow/forbid) for code changes on this task. */
	scope?: TaskScope;
	checksByMember?: { sourceResultId: string; sourceChangeId?: string; sourceHead?: string; resultId?: string; jobId?: string; member: string; status: "running" | "accepted" | "rework" | "blocked" | "failed"; evidence?: string; at: number }[];
	workflowJobs?: { jobId: string; kind: "execute" | "review"; sourceResultId?: string }[];
	integrationId?: string;
	lastAttempt?: { callId: string; controllerId: string; dispatchTaskId: string; member: string; task: string; cwd?: string; model?: string; sessionId?: string; changeId?: string; structured?: boolean; inputs?: { result_id: string; field?: string; offset?: number; limit?: number }[] };
	recoveries?: { id: string; controllerId: string; action: "resume" | "reassign" | "supply"; member: string; note: string; fromResult: string | null; reviewEvidence?: string; sessionId?: string; basedOn?: string; cwd?: string; model?: string; status: "prepared" | "running" | "finished" | "cancelled"; at: number; callId?: string; cancelledByCall?: string; resultId?: string; previousStatus: TaskStatus; originalTask: string; originalInputs?: { result_id: string; field?: string; offset?: number; limit?: number }[]; structured?: boolean }[];
	id: string;
	title: string;
	detail?: string;
	/** 角色：架构 / 设计 / 编码 / 审查……（配置里的 roles） */
	role?: string;
	/** 负责的成员 ID（自定义 API 角色或 CLI 成员） */
	owner?: string;
	status: TaskStatus;
	deps: string[];
	/** 属于哪项上级任务（子调度拆出的子任务） */
	parent?: string;
	/** 验收标准：做到什么程度算完成 */
	acceptance?: string;
	checks?: AcceptanceCheck[];
	latestResult?: string;
	/** Durable dispatch ownership; only that dispatch may settle this attempt. */
	activeDispatch?: string;
	verification?: TaskVerification;
	review?: { resultId: string; verdict: "accepted" | "rework" | "blocked"; evidence: string; at: number };
	notes: string[];
	/** 关联的派工（callId）和改动编号 */
	dispatches: string[];
	changes: string[];
	createdAt: number;
	updatedAt: number;
};

export type BoardState = {
	tasks: Record<string, BoardTask>;
	order: string[];
	nextId: number;
	updatedAt: number;
	/** Verbatim triggering user request captured on first task plan when GOAL.md is absent, preventing telephone-game spec distortion. */
	originPrompt?: string;
	messages?: BoardMessage[];
};

export const Board = defineDoc<BoardState>({
	kind: "pi-agent.board",
	version: 1,
	scope: "session",
	initial: () => ({ tasks: {}, order: [], nextId: 1, updatedAt: 0 }),
	checkpointWhen: () => false,
});

export const STATUS_LABEL: Record<TaskStatus, string> = {
	todo: "待办",
	doing: "进行中",
	review: "待验收",
	done: "完成",
	blocked: "受阻",
	dropped: "取消",
};
const STATUS_MARK: Record<TaskStatus, string> = { todo: "[ ]", doing: "[~]", review: "[?]", done: "[x]", blocked: "[!]", dropped: "[-]" };

export function boardTasks(board: BoardState | undefined): BoardTask[] {
	if (!board) return [];
	return board.order.map((id) => board.tasks[id]).filter((t): t is BoardTask => !!t);
}

const GOAL_LIMIT = 6000;
const HANDOFF_LIMIT = 6000;
const REVIEW_RULES_LIMIT = 3000;
const MAX_BOARD_MESSAGES = 60;

/** 读取仓库级自定义盲审规则（.pi-agent/review-rules.md）；存在时自动注入所有黑盒盲审提示词 */
export function readProjectReviewRules(workdir: string): string | undefined {
	const file = join(workdir, ".pi-agent", "review-rules.md");
	if (!existsSync(file)) return undefined;
	try {
		const text = readFileSync(file, "utf8").trim();
		if (!text) return undefined;
		return text.length > REVIEW_RULES_LIMIT ? `${text.slice(0, REVIEW_RULES_LIMIT)}\n…（review-rules.md 已截断）` : text;
	} catch {
		return undefined;
	}
}

export function appendBoardMessage(board: BoardState, msg: Omit<BoardMessage, "id"> & { id?: string }): BoardMessage {
	board.messages ??= [];
	const entry: BoardMessage = {
		id: msg.id ?? `M${board.messages.length + 1}-${msg.at}`,
		...(msg.controllerId ? { controllerId: msg.controllerId } : {}),
		...(msg.taskId ? { taskId: msg.taskId } : {}),
		from: msg.from.trim().slice(0, 40) || "system",
		...(msg.to ? { to: msg.to.trim().slice(0, 40) } : {}),
		kind: msg.kind,
		text: msg.text.trim().slice(0, 1200),
		at: msg.at,
	};
	// Skip exact duplicate consecutive notice for same target/kind
	const last = board.messages.at(-1);
	if (last && last.from === entry.from && last.to === entry.to && last.kind === entry.kind && last.text === entry.text && entry.at - last.at < 30_000) {
		return last;
	}
	board.messages.push(entry);
	if (board.messages.length > MAX_BOARD_MESSAGES) {
		board.messages.splice(0, board.messages.length - MAX_BOARD_MESSAGES);
	}
	return entry;
}

export function boardMessagesForTask(board: BoardState | undefined, controllerId: string | undefined, taskId: string | undefined, limit = 8): BoardMessage[] {
	const msgs = board?.messages ?? [];
	if (!msgs.length) return [];
	const task = taskId ? board?.tasks[taskId] : undefined;
	const relevantIds = new Set<string>(task ? [task.id, ...task.deps, ...(task.parent ? [task.parent] : [])] : []);
	return msgs
		.filter((m) => {
			if (controllerId && m.controllerId && m.controllerId !== controllerId) return false;
			if (!task) return true;
			if (!m.to || m.to === "all") return true;
			if (m.to === task.id) return true;
			if (m.taskId && relevantIds.has(m.taskId)) return true;
			return false;
		})
		.slice(-limit);
}

export class ProjectFiles extends EventEmitter {
	readonly dir: string;
	readonly goalPath: string;
	readonly assignPath: string;
	readonly handoffPath: string;
	readonly morningBriefPath: string;
	readonly reviewRulesPath: string;
	constructor(workdir: string, stateDir?: string) {
		super();
		this.dir = join(workdir, ".pi-agent");
		this.goalPath = join(this.dir, "GOAL.md");
		this.assignPath = join(stateDir ?? this.dir, "ASSIGN.md");
		this.handoffPath = join(stateDir ?? this.dir, "HANDOFF.md");
		this.morningBriefPath = join(stateDir ?? this.dir, "MORNING-BRIEF.md");
		this.reviewRulesPath = join(this.dir, "review-rules.md");
	}

	reviewRules(): string | undefined {
		if (!existsSync(this.reviewRulesPath)) return undefined;
		const text = readFileSync(this.reviewRulesPath, "utf8").trim();
		if (!text) return undefined;
		return text.length > REVIEW_RULES_LIMIT ? `${text.slice(0, REVIEW_RULES_LIMIT)}\n…（review-rules.md 已截断）` : text;
	}

	handoff(): string | undefined {
		if (!existsSync(this.handoffPath)) return undefined;
		const text = readFileSync(this.handoffPath, "utf8").trim();
		if (!text) return undefined;
		return text.length > HANDOFF_LIMIT ? `${text.slice(0, HANDOFF_LIMIT)}\n…（HANDOFF.md 太长，后面省略）` : text;
	}

	writeHandoff(content: string): { path: string } {
		mkdirSync(dirname(this.handoffPath), { recursive: true });
		const tmp = `${this.handoffPath}.tmp`;
		writeFileSync(tmp, `${content.trim()}\n`, "utf8");
		renameSync(tmp, this.handoffPath);
		this.emit("change");
		return { path: this.handoffPath };
	}

	morningBrief(): string | undefined {
		if (!existsSync(this.morningBriefPath)) return undefined;
		const text = readFileSync(this.morningBriefPath, "utf8").trim();
		if (!text) return undefined;
		return text.length > HANDOFF_LIMIT ? `${text.slice(0, HANDOFF_LIMIT)}\n…（MORNING-BRIEF.md 太长，后面省略）` : text;
	}

	writeMorningBrief(content: string): { path: string } {
		mkdirSync(dirname(this.morningBriefPath), { recursive: true });
		const tmp = `${this.morningBriefPath}.tmp`;
		writeFileSync(tmp, `${content.trim()}\n`, "utf8");
		renameSync(tmp, this.morningBriefPath);
		this.emit("change");
		return { path: this.morningBriefPath };
	}

	/** GOAL.md 的内容（太长截断）；没有返回 undefined */
	goal(): string | undefined {
		if (!existsSync(this.goalPath)) return undefined;
		const text = readFileSync(this.goalPath, "utf8").trim();
		if (!text) return undefined;
		return text.length > GOAL_LIMIT ? `${text.slice(0, GOAL_LIMIT)}\n…（GOAL.md 太长，后面省略）` : text;
	}

	/** 总调度起草目标：只在还没有 GOAL.md、或者明确要求覆盖时写 */
	writeGoal(content: string, overwrite: boolean): { ok: boolean; message: string } {
		if (existsSync(this.goalPath) && !overwrite) return { ok: false, message: "GOAL.md 已经存在，以用户写的为准；要改请先征得用户同意（overwrite: true）。" };
		mkdirSync(this.dir, { recursive: true });
		const body = `<!-- 由 Lemma 总调度起草，待你确认：确认后删掉这一行，之后以你写的为准 -->\n${content.trim()}\n`;
		writeFileSync(this.goalPath, body);
		this.emit("change");
		return { ok: true, message: `已写入 ${this.goalPath}（标明待用户确认）` };
	}

	/**
	 * 把分工表写成 ASSIGN.md。文件开头记下内容的哈希：下次写之前如果发现内容和哈希对不上，
	 * 说明有人手动改过，先另存为 ASSIGN.edited-<时间>.md，再写新的，返回另存的路径。
	 */
	writeAssign(board: BoardState): { savedManualEdit?: string } {
		const tasks = boardTasks(board);
		if (!tasks.length && !existsSync(this.assignPath)) return {};
		mkdirSync(dirname(this.assignPath), { recursive: true });
		let savedManualEdit: string | undefined;
		if (existsSync(this.assignPath)) {
			const current = readFileSync(this.assignPath, "utf8");
			const m = current.match(/^<!-- pi-agent:hash=([0-9a-f]+) -->\n([\s\S]*)$/);
			if (!m || hash(m[2]!) !== m[1]) {
				savedManualEdit = join(dirname(this.assignPath), `ASSIGN.edited-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
				copyFileSync(this.assignPath, savedManualEdit);
			}
		}
		const body = renderAssign(tasks, board.updatedAt, board.messages);
		const tmp = `${this.assignPath}.tmp`;
		writeFileSync(tmp, `<!-- pi-agent:hash=${hash(body)} -->\n${body}`);
		renameSync(tmp, this.assignPath);
		this.emit("change");
		return { savedManualEdit };
	}
}

function hash(text: string): string {
	return createHash("sha1").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 12);
}

/** ASSIGN.md：给人和任何 AI 读的分工表 */
export function renderAssign(tasks: BoardTask[], updatedAt: number, messages?: BoardMessage[]): string {
	const count = (s: TaskStatus) => tasks.filter((t) => t.status === s).length;
	const active = tasks.filter((t) => t.status !== "dropped");
	const lines = [
		"# 分工表（ASSIGN.md）",
		"",
		"> 由 Lemma 总调度维护，**不要手动编辑**（手动改动会被另存为 ASSIGN.edited-*.md）。最终目标见同目录的 GOAL.md。",
		`> 更新于 ${updatedAt ? new Date(updatedAt).toLocaleString("zh-CN", { hour12: false }) : "—"} · 共 ${active.length} 项：完成 ${count("done")}、进行中 ${count("doing")}、待验收 ${count("review")}、待办 ${count("todo")}、受阻 ${count("blocked")}`,
		"",
		"| 编号 | 状态 | 任务 | 角色 | 负责 | 依赖 |",
		"|---|---|---|---|---|---|",
		...tasks.map(
			(t) =>
				`| ${t.id} | ${STATUS_MARK[t.status]} ${STATUS_LABEL[t.status]} | ${cell(t.title)} | ${cell(t.role ?? "—")} | ${cell(t.owner ?? "—")} | ${t.deps.length ? t.deps.join(", ") : "—"} |`,
		),
		"",
		"## 任务详情",
		"",
	];
	for (const t of tasks) {
		lines.push(`### ${t.id} · ${t.title}`, "");
		lines.push(`- 状态：${STATUS_LABEL[t.status]}${t.mode && t.mode !== "standard" ? ` · 严格度：${t.mode}` : ""}${t.role ? ` · 角色：${t.role}` : ""}${t.owner ? ` · 负责：${t.owner}` : ""}`);
		if (t.deps.length) lines.push(`- 依赖：${t.deps.join("、")}`);
		if (t.acceptance) lines.push(`- 验收标准：${t.acceptance}`);
		if (t.scope && (t.scope.allow?.length || t.scope.forbid?.length)) lines.push(`- 路径契约：${formatScopeSummary(t.scope)}`);
		if (t.automation) lines.push(`- 就绪自动执行：${t.automation.member}；独立复核返工上限 ${t.automation.maxReworks} 次${t.automation.escalateTo ? `；停滞升档 → ${t.automation.escalateTo.member}${t.automation.escalateTo.model ? `/${t.automation.escalateTo.model}` : ""}` : ""}`);
		if (t.escalated) lines.push(`- Monitor 自动升档：${t.escalated.from} → ${t.escalated.to}${t.escalated.model ? `/${t.escalated.model}` : ""}（${t.escalated.reason.replace(/\n+/g, " ")}）`);
		if (t.challenger) lines.push(`- 对抗测试成员（Challenger）：${t.challenger.member}${t.challenger.model ? ` / ${t.challenger.model}` : ""}`);
		if (t.challenge) lines.push(`- 对抗测试：${t.challenge.sourceResultId} → ${t.challenge.member} · ${t.challenge.status}${t.challenge.evidence ? ` · ${t.challenge.evidence.replace(/\n+/g, " ")}` : ""}`);
		if (t.reviewer) lines.push(`- 独立复核成员：${t.reviewer.member}${t.reviewer.model ? ` / ${t.reviewer.model}` : ""}${t.reviewer.blind ? "（代码盲审）" : ""}`);
		for (const check of t.checksByMember?.slice(-3) ?? []) lines.push(`- 独立复核：${check.sourceResultId} → ${check.member} · ${check.status}${check.evidence ? ` · ${check.evidence.replace(/\n+/g, " ")}` : ""}`);
		if (t.latestResult) lines.push(`- 最新结果：${t.latestResult}（终端 /result ${t.latestResult} 查看）`);
		if (t.activeDispatch) lines.push(`- 当前派工：${t.activeDispatch}（执行与收尾由 Durable 管理）`);
		if (t.verification) lines.push(`- 机器检查：${t.verification.passed ? "通过，仍需复核依据" : "未通过"}；${t.verification.checks.map((check) => `${check.name}：${check.passed ? "通过" : "失败"}（${check.evidence}）`).join("；")}`);
		if (t.review) lines.push(`- 复核：${t.review.verdict} · ${t.review.evidence.replace(/\n+/g, " ")}`);
		for (const recovery of t.recoveries?.slice(-3) ?? []) lines.push(`- 恢复：${recovery.action} → ${recovery.member} · ${recovery.status} · 原结果 ${recovery.fromResult ?? "无"} · ${recovery.note.replace(/\n+/g, " ")}`);
		if (t.detail) lines.push(`- 说明：${t.detail.replace(/\n+/g, " ")}`);
		if (t.changes.length) lines.push(`- 改动：${t.changes.map((c) => `#${c}`).join("、")}（终端 /changes 查看）`);
		for (const n of t.notes.slice(-5)) lines.push(`- 记录：${n}`);
		lines.push("");
	}
	if (messages?.length) {
		lines.push("## 协作公告板（最近记录）", "");
		for (const m of messages.slice(-12)) {
			const target = m.to ? ` -> ${m.to}` : "";
			lines.push(`- [${m.kind}] ${m.from}${target}${m.taskId ? ` (${m.taskId})` : ""}：${m.text.replace(/\n+/g, " ")}`);
		}
		lines.push("");
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

function cell(text: string): string {
	return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 80);
}

/** 放进总调度系统提示的分工摘要（每次请求都按最新状态渲染） */
export function boardSummary(board: BoardState | undefined): string {
	const tasks = boardTasks(board).filter((t) => t.status !== "dropped");
	if (!tasks.length) return "（当前没有项目任务；普通对话无需创建分工表。）";
	const selected = tasks.length > 25 ? [...tasks.filter((t) => t.status !== "done").slice(-20), ...tasks.filter((t) => t.status === "done").slice(-5)] : tasks;
	return (tasks.length > selected.length ? `共 ${tasks.length} 项，完成 ${tasks.filter((t) => t.status === "done").length} 项；显示最近活动与完成项。\n` : "") + selected
		.map(
			(t) =>
				`- ${t.id} [${STATUS_LABEL[t.status]}]${t.mode && t.mode !== "standard" ? `(${t.mode})` : ""} ${t.title.slice(0, 160)}${t.role ? ` ·${t.role}` : ""}${t.owner ? ` ·${t.owner}` : ""}${t.parent ? ` ·属于 ${t.parent}` : ""}${t.deps.length ? ` ·依赖 ${t.deps.join(",")}` : ""}${t.latestResult ? ` ·结果 ${t.latestResult}` : ""}${t.recoveries?.length ? ` ·恢复 ${t.recoveries.at(-1)!.status}` : ""}${t.changes.length ? ` ·改动 ${t.changes.slice(-3).map((c) => `#${c}`).join(",")}` : ""}`,
		)
		.join("\n");
}

export interface HandoffModifiedChange {
	id: string;
	agent: string;
	model?: string;
	branch: string;
	status: string;
	add: number;
	del: number;
	verificationPassed?: boolean;
	files: Array<{ path: string; add: number; del: number }>;
}

export interface HandoffVerbatimTurn {
	role: "user" | "assistant";
	text: string;
}

export interface MilestoneHandoffExtra {
	modifiedChanges?: HandoffModifiedChange[];
	recentDecisions?: string[];
	verbatimTail?: HandoffVerbatimTurn[];
}

/** 生成阶段接力文档（Sentinel Milestone Handoff），供总控清空上下文后零负担续跑 */
export function buildMilestoneHandoff(
	goal: string | undefined,
	board: BoardState | undefined,
	controllerId?: string,
	reason?: string,
	extra?: MilestoneHandoffExtra,
): string {
	const tasks = boardTasks(board).filter((t) => t.status !== "dropped" && (!controllerId || !t.controllerId || t.controllerId === controllerId));
	const done = tasks.filter((t) => t.status === "done");
	const review = tasks.filter((t) => t.status === "review");
	const active = tasks.filter((t) => t.status === "doing");
	const blocked = tasks.filter((t) => t.status === "blocked");
	const todo = tasks.filter((t) => t.status === "todo");
	const msgs = boardMessagesForTask(board, controllerId, undefined, 10);
	const hasExtra = Boolean(extra?.modifiedChanges?.length || extra?.recentDecisions?.length || extra?.verbatimTail?.length);
	const lines: string[] = [
		"# 里程碑阶段接力简报（HANDOFF）",
		"",
		reason ? `> 触发原因：${reason.trim()}` : "> 由 Sentinel 阶段接力自动沉淀；旧上下文已重置，分工表（Board）、派工结果（Results）与隔离改动分支均完整保留。",
		"",
	];
	if (goal) lines.push("## 最终目标（GOAL.md）", goal.slice(0, hasExtra ? 1200 : 1500), "");
	lines.push("## 当前任务进度总览");
	lines.push(`- 已完成 ${done.length} / 进行中 ${active.length} / 待验收 ${review.length} / 待办 ${todo.length} / 受阻 ${blocked.length}`, "");
	if (done.length) {
		lines.push("### 已锁定成果（切勿重跑）");
		for (const t of done.slice(-12)) {
			lines.push(`- ${t.id} ${t.title}${t.latestResult ? ` · result_id=${t.latestResult}` : ""}${t.changes.length ? ` · 改动 ${t.changes.map((c) => `#${c}`).join(",")}` : ""}${t.review?.evidence ? ` · 结论：${t.review.evidence.slice(0, 160)}` : ""}`);
		}
		lines.push("");
	}
	if (active.length || review.length) {
		lines.push("### 进行中与待验收");
		for (const t of [...active, ...review]) {
			lines.push(`- ${t.id} [${STATUS_LABEL[t.status]}] ${t.title}${t.latestResult ? ` · result_id=${t.latestResult}` : ""}${t.scope ? ` · ${formatScopeSummary(t.scope)}` : ""}`);
		}
		lines.push("");
	}
	if (blocked.length) {
		lines.push("### 受阻待处理（优先排查）");
		for (const t of blocked) {
			lines.push(`- ${t.id} ${t.title}：${t.notes.at(-1) ?? "未记录原因"}`);
		}
		lines.push("");
	}
	if (todo.length) {
		lines.push("### 待办队列");
		for (const t of todo) {
			lines.push(`- ${t.id} ${t.title}${t.deps.length ? `（依赖 ${t.deps.join(",")}）` : ""}${t.scope ? ` · ${formatScopeSummary(t.scope)}` : ""}`);
		}
		lines.push("");
	}
	if (msgs.length) {
		lines.push("### 团队公告与契约备忘");
		for (const m of msgs) {
			lines.push(`- [${m.kind}] ${m.from}${m.to ? ` -> ${m.to}` : ""}：${m.text.slice(0, 220)}`);
		}
		lines.push("");
	}

	const footer = [
		"## 接续指令",
		"先调用 `ready_tasks` 确认可执行或待验收项；已有 `result_id` / `done` 成果与隔离分支改动直接复用，不要重复派发已完成任务。",
	].join("\n");
	const maxBodyLen = HANDOFF_LIMIT - footer.length - 32;
	let bodyLen = lines.join("\n").length;
	const pushSection = (header: string, itemLines: string[]) => {
		if (!itemLines.length) return;
		const headerCost = header.length + 2;
		if (bodyLen + headerCost >= maxBodyLen) return;
		const accepted: string[] = [];
		let cost = headerCost;
		for (const line of itemLines) {
			const nextCost = cost + line.length + 1;
			if (bodyLen + nextCost > maxBodyLen) break;
			accepted.push(line);
			cost = nextCost;
		}
		if (!accepted.length) return;
		lines.push(header, ...accepted, "");
		bodyLen += cost + 1;
	};

	if (extra?.modifiedChanges?.length) {
		const changeLines = extra.modifiedChanges.slice(0, 8).map((ch) => {
			const ver = ch.verificationPassed === true ? " · 检查通过" : ch.verificationPassed === false ? " · 检查未过" : "";
			const files = ch.files ?? [];
			const fileList = files
				.slice(0, 12)
				.map((f) => `\`${f.path}\`(+${f.add}/-${f.del})`)
				.join(", ") + (files.length > 12 ? ` 等 ${files.length} 个文件` : "");
			return `- #${ch.id} [${ch.status}] ${ch.agent}${ch.model ? `/${ch.model}` : ""} · \`${ch.branch}\` (+${ch.add}/-${ch.del}${ver})${fileList ? ` · 文件：${fileList}` : ""}`;
		});
		pushSection("## 隔离分支与修改文件账本（Tracked File Ledger）", changeLines);
	}
	if (extra?.recentDecisions?.length) {
		const decisionLines = extra.recentDecisions.slice(-6).map((item) => `- ${item.replace(/\s+/g, " ").trim().slice(0, 220)}`);
		pushSection("## 最近路由 / 盲审 / 竞速决策摘要", decisionLines);
	}
	if (extra?.verbatimTail?.length) {
		const tailLines = extra.verbatimTail.slice(-6).map((turn) => {
			const label = turn.role === "user" ? "用户" : "总控";
			const cleanText = turn.text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 360);
			return `- **[${label}]**：${cleanText.replace(/\n/g, " ⏎ ")}`;
		});
		pushSection("## 最近对话原文摘录（Verbatim Tail）", tailLines);
	}

	let body = lines.join("\n").trimEnd();
	if (body.length > maxBodyLen) {
		body = `${body.slice(0, Math.max(0, maxBodyLen - 20)).trimEnd()}\n…（正文过长已裁剪）`;
	}
	return `${body}\n\n${footer}\n`;
}

/** 派工时放在成员任务前面的上下文：共同目标 + 这项任务 + 分工全貌（成员据此理解自己在全局里的位置） */
export function taskBrief(goal: string | undefined, board: BoardState | undefined, taskId: string | undefined, mode: "relevant" | "full" = "relevant"): string {
	const parts: string[] = [];
	if (goal) parts.push(`【项目最终目标（GOAL.md）】\n${goal}`);
	else if (board?.originPrompt) parts.push(`【原始需求核对锚点（请以原文导出名、参数签名、返回值与抛错规则为准，避免转述失真）】\n${board.originPrompt}`);
	const tasks = boardTasks(board).filter((t) => t.status !== "dropped");
	const task = taskId ? board?.tasks[taskId] : undefined;
	if (task) {
		const deps = task.deps.map((d) => board?.tasks[d]).filter(Boolean) as BoardTask[];
		parts.push(
			[
				`【你负责的任务】${task.id} · ${task.title}${task.role ? `（角色：${task.role}）` : ""}`,
				task.mode === "strict"
					? "验收严格度：strict（严禁降低标准、遗漏边界输入/参数校验抛错，交付后将经对抗测试与代码盲审）"
					: task.mode === "fast"
						? "验收严格度：fast（快速原型模式：最小改动直达目标并验证核心路径）"
						: "",
				task.acceptance ? `验收标准：${task.acceptance}` : "",
				task.scope && (task.scope.allow?.length || task.scope.forbid?.length) ? `代码路径契约（硬性边界，首次派工后锁定）：${formatScopeSummary(task.scope)}` : "",
				task.detail ? `任务说明：${task.detail}` : "",
				task.checks?.length ? `机器验收规则（首次派工后锁定）：${JSON.stringify(task.checks)}` : "",
				deps.length ? `前置任务：${deps.map((d) => `${d.id} ${d.title}（${STATUS_LABEL[d.status]}）`).join("；")}` : "",
			]
				.filter(Boolean)
				.join("\n"),
		);
	}
	if (tasks.length > 1) {
		const selected = mode === "full" || !task ? tasks : tasks.filter((candidate) => candidate.id === task.id || task.deps.includes(candidate.id) || candidate.id === task.parent || candidate.deps.includes(task.id));
		parts.push(
			`【相关团队分工】（只读；共 ${tasks.length} 项，显示 ${Math.min(selected.length, 20)} 项；不要修改分工表）\n${selected.slice(0, 20)
				.map((t) => `- ${t.id} [${STATUS_LABEL[t.status]}] ${t.title.slice(0, 120)}${t.owner ? ` — ${t.owner}` : ""}${t.id === taskId ? "  ← 你" : ""}`)
				.join("\n")}`,
		);
	}
	const boardMsgs = boardMessagesForTask(board, task?.controllerId, taskId, 6);
	if (boardMsgs.length) {
		parts.push(
			`【协作公告板】（契约变更、复核与阻塞广播）\n${boardMsgs
				.map((m) => `- [${m.kind}] ${m.from}${m.to ? ` -> ${m.to}` : ""}：${m.text}`)
				.join("\n")}`,
		);
	}
	if (!parts.length) return "";
	return `${parts.join("\n\n")}\n\n【本次要做的事】\n`;
}
