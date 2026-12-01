import { defineDoc } from "@earendil-works/pi-durable";
import { boardTasks, type BoardState } from "./board.ts";

export type RepairEvent = { key: string; task: string; agent: string; attempt: number; status: string; at: number };
export type VerifiedLesson = { key: string; kind?: "repair" | "integration"; task: string; files?: string[]; checks: string[]; repairs: number; at: number; failure?: string; resolution?: string; changeId?: string; head?: string };
export const Learning = defineDoc<{ events: RepairEvent[]; lessons: VerifiedLesson[] }>({
	kind: "pi-agent.learning", version: 1, scope: "session",
	initial: () => ({ events: [], lessons: [] }), checkpointWhen: () => false,
});

export interface DistilledRuleCandidate {
	sourceKey: string;
	category: "盲审防线" | "对抗测试" | "修复沉淀";
	rule: string;
}

function cleanSnippet(text: string | undefined, max = 140): string {
	return (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * 从已通过验证的返工教训（VerifiedLesson）与团队任务板（Blind Review / Challenger 拦截后终审通过的记录）
 * 中自动提炼高信噪比规则条目，用于沉淀到 .pi-agent/RULES.md。
 */
export function distillReviewLessons(input: { lessons?: VerifiedLesson[]; board?: BoardState }): DistilledRuleCandidate[] {
	const out: DistilledRuleCandidate[] = [];
	const seenKeys = new Set<string>();
	const pushCandidate = (item: DistilledRuleCandidate) => {
		if (!item.rule.trim() || seenKeys.has(item.sourceKey)) return;
		seenKeys.add(item.sourceKey);
		out.push(item);
	};

	for (const l of input.lessons ?? []) {
		if ((l.repairs ?? 0) <= 0 && !l.failure && !l.resolution) continue;
		const scopeTag = l.files?.length ? `（涉及 ${l.files.slice(0, 3).join("、")}）` : "";
		const checkTag = l.checks.length ? `，须复跑 ${l.checks.join(" / ")}` : "";
		const reason = cleanSnippet(l.failure || l.resolution || l.task, 130);
		if (!reason) continue;
		pushCandidate({
			sourceKey: `lesson:${l.key}`,
			category: "修复沉淀",
			rule: `${l.kind === "integration" ? "集成防线" : "修复防线"}${scopeTag}：注意避免「${reason}」${checkTag}。`,
		});
	}

	for (const task of boardTasks(input.board)) {
		if (task.status !== "done" && task.review?.verdict !== "accepted") continue;
		for (const chk of task.checksByMember ?? []) {
			if ((chk.status === "rework" || chk.status === "blocked") && chk.evidence?.trim()) {
				pushCandidate({
					sourceKey: `blind:${task.id}:${chk.sourceResultId}:${chk.member}`,
					category: "盲审防线",
					rule: `任务 ${task.title.slice(0, 48)}（${chk.member} 盲审拦截）：${cleanSnippet(chk.evidence, 150)}。`,
				});
			}
		}
		if (task.challenge && (task.challenge.status === "rework" || task.challenge.status === "blocked") && task.challenge.evidence?.trim()) {
			pushCandidate({
				sourceKey: `challenge:${task.id}:${task.challenge.sourceResultId}`,
				category: "对抗测试",
				rule: `任务 ${task.title.slice(0, 48)}（对抗边界）：${cleanSnippet(task.challenge.evidence, 150)}。`,
			});
		}
	}
	return out;
}

function normFile(p: string): string {
	return p.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase();
}

/** 按任务关键词与涉及文件路径检索经配置检查通过的经验记录；不会注入其他会话。 */
export function relevantLessons(lessons: VerifiedLesson[], task: string, targetFiles: string[] = []): string {
	const words = task.toLowerCase().match(/[a-z][a-z0-9_-]{2,}|[\u4e00-\u9fff]{2}/g) ?? [];
	const files = targetFiles.map(normFile).filter(Boolean);
	const scored = lessons
		.map((l) => {
			let score = 0;
			const lessonFiles = (l.files ?? []).map(normFile);
			for (const f of files) {
				if (lessonFiles.some((lf) => lf === f || lf.startsWith(`${f}/`) || f.startsWith(`${lf}/`))) score += 3;
			}
			const lowerTask = l.task.toLowerCase();
			for (const w of words) {
				if (lowerTask.includes(w)) score += 1;
			}
			return { lesson: l, score };
		})
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score || b.lesson.at - a.lesson.at)
		.slice(0, 3)
		.map((entry) => entry.lesson);
	return scored
		.map((l) => `- ${l.kind === "integration" ? "[集成修复] " : ""}${l.task.slice(0, 100)}${l.files?.length ? `（涉及 ${l.files.slice(0, 4).join("、")}）` : ""}：${l.failure ? `失败：${l.failure.slice(0, 120)}；` : ""}${l.resolution ? `执行记录（仅参考）：${l.resolution.slice(0, 160)}；` : ""}修复 ${l.repairs} 次后通过 ${l.checks.join("、")}，改动 ${l.changeId ?? "未知"}；复用前需重新验证。`)
		.join("\n")
		.slice(0, 1200);
}
