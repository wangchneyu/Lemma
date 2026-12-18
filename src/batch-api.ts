// 无头批处理 API：`lemma --headless` 与本地 HTTP 投递共用同一套请求/结果结构。
// 请求由 CLI 或网页构造；服务端用 parseBatchRequest 校验后交给 main.ts 的批处理执行器。

export type BatchRequest =
	| { kind: "task"; task: string }
	| { kind: "issue"; issue: string; strict?: boolean; draftPr?: boolean; forceIssue?: boolean }
	| { kind: "issues"; issues: string; strict?: boolean; draftPr?: boolean; forceIssue?: boolean }
	| { kind: "pr-sync"; pr: string; pushFix?: boolean };

export interface BatchResult {
	/** 执行是否成功（决定无头进程退出码） */
	ok: boolean;
	/** 建议的进程退出码 */
	exitCode: number;
	/** 面向用户的总结文案 */
	message: string;
	/** 生成的晨间简报路径（issues/issue 场景） */
	briefPath?: string;
	/** 生成的 Draft PR 地址（draftPr 场景） */
	prUrl?: string;
}

export function parseBatchRequest(input: unknown): BatchRequest {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("需要 JSON 对象。");
	const body = input as Record<string, unknown>;
	const bool = (v: unknown) => (v === undefined ? undefined : !!v);
	const kind = body.kind;
	if (kind === "task") {
		const task = String(body.task ?? "").trim();
		if (!task) throw new Error("task 不能为空。");
		if (task.length > 20000) throw new Error("task 过长。");
		return { kind: "task", task };
	}
	if (kind === "issue") {
		const issue = String(body.issue ?? "").trim();
		if (!issue) throw new Error("issue 不能为空。");
		return { kind: "issue", issue, strict: bool(body.strict), draftPr: bool(body.draftPr), forceIssue: bool(body.forceIssue) };
	}
	if (kind === "issues") {
		const issues = String(body.issues ?? "").trim();
		if (!issues) throw new Error("issues 不能为空。");
		return { kind: "issues", issues, strict: bool(body.strict), draftPr: bool(body.draftPr), forceIssue: bool(body.forceIssue) };
	}
	if (kind === "pr-sync") {
		const pr = String(body.pr ?? "").trim();
		if (!pr) throw new Error("pr 不能为空。");
		return { kind: "pr-sync", pr, pushFix: bool(body.pushFix) };
	}
	throw new Error("kind 需要为 task、issue、issues 或 pr-sync。");
}
