// 改动的合并 / 丢弃：只在终端里由用户触发（网页只看）。
import type { ChangeRecord, ChangeStore } from "./changes.ts";
import { applyRange, removeWorktree, git } from "./git.ts";
import { integrationStale, integrationGit } from "./integration-git.ts";

export interface OpResult {
	ok: boolean;
	message: string;
}

export interface InlineReviewComment {
	file?: string;
	line?: number;
	note: string;
}

export interface ChangeDeliveryDraft {
	commitTitle: string;
	commitBody: string;
	commitMessage: string;
	prTitle: string;
	prBody: string;
	ghCommand: string;
}

function inferCommitType(task: string): string {
	const t = task.toLowerCase();
	if (/(fix|bug|修复|报错|异常|崩溃|故障)/.test(t)) return "fix";
	if (/(test|spec|单测|测试|覆盖)/.test(t)) return "test";
	if (/(doc|readme|文档|说明|注释)/.test(t)) return "docs";
	if (/(refactor|cleanup|重构|清理|整理|拆分)/.test(t)) return "refactor";
	if (/(chore|build|ci|deps|升级|依赖|发布)/.test(t)) return "chore";
	return "feat";
}

function shellDoubleQuote(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")}"`;
}

/** 根据人工在 Diff 中的行级批注生成结构化打回修改指令 */
export function formatChangeRevisionPrompt(change: ChangeRecord, comments: InlineReviewComment[], note?: string): string {
	const cleaned = comments
		.map((c) => ({
			file: c.file?.trim() || undefined,
			line: typeof c.line === "number" && Number.isFinite(c.line) && c.line > 0 ? Math.trunc(c.line) : undefined,
			note: c.note.trim(),
		}))
		.filter((c) => c.note.length > 0);
	const summary = note?.trim();
	const lines = [
		`[网页 Diff 审查打回] 请针对改动 #${change.id}（成员 ${change.agent} · 分支 ${change.branch}）进行定点修改：`,
		`原任务：${change.task}`,
		...(summary ? [`总体审查意见：${summary}`] : []),
		...(cleaned.length
			? [
					"逐行/逐文件批注：",
					...cleaned.map((c) => {
						const loc = c.file ? (c.line ? `\`${c.file}:${c.line}\`` : `\`${c.file}\``) : "整体改动";
						return `- ${loc}: ${c.note}`;
					}),
				]
			: []),
		`请优先续接该任务对应的成员会话或基于改动 #${change.id} 所在范围返工并运行验证，勿修改无关文件。`,
	];
	return lines.join("\n");
}

/** 基于改动元信息、盲审/集成报告与文件统计生成 Commit Message 与 PR 草稿 */
export function buildChangeDeliveryDraft(change: ChangeRecord): ChangeDeliveryDraft {
	const cleanTask = change.task.replace(/\s+/g, " ").trim() || `apply change #${change.id}`;
	const prefix = inferCommitType(cleanTask);
	const shortSubject = cleanTask.length > 60 ? `${cleanTask.slice(0, 57)}...` : cleanTask;
	const commitTitle = `${prefix}(${change.agent}): ${shortSubject}`;
	const fileSummary = change.files.slice(0, 12).map((f) => `- ${f.path} (+${f.add} -${f.del})`);
	if (change.files.length > 12) fileSummary.push(`- ... 其余 ${change.files.length - 12} 个文件`);

	const reports = change.integration?.reports ?? [];
	const reportLines = reports.map((r) => `- [${r.passed ? "PASS" : "FAIL"}] ${r.name}`);
	if (change.verification && !reports.length) {
		reportLines.push(`- [${change.verification.passed ? "PASS" : "FAIL"}] verification (${change.verification.head.slice(0, 7)})`);
	}

	const commitBodyParts = [
		`Change: #${change.id} (${change.agent} · branch ${change.branch})`,
		`Stats: ${change.files.length} files, +${change.add} -${change.del}`,
		...(fileSummary.length ? ["Files:", ...fileSummary] : []),
		...(reportLines.length ? ["Checks:", ...reportLines] : []),
	];
	const commitBody = commitBodyParts.join("\n");
	const commitMessage = `${commitTitle}\n\n${commitBody}`;

	const prTitle = `[Lemma #${change.id}] ${shortSubject}`;
	const prBody = [
		"## 变更目标",
		cleanTask,
		"",
		`## 改动文件 (${change.files.length} 个文件, +${change.add} / -${change.del})`,
		...(fileSummary.length ? fileSummary : ["- (无文件列表)"]),
		"",
		"## 验证与集成报告",
		...(reportLines.length ? reportLines : ["- 已通过人工工作区审查，待合并后提交验证"]),
		"",
		"## 协作来源",
		`- 执行成员：\`${change.agent}\`${change.model ? ` (\`${change.model}\`)` : ""}`,
		`- 改动分支：\`${change.branch}\`（改动 #${change.id}）`,
	].join("\n");

	const ghCommand = `gh pr create --title ${shellDoubleQuote(prTitle)} --body ${shellDoubleQuote(prBody.replace(/\r?\n/g, "\\n"))}`;
	return { commitTitle, commitBody, commitMessage, prTitle, prBody, ghCommand };
}

function find(store: ChangeStore, id: string): ChangeRecord | undefined {
	return id ? store.get(id) : undefined;
}

