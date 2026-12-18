import type { ViewItem } from "./view.ts";

export interface PortableThreadContextOptions {
	/** 最多带入多少条历史发言/工作台回合 */
	maxItems?: number;
	/** 整个上下文块的最大字符数（含标题） */
	maxChars?: number;
	/** 单条发言的最大字符数 */
	maxItemChars?: number;
}

function clip(text: string, max: number): string {
	const clean = String(text ?? "").replace(/\s+/g, " ").trim();
	if (clean.length <= max) return clean;
	return `${clean.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * 从线程历史构建“便携交接”上下文块：切换成员/模型或快速派工时，把最近的有效对话带过去。
 * 只保留用户发言、总控/成员的回答摘要与工作台回合；不携带工具日志、思考与压缩分隔符。
 */
export function buildPortableThreadContext(items: ViewItem[] | undefined, options: PortableThreadContextOptions = {}): string {
	const maxItems = Math.max(1, options.maxItems ?? 8);
	const maxChars = Math.max(120, options.maxChars ?? 3200);
	const maxItemChars = Math.max(60, options.maxItemChars ?? 600);
	const lines: string[] = [];
	for (let index = (items?.length ?? 0) - 1; index >= 0 && lines.length < maxItems; index--) {
		const item = items![index]!;
		if (item.type === "user") {
			const text = clip(item.text, maxItemChars);
			if (text) lines.push(`用户：${text}`);
		} else if (item.type === "assistant") {
			const text = clip(item.text, maxItemChars);
			if (text) lines.push(`助手：${text}`);
		} else if (item.type === "workbench") {
			const task = clip(item.task, Math.floor(maxItemChars / 2));
			const answer = clip(item.answer, maxItemChars);
			const meta = [item.mode, item.member].filter(Boolean).join(" · ");
			if (task || answer) lines.push(`工作台回合${meta ? `（${meta}）` : ""}：任务「${task}」${answer ? ` → ${answer}` : ""}`);
		}
		// tool / job / divider 属于过程记录，不进入便携上下文，避免上下文膨胀与噪声。
	}
	if (!lines.length) return "";
	lines.reverse();
	const header = "【本线程近期上下文 · 便携交接（仅供参考，请以当前任务与仓库事实为准）】";
	const budget = maxChars - header.length - 1;
	if (budget <= 0) return "";
	const kept: string[] = [];
	let used = 0;
	// 优先保留最近的内容；从最新一条向前装入，最后再恢复时间顺序。
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index]!;
		const cost = line.length + (kept.length ? 1 : 0);
		if (used + cost > budget) {
			if (!kept.length) {
				const trimmed = clip(line, Math.max(20, budget - 1));
				if (trimmed) kept.push(trimmed);
			}
			break;
		}
		kept.push(line);
		used += cost;
	}
	kept.reverse();
	return `${header}\n${kept.join("\n")}`;
}
