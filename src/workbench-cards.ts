// 终端结构化决策卡片 + 独立 Web 工作台标准化只读数据契约（lemma.workbench.v1）。
import type { ChangeRecord, ChangeStatus } from "./changes.ts";
import type { HandoffVerbatimTurn, MilestoneHandoffExtra } from "./board.ts";

export const WORKBENCH_SCHEMA_VERSION = "lemma.workbench.v1" as const;

export interface RouteCardData {
	kind: "route";
	at: number;
	task?: string;
	route: string;
	complexityScore: number;
	budgetMode: string;
	reasons: string[];
	riskSignals: string[];
	astProbe?: { cyclomaticDensity: number; maxNestingNorm: number };
}

export interface BlindReviewCardData {
	kind: "blind_review";
	at: number;
	member: string;
	verdict: "accept" | "rework" | "block" | "skipped";
	reworks: number;
	evidence: string;
	sameModelFamily?: boolean;
	probeTriggered?: boolean;
	changeId?: string;
}

export interface RaceCardCandidate {
	index: number;
	member: string;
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
}

export interface RaceCardData {
	kind: "race";
	at: number;
	task?: string;
	winnerChangeId: string | null;
	droppedIds: string[];
	candidates: RaceCardCandidate[];
}

export type WorkbenchCard = RouteCardData | BlindReviewCardData | RaceCardData;

export interface WorkbenchChangeSummary {
	id: string;
	agent: string;
	model?: string;
	branch: string;
	/** 隔离 worktree 的本地路径（用于工作树视图与审阅定位；只在本机界面展示） */
	path: string;
	subdir: string;
	base: string;
	head: string;
	appliedHead?: string;
	status: ChangeStatus;
	filesCount: number;
	add: number;
	del: number;
	task: string;
	verification?: ChangeRecord["verification"];
	basedOn?: string;
	message?: string;
	createdAt: number;
	updatedAt: number;
}

export interface WorkbenchApiSnapshot {
	schema: typeof WORKBENCH_SCHEMA_VERSION;
	generatedAt: number;
	controllerId: string;
	workdir: string;
	profile: string;
	changes: WorkbenchChangeSummary[];
	cards: WorkbenchCard[];
	routes: RouteCardData[];
	reviews: BlindReviewCardData[];
	races: RaceCardData[];
}

function paint(plain?: boolean) {
	if (plain) {
		const id = (s: string) => s;
		return { dim: id, cyan: id, yellow: id, green: id, red: id };
	}
	return {
		dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
		cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
		yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
		green: (s: string) => `\x1b[32m${s}\x1b[0m`,
		red: (s: string) => `\x1b[31m${s}\x1b[0m`,
	};
}