/** 待处理的改动：有文件改动、还没合并也没丢弃（已被新集成替代或由集成覆盖的来源/修复副本不单独重复列出） */
export function pendingChanges(store: ChangeStore): ChangeRecord[] {
	const bundles = store.list().filter((c) => c.integration && !c.integration.supersededBy && !["applied", "dropped"].includes(c.status));
	const covered = new Set(bundles.flatMap((c) => [...c.integration!.sources.map((source) => source.id), ...(c.integration!.repair?.changeId ? [c.integration!.repair.changeId] : [])]));
	return store.list().filter((c) => (c.status === "pending" || c.status === "conflict") && !c.integration?.supersededBy && (!covered.has(c.id) || !!c.integration));
}

export async function applyChange(store: ChangeStore, id: string): Promise<OpResult> {
	const c = find(store, id);
	if (!c) return { ok: false, message: `找不到改动 ${id}` };
	if (c.status === "running") return { ok: false, message: `改动 #${c.id} 还在进行中，等它完成再合并` };
	if (c.status === "dropped") return { ok: false, message: `改动 #${c.id} 已经丢弃` };
	if (c.status === "applied" || c.status === "empty") return { ok: false, message: `改动 #${c.id} 没有需要合并的内容` };
	const parent = store.list().find((bundle) => bundle.integration && !bundle.integration.supersededBy && !["applied", "dropped"].includes(bundle.status) && (bundle.integration.sources.some((source) => source.id === c.id) || bundle.integration.repair?.changeId === c.id));
	if (parent) return { ok: false, message: `改动 #${c.id} 属于集成 #${parent.id}，请检查并应用集成结果；要单独应用需先 /drop ${parent.id}。` };
	if (c.integration) {
		if (c.integration.supersededBy) return { ok: false, message: `集成 #${c.id} 已被新集成 #${c.integration.supersededBy} 替代，请检查并应用新集成结果。` };
		if (c.integration.status !== "passed" || !c.verification?.passed || c.verification.head !== c.head || c.integration.reports.length !== c.integration.checks.length || c.integration.reports.some((report) => !report.passed)) return { ok: false, message: "联合集成尚未完整通过检查，不能应用。" };
		const stale = await integrationStale(store, c); if (stale) return { ok: false, message: stale };
		if (await integrationGit(c.path, ["rev-parse", "HEAD"]) !== c.head || await integrationGit(c.path, ["status", "--porcelain"])) return { ok: false, message: "集成工作区在验证后发生变化，拒绝应用旧的测试结论。" };
		const patch = await git(c.root, ["diff", "--binary", "--no-color", "--no-renames", c.base, c.head]);
		if (patch.code) return { ok: false, message: patch.stderr };
		if (patch.stdout.trim()) {
			const canApply = await git(c.root, ["apply", "--check", "--whitespace=nowarn", "-"], patch.stdout);
			if (canApply.code) return { ok: false, message: `主目录无法无冲突应用，未修改文件：${canApply.stderr}` };
			const result = await git(c.root, ["apply", "--whitespace=nowarn", "-"], patch.stdout);
			if (result.code) return { ok: false, message: result.stderr };
		}
		store.upsert({ ...c, status: "applied", appliedHead: c.head, message: "联合验证改动已应用到主目录，等待人工提交。" });
		for (const source of c.integration.sources) { const item = store.get(source.id); if (item?.head === source.head) store.upsert({ ...item, status: "applied", appliedHead: source.head, message: `已随集成 #${c.id} 应用。` }); }
		if (c.integration.repair?.changeId) { const fix = store.get(c.integration.repair.changeId); if (fix && fix.head === c.head) store.upsert({ ...fix, status: "applied", appliedHead: fix.head, message: `已随集成 #${c.id} 应用。` }); }
		return { ok: true, message: `集成 #${c.id} 已整体应用，${c.integration.sources.length} 项来源标为已应用；主目录未自动提交。` };
	}
	const [from, to] = store.range(c);
	const r = await applyRange(c.root, from, to);
	if (!r.ok) {
		store.upsert({ ...c, status: "conflict", message: r.message });
		return {
			ok: false,
			message: `改动 #${c.id} 和主目录当前的内容冲突，没有应用：\n${r.message}\n可以让成员基于最新代码重做，或者手动处理（分支 ${c.branch}）。`,
		};
	}
	store.upsert({ ...c, status: "applied", appliedHead: c.head, message: r.message });
	return { ok: true, message: `改动 #${c.id} ${r.message}（${c.files.length} 个文件 +${c.add} −${c.del}，没有提交，请检查后自行 commit）` };
}

export async function dropChange(store: ChangeStore, id: string): Promise<OpResult> {
	const c = find(store, id);
	if (!c) return { ok: false, message: `找不到改动 ${id}` };
	if (c.status === "running") return { ok: false, message: `改动 #${c.id} 还在进行中，先中止本轮再丢弃` };
	if (c.status === "dropped") return { ok: false, message: `改动 #${c.id} 已经丢弃过了` };
	await removeWorktree(c.root, c.path, c.branch);
	store.upsert({ ...c, status: "dropped" });
	return { ok: true, message: `已丢弃改动 #${c.id}，删除了 worktree 和分支 ${c.branch}` };
}

/** 清理：已合并 / 没改动的改动，删掉 worktree 和分支（之后不能再续接它们的会话） */
export async function cleanChanges(store: ChangeStore): Promise<OpResult> {
	const targets = store.list().filter((c) => c.status === "applied" || c.status === "empty");
	for (const c of targets) {
		await removeWorktree(c.root, c.path, c.branch);
		store.upsert({ ...c, status: "dropped", message: c.status === "applied" ? "已合并，worktree 已清理" : "没有改动，worktree 已清理" });
	}
	return { ok: true, message: targets.length ? `清理了 ${targets.length} 个 worktree` : "没有需要清理的 worktree" };
}
