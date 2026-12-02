// GitHub Issue -> 无人值守多 Agent 开发 -> 晨间简报（MORNING-BRIEF.md）-> 受控 Draft PR 闭环
import { execFileSync, spawnSync } from "node:child_process";
import type { BoardState, BoardTask } from "./board.ts";
import { boardTasks, STATUS_LABEL } from "./board.ts";
import type { ChangeRecord } from "./changes.ts";
import { buildChangeDeliveryDraft } from "./change-ops.ts";
import type { WorkflowStall } from "./task-workflow.ts";

export interface IssueRef {
	owner: string;
	repo: string;
	number: number;
	url: string;
}

export interface RepoContributionPolicy {
	owner: string;
	repo: string;
	issueNumber: number;
	allowsExternalPrs: boolean | "unknown";
	recentPrCount: number;
	recentExternalPrCount: number;
	hasAiPolicy: boolean;
	linkedPrCount: number;
	blockedReason?: string;
}

export interface GithubIssueComment {
	author: string;
	body: string;
	createdAt?: string;
}

export interface GithubIssue {
	owner: string;
	repo: string;
	number: number;
	title: string;
	body: string;
	state: string;
	url: string;
	labels: string[];
	comments: GithubIssueComment[];
	source: "gh" | "api";
}

export interface EvidencePrDraft {
	title: string;
	body: string;
	branch: string;
	ghCommand: string;
	issueNumber?: number;
}

export interface DraftPrResult {
	ok: boolean;
	branch: string;
	title: string;
	body: string;
	ghCommand: string;
	prUrl?: string;
	dryRun?: boolean;
	message: string;
}

const PROTECTED_BRANCH_RE = /^(main|master|production|prod|release\/.+)$/i;

/** 从 git remote origin URL 解析 GitHub owner/repo */
export function parseGithubRepoFromRemote(remoteUrl: string): { owner: string; repo: string } | undefined {
	const raw = remoteUrl.trim();
	if (!raw) return undefined;
	const ssh = raw.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
	if (ssh) return { owner: ssh[1]!, repo: ssh[2]! };
	return undefined;
}

/** 读取当前仓库的 origin GitHub owner/repo */
export function detectGithubRepo(cwd: string): { owner: string; repo: string } | undefined {
	try {
		const out = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		}).trim();
		return parseGithubRepoFromRemote(out);
	} catch {
		return undefined;
	}
}

/** 解析 Issue 引用：支持完整 URL、owner/repo#123、#123 或 123 */
export function parseIssueRef(input: string, cwd?: string): IssueRef {
	const raw = input.trim();
	if (!raw) throw new Error("请提供 GitHub Issue 链接或编号（如 #42 或 https://github.com/owner/repo/issues/42）。");

	const urlMatch = raw.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i);
	if (urlMatch) {
		const owner = urlMatch[1]!;
		const repo = urlMatch[2]!;
		const number = Number(urlMatch[3]);
		return { owner, repo, number, url: `https://github.com/${owner}/${repo}/issues/${number}` };
	}

	const slugMatch = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/);
	if (slugMatch) {
		const owner = slugMatch[1]!;
		const repo = slugMatch[2]!;
		const number = Number(slugMatch[3]);
		return { owner, repo, number, url: `https://github.com/${owner}/${repo}/issues/${number}` };
	}

	const numMatch = raw.match(/^#?(\d+)$/);
	if (numMatch) {
		const number = Number(numMatch[1]);
		const detected = cwd ? detectGithubRepo(cwd) : undefined;
		if (!detected) {
			throw new Error(`无法从当前目录识别 GitHub origin 仓库；请改用 owner/repo#${number} 或完整 Issue URL。`);
		}
		return {
			owner: detected.owner,
			repo: detected.repo,
			number,
			url: `https://github.com/${detected.owner}/${detected.repo}/issues/${number}`,
		};
	}

	throw new Error(`无法识别的 GitHub Issue 格式：${raw}（支持 #42、owner/repo#42 或完整 URL）。`);
}

