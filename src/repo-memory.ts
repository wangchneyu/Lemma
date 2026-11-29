// 跨会话仓库级长期记忆：按项目路径存放在 ~/.lemma/projects/<projectId>/memory.json，
// 不污染仓库 Git 工作区；沉淀已验证的构建/测试命令、修坑经验与人工约定，新开会话（含 /clear）仍可按相关性检索复用。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { VerifiedLesson } from "./learning.ts";
import { findRepoRoot, projectStateDirFor } from "./projects.ts";

export type RepoMemoryKind = "command" | "pitfall" | "convention";

export interface RepoMemoryEntry {
	id: string;
	kind: RepoMemoryKind;
	summary: string;
	files?: string[];
	checks?: string[];
	source?: "auto-repair" | "auto-check" | "manual";
	updatedAt: number;
}

export interface RepoMemoryDoc {
	version: 1;
	repoRoot: string;
	updatedAt: number;
	entries: RepoMemoryEntry[];
}

const MAX_REPO_MEMORY_ENTRIES = 60;

function normFile(p: string): string {
	return p.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase();
}

function canonicalRoot(repoRoot: string): string {
	return findRepoRoot(resolve(repoRoot));
}

export function repoMemoryPath(repoRoot: string): string {
	return join(projectStateDirFor(canonicalRoot(repoRoot)), "memory.json");
}

export function loadRepoMemory(repoRoot: string): RepoMemoryDoc {
	const root = canonicalRoot(repoRoot);
	const filePath = repoMemoryPath(root);
	if (!existsSync(filePath)) return { version: 1, repoRoot: root, updatedAt: 0, entries: [] };
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<RepoMemoryDoc>;
		const entries = Array.isArray(raw.entries)
			? raw.entries
					.filter(
						(e): e is RepoMemoryEntry =>
							Boolean(e && typeof e.id === "string" && typeof e.summary === "string" && ["command", "pitfall", "convention"].includes(String(e.kind))),
					)
					.slice(-MAX_REPO_MEMORY_ENTRIES)
			: [];
		return {
			version: 1,
			repoRoot: typeof raw.repoRoot === "string" ? raw.repoRoot : root,
			updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
			entries,
		};
	} catch {
		return { version: 1, repoRoot: root, updatedAt: 0, entries: [] };
	}
}