function clipText(text: string, max: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function padRight(text: string, width: number): string {
	return text.length >= width ? text : text + " ".repeat(width - text.length);
}

/** 渲染零 Token Ego-Graph + AST 路由决策卡片 */
export function formatRouteCard(card: Omit<RouteCardData, "kind" | "at">, opts?: { plain?: boolean }): string {
	const c = paint(opts?.plain);
	const badge = card.route === "full_orchestration"
		? c.yellow(`[${card.route}]`)
		: card.route === "fast_path_blind_review"
			? c.cyan(`[${card.route}]`)
			: c.green(`[${card.route}]`);
	const astPart = card.astProbe
		? `  AST(branch=${card.astProbe.cyclomaticDensity.toFixed(2)}, nesting=${card.astProbe.maxNestingNorm.toFixed(2)})`
		: "";
	const lines = [
		c.cyan("┌─ [V3 零 Token 路由] ─────────────────────────────────────"),
		`│ 路由档位：${badge}  score=${card.complexityScore.toFixed(3)}  budget=${card.budgetMode}${astPart}`,
		...(card.reasons.length ? [`│ 依据：${clipText(card.reasons.join("；"), 140)}`] : []),
		`│ 风险信号：${card.riskSignals.length ? card.riskSignals.join(", ") : "none"}`,
		c.cyan("└──────────────────────────────────────────────────────────"),
	];
	return lines.join("\n");
}

/** 渲染黑盒盲审与可执行反例证据卡片 */
export function formatBlindReviewCard(
	card: Omit<BlindReviewCardData, "kind" | "at">,
	opts?: { plain?: boolean; webUrl?: string },
): string {
	const c = paint(opts?.plain);
	const sameFamily = card.sameModelFamily || /同源/.test(card.evidence);
	const probe = card.probeTriggered || /反例/.test(card.evidence);
	const verdictTag = card.verdict === "accept"
		? c.green("[PASS]")
		: card.verdict === "block"
			? c.red("[BLOCK]")
			: card.verdict === "skipped"
				? c.dim("[SKIPPED]")
				: c.yellow("[REWORK]");
	const tags = [
		sameFamily ? c.yellow("同源对抗") : "异构独立",
		...(probe ? [c.cyan("可执行反例")] : []),
		`返工 ${card.reworks} 次`,
	];
	const lines = [
		c.cyan("┌─ [黑盒盲审] ────────────────────────────────────────────"),
		`│ 结论：${verdictTag}  审校=${card.member}  模式=${tags.join(" · ")}${card.changeId ? `  改动=#${card.changeId}` : ""}`,
		`│ 证据：${clipText(card.evidence || "（无说明）", 160)}`,
		...(card.changeId || opts?.webUrl
			? [c.dim(`│ 查看：${card.changeId ? `/diff ${card.changeId}` : ""}${opts?.webUrl ? `  工作台：${opts.webUrl}` : ""}`)]
			: []),
		c.cyan("└──────────────────────────────────────────────────────────"),
	];
	return lines.join("\n");
}

/** 渲染并行 Best-of-N 隔离竞速结果对比卡片 */
export function formatRaceCard(
	card: Omit<RaceCardData, "kind" | "at">,
	opts?: { plain?: boolean; webUrl?: string },
): string {
	const c = paint(opts?.plain);
	const winner = card.candidates.find((x) => card.winnerChangeId && x.changeId === card.winnerChangeId);
	const headerStatus = winner
		? c.green(`胜出：#${winner.changeId} (${winner.member}${winner.model ? `/${winner.model}` : ""}, ${winner.filesCount}f +${winner.add}/-${winner.del})`)
		: c.yellow("未产生通过验收的胜出方案（已保留全部候选供检查）");
	const rows = card.candidates.map((cand, idx) => {
		const isWin = winner && cand.changeId === winner.changeId && cand.index === winner.index;
		const statusRaw = isWin ? "WINNER" : cand.dropped ? "DROPPED" : cand.isError ? "ERROR" : "LOSER";
		const statusTag = isWin ? c.green(padRight(statusRaw, 7)) : cand.isError ? c.red(padRight(statusRaw, 7)) : c.dim(padRight(statusRaw, 7));
		const checkStr = cand.checksConfigured ? (cand.verificationPassed ? "PASS" : "FAIL") : "NONE";
		const cid = padRight(cand.changeId ? `#${cand.changeId}` : "-", 8);
		const who = padRight(`${cand.member}${cand.model ? `(${cand.model})` : ""}`, 22);
		const diffStr = padRight(`${cand.filesCount}f +${cand.add}/-${cand.del}`, 14);
		const costStr = cand.costUsd !== undefined ? `$${cand.costUsd.toFixed(4)}` : "-";
		return `│ #${idx + 1} ${statusTag} ${cid} ${who} checks=${padRight(checkStr, 4)} ${diffStr} ${costStr}`;
	});
	const footerAction = winner
		? `主工作区未修改 · 审查：/diff ${winner.changeId} · 合并：/apply ${winner.changeId}${opts?.webUrl ? ` · 工作台：${opts.webUrl}` : ""}`
		: `请检查上述候选记录或调整任务后重跑${opts?.webUrl ? ` · 工作台：${opts.webUrl}` : ""}`;
	return [
		c.cyan("┌─ [并行 Best-of-N 竞速] ─────────────────────────────────"),
		`│ ${headerStatus}`,
		"│ 排名 状态    改动     成员(模型)             验收        Diff           花费",
		...rows,
		c.dim(`│ ${footerAction}`),
		c.cyan("└──────────────────────────────────────────────────────────"),
	].join("\n");
}

/** 构造独立 Web 工作台（lemma.workbench.v1）标准化只读 JSON 快照 */
export function buildWorkbenchSnapshot(input: {
	controllerId: string;
	workdir: string;
	profile: string;
	changes: ChangeRecord[];
	cards: WorkbenchCard[];
}): WorkbenchApiSnapshot {
	const cards = [...input.cards].sort((a, b) => b.at - a.at);
	return {
		schema: WORKBENCH_SCHEMA_VERSION,
		generatedAt: Date.now(),
		controllerId: input.controllerId,
		workdir: input.workdir,
		profile: input.profile,
		changes: input.changes.map((ch) => ({
			id: ch.id,
			agent: ch.agent,
			...(ch.model ? { model: ch.model } : {}),
			branch: ch.branch,
			path: ch.path,
			subdir: ch.subdir,
			base: ch.base,
			head: ch.head,
			...(ch.appliedHead ? { appliedHead: ch.appliedHead } : {}),
			status: ch.status,
			filesCount: ch.files.length,
			add: ch.add,
			del: ch.del,
			task: ch.task,
			...(ch.verification ? { verification: ch.verification } : {}),
			...(ch.basedOn ? { basedOn: ch.basedOn } : {}),
			...(ch.message ? { message: ch.message } : {}),
			createdAt: ch.createdAt,
			updatedAt: ch.updatedAt,
		})),
		cards,
		routes: cards.filter((c): c is RouteCardData => c.kind === "route"),
		reviews: cards.filter((c): c is BlindReviewCardData => c.kind === "blind_review"),
		races: cards.filter((c): c is RaceCardData => c.kind === "race"),
	};
}

export const PORTABLE_SESSION_SCHEMA = "lemma.session.v1" as const;

export interface PortableSessionExportInput {
	conversationId: string;
	sessionTitle?: string;
	workdir: string;
	profile: string;
	exportedAt?: number;
	spentUsd?: number;
	budgetLimitUsd?: number | null;
	cacheHitRate?: number | null;
	items: Array<{ type: string; text?: string; name?: string; isError?: boolean; at?: number }>;
	changes: ChangeRecord[];
	cards: WorkbenchCard[];
}

/** 构造可移植、零供应商锁定的标准化会话导出 JSON（lemma.session.v1） */
export function buildPortableSessionJson(input: PortableSessionExportInput) {
	const exportedAt = input.exportedAt ?? Date.now();
	const cards = [...input.cards].sort((a, b) => a.at - b.at);
	return {
		schema: PORTABLE_SESSION_SCHEMA,
		exportedAt,
		conversationId: input.conversationId,
		...(input.sessionTitle ? { sessionTitle: input.sessionTitle } : {}),
		workdir: input.workdir,
		profile: input.profile,
		budget: {
			spentUsd: Number((input.spentUsd ?? 0).toFixed(4)),
			perRunLimitUsd: input.budgetLimitUsd ?? null,
		},
		cacheHitRate: input.cacheHitRate ?? null,
		changes: input.changes.map((ch) => ({
			id: ch.id,
			agent: ch.agent,
			...(ch.model ? { model: ch.model } : {}),
			branch: ch.branch,
			status: ch.status,
			filesCount: ch.files.length,
			add: ch.add,
			del: ch.del,
			task: ch.task,
			...(ch.verification ? { verification: ch.verification } : {}),
			createdAt: ch.createdAt,
			updatedAt: ch.updatedAt,
		})),
		cards: {
			routes: cards.filter((c): c is RouteCardData => c.kind === "route"),
			reviews: cards.filter((c): c is BlindReviewCardData => c.kind === "blind_review"),
			races: cards.filter((c): c is RaceCardData => c.kind === "race"),
		},
		transcript: input.items
			.filter((it) => it.type === "user" || (it.type === "assistant" && it.text?.trim()) || it.type === "tool" || it.type === "job")
			.map((it) => ({
				type: it.type,
				...(it.at !== undefined ? { at: it.at } : {}),
				...(it.name ? { toolName: it.name } : {}),
				...(it.isError !== undefined ? { isError: it.isError } : {}),
				text: String(it.text ?? ""),
			})),
	};
}

/** 将会话决策卡片、Worktree 改动与对话记录导出为独立可读 Markdown */
export function renderPortableSessionMarkdown(input: PortableSessionExportInput): string {
	const data = buildPortableSessionJson(input);
	const ts = new Date(data.exportedAt).toISOString();
	const lines: string[] = [
		`# Lemma Session Export`,
		"",
		`- **Schema**: \`${data.schema}\``,
		`- **Exported At**: ${ts}`,
		`- **Conversation**: \`${data.conversationId}\`${data.sessionTitle ? ` (${data.sessionTitle})` : ""}`,
		`- **Workdir**: \`${data.workdir}\``,
		`- **Profile**: \`${data.profile}\``,
		`- **Spent / Limit**: $${data.budget.spentUsd.toFixed(4)}${data.budget.perRunLimitUsd !== null ? ` / $${data.budget.perRunLimitUsd.toFixed(2)}` : ""}`,
		...(data.cacheHitRate !== null ? [`- **Prompt Cache Hit Rate**: ${data.cacheHitRate}%`] : []),
		"",
	];

	const allCards = [...input.cards].sort((a, b) => a.at - b.at);
	lines.push("## Multi-Agent Decision Cards", "");
	if (!allCards.length) {
		lines.push("_No routing, blind review, or race cards recorded in this session._", "");
	} else {
		for (const card of allCards) {
			lines.push("```text");
			if (card.kind === "route") lines.push(formatRouteCard(card, { plain: true }));
			else if (card.kind === "blind_review") lines.push(formatBlindReviewCard(card, { plain: true }));
			else lines.push(formatRaceCard(card, { plain: true }));
			lines.push("```", "");
		}
	}

	lines.push("## Isolated Worktree Changes", "");
	if (!data.changes.length) {
		lines.push("_No isolated worktree changes recorded._", "");
	} else {
		lines.push("| Change | Agent | Branch | Status | Diff | Verification |");
		lines.push("| :--- | :--- | :--- | :--- | :--- | :--- |");
		for (const ch of data.changes) {
			const ver = ch.verification ? (ch.verification.passed ? "PASS" : "FAIL") : "NONE";
			lines.push(`| #${ch.id} | ${ch.agent}${ch.model ? ` (${ch.model})` : ""} | \`${ch.branch}\` | ${ch.status} | ${ch.filesCount}f +${ch.add}/-${ch.del} | ${ver} |`);
		}
		lines.push("");
	}

	lines.push("## Transcript Excerpts", "");
	if (!data.transcript.length) {
		lines.push("_No transcript entries._", "");
	} else {
		for (const item of data.transcript.slice(-60)) {
			const tag = item.type === "user" ? "User" : item.type === "assistant" ? "Orchestrator" : item.toolName ? `Tool(${item.toolName})` : item.type;
			lines.push(`### ${tag}`, "", item.text.trim() ? item.text.trim().slice(0, 2000) : "_(empty)_", "");
		}
	}

	return lines.join("\n");
}

/** 将单张决策卡片压缩为阶段接力简报的单行摘要 */
export function summarizeCardForHandoff(card: WorkbenchCard): string {
	if (card.kind === "route") {
		return `[路由] ${card.route} (score=${card.complexityScore.toFixed(2)}, mode=${card.budgetMode})${card.task ? ` · ${clipText(card.task, 80)}` : ""}`;
	}
	if (card.kind === "blind_review") {
		return `[盲审] ${card.member} -> ${card.verdict}${card.changeId ? ` (#${card.changeId})` : ""}${card.probeTriggered ? " · 探针拦截" : ""} · ${clipText(card.evidence, 110)}`;
	}
	return `[竞速] 胜出 ${card.winnerChangeId ? `#${card.winnerChangeId}` : "无（待人工裁决）"}（共 ${card.candidates.length} 路${card.droppedIds.length ? `，已淘汰 ${card.droppedIds.map((x) => `#${x}`).join(",")}` : ""}）${card.task ? ` · ${clipText(card.task, 80)}` : ""}`;
}

/** 汇总当前会话的活跃改动文件账本、最近决策摘要与对话原文尾部，供 buildMilestoneHandoff 消费 */
export function buildHandoffExtra(input: {
	changes: ChangeRecord[];
	cards: WorkbenchCard[];
	verbatimTail?: HandoffVerbatimTurn[];
}): MilestoneHandoffExtra {
	const modifiedChanges = input.changes
		.filter((c) => c.status !== "dropped" && c.status !== "empty")
		.slice(0, 8)
		.map((c) => ({
			id: c.id,
			agent: c.agent,
			...(c.model ? { model: c.model } : {}),
			branch: c.branch,
			status: c.status,
			add: c.add,
			del: c.del,
			...(c.verification ? { verificationPassed: c.verification.passed } : {}),
			files: c.files.map((f) => ({ path: f.path, add: f.add, del: f.del })),
		}));
	const recentDecisions = [...input.cards]
		.sort((a, b) => a.at - b.at)
		.slice(-6)
		.map(summarizeCardForHandoff);
	const verbatimTail = input.verbatimTail?.slice(-6) ?? [];
	return { modifiedChanges, recentDecisions, verbatimTail };
}