function runGh(args: string[], opts: { cwd?: string; ghBin?: string; input?: string; timeoutMs?: number }): { ok: boolean; stdout: string; stderr: string } {
	const bin = opts.ghBin ?? "gh";
	const useNode = /\.(mjs|js)$/i.test(bin);
	const cmd = useNode ? process.execPath : bin;
	const cmdArgs = useNode ? [bin, ...args] : args;
	const res = spawnSync(cmd, cmdArgs, {
		cwd: opts.cwd,
		input: opts.input,
		encoding: "utf8",
		timeout: opts.timeoutMs ?? 20_000,
		windowsHide: true,
		...(process.platform === "win32" && /\.(cmd|bat)$/i.test(bin) ? { shell: true } : {}),
	});
	if (res.error) {
		return { ok: false, stdout: res.stdout ?? "", stderr: res.error.message };
	}
	return { ok: res.status === 0, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

export function checkRepoContributionPolicy(
	refInput: string | IssueRef,
	opts: {
		cwd?: string;
		ghBin?: string;
		runGraphql?: (query: string) => { ok: boolean; stdout: string; stderr: string };
	} = {},
): RepoContributionPolicy {
	const ref = typeof refInput === "string" ? parseIssueRef(refInput, opts.cwd) : refInput;
	const base: RepoContributionPolicy = {
		owner: ref.owner,
		repo: ref.repo,
		issueNumber: ref.number,
		allowsExternalPrs: "unknown",
		recentPrCount: 0,
		recentExternalPrCount: 0,
		hasAiPolicy: false,
		linkedPrCount: 0,
	};
	const ownerSafe = ref.owner.replace(/[^A-Za-z0-9_.-]/g, "");
	const repoSafe = ref.repo.replace(/[^A-Za-z0-9_.-]/g, "");
	if (!ownerSafe || !repoSafe || !Number.isSafeInteger(ref.number) || ref.number <= 0) return base;
	const query = `query { repository(owner: "${ownerSafe}", name: "${repoSafe}") { pullRequests(first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { authorAssociation } } aiPolicy: object(expression: "HEAD:AI_POLICY.md") { ... on Blob { text } } contributing: object(expression: "HEAD:CONTRIBUTING.md") { ... on Blob { text } } ghContributing: object(expression: "HEAD:.github/CONTRIBUTING.md") { ... on Blob { text } } issue(number: ${ref.number}) { timelineItems(itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT], first: 5) { totalCount } } } }`;
	const execGraphql = opts.runGraphql ?? ((q: string) => runGh(["api", "graphql", "-f", `query=${q}`], { cwd: opts.cwd, ghBin: opts.ghBin, timeoutMs: 15_000 }));
	const res = execGraphql(query);
	if (!res.ok || !res.stdout) return base;
	let parsed: any;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		return base;
	}
	const repoNode = parsed?.data?.repository;
	if (!repoNode) return base;
	const prNodes = Array.isArray(repoNode.pullRequests?.nodes) ? repoNode.pullRequests.nodes : [];
	const recentPrCount = prNodes.length;
	const recentExternalPrCount = prNodes.filter(
		(n: any) => n?.authorAssociation === "NONE" || n?.authorAssociation === "FIRST_TIME_CONTRIBUTOR",
	).length;
	const allowsExternalPrs: boolean | "unknown" =
		recentExternalPrCount > 0 ? true : recentPrCount >= 3 ? false : "unknown";
	const aiPolicyText = String(repoNode.aiPolicy?.text ?? "").trim();
	const contribText = `${String(repoNode.contributing?.text ?? "")}\n${String(repoNode.ghContributing?.text ?? "")}`;
	const hasExplicitAntiAi = /(?:no|do not|don't|prohibit\w*|ban\w*|reject\w*|forbid\w*|not accept\w*|disallow\w*)[^\n.]{0,80}\b(?:ai|llm|agent|copilot|claude|chatgpt|generated)\b/i.test(contribText);
	const hasAiPolicy = Boolean(aiPolicyText) || hasExplicitAntiAi;
	const linkedPrCount = Number(repoNode.issue?.timelineItems?.totalCount ?? 0) || 0;

	const reasons: string[] = [];
	if (allowsExternalPrs === false) {
		reasons.push(`${ownerSafe}/${repoSafe} 最近 ${recentPrCount} 条 PR 无外部贡献者（可能仅限协作者提交 PR）`);
	}
	if (hasAiPolicy) {
		reasons.push(`${ownerSafe}/${repoSafe} 存在 AI_POLICY.md 或反 AI PR 贡献限制`);
	}
	if (linkedPrCount > 0) {
		reasons.push(`Issue #${ref.number} 已存在 ${linkedPrCount} 个关联 PR`);
	}
	return {
		owner: ref.owner,
		repo: ref.repo,
		issueNumber: ref.number,
		allowsExternalPrs,
		recentPrCount,
		recentExternalPrCount,
		hasAiPolicy,
		linkedPrCount,
		...(reasons.length ? { blockedReason: reasons.join("；") } : {}),
	};
}

/** 优先通过本机 gh CLI 拉取 GitHub Issue，不可用时回退至只读 GitHub REST API */
export async function fetchGithubIssue(
	refInput: string | IssueRef,
	opts: { cwd?: string; ghBin?: string; fetcher?: typeof fetch; token?: string } = {},
): Promise<GithubIssue> {
	const ref = typeof refInput === "string" ? parseIssueRef(refInput, opts.cwd) : refInput;
	const repoSlug = `${ref.owner}/${ref.repo}`;

	// 1. 优先尝试 gh CLI（自动复用用户本机登录态）
	const ghRes = runGh(
		["issue", "view", String(ref.number), "--repo", repoSlug, "--json", "number,title,body,url,labels,state,comments"],
		{ cwd: opts.cwd, ghBin: opts.ghBin },
	);
	if (ghRes.ok && ghRes.stdout) {
		try {
			const data = JSON.parse(ghRes.stdout) as any;
			return {
				owner: ref.owner,
				repo: ref.repo,
				number: Number(data.number ?? ref.number),
				title: String(data.title ?? "").trim() || `Issue #${ref.number}`,
				body: String(data.body ?? "").trim(),
				state: String(data.state ?? "OPEN"),
				url: String(data.url ?? ref.url),
				labels: Array.isArray(data.labels) ? data.labels.map((l: any) => String(l?.name ?? l)).filter(Boolean) : [],
				comments: Array.isArray(data.comments)
					? data.comments.slice(-8).map((c: any) => ({
							author: String(c?.author?.login ?? c?.user?.login ?? "unknown"),
							body: String(c?.body ?? "").trim().slice(0, 1200),
							createdAt: c?.createdAt ?? c?.created_at,
						}))
					: [],
				source: "gh",
			};
		} catch {
			// 解析异常时继续回退到 REST API
		}
	}

	// 2. 回退到只读 GitHub REST API
	const fetchImpl = opts.fetcher ?? globalThis.fetch;
	if (!fetchImpl) {
		throw new Error(`gh CLI 不可用（${ghRes.stderr || "未安装或未登录"}），且当前环境缺少 fetch。`);
	}
	const token = opts.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "lemma-agent",
		...(token ? { Authorization: `Bearer ${token}` } : {}),
	};
	const issueResp = await fetchImpl(`https://api.github.com/repos/${repoSlug}/issues/${ref.number}`, { headers });
	if (!issueResp.ok) {
		throw new Error(`拉取 GitHub Issue ${repoSlug}#${ref.number} 失败（HTTP ${issueResp.status}；gh 错误：${ghRes.stderr || "无"}）。`);
	}
	const issueData = (await issueResp.json()) as any;
	let comments: GithubIssueComment[] = [];
	if (Number(issueData.comments ?? 0) > 0 && typeof issueData.comments_url === "string") {
		try {
			const cResp = await fetchImpl(`${issueData.comments_url}?per_page=8`, { headers });
			if (cResp.ok) {
				const list = (await cResp.json()) as any[];
				comments = list.slice(-8).map((c) => ({
					author: String(c?.user?.login ?? "unknown"),
					body: String(c?.body ?? "").trim().slice(0, 1200),
					createdAt: c?.created_at,
				}));
			}
		} catch {
			// 评论拉取失败不阻断主体 Issue
		}
	}
	return {
		owner: ref.owner,
		repo: ref.repo,
		number: Number(issueData.number ?? ref.number),
		title: String(issueData.title ?? "").trim() || `Issue #${ref.number}`,
		body: String(issueData.body ?? "").trim(),
		state: String(issueData.state ?? "open").toUpperCase(),
		url: String(issueData.html_url ?? ref.url),
		labels: Array.isArray(issueData.labels) ? issueData.labels.map((l: any) => String(l?.name ?? l)).filter(Boolean) : [],
		comments,
		source: "api",
	};
}

/** 渲染写入 .pi-agent/GOAL.md 的结构化 Issue 目标文档 */
export function formatIssueGoal(issue: GithubIssue): string {
	const lines = [
		`# GitHub Issue #${issue.number}：${issue.title}`,
		"",
		`- 仓库：\`${issue.owner}/${issue.repo}\``,
		`- 链接：${issue.url}`,
		`- 状态：${issue.state}${issue.labels.length ? ` · 标签：${issue.labels.join("、")}` : ""}`,
		"",
		"## 需求正文",
		issue.body || "（无正文描述）",
	];
	if (issue.comments.length) {
		lines.push("", "## 关键讨论摘录");
		for (const c of issue.comments) {
			lines.push(`- **@${c.author}**：${c.body.replace(/\s+/g, " ").slice(0, 400)}`);
		}
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

export function buildIssueAutonomousPrompt(
	issue: GithubIssue,
	opts: { strict?: boolean; reviewer?: string; challenger?: string; coder?: string } = {},
): string {
	const strict = opts.strict ?? true;
	const parts = [
		`请围绕已导入的 GitHub Issue #${issue.number}（${issue.title}，${issue.url}）开展端到端无人值守研发闭环：`,
		`1) 先用只读代码感知工具（list_files / search_code / outline_file / find_symbol）定位受影响模块；`,
		`2) 用 plan_tasks 按纵向功能/模块拆分清晰任务（设置精确 acceptance 与 scope:{allow,forbid}，编码任务留空 checks）：同一编码任务的 scope.allow 应同时包含业务源码与对应单元测试文件，严禁把单模块实现与基础单测硬拆为互斥任务，避免 100% 覆盖率门禁死锁；仅当子问题或模块真正独立时才并行拆分；按需启用 ${strict ? `mode:"strict" 与 ` : ""}automation + 独立代码盲审（reviewer:{blind:true}${opts.reviewer ? `，优先 ${opts.reviewer}` : ""}）${opts.challenger ? `与对抗测试（challenger:${opts.challenger}）` : ""}；`,
		`3) 多模块任务并行派工并在验收后调用 integrate_changes(..., wait:true) 完成联合集成与测试验证（失败则 repair_integration）；`,
		`4) 所有改动保持在隔离分支中，严禁直接合并主分支；完成后总结改动清单、测试与盲审结论、以及任何遗留风险，供人类审阅与生成 Draft PR。`,
	];
	if (issue.body) {
		parts.push("", "【Issue 摘要】", issue.body.slice(0, 3000));
	}
	return parts.join("\n");
}

function shellDoubleQuote(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** 结合任务板盲审、对抗测试与联合集成证据，构造带完整审计证据链的 Draft PR 草稿 */
export function buildEvidencePrDraft(input: {
	change: ChangeRecord;
	board?: BoardState;
	issue?: Pick<GithubIssue, "number" | "title" | "url">;
	costUsd?: number;
}): EvidencePrDraft {
	const { change, board, issue, costUsd } = input;
	const base = buildChangeDeliveryDraft(change);
	const tasks = boardTasks(board).filter((t) => t.status !== "dropped");
	const relatedTasks = tasks.filter(
		(t) =>
			t.changes.includes(change.id) ||
			(change.integration?.sources.some((s) => t.changes.includes(s.id)) ?? false),
	);
	const reviewTasks = relatedTasks.length ? relatedTasks : tasks;

	const blindLines: string[] = [];
	const challengeLines: string[] = [];
	const escalationLines: string[] = [];
	for (const t of reviewTasks) {
		for (const chk of t.checksByMember ?? []) {
			blindLines.push(`- \`${t.id}\` (${chk.member})：**${chk.status}**${chk.evidence ? ` — ${chk.evidence.replace(/\s+/g, " ").slice(0, 220)}` : ""}`);
		}
		if (t.challenge) {
			challengeLines.push(`- \`${t.id}\` (${t.challenge.member})：**${t.challenge.status}**${t.challenge.evidence ? ` — ${t.challenge.evidence.replace(/\s+/g, " ").slice(0, 220)}` : ""}`);
		}
		if (t.escalated) {
			escalationLines.push(`- \`${t.id}\`：Monitor 自动升档 \`${t.escalated.from}\` → \`${t.escalated.to}\`（${t.escalated.reason}）`);
		}
	}

	const title = issue
		? `[Lemma] Fix #${issue.number}: ${issue.title.slice(0, 72)}`
		: base.prTitle;

	const sections: string[] = [];
	if (issue) {
		sections.push("## 关联 Issue", `Closes #${issue.number} (${issue.url})`, "");
	}
	sections.push(base.prBody);
	if (blindLines.length || challengeLines.length || escalationLines.length) {
		sections.push("", "## Lemma 独立质量防线证据链");
		if (blindLines.length) sections.push("### 独立代码盲审（Blind Review）", ...blindLines);
		if (challengeLines.length) sections.push("### 对抗测试（Challenger）", ...challengeLines);
		if (escalationLines.length) sections.push("### Monitor 自动升档记录", ...escalationLines);
	}
	if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0) {
		sections.push("", `> 由 Lemma 异步多 Agent 闭环生成并验证（本次累计模型花费约 **$${costUsd.toFixed(4)}**）；已按 Draft PR 提交，等待人类最终 Review 与 Merge。`);
	} else {
		sections.push("", "> 由 Lemma 异步多 Agent 闭环生成并验证；已按 Draft PR 提交，等待人类最终 Review 与 Merge。");
	}

	const body = sections.join("\n").trim();
	const ghCommand = `gh pr create --draft --head ${shellDoubleQuote(change.branch)} --title ${shellDoubleQuote(title)} --body ${shellDoubleQuote(body.replace(/\r?\n/g, "\\n"))}`;
	return {
		title,
		body,
		branch: change.branch,
		ghCommand,
		...(issue ? { issueNumber: issue.number } : {}),
	};
}

/** 受控推送隔离改动分支并创建 Draft PR（严禁向 main/master 推送或自动合并） */
export function createDraftPr(input: {
	change: ChangeRecord;
	board?: BoardState;
	issue?: Pick<GithubIssue, "number" | "title" | "url">;
	costUsd?: number;
	remote?: string;
	ghBin?: string;
	dryRun?: boolean;
}): DraftPrResult {
	const { change, board, issue, costUsd, ghBin, dryRun } = input;
	const remote = input.remote?.trim() || "origin";
	const draft = buildEvidencePrDraft({ change, board, issue, costUsd });

	if (change.status === "running") {
		return { ok: false, ...draft, message: `改动 #${change.id} 仍在运行中，请等待完成后再创建 Draft PR。` };
	}
	if (change.status === "dropped") {
		return { ok: false, ...draft, message: `改动 #${change.id} 已丢弃，无法创建 Draft PR。` };
	}
	if (!change.branch || PROTECTED_BRANCH_RE.test(change.branch)) {
		return { ok: false, ...draft, message: `拒绝向受保护或无效分支（${change.branch || "空"}）创建 Draft PR；仅允许推送 Lemma 隔离分支。` };
	}
	if (!change.files.length) {
		return { ok: false, ...draft, message: `改动 #${change.id} 不包含任何文件变更，无法创建 Draft PR。` };
	}

	if (dryRun) {
		return {
			ok: true,
			...draft,
			dryRun: true,
			message: `已生成 Draft PR 预览（dry-run，未推送分支 ${change.branch}）。`,
		};
	}

	// 1. 仅推送该隔离改动分支到远端（不触碰主分支）
	const pushRes = spawnSync("git", ["-C", change.root, "push", "-u", remote, change.branch], {
		encoding: "utf8",
		timeout: 30_000,
		windowsHide: true,
	});
	if (pushRes.error || pushRes.status !== 0) {
		const errText = pushRes.error?.message || (pushRes.stderr || pushRes.stdout || "git push 失败").trim();
		return { ok: false, ...draft, message: `推送隔离分支 ${change.branch} 至 ${remote} 失败：${errText}` };
	}

	// 2. 通过 gh pr create --draft 创建草稿 PR（正文走 stdin 避免跨平台引号转义问题）
	const prRes = runGh(
		["pr", "create", "--draft", "--head", change.branch, "--title", draft.title, "--body-file", "-"],
		{ cwd: change.root, ghBin, input: draft.body, timeoutMs: 30_000 },
	);
	if (!prRes.ok) {
		return {
			ok: false,
			...draft,
			message: `分支 ${change.branch} 已推送，但创建 Draft PR 失败：${prRes.stderr || prRes.stdout || "gh pr create 失败"}。可手动执行：\n${draft.ghCommand}`,
		};
	}
	const urlMatch = prRes.stdout.match(/https?:\/\/\S+/);
	const prUrl = urlMatch?.[0] ?? prRes.stdout;
	return {
		ok: true,
		...draft,
		prUrl,
		message: `已创建 Draft PR：${prUrl}`,
	};
}

/** 生成 .pi-agent/MORNING-BRIEF.md 晨间简报，汇总无人值守长程运行结果、质量拦截与待决策项 */
export function buildMorningBrief(input: {
	goal?: string;
	board?: BoardState;
	changes: ChangeRecord[];
	stalls?: WorkflowStall[];
	costUsd?: number;
	issue?: Pick<GithubIssue, "number" | "title" | "url">;
	pr?: Pick<DraftPrResult, "prUrl" | "branch" | "ghCommand">;
	generatedAt?: number;
}): string {
	const at = input.generatedAt ?? Date.now();
	const tasks = boardTasks(input.board).filter((t) => t.status !== "dropped");
	const count = (s: BoardTask["status"]) => tasks.filter((t) => t.status === s).length;
	const activeChanges = input.changes.filter((c) => c.status !== "dropped" && c.files.length > 0);
	const passedIntegrations = activeChanges.filter((c) => c.integration?.status === "passed");
	const primaryChange = passedIntegrations.at(-1) ?? activeChanges.at(-1);

	const lines: string[] = [
		"# 晨间简报（MORNING-BRIEF.md）",
		"",
		`> 生成于 ${new Date(at).toLocaleString("zh-CN", { hour12: false })} · 共 ${tasks.length} 项任务：完成 ${count("done")}、待验收 ${count("review")}、进行中 ${count("doing")}、待办 ${count("todo")}、受阻 ${count("blocked")}${typeof input.costUsd === "number" ? ` · 累计花费 $${input.costUsd.toFixed(4)}` : ""}`,
		"",
	];

	if (input.issue) {
		lines.push("## 关联 GitHub Issue", `- **#${input.issue.number} ${input.issue.title}**（${input.issue.url}）`, "");
	} else if (input.goal) {
		lines.push("## 项目目标摘要", input.goal.split(/\r?\n/).slice(0, 6).join("\n"), "");
	}

	lines.push("## 任务与交付汇总");
	if (!tasks.length) {
		lines.push("- （暂无任务板记录）");
	} else {
		for (const t of tasks) {
			const changeTag = t.changes.length ? ` · 改动 ${t.changes.map((id) => `#${id}`).join("、")}` : "";
			const reviewTag = t.review ? ` · 复核 ${t.review.verdict}` : "";
			lines.push(`- **${t.id}** [${STATUS_LABEL[t.status]}] ${t.title}${changeTag}${reviewTag}`);
		}
	}
	lines.push("");

	// 质量防线拦截记录（盲审返工、对抗反例、Monitor 升档）
	const defenseHits: string[] = [];
	for (const t of tasks) {
		for (const chk of t.checksByMember ?? []) {
			if (chk.status === "rework" || chk.status === "blocked") {
				defenseHits.push(`- [盲审拦截] \`${t.id}\` (${chk.member} · ${chk.status})：${(chk.evidence ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
			}
		}
		if (t.challenge && (t.challenge.status === "rework" || t.challenge.status === "blocked")) {
			defenseHits.push(`- [对抗测试拦截] \`${t.id}\` (${t.challenge.member} · ${t.challenge.status})：${(t.challenge.evidence ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
		}
		if (t.escalated) {
			defenseHits.push(`- [Monitor 升档] \`${t.id}\`：\`${t.escalated.from}\` → \`${t.escalated.to}\`（${t.escalated.reason}）`);
		}
	}
	if (defenseHits.length) {
		lines.push("## 质量防线拦截与自愈记录", ...defenseHits, "");
	}

	// 改动与联合集成状态
	lines.push("## 代码改动与集成状态");
	if (!activeChanges.length) {
		lines.push("- 暂无待审查的代码改动分支。");
	} else {
		for (const ch of activeChanges.slice(-8)) {
			const intTag = ch.integration ? ` · 集成 ${ch.integration.status}` : "";
			lines.push(`- **#${ch.id}** (\`${ch.branch}\` · ${ch.agent})：${ch.files.length} 个文件 (+${ch.add} / -${ch.del}) · 状态 \`${ch.status}\`${intTag}`);
		}
	}
	lines.push("");

	// 停滞告警 / 受阻任务处理建议
	const blocked = tasks.filter((t) => t.status === "blocked");
	const stalls = input.stalls ?? [];
	if (blocked.length || stalls.length) {
		lines.push("## 需要人工介入的事项");
		for (const b of blocked) {
			const lastNote = b.notes.at(-1)?.replace(/\s+/g, " ").slice(0, 200) ?? "受阻";
			lines.push(`- **${b.id}** 受阻：${lastNote}（可执行 \`/task inspect ${b.id}\` 查看恢复建议）`);
		}
		for (const s of stalls) {
			lines.push(`- [Monitor ${s.kind}] \`${s.taskId}\`：${s.detail}`);
		}
		lines.push("");
	}

	// 下一步动作 / Draft PR
	lines.push("## 下一步人工决策");
	if (input.pr?.prUrl) {
		lines.push(`- **Draft PR 已创建**：${input.pr.prUrl}（分支 \`${input.pr.branch}\`，请在 GitHub 审阅后决定是否 Merge）`);
	} else if (primaryChange) {
		lines.push(`- 审查改动：\`/diff ${primaryChange.id}\``);
		lines.push(`- 确认合入本地主工作区：\`/apply ${primaryChange.id}\``);
		lines.push(`- 一键推送独立分支并创建 Draft PR：\`/pr ${primaryChange.id}\``);
	} else {
		lines.push("- 当前没有待合并改动，可查看 `/tasks` 决定后续任务。");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

export interface PrRef {
	owner: string;
	repo: string;
	number: number;
	url: string;
}

export interface PrReviewComment {
	author: string;
	state?: string;
	path?: string;
	line?: number;
	body: string;
	createdAt?: string;
}

export interface PrFailedCheck {
	name: string;
	conclusion: string;
	detailsUrl?: string;
	runId?: string;
	logExcerpt?: string;
}

export interface PrFeedback {
	owner: string;
	repo: string;
	number: number;
	title: string;
	url: string;
	state: string;
	headRefName: string;
	baseRefName: string;
	body: string;
	reviews: PrReviewComment[];
	comments: PrReviewComment[];
	failedChecks: PrFailedCheck[];
	source: "gh" | "api";
}

export interface PrSyncPushResult {
	ok: boolean;
	branch: string;
	prNumber: number;
	dryRun?: boolean;
	message: string;
}

/** 解析 PR 引用：支持完整 URL、owner/repo#123、#123 或 123 */
export function parsePrRef(input: string, cwd?: string): PrRef {
	const raw = input.trim();
	if (!raw) throw new Error("请提供 GitHub PR 链接或编号（如 123、#123 或 https://github.com/owner/repo/pull/123）。");

	const urlMatch = raw.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i);
	if (urlMatch) {
		const owner = urlMatch[1]!;
		const repo = urlMatch[2]!;
		const number = Number(urlMatch[3]);
		return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
	}

	const slugMatch = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/);
	if (slugMatch) {
		const owner = slugMatch[1]!;
		const repo = slugMatch[2]!;
		const number = Number(slugMatch[3]);
		return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
	}

	const numMatch = raw.match(/^#?(\d+)$/);
	if (numMatch) {
		const number = Number(numMatch[1]);
		const detected = cwd ? detectGithubRepo(cwd) : undefined;
		if (!detected) {
			throw new Error(`无法从当前目录识别 GitHub origin 仓库；请改用 owner/repo#${number} 或完整 PR URL。`);
		}
		return {
			owner: detected.owner,
			repo: detected.repo,
			number,
			url: `https://github.com/${detected.owner}/${detected.repo}/pull/${number}`,
		};
	}

	throw new Error(`无法识别的 GitHub PR 格式：${raw}（支持 123、#123、owner/repo#123 或完整 URL）。`);
}

function extractGithubRunId(url?: string): string | undefined {
	if (!url) return undefined;
	const m = url.match(/\/actions\/runs\/(\d+)/i);
	return m?.[1];
}

function isFailedCheckConclusion(conclusion: unknown, state?: unknown): boolean {
	const val = String(conclusion || state || "").toLowerCase();
	return val === "failure" || val === "timed_out" || val === "error" || val === "action_required" || val === "startup_failure";
}

/**
 * 拉取 Pull Request 上的人类 Review 批注、普通评论及失败的 GitHub Actions CI 日志：
 * 优先复用本机 gh CLI，不可用时降级到只读 GitHub REST API。
 */
export async function fetchPrFeedback(
	refInput: string | PrRef,
	opts: { cwd?: string; ghBin?: string; fetcher?: typeof fetch; token?: string } = {},
): Promise<PrFeedback> {
	const ref = typeof refInput === "string" ? parsePrRef(refInput, opts.cwd) : refInput;
	const repoSlug = `${ref.owner}/${ref.repo}`;

	const ghRes = runGh(
		[
			"pr",
			"view",
			String(ref.number),
			"--repo",
			repoSlug,
			"--json",
			"number,title,url,state,headRefName,baseRefName,body,reviews,comments,statusCheckRollup",
		],
		{ cwd: opts.cwd, ghBin: opts.ghBin },
	);

	if (ghRes.ok && ghRes.stdout) {
		try {
			const data = JSON.parse(ghRes.stdout) as any;
			const reviews: PrReviewComment[] = [];
			if (Array.isArray(data.reviews)) {
				for (const r of data.reviews) {
					const body = String(r?.body ?? "").trim();
					const state = String(r?.state ?? "").trim();
					if (!body && state !== "CHANGES_REQUESTED") continue;
					reviews.push({
						author: String(r?.author?.login ?? "reviewer"),
						...(state ? { state } : {}),
						body: body || `(${state})`,
						...(r?.submittedAt ? { createdAt: String(r.submittedAt) } : {}),
					});
				}
			}

			// 额外尝试获取行内代码 Review 评论（若 gh 不支持或无权则静默跳过）
			const inlineRes = runGh(["api", `repos/${repoSlug}/pulls/${ref.number}/comments`], {
				cwd: opts.cwd,
				ghBin: opts.ghBin,
				timeoutMs: 10_000,
			});
			if (inlineRes.ok && inlineRes.stdout) {
				try {
					const inlineList = JSON.parse(inlineRes.stdout);
					if (Array.isArray(inlineList)) {
						for (const item of inlineList) {
							const body = String(item?.body ?? "").trim();
							if (!body) continue;
							const lineNum = Number(item?.line ?? item?.original_line);
							reviews.push({
								author: String(item?.user?.login ?? "reviewer"),
								...(item?.path ? { path: String(item.path) } : {}),
								...(Number.isFinite(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
								body,
								...(item?.created_at ? { createdAt: String(item.created_at) } : {}),
							});
						}
					}
				} catch {
					// ignore invalid inline JSON
				}
			}

			const comments: PrReviewComment[] = Array.isArray(data.comments)
				? data.comments
						.map((cm: any) => ({
							author: String(cm?.author?.login ?? "user"),
							body: String(cm?.body ?? "").trim(),
							...(cm?.createdAt ? { createdAt: String(cm.createdAt) } : {}),
						}))
						.filter((cm: PrReviewComment) => Boolean(cm.body))
				: [];

			const failedChecks: PrFailedCheck[] = [];
			const seenRuns = new Set<string>();
			if (Array.isArray(data.statusCheckRollup)) {
				for (const chk of data.statusCheckRollup) {
					const conclusion = String(chk?.conclusion ?? chk?.state ?? chk?.status ?? "");
					if (!isFailedCheckConclusion(chk?.conclusion, chk?.state)) continue;
					const detailsUrl = chk?.detailsUrl || chk?.targetUrl ? String(chk.detailsUrl || chk.targetUrl) : undefined;
					const runId = extractGithubRunId(detailsUrl);
					let logExcerpt: string | undefined;
					if (runId && !seenRuns.has(runId) && seenRuns.size < 3) {
						seenRuns.add(runId);
						const logRes = runGh(["run", "view", runId, "--repo", repoSlug, "--log-failed"], {
							cwd: opts.cwd,
							ghBin: opts.ghBin,
							timeoutMs: 15_000,
						});
						if (logRes.ok && logRes.stdout) {
							logExcerpt = logRes.stdout.slice(-2400);
						}
					}
					failedChecks.push({
						name: String(chk?.name ?? chk?.context ?? "CI Check"),
						conclusion: conclusion || "FAILURE",
						...(detailsUrl ? { detailsUrl } : {}),
						...(runId ? { runId } : {}),
						...(logExcerpt ? { logExcerpt } : {}),
					});
				}
			}

			return {
				owner: ref.owner,
				repo: ref.repo,
				number: Number(data.number ?? ref.number),
				title: String(data.title ?? "").trim() || `PR #${ref.number}`,
				url: String(data.url ?? ref.url),
				state: String(data.state ?? "OPEN"),
				headRefName: String(data.headRefName ?? "").trim(),
				baseRefName: String(data.baseRefName ?? "main").trim() || "main",
				body: String(data.body ?? "").trim(),
				reviews,
				comments,
				failedChecks,
				source: "gh",
			};
		} catch {
			// fall back to REST API
		}
	}

	const doFetch = opts.fetcher ?? fetch;
	const token = opts.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "lemma-agent",
	};
	if (token) headers.Authorization = `Bearer ${token}`;

	const prResp = await doFetch(`https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, { headers });
	if (!prResp.ok) {
		throw new Error(`无法拉取 PR #${ref.number}（gh: ${ghRes.stderr || "不可用"}; HTTP ${prResp.status}）。`);
	}
	const prJson = (await prResp.json()) as any;
	let reviews: PrReviewComment[] = [];
	try {
		const revResp = await doFetch(`https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`, { headers });
		if (revResp.ok) {
			const revList = (await revResp.json()) as any[];
			if (Array.isArray(revList)) {
				reviews = revList
					.filter((r) => Boolean(r?.body?.trim()) || r?.state === "CHANGES_REQUESTED")
					.map((r) => ({
						author: String(r?.user?.login ?? "reviewer"),
						...(r?.state ? { state: String(r.state) } : {}),
						body: String(r?.body ?? "").trim() || `(${String(r?.state ?? "REVIEW")})`,
						...(r?.submitted_at ? { createdAt: String(r.submitted_at) } : {}),
					}));
			}
		}
	} catch {
		// best effort
	}
	return {
		owner: ref.owner,
		repo: ref.repo,
		number: Number(prJson.number ?? ref.number),
		title: String(prJson.title ?? "").trim() || `PR #${ref.number}`,
		url: String(prJson.html_url ?? ref.url),
		state: String(prJson.state ?? "open"),
		headRefName: String(prJson.head?.ref ?? "").trim(),
		baseRefName: String(prJson.base?.ref ?? "main").trim() || "main",
		body: String(prJson.body ?? "").trim(),
		reviews,
		comments: [],
		failedChecks: [],
		source: "api",
	};
}

/** 将 PR Review 批注与失败 CI 日志整理成总控可直接执行的精准修复指令 */
export function buildPrSyncPrompt(feedback: PrFeedback): string {
	const lines: string[] = [
		`请根据 GitHub Pull Request #${feedback.number}（${feedback.title}，${feedback.url}）的最新人工审查意见与 CI 检查结果，完成针对性修复与复验：`,
		`- 源分支：\`${feedback.headRefName || "当前 PR 分支"}\` → 目标分支：\`${feedback.baseRefName}\``,
		`1) 先用只读代码感知工具（repo_map / outline_file / find_symbol / read）核对下面每条 Review 意见与 CI 失败日志对应的真实源码；`,
		`2) 使用 plan_tasks 或 fast_path 在隔离 worktree 内实施最小必要修复，严格禁止修改 ${feedback.baseRefName}/main/master，禁止强推（force push）；`,
		`3) 完成独立盲审与只读测试复验后，汇报每条 Review 意见与 CI 检查的逐项修复情况，等待人工确认或一键同步推送到原 PR 分支。`,
	];

	if (feedback.reviews.length) {
		lines.push("", `【人类 Review 意见（${feedback.reviews.length} 条）】`);
		for (const r of feedback.reviews.slice(0, 12)) {
			const loc = r.path ? `${r.path}${r.line ? `:${r.line}` : ""} · ` : "";
			const state = r.state ? `[${r.state}] ` : "";
			lines.push(`- **@${r.author}** ${state}${loc}${r.body.replace(/\s+/g, " ").slice(0, 420)}`);
		}
	}

	if (feedback.comments.length) {
		lines.push("", `【PR 讨论评论（${feedback.comments.length} 条）】`);
		for (const c of feedback.comments.slice(0, 8)) {
			lines.push(`- **@${c.author}**：${c.body.replace(/\s+/g, " ").slice(0, 320)}`);
		}
	}

	if (feedback.failedChecks.length) {
		lines.push("", `【失败的 CI 检查（${feedback.failedChecks.length} 项）】`);
		for (const chk of feedback.failedChecks.slice(0, 5)) {
			lines.push(`- **${chk.name}** (${chk.conclusion})${chk.detailsUrl ? ` · ${chk.detailsUrl}` : ""}`);
			if (chk.logExcerpt) {
				lines.push("```text", chk.logExcerpt.trim(), "```");
			}
		}
	}

	if (!feedback.reviews.length && !feedback.comments.length && !feedback.failedChecks.length) {
		lines.push("", "【当前反馈状态】", "暂未发现未解决的 Review 批注或失败 CI；请仅在确认本地有遗漏测试时做补充核验。");
	}
	return lines.join("\n");
}

/** 将已验证改动提交受控非强推同步至既有 PR 的 head 分支（严禁推送 main/master 等受保护分支） */
export function pushPrBranchFix(input: {
	change: ChangeRecord;
	headBranch: string;
	prNumber: number;
	remote?: string;
	dryRun?: boolean;
}): PrSyncPushResult {
	const branch = input.headBranch.trim();
	const remote = input.remote?.trim() || "origin";
	if (!branch || PROTECTED_BRANCH_RE.test(branch)) {
		return {
			ok: false,
			branch,
			prNumber: input.prNumber,
			message: `安全拦截：拒绝向受保护或无效分支（${branch || "空"}）推送 PR #${input.prNumber} 的修复提交。`,
		};
	}
	if (!input.change.branch || PROTECTED_BRANCH_RE.test(input.change.branch)) {
		return {
			ok: false,
			branch,
			prNumber: input.prNumber,
			message: `安全拦截：改动 #${input.change.id} 来源分支无效或为受保护分支（${input.change.branch || "空"}）。`,
		};
	}
	if (input.change.status === "running" || input.change.status === "dropped" || !input.change.files.length) {
		return {
			ok: false,
			branch,
			prNumber: input.prNumber,
			message: `改动 #${input.change.id} 当前状态（${input.change.status}，${input.change.files.length} 个文件）不可同步推送。`,
		};
	}
	if (input.dryRun) {
		return {
			ok: true,
			branch,
			prNumber: input.prNumber,
			dryRun: true,
			message: `PR #${input.prNumber} 同步推送预览（dry-run）：将把 ${input.change.head.slice(0, 12)} 非强推至 ${remote}/${branch}。`,
		};
	}

	const pushRes = spawnSync("git", ["-C", input.change.root, "push", remote, `${input.change.head}:refs/heads/${branch}`], {
		encoding: "utf8",
		timeout: 30_000,
		windowsHide: true,
	});
	if (pushRes.error || pushRes.status !== 0) {
		const errText = pushRes.error?.message || (pushRes.stderr || pushRes.stdout || "git push 失败").trim();
		return {
			ok: false,
			branch,
			prNumber: input.prNumber,
			message: `推送改动 #${input.change.id} 到 PR #${input.prNumber} 分支 ${remote}/${branch} 失败：${errText}`,
		};
	}
	return {
		ok: true,
		branch,
		prNumber: input.prNumber,
		message: `已将改动 #${input.change.id} 非强推同步到 PR #${input.prNumber} 分支 ${remote}/${branch}。`,
	};
}

export interface BatchIssueItemResult {
	ref: string;
	issue?: Pick<GithubIssue, "number" | "title" | "url">;
	status: "passed" | "failed" | "skipped";
	changeId?: string;
	branch?: string;
	prUrl?: string;
	durationMs: number;
	costUsd?: number;
	blindReworks: number;
	message?: string;
}

export interface ChangeQualitySummary {
	changeId: string;
	blindAccepted: number;
	blindReworks: number;
	blindBlocked: number;
	challengerPassed: number;
	challengerFailed: number;
	escalatedCount: number;
	integrationStatus?: string;
	labels: string[];
}

/** 解析批量 Issue 列表（支持逗号/空格分隔并去重，自动过滤 `--` 开头的 CLI 选项） */
export function parseBatchIssueRefs(raw: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const token of raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
		if (token.startsWith("--") || seen.has(token)) continue;
		seen.add(token);
		out.push(token);
	}
	return out;
}

/** 识别上游余额/配额耗尽错误，用于批量队列立即熔断 */
export function isFatalBillingOrQuotaError(message: string | undefined): boolean {
	if (!message) return false;
	return /insufficient_balance_error|insufficient_quota|insufficient balance|payment required|\b402\b/i.test(message);
}

/**
 * 夜间批量 Issue 队列执行器：按序执行多条 Issue 研发闭环，
 * 单条失败自动捕获隔离；若遇到 402/配额耗尽等账单类硬中断，立即熔断剩余队列以免重复撞墙。
 */
export async function runIssueBatchQueue(input: {
	refs: string[];
	runSingle: (ref: string, index: number, total: number) => Promise<Omit<BatchIssueItemResult, "ref" | "durationMs">>;
	onItemDone?: (item: BatchIssueItemResult, index: number, total: number) => void;
}): Promise<BatchIssueItemResult[]> {
	const results: BatchIssueItemResult[] = [];
	const total = input.refs.length;
	for (let i = 0; i < total; i++) {
		const ref = input.refs[i]!;
		const startedAt = Date.now();
		let item: BatchIssueItemResult;
		try {
			const res = await input.runSingle(ref, i, total);
			item = { ref, durationMs: Date.now() - startedAt, ...res };
		} catch (err) {
			item = {
				ref,
				status: "failed",
				durationMs: Date.now() - startedAt,
				blindReworks: 0,
				message: err instanceof Error ? err.message : String(err),
			};
		}
		results.push(item);
		input.onItemDone?.(item, i, total);
		if (item.status === "failed" && isFatalBillingOrQuotaError(item.message)) {
			for (let j = i + 1; j < total; j++) {
				const skippedItem: BatchIssueItemResult = {
					ref: input.refs[j]!,
					status: "failed",
					durationMs: 0,
					blindReworks: 0,
					message: "已熔断暂停：上游余额/配额不足，充值或切换 Key 后可继续",
				};
				results.push(skippedItem);
				input.onItemDone?.(skippedItem, j, total);
			}
			break;
		}
	}
	return results;
}

/**
 * 基于本轮 Issue 执行前后 Changes 与 Board 的增量快照，判定批量队列单项是否真正闭环通过：
 * 1) 绝不复用上一条 Issue 遗留的旧改动；
 * 2) 本轮有受阻/失败或未完成任务，或未产出有效通过验收的改动时，严禁标为 passed。
 */
export function evaluateBatchIssueOutcome(input: {
	settledStatus: string;
	settledDetail?: string;
	changes: ChangeRecord[];
	beforeChangeUpdated: ReadonlyMap<string, number>;
	board: BoardState | undefined;
	beforeTaskUpdated: ReadonlyMap<string, number>;
}): {
	status: "passed" | "failed";
	primary?: ChangeRecord;
	blindReworks: number;
	message: string;
} {
	const touchedChanges = input.changes.filter((ch) => {
		const prev = input.beforeChangeUpdated.get(ch.id);
		return prev === undefined || (ch.updatedAt ?? 0) > prev;
	});
	const primary =
		touchedChanges.findLast((ch) => ch.integration?.status === "passed" && ch.status !== "dropped") ??
		touchedChanges.findLast((ch) => ch.status !== "dropped" && ch.files.length > 0 && (!ch.verification || ch.verification.passed));

	const touchedTasks = Object.entries(input.board?.tasks ?? {})
		.filter(([id, task]) => {
			const prev = input.beforeTaskUpdated.get(id);
			return prev === undefined || (task.updatedAt ?? 0) > prev;
		})
		.map(([, task]) => task);

	const blindReworks = touchedTasks.reduce(
		(sum, t) => sum + (t.checksByMember?.filter((chk) => chk.status === "rework").length ?? 0),
		0,
	);

	if (input.settledStatus !== "done") {
		const suffix = input.settledDetail ? ` — ${input.settledDetail}` : "";
		return { status: "failed", primary, blindReworks, message: `结束状态：${input.settledStatus}${suffix}` };
	}
	const badTasks = touchedTasks.filter((t) => t.status === "blocked");
	if (badTasks.length > 0) {
		return {
			status: "failed",
			primary,
			blindReworks,
			message: `存在受阻任务：${badTasks.map((t) => t.id).join("、")}`,
		};
	}
	const incomplete = touchedTasks.filter((t) => t.status !== "done");
	if (touchedTasks.length > 0 && incomplete.length > 0) {
		return {
			status: "failed",
			primary,
			blindReworks,
			message: `尚有 ${incomplete.length} 项任务未完成（${incomplete.map((t) => t.id).join("、")}）`,
		};
	}
	if (!primary || (primary.verification && !primary.verification.passed)) {
		return {
			status: "failed",
			primary,
			blindReworks,
			message: "未产出通过验收的代码改动",
		};
	}
	return { status: "passed", primary, blindReworks, message: "闭环完成" };
}

/** 汇总多个 Batch Issue 的夜间执行成果、花费、Draft PR 与失败项为统一的 MORNING-BRIEF.md */
export function buildBatchMorningBrief(input: {
	results: BatchIssueItemResult[];
	costUsd?: number;
	generatedAt?: number;
}): string {
	const at = input.generatedAt ?? Date.now();
	const passed = input.results.filter((r) => r.status === "passed").length;
	const skipped = input.results.filter((r) => r.status === "skipped").length;
	const failed = input.results.length - passed - skipped;
	const totalCost = input.costUsd ?? input.results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

	const summaryCounts = skipped > 0
		? `成功 ${passed} 个、跳过 ${skipped} 个、失败 ${failed} 个`
		: `成功 ${passed} 个、失败 ${failed} 个`;
	const lines: string[] = [
		"# 批量夜间晨间简报（MORNING-BRIEF.md）",
		"",
		`> 生成于 ${new Date(at).toLocaleString("zh-CN", { hour12: false })} · 共处理 ${input.results.length} 个 Issue：${summaryCounts}${totalCost > 0 ? ` · 累计估算花费 $${totalCost.toFixed(4)}` : ""}`,
		"",
		"## 队列汇总",
		"",
		"| Issue | 状态 | 改动分支 | 盲审返工 | 耗时 | 交付 / 说明 |",
		"|---|---|---|---:|---:|---|",
	];

	for (const r of input.results) {
		const title = r.issue ? `#${r.issue.number} ${r.issue.title.slice(0, 40)}` : r.ref;
		const statusLabel = r.status === "passed" ? "PASS" : r.status === "skipped" ? "SKIP" : "FAIL";
		const branchCell = r.changeId ? `#${r.changeId} (\`${r.branch ?? "-"}\`)` : "-";
		const delivery = r.prUrl ? `[Draft PR](${r.prUrl})` : (r.message ?? "-").replace(/[\r\n|]+/g, " ").slice(0, 90);
		lines.push(`| ${title} | ${statusLabel} | ${branchCell} | ${r.blindReworks} | ${(r.durationMs / 1000).toFixed(1)}s | ${delivery} |`);
	}

	const failures = input.results.filter((r) => r.status === "failed");
	if (failures.length) {
		lines.push("", "## 需要人工处理的失败项");
		for (const f of failures) {
			lines.push(`- **${f.ref}**${f.issue ? ` (${f.issue.title})` : ""}：${f.message ?? "执行未完成"}`);
		}
	}

	lines.push(
		"",
		"## 下一步人工决策",
		"- 在终端用 `/changes`、`/diff <ID>` 审阅或用 `/apply <ID>` 确认合入本地工作区；",
		"- 已生成的 Draft PR 可直接在 GitHub Review 后决定 Merge（所有变动仅保留在隔离分支，未触碰主干）；",
		"- 执行 `/learn promote --sync` 可将本轮盲审与自愈经验自动沉淀到 `.pi-agent/RULES.md`。",
	);
	return `${lines.join("\n").trimEnd()}\n`;
}

/** 从 TaskBoard 提取某个代码改动关联的盲审、对抗测试、Monitor 升档与联合集成质量徽章 */
export function summarizeChangeQuality(change: ChangeRecord, board?: BoardState): ChangeQualitySummary {
	const tasks = boardTasks(board).filter((t) => t.status !== "dropped");
	const related = tasks.filter(
		(t) =>
			t.changes.includes(change.id) ||
			(change.integration?.sources.some((s) => t.changes.includes(s.id)) ?? false),
	);

	let blindAccepted = 0;
	let blindReworks = 0;
	let blindBlocked = 0;
	let challengerPassed = 0;
	let challengerFailed = 0;
	let escalatedCount = 0;

	for (const t of related) {
		for (const chk of t.checksByMember ?? []) {
			if (chk.status === "accepted") blindAccepted++;
			else if (chk.status === "rework") blindReworks++;
			else if (chk.status === "blocked") blindBlocked++;
		}
		if (t.challenge) {
			if (t.challenge.status === "passed") challengerPassed++;
			else if (t.challenge.status === "rework" || t.challenge.status === "blocked" || t.challenge.status === "failed") challengerFailed++;
		}
		if (t.escalated) escalatedCount++;
	}

	const labels: string[] = [];
	if (blindAccepted > 0) labels.push(`盲审通过 ${blindAccepted}`);
	if (blindReworks > 0) labels.push(`盲审打回 ${blindReworks}`);
	if (blindBlocked > 0) labels.push(`盲审拦截 ${blindBlocked}`);
	if (challengerPassed > 0) labels.push(`对抗通过`);
	if (escalatedCount > 0) labels.push(`Monitor 升档 ${escalatedCount}`);
	if (change.integration?.status === "passed") labels.push("集成全绿");
	else if (change.integration?.status === "failed" || change.integration?.status === "conflict") labels.push(`集成 ${change.integration.status}`);

	return {
		changeId: change.id,
		blindAccepted,
		blindReworks,
		blindBlocked,
		challengerPassed,
		challengerFailed,
		escalatedCount,
		...(change.integration?.status ? { integrationStatus: change.integration.status } : {}),
		labels,
	};
}
