// GitHub Issue 摄取 -> GOAL.md -> 晨间简报（MORNING-BRIEF.md）-> 受控 Draft PR 端到端闭环测试
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { Board, type BoardState } from "../src/board.ts";
import type { ChangeRecord } from "../src/changes.ts";
import {
	buildBatchMorningBrief,
	buildEvidencePrDraft,
	buildIssueAutonomousPrompt,
	buildMorningBrief,
	buildPrSyncPrompt,
	checkRepoContributionPolicy,
	createDraftPr,
	evaluateBatchIssueOutcome,
	fetchGithubIssue,
	fetchPrFeedback,
	formatIssueGoal,
	parseBatchIssueRefs,
	parseGithubRepoFromRemote,
	parseIssueRef,
	parsePrRef,
	pushPrBranchFix,
	runIssueBatchQueue,
	summarizeChangeQuality,
} from "../src/issue-workflow.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const workRoot = mkdtempSync(join(tmpdir(), "lemma-issue-wf-"));
const bareRemote = join(workRoot, "origin.git");
const ghLogPath = join(workRoot, "gh-calls.json");

function gitRun(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function makeMockGh(): string {
	const handlerScript = join(workRoot, "mock-gh.mjs");
	writeFileSync(
		handlerScript,
		`
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = args.includes("-") ? readFileSync(0, "utf8") : "";
writeFileSync(${JSON.stringify(ghLogPath)}, JSON.stringify({ args, stdin }, null, 2));
if (args[0] === "issue" && args[1] === "view") {
	console.log(JSON.stringify({
		number: 42,
		title: "Fix retry timeout edge case",
		body: "Ensure abort signal short-circuits backoff.",
		url: "https://github.com/acme/demo/issues/42",
		state: "OPEN",
		labels: [{ name: "bug" }],
		comments: [{ author: { login: "alice" }, body: "Reproduced on Node 22." }],
	}));
	process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
	if (!args.includes("--draft")) {
		console.error("missing --draft flag");
		process.exit(2);
	}
	console.log("https://github.com/acme/demo/pull/99");
	process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
	console.log(JSON.stringify({
		number: 99,
		title: "[Lemma] Fix #42: retry timeout",
		url: "https://github.com/acme/demo/pull/99",
		state: "OPEN",
		headRefName: "pi/coder-pr001",
		baseRefName: "main",
		body: "Initial draft PR",
		reviews: [{ author: { login: "reviewer1" }, state: "CHANGES_REQUESTED", body: "Please guard negative timeout values." }],
		comments: [{ author: { login: "maintainer" }, body: "Also add unit test for already-aborted signal." }],
		statusCheckRollup: [
			{ name: "test / unit", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/demo/actions/runs/778899/job/1" },
		],
	}));
	process.exit(0);
}
if (args[0] === "api" && String(args[1]).includes("/pulls/99/comments")) {
	console.log(JSON.stringify([
		{ user: { login: "reviewer1" }, path: "src.js", line: 12, body: "Throw RangeError when timeout < 0." },
	]));
	process.exit(0);
}
if (args[0] === "run" && args[1] === "view" && args[2] === "778899") {
	console.log("AssertionError: expected RangeError on negative timeout at src.js:12");
	process.exit(0);
}
process.exit(1);
`,
		"utf8",
	);
	if (process.platform === "win32") return handlerScript;
	const shPath = join(workRoot, "mock-gh.sh");
	writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${handlerScript}" "$@"\n`, "utf8");
	chmodSync(shPath, 0o755);
	return shPath;
}

try {
	// 1. URL / slug / remote 解析与 REST 回退摄取测试
	assert.deepEqual(parseGithubRepoFromRemote("git@github.com:acme/demo.git"), { owner: "acme", repo: "demo" });
	assert.deepEqual(parseGithubRepoFromRemote("https://github.com/acme/demo.git"), { owner: "acme", repo: "demo" });

	const rUrl = parseIssueRef("https://github.com/acme/demo/issues/42");
	assert.equal(rUrl.number, 42);
	assert.equal(rUrl.owner, "acme");
	const rSlug = parseIssueRef("acme/demo#7");
	assert.equal(rSlug.repo, "demo");
	assert.equal(rSlug.number, 7);

	const mockGhBin = makeMockGh();
	const ghIssue = await fetchGithubIssue("acme/demo#42", { ghBin: mockGhBin });
	assert.equal(ghIssue.source, "gh");
	assert.equal(ghIssue.labels[0], "bug");
	assert.equal(ghIssue.comments[0]?.author, "alice");

	const restIssue = await fetchGithubIssue("acme/demo#88", {
		ghBin: join(workRoot, "nonexistent-gh-bin"),
		fetcher: (async (url: string) => {
			if (url.endsWith("/issues/88")) {
				return new Response(
					JSON.stringify({
						number: 88,
						title: "REST fallback issue",
						body: "Fallback body",
						state: "open",
						html_url: "https://github.com/acme/demo/issues/88",
						labels: [{ name: "enhancement" }],
						comments: 1,
						comments_url: "https://api.github.com/repos/acme/demo/issues/88/comments",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify([{ user: { login: "bob" }, body: "Looks good", created_at: "2026-11-29T00:00:00Z" }]),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as any,
	});
	assert.equal(restIssue.source, "api");
	assert.equal(restIssue.title, "REST fallback issue");
	assert.equal(restIssue.comments[0]?.author, "bob");
	check(true, "parseIssueRef / gh CLI 摄取 / GitHub REST API 回退全部通过");

	// 2. 初始化带 bare origin 的 Git 仓库与隔离分支改动，验证 createDraftPr 与防误推主干保护
	const config = testConfig(join(workRoot, "repo"));
	const repoDir = config.workdir;
	mkdirSync(repoDir, { recursive: true });
	execFileSync("git", ["init", "--bare", bareRemote], { windowsHide: true });
	gitRun(repoDir, "init", "-q", "-b", "main");
	gitRun(repoDir, "config", "user.name", "Tester");
	gitRun(repoDir, "config", "user.email", "tester@local");
	writeFileSync(join(repoDir, ".gitignore"), "*.sqlite*\nworktrees/\n.pi-agent/\n");
	writeFileSync(join(repoDir, "src.js"), "export const v = 1;\n");
	gitRun(repoDir, "add", "-A");
	gitRun(repoDir, "commit", "-qm", "init");
	gitRun(repoDir, "remote", "add", "origin", bareRemote);
	gitRun(repoDir, "push", "-qu", "origin", "main");
	const baseSha = gitRun(repoDir, "rev-parse", "HEAD");

	// 建立隔离分支 pi/coder-pr001 并提交一次变更
	gitRun(repoDir, "checkout", "-qb", "pi/coder-pr001");
	writeFileSync(join(repoDir, "src.js"), "export const v = 2;\n");
	gitRun(repoDir, "add", "src.js");
	gitRun(repoDir, "commit", "-qm", "fix issue 42");
	const branchSha = gitRun(repoDir, "rev-parse", "HEAD");
	gitRun(repoDir, "checkout", "-q", "main");

	const fakeChange: ChangeRecord = {
		id: "pr001",
		agent: "coder",
		model: "deepseek-flash",
		callId: "c-pr-1",
		task: "Fix retry timeout edge case",
		root: repoDir,
		subdir: "",
		path: repoDir,
		branch: "pi/coder-pr001",
		base: baseSha,
		head: branchSha,
		files: [{ path: "src.js", add: 1, del: 1 }],
		add: 1,
		del: 1,
		status: "pending",
		verification: { passed: true, head: branchSha, at: Date.now(), checks: [] },
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};

	const boardState: BoardState = {
		tasks: {
			T1: {
				id: "T1",
				title: "修复 retry AbortSignal 边界",
				status: "done",
				deps: [],
				notes: ["验收通过"],
				dispatches: ["c-pr-1"],
				changes: ["pr001"],
				checksByMember: [
					{ sourceResultId: "dispatch:1", member: "auditor", status: "accepted", evidence: "盲审核验 AbortSignal 边界通过", at: Date.now() },
				],
				challenge: {
					sourceResultId: "dispatch:1",
					member: "challenger",
					status: "passed",
					evidence: "极端负值与立即 abort 反例全过",
					at: Date.now(),
				},
				escalated: { from: "coder", to: "codex", reason: "返工两次升档修复", at: Date.now() },
				review: { resultId: "dispatch:1", verdict: "accepted", evidence: "通过", at: Date.now() },
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
		},
		order: ["T1"],
		nextId: 2,
		updatedAt: Date.now(),
	};

	const blockedMainPr = createDraftPr({
		change: { ...fakeChange, branch: "main" },
		board: boardState,
		issue: ghIssue,
		ghBin: mockGhBin,
	});
	assert.equal(blockedMainPr.ok, false);
	assert(blockedMainPr.message.includes("受保护"), "严禁向 main 创建/推送 Draft PR");

	const evidenceDraft = buildEvidencePrDraft({ change: fakeChange, board: boardState, issue: ghIssue, costUsd: 0.0123 });
	assert(evidenceDraft.title.includes("#42"));
	assert(evidenceDraft.body.includes("Closes #42"));
	assert(evidenceDraft.body.includes("独立代码盲审"));
	assert(evidenceDraft.body.includes("对抗测试"));
	assert(evidenceDraft.body.includes("Monitor 自动升档记录"));
	assert(evidenceDraft.body.includes("$0.0123"));

	const prCreated = createDraftPr({ change: fakeChange, board: boardState, issue: ghIssue, costUsd: 0.0123, ghBin: mockGhBin });
	assert.equal(prCreated.ok, true, prCreated.message);
	assert.equal(prCreated.prUrl, "https://github.com/acme/demo/pull/99");
	const ghRecorded = JSON.parse(readFileSync(ghLogPath, "utf8"));
	assert(ghRecorded.args.includes("--draft"));
	assert(ghRecorded.args.includes("pi/coder-pr001"));
	assert(ghRecorded.stdin.includes("Closes #42"));
	const remoteBranches = execFileSync("git", ["--git-dir", bareRemote, "branch"], { encoding: "utf8" });
	assert(remoteBranches.includes("pi/coder-pr001"), "远端收到隔离分支推送");
	assert.equal(
		execFileSync("git", ["--git-dir", bareRemote, "rev-parse", "refs/heads/main"], { encoding: "utf8" }).trim(),
		baseSha,
		"far remote main 分支保持零污染未改动",
	);
	check(true, "createDraftPr 拒绝受保护主分支、成功推送隔离分支并附带盲审/对抗证据链创建 Draft PR");

	// 3. Morning Brief 与 Admin HTTP 接口集成测试
	const goalMd = formatIssueGoal(ghIssue);
	assert(goalMd.includes("# GitHub Issue #42"));
	const autoPrompt = buildIssueAutonomousPrompt(ghIssue);
	assert(autoPrompt.includes('mode:"strict"') && autoPrompt.includes("reviewer:{blind:true}"));

	const briefMd = buildMorningBrief({
		goal: goalMd,
		board: boardState,
		changes: [fakeChange],
		costUsd: 0.0123,
		issue: ghIssue,
		pr: prCreated,
	});
	assert(briefMd.includes("MORNING-BRIEF.md") && briefMd.includes("https://github.com/acme/demo/pull/99"));

	const app = await openApp(config, fauxOrchestrator(), ctx);
	await app.harness.commit(async (tx) => {
		const doc = await tx.doc(Board);
		doc.tasks = boardState.tasks;
		doc.order = boardState.order;
		doc.nextId = boardState.nextId;
	}, ctx);
	app.changes.upsert(fakeChange);
	const admin = await startAdmin({ app, config, configPath: "test.json", orchestrator: { ...fauxOrchestrator(), describe: "faux" }, port: 0, context: ctx });

	try {
		const briefResp = await fetch(`${admin.url}/api/morning-brief`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: "{}",
		});
		assert.equal(briefResp.status, 200);
		const briefJson = (await briefResp.json()) as any;
		assert.equal(briefJson.ok, true);
		assert(existsSync(briefJson.path), "MORNING-BRIEF.md 物理落盘");

		const stateJson = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
		assert.equal(stateJson.hasMorningBrief, true);
		assert(stateJson.morningBriefPreview.includes("T1"));

		const dryPrResp = await fetch(`${admin.url}/api/changes/pr001/draft-pr`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: JSON.stringify({ dryRun: true, issueNumber: 42, issueTitle: ghIssue.title, issueUrl: ghIssue.url }),
		});
		assert.equal(dryPrResp.status, 200);
		const dryPrJson = (await dryPrResp.json()) as any;
		assert.equal(dryPrJson.ok, true);
		assert.equal(dryPrJson.dryRun, true);
		assert(dryPrJson.body.includes("Closes #42"));
		check(true, "Admin /api/morning-brief、/api/state、/api/changes/:id/draft-pr 端到端闭环通过");

		// 4. Phase 3：Post-PR Lifecycle（PR 反馈摄取、失败 CI 日志提取、修复指令生成、非强推同步 PR 分支与防主干校验）
		const prParsedUrl = parsePrRef("https://github.com/acme/demo/pull/99");
		assert.equal(prParsedUrl.number, 99);
		const prFeedback = await fetchPrFeedback("acme/demo#99", { ghBin: mockGhBin });
		assert.equal(prFeedback.headRefName, "pi/coder-pr001");
		assert(prFeedback.reviews.some((r) => r.path === "src.js" && r.line === 12), "提取行内 Review 文件与行号");
		assert(prFeedback.comments.some((c) => c.author === "maintainer"), "提取 PR 讨论评论");
		assert.equal(prFeedback.failedChecks[0]?.runId, "778899");
		assert(prFeedback.failedChecks[0]?.logExcerpt?.includes("AssertionError: expected RangeError"), "自动抓取失败 CI 日志片段");

		const syncPrompt = buildPrSyncPrompt(prFeedback);
		assert(syncPrompt.includes("src.js:12") && syncPrompt.includes("AssertionError") && syncPrompt.includes("禁止强推"), "构造完整 PR 同步修复 Prompt");

		const blockedSyncMain = pushPrBranchFix({
			change: fakeChange,
			headBranch: "main",
			prNumber: 99,
		});
		assert.equal(blockedSyncMain.ok, false);
		assert(blockedSyncMain.message.includes("受保护"), "严禁将 PR 修复推送至 main");

		// 提交一次增量修复到隔离分支并同步推送到远端 PR 分支 pi/coder-pr001
		gitRun(repoDir, "checkout", "-q", "pi/coder-pr001");
		writeFileSync(join(repoDir, "src.js"), "export const v = 3;\n");
		gitRun(repoDir, "add", "src.js");
		gitRun(repoDir, "commit", "-qm", "address pr review comments");
		const fixedSha = gitRun(repoDir, "rev-parse", "HEAD");
		gitRun(repoDir, "checkout", "-q", "main");

		const syncedPush = pushPrBranchFix({
			change: { ...fakeChange, head: fixedSha },
			headBranch: prFeedback.headRefName,
			prNumber: 99,
		});
		assert.equal(syncedPush.ok, true, syncedPush.message);
		assert.equal(
			execFileSync("git", ["--git-dir", bareRemote, "rev-parse", "refs/heads/pi/coder-pr001"], { encoding: "utf8" }).trim(),
			fixedSha,
			"远端 PR 分支已快进同步修复提交",
		);
		assert.equal(
			execFileSync("git", ["--git-dir", bareRemote, "rev-parse", "refs/heads/main"], { encoding: "utf8" }).trim(),
			baseSha,
			"PR 同步推送绝不触碰 main 分支",
		);

		const syncDryResp = await fetch(`${admin.url}/api/pr/sync`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: JSON.stringify({ pr: "99", changeId: "pr001", headBranch: "pi/coder-pr001", push: true, dryRun: true }),
		});
		assert.equal(syncDryResp.status, 200);
		const syncDryJson = (await syncDryResp.json()) as any;
		assert.equal(syncDryJson.ok, true);
		assert.equal(syncDryJson.dryRun, true);

		const syncMainBlockResp = await fetch(`${admin.url}/api/pr/sync`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: JSON.stringify({ pr: "99", changeId: "pr001", headBranch: "main", push: true }),
		});
		assert.equal(syncMainBlockResp.status, 409);
		check(true, "Post-PR Review/CI 反馈闭环与非强推同步分支测试全部通过");

		// 5. 阶段 B：批量 Issue 队列隔离执行 + 汇总晨间简报 + 改动质量证据链透出
		const parsedBatch = parseBatchIssueRefs("12, #15 12 --draft-pr 18");
		assert.deepEqual(parsedBatch, ["12", "#15", "18"]);

		const batchResults = await runIssueBatchQueue({
			refs: parsedBatch,
			runSingle: async (ref) => {
				if (ref === "#15") throw new Error("mock API timeout on #15");
				return {
					issue: { number: Number(ref.replace(/^#/, "")), title: `Issue ${ref}`, url: `https://github.com/acme/demo/issues/${ref.replace(/^#/, "")}` },
					status: "passed",
					changeId: `chg-${ref}`,
					branch: `pi/coder-${ref}`,
					prUrl: `https://github.com/acme/demo/pull/1${ref}`,
					costUsd: 0.015,
					blindReworks: ref === "18" ? 1 : 0,
					message: "闭环完成",
				};
			},
		});
		assert.equal(batchResults.length, 3);
		assert.equal(batchResults[0]?.status, "passed");
		assert.equal(batchResults[1]?.status, "failed");
		assert.equal(batchResults[2]?.status, "passed", "单个 Issue 失败不得阻塞队列后续 Issue");

		const batchBrief = buildBatchMorningBrief({ results: batchResults });
		assert(
			batchBrief.includes("批量夜间晨间简报") &&
				batchBrief.includes("成功 2 个、失败 1 个") &&
				batchBrief.includes("mock API timeout on #15") &&
				batchBrief.includes("[Draft PR](https://github.com/acme/demo/pull/118)"),
			"buildBatchMorningBrief 准确输出表格、Draft PR 链接与失败项汇总",
		);

		const quality = summarizeChangeQuality(fakeChange, boardState);
		assert.equal(quality.blindAccepted, 1);
		assert.equal(quality.challengerPassed, 1);
		assert.equal(quality.escalatedCount, 1);
		assert(quality.labels.includes("对抗通过") && quality.labels.some((l) => l.includes("Monitor 升档")));

		const stateWithQuality = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
		assert(stateWithQuality.changeQuality?.pr001?.labels?.length >= 3, "/api/state 下发 changeQuality 徽章数据");
		const changesWithQuality = (await (await fetch(`${admin.url}/api/changes`)).json()) as any;
		assert.equal(changesWithQuality.changes.find((x: any) => x.id === "pr001")?.quality?.escalatedCount, 1, "/api/changes 附带 quality 摘要");

		// 6. 回归测试：批量队列判定必须隔离历史改动且不得把 blocked 任务标为 passed
		const staleChange: ChangeRecord = {
			...fakeChange,
			id: "acff10",
			updatedAt: 1000,
			status: "pending",
		};
		const blockedOutcome = evaluateBatchIssueOutcome({
			settledStatus: "done",
			changes: [staleChange],
			beforeChangeUpdated: new Map([["acff10", 1000]]),
			board: {
				...boardState,
				tasks: {
					T1: { ...boardState.tasks.T1!, id: "T1", status: "done", updatedAt: 1000 },
					T2: { ...boardState.tasks.T1!, id: "T2", status: "blocked", updatedAt: 2000 },
				},
			},
			beforeTaskUpdated: new Map([["T1", 1000]]),
		});
		assert.equal(blockedOutcome.status, "failed", "存在受阻任务时严禁把批量单项判为 passed");
		assert.equal(blockedOutcome.primary, undefined, "第二条 Issue 无新改动时严禁复用前一条 Issue 的 #acff10");

		const passedOutcome = evaluateBatchIssueOutcome({
			settledStatus: "done",
			changes: [staleChange, { ...fakeChange, id: "new002", updatedAt: 3000 }],
			beforeChangeUpdated: new Map([["acff10", 1000]]),
			board: {
				...boardState,
				tasks: {
					T1: { ...boardState.tasks.T1!, id: "T1", status: "done", updatedAt: 1000 },
					T3: { ...boardState.tasks.T1!, id: "T3", status: "done", updatedAt: 3000 },
				},
			},
			beforeTaskUpdated: new Map([["T1", 1000]]),
		});
		assert.equal(passedOutcome.status, "passed", "新增通过任务 + 新增通过改动应正确判为 passed");
		assert.equal(passedOutcome.primary?.id, "new002");

		// 7. 纵向任务切片提示词 + 402/配额不足批量队列自动熔断
		const slicePrompt = buildIssueAutonomousPrompt(ghIssue, { strict: true });
		assert(slicePrompt.includes("纵向功能/模块") && slicePrompt.includes("严禁把单模块实现与基础单测硬拆为互斥任务"), "buildIssueAutonomousPrompt 明确要求源码与单测纵向同任务切片");

		let invokedRefs: string[] = [];
		const quotaHalted = await runIssueBatchQueue({
			refs: ["101", "102", "103"],
			runSingle: async (ref) => {
				invokedRefs.push(ref);
				return {
					issue: { number: Number(ref), title: `Issue ${ref}`, url: `https://github.com/acme/demo/issues/${ref}` },
					status: "failed",
					blindReworks: 0,
					message: "结束状态：model_error — 402: Insufficient Balance (insufficient_balance_error)",
				};
			},
		});
		assert.deepEqual(invokedRefs, ["101"], "遇到 402/余额不足必须立即熔断，不再调用后续 Issue");
		assert.equal(quotaHalted.length, 3);
		assert.equal(quotaHalted[1]?.status, "failed");
		assert(quotaHalted[1]?.message?.includes("已熔断暂停"));

		// 8. GitHub 外部 PR 权限 / AI_POLICY / 关联 PR 前置预检与跳过项晨间简报
		const lockedRepoPolicy = checkRepoContributionPolicy("sindresorhus/ky#888", {
			runGraphql: () => ({
				ok: true,
				stderr: "",
				stdout: JSON.stringify({
					data: {
						repository: {
							pullRequests: { nodes: [{ authorAssociation: "MEMBER" }, { authorAssociation: "COLLABORATOR" }, { authorAssociation: "OWNER" }] },
							aiPolicy: null,
							contributing: null,
							ghContributing: null,
							issue: { timelineItems: { totalCount: 0 } },
						},
					},
				}),
			}),
		});
		assert.equal(lockedRepoPolicy.allowsExternalPrs, false);
		assert(lockedRepoPolicy.blockedReason?.includes("无外部贡献者"));

		const aiBannedPolicy = checkRepoContributionPolicy("acme/demo#10", {
			runGraphql: () => ({
				ok: true,
				stderr: "",
				stdout: JSON.stringify({
					data: {
						repository: {
							pullRequests: { nodes: [{ authorAssociation: "NONE" }] },
							aiPolicy: { text: "No AI generated pull requests" },
							contributing: null,
							ghContributing: null,
							issue: { timelineItems: { totalCount: 0 } },
						},
					},
				}),
			}),
		});
		assert.equal(aiBannedPolicy.hasAiPolicy, true);
		assert(aiBannedPolicy.blockedReason?.includes("AI_POLICY"));

		const linkedPrPolicy = checkRepoContributionPolicy("acme/demo#11", {
			runGraphql: () => ({
				ok: true,
				stderr: "",
				stdout: JSON.stringify({
					data: {
						repository: {
							pullRequests: { nodes: [{ authorAssociation: "FIRST_TIME_CONTRIBUTOR" }] },
							aiPolicy: null,
							contributing: { text: "Welcome PRs!" },
							ghContributing: null,
							issue: { timelineItems: { totalCount: 1 } },
						},
					},
				}),
			}),
		});
		assert.equal(linkedPrPolicy.allowsExternalPrs, true);
		assert.equal(linkedPrPolicy.linkedPrCount, 1);
		assert(linkedPrPolicy.blockedReason?.includes("关联 PR"));

		const openPolicy = checkRepoContributionPolicy("eemeli/yaml#661", {
			runGraphql: () => ({
				ok: true,
				stderr: "",
				stdout: JSON.stringify({
					data: {
						repository: {
							pullRequests: { nodes: [{ authorAssociation: "NONE" }, { authorAssociation: "NONE" }] },
							aiPolicy: null,
							contributing: { text: "Contributions are welcome." },
							ghContributing: null,
							issue: { timelineItems: { totalCount: 0 } },
						},
					},
				}),
			}),
		});
		assert.equal(openPolicy.allowsExternalPrs, true);
		assert.equal(openPolicy.blockedReason, undefined);

		const offlinePolicy = checkRepoContributionPolicy("eemeli/yaml#661", {
			runGraphql: () => ({ ok: false, stdout: "", stderr: "network disabled" }),
		});
		assert.equal(offlinePolicy.allowsExternalPrs, "unknown");
		assert.equal(offlinePolicy.blockedReason, undefined);

		const briefWithSkip = buildBatchMorningBrief({
			results: [
				{ ref: "eemeli/yaml#661", status: "passed", durationMs: 1200, blindReworks: 0, prUrl: "https://github.com/eemeli/yaml/pull/749" },
				{ ref: "sindresorhus/ky#888", status: "skipped", durationMs: 50, blindReworks: 0, message: "前置预检跳过：无外部贡献者" },
			],
		});
		assert(briefWithSkip.includes("跳过 1 个") && briefWithSkip.includes("| SKIP |"));

		check(true, "阶段 B（批量 Issue 队列 + 402 熔断 + 纵向切片 + 质量证据链 + 外部 PR 预检）全部通过");
	} finally {
		await admin.close();
		await app.harness.close(ctx);
	}

	console.log("\nGitHub Issue -> 晨间简报 -> Draft PR 闭环测试全部通过 ✅");
} finally {
	rmSync(workRoot, { recursive: true, force: true });
}