export function saveRepoMemory(repoRoot: string, doc: RepoMemoryDoc): void {
	const filePath = repoMemoryPath(repoRoot);
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify({ ...doc, version: 1, entries: doc.entries.slice(-MAX_REPO_MEMORY_ENTRIES) }, null, 2)}\n`, "utf8");
		renameSync(tmp, filePath);
	} finally {
		try {
			rmSync(tmp, { force: true });
		} catch {}
	}
}

export function addRepoMemory(
	repoRoot: string,
	input: {
		kind: RepoMemoryKind;
		summary: string;
		files?: string[];
		checks?: string[];
		source?: "auto-repair" | "auto-check" | "manual";
	},
	now = Date.now(),
): RepoMemoryEntry {
	const summary = input.summary.replace(/\s+/g, " ").trim().slice(0, 320);
	if (!summary) throw new Error("记忆内容不能为空。");
	const doc = loadRepoMemory(repoRoot);
	const norm = `${input.kind}:${summary.toLowerCase()}`;
	const files = input.files?.map((f) => f.trim()).filter(Boolean).slice(0, 12);
	const checks = input.checks?.map((c) => c.trim()).filter(Boolean).slice(0, 8);
	const existingIdx = doc.entries.findIndex((e) => `${e.kind}:${e.summary.toLowerCase()}` === norm);
	const id =
		existingIdx >= 0
			? doc.entries[existingIdx]!.id
			: `m-${createHash("sha256").update(norm).digest("hex").slice(0, 8)}`;
	const entry: RepoMemoryEntry = {
		id,
		kind: input.kind,
		summary,
		...(files?.length ? { files } : {}),
		...(checks?.length ? { checks } : {}),
		...(input.source ? { source: input.source } : {}),
		updatedAt: now,
	};
	if (existingIdx >= 0) doc.entries.splice(existingIdx, 1);
	doc.entries.push(entry);
	if (doc.entries.length > MAX_REPO_MEMORY_ENTRIES) {
		doc.entries = doc.entries.slice(-MAX_REPO_MEMORY_ENTRIES);
	}
	doc.updatedAt = now;
	saveRepoMemory(repoRoot, doc);
	return entry;
}

export function removeRepoMemory(repoRoot: string, idOrIndex: string): boolean {
	const key = idOrIndex.trim();
	if (!key) return false;
	const doc = loadRepoMemory(repoRoot);
	const before = doc.entries.length;
	if (/^\d+$/.test(key)) {
		const idx = Number(key) - 1;
		if (idx >= 0 && idx < doc.entries.length) {
			doc.entries.splice(idx, 1);
		}
	} else {
		doc.entries = doc.entries.filter((e) => e.id !== key);
	}
	if (doc.entries.length === before) return false;
	doc.updatedAt = Date.now();
	saveRepoMemory(repoRoot, doc);
	return true;
}

export function clearRepoMemory(repoRoot: string): number {
	const doc = loadRepoMemory(repoRoot);
	const count = doc.entries.length;
	if (!count) return 0;
	doc.entries = [];
	doc.updatedAt = Date.now();
	saveRepoMemory(repoRoot, doc);
	return count;
}

/** 将会话内通过验收的修复经验晋升为跨会话仓库记忆 */
export function promoteLessonToRepoMemory(repoRoot: string, lesson: VerifiedLesson): RepoMemoryEntry {
	const checks = lesson.checks.length ? `（通过 ${lesson.checks.join("、")}）` : "";
	const res = lesson.resolution ? `；要点：${lesson.resolution.replace(/\s+/g, " ").trim().slice(0, 140)}` : "";
	return addRepoMemory(
		repoRoot,
		{
			kind: "pitfall",
			summary: `${lesson.task.slice(0, 110)}${res}${checks}`,
			files: lesson.files,
			checks: lesson.checks,
			source: "auto-repair",
		},
		lesson.at || Date.now(),
	);
}

/** 按任务相关性与文件路径命中检索跨会话仓库记忆，严格控制预算长度 */
export function retrieveRepoMemory(repoRoot: string, task: string, targetFiles: string[] = [], maxChars = 1000): string {
	const doc = loadRepoMemory(repoRoot);
	if (!doc.entries.length) return "";
	const lowerTask = task.toLowerCase();
	const words = lowerTask.match(/[a-z][a-z0-9_-]{2,}|[\u4e00-\u9fff]{2}/g) ?? [];
	const files = targetFiles.map(normFile).filter(Boolean);
	const asksCheck = /(test|build|lint|typecheck|check|fix|测试|构建|检查|编译|修复)/.test(lowerTask);

	const picked = doc.entries
		.map((entry) => {
			let score = entry.kind === "convention" ? 1 : 0;
			if (entry.kind === "command" && asksCheck) score += 1;
			const entryFiles = (entry.files ?? []).map(normFile);
			for (const f of files) {
				if (entryFiles.some((ef) => ef === f || ef.startsWith(`${f}/`) || f.startsWith(`${ef}/`))) score += 3;
			}
			const text = `${entry.summary} ${(entry.checks ?? []).join(" ")}`.toLowerCase();
			for (const w of words) {
				if (text.includes(w)) score += 1;
			}
			return { entry, score };
		})
		.filter((x) => x.score > 0)
		.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt)
		.slice(0, 4)
		.map((x) => {
			const e = x.entry;
			const tag = e.kind === "command" ? "命令" : e.kind === "convention" ? "约定" : "修坑";
			const fileHint = e.files?.length ? `（涉及 ${e.files.slice(0, 3).join("、")}）` : "";
			return `- [${tag}] ${e.summary}${fileHint}`;
		});

	if (!picked.length) return "";
	const joined = picked.join("\n");
	return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}
