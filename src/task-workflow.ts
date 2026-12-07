import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { defineDoc, defineTask, type ConversationId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { memberToolNames } from "./api-member.ts";
import { appendBoardMessage, Board, readProjectReviewRules, type BoardState, type BoardTask } from "./board.ts";
import type { ChangeStore } from "./changes.ts";
import type { DispatchArgs, DispatchDeps } from "./dispatch.ts";
import { Jobs, JOB_REQUEST_PREFIX, JOB_REPORT_ENTRY, type JobRecord, type JobsState } from "./jobs.ts";
import { Results } from "./results.ts";
import { taskReadiness } from "./task-readiness.ts";
import { completionRefusal, recordReview } from "./task-lifecycle.ts";
import { prepareRecovery } from "./task-recovery.ts";
import { Integrations } from "./integrations.ts";
import { integrationStale } from "./integration-git.ts";
import { checkFilesScope, formatScopeSummary } from "./scope.ts";
import { appendUxEvent } from "./ux-telemetry.ts";

export const Workflow = defineDoc<{ controllers: Record<string, { taskId?: string; paused?: boolean; summaryKey?: string; stallKey?: string }> }>({ kind: "lemma.task-workflow", version: 1, scope: "session", initial: () => ({ controllers: {} }), checkpointWhen: () => false });
export type EnqueueWorkflowJob = (tx: Tx, controller: ConversationId, key: string, member: string, args: DispatchArgs, model?: string) => Promise<JobRecord>;
export type AdversarialProbe = { lang: "node" | "python"; code: string };
export type CheckerVerdict = { verdict: "accept" | "rework" | "block"; evidence: string; result_id: string; probe?: AdversarialProbe };
export type WorkflowStall = {
	kind: "loop" | "stale_lock" | "idle_wait";
	taskId: string;
	title: string;
	detail: string;
	jobId?: string;
	member?: string;
};

const DEFAULT_STALL_THRESHOLD_MS = 10 * 60_000;

/** 确定性停滞与死循环检测（Monitor，零模型成本） */
export function detectWorkflowStalls(
	board: BoardState | undefined,
	jobs: JobsState | undefined,
	controller: string,
	now: number,
	stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
): WorkflowStall[] {
	if (!board) return [];
	const stalls: WorkflowStall[] = [];
	const allJobs = jobs?.jobs ?? {};
	for (const id of board.order) {
		const item = board.tasks[id];
		if (!item || !own(item, controller) || ["done", "dropped"].includes(item.status)) continue;

		// 1) 重复返工死循环：连续两次复核打回且命中同一版本或相同缺陷依据
		const failedChecks = (item.checksByMember ?? []).filter((c) => c.status === "rework" || c.status === "failed");
		if (failedChecks.length >= 2) {
			const prev = failedChecks[failedChecks.length - 2]!;
			const curr = failedChecks[failedChecks.length - 1]!;
			const sameHead = prev.sourceHead && curr.sourceHead && prev.sourceHead === curr.sourceHead;
			const sameEvidence = prev.evidence && curr.evidence && prev.evidence.trim().slice(0, 100) === curr.evidence.trim().slice(0, 100);
			if (sameHead || sameEvidence) {
				stalls.push({
					kind: "loop",
					taskId: item.id,
					title: item.title,
					member: curr.member,
					detail: sameHead
						? `连续两次复核针对同一代码版本（${curr.sourceHead?.slice(0, 8)}）均未通过，可能陷入无效重试。`
						: `连续两次复核返回相同缺陷（${(curr.evidence ?? "").slice(0, 80)}），进展停滞。`,
				});
			}
		}

		// 2) 过时占用锁：工作流派工记录已终态，但任务仍挂在 activeDispatch / doing / running
		const lastExecJobId = item.workflowJobs?.findLast((j) => j.kind === "execute")?.jobId;
		if (item.status === "doing" && item.activeDispatch && lastExecJobId) {
			const job = allJobs[lastExecJobId];
			if (job && job.callId === item.activeDispatch && ["done", "failed", "cancelled"].includes(job.status) && !item.recoveries?.some((r) => ["prepared", "running"].includes(r.status))) {
				stalls.push({
					kind: "stale_lock",
					taskId: item.id,
					title: item.title,
					jobId: job.id,
					member: job.agent,
					detail: `后台派工 ${job.id} 已结束（${job.status}），但任务仍停留在 doing 占用态，请使用 recover_task 检查收尾。`,
				});
			}
		}
		if (item.challenge?.status === "running" && item.challenge.jobId) {
			const job = allJobs[item.challenge.jobId];
			if (job && ["failed", "cancelled"].includes(job.status)) {
				stalls.push({
					kind: "stale_lock",
					taskId: item.id,
					title: item.title,
					jobId: job.id,
					member: job.agent,
					detail: `对抗测试作业 ${job.id} 已${job.status}，任务处于等待态，请检查或重置。`,
				});
			}
		}

		// 3) 长时间静默阻塞：运行中的工作流作业超过阈值无终结
		for (const wfJob of item.workflowJobs ?? []) {
			const job = allJobs[wfJob.jobId];
			if (job?.status === "running" && now - job.startedAt > stallThresholdMs) {
				const mins = Math.round((now - job.startedAt) / 60_000);
				stalls.push({
					kind: "idle_wait",
					taskId: item.id,
					title: item.title,
					jobId: job.id,
					member: job.agent,
					detail: `成员 ${job.agent}（${wfJob.kind === "review" ? "复核" : "执行"}作业 ${job.id}）已连续运行 ${mins} 分钟仍未结束。`,
				});
			}
		}
	}
	return stalls;
}

export function checkerVerdict(text: string, resultId: string): CheckerVerdict | undefined {
	const raw = text.trim();
	const candidates: string[] = [raw];
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced?.[1]) candidates.push(fenced[1].trim());
	const firstBrace = raw.indexOf("{");
	const lastBrace = raw.lastIndexOf("}");
	if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
	for (const candidate of candidates) {
		try {
			const value = JSON.parse(candidate);
			if (value && ["accept", "rework", "block"].includes(value.verdict) && value.result_id === resultId && typeof value.evidence === "string" && value.evidence.trim() && value.evidence.length <= 6000) {
				const rawProbe = value.probe;
				const probe: AdversarialProbe | undefined =
					rawProbe &&
					(rawProbe.lang === "node" || rawProbe.lang === "python") &&
					typeof rawProbe.code === "string" &&
					rawProbe.code.trim().length > 0 &&
					rawProbe.code.length <= 2000
						? { lang: rawProbe.lang, code: rawProbe.code }
						: undefined;
				return { verdict: value.verdict, evidence: value.evidence.trim(), result_id: value.result_id, ...(probe ? { probe } : {}) };
			}
		} catch {
			/* 尝试下一个候选 JSON 片段 */
		}
	}
	return undefined;
}

const MODEL_FAMILY_RULES: Array<[RegExp, string]> = [
	[/deepseek/i, "deepseek"],
	[/claude/i, "claude"],
	[/\b(?:gpt|o1|o3|o4|codex)\b|chatgpt/i, "openai"],
	[/gemini/i, "gemini"],
	[/qwen/i, "qwen"],
	[/glm/i, "glm"],
	[/kimi|moonshot/i, "kimi"],
	[/llama/i, "llama"],
	[/mistral|codestral/i, "mistral"],
];

/** 识别底层模型家族，用于同源模型碰撞检测（反同源趋同与回音室） */
export function detectModelFamily(modelId?: string): string | undefined {
	const text = (modelId ?? "").trim();
	if (!text) return undefined;
	for (const [re, family] of MODEL_FAMILY_RULES) {
		if (re.test(text)) return family;
	}
	return undefined;
}

export function isSameModelFamily(a?: string, b?: string): boolean {
	const fa = detectModelFamily(a);
	const fb = detectModelFamily(b);
	return Boolean(fa && fb && fa === fb);
}

const UNSAFE_PROBE_RE =
	/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rmSync|rmdir(?:Sync)?|unlink(?:Sync)?|mkdir(?:Sync)?|rename(?:Sync)?|copyFile(?:Sync)?|createWriteStream|child_process|execSync|execFile(?:Sync)?|spawn(?:Sync)?|subprocess|os\.system|os\.popen|shutil\.|write_text|write_bytes|urllib|socket|process\.env)\b|\b(?:eval|new\s+Function)\s*\(|\bopen\s*\([^)]*['"][wax+]+['"]|\bfetch\s*\(|\bhttps?\.(?:request|get)\s*\(/i;

export type ProbeRunResult = {
	status: "failed_as_counterexample" | "passed" | "rejected_unsafe" | "unavailable";
	exitCode?: number;
	output: string;
};

/** 在被审查的独立隔离副本内运行只读反例探针（无 shell、剥离密钥环境变量、严格拦截写入/外联） */
export function runAdversarialProbe(worktreePath: string, probe: AdversarialProbe): ProbeRunResult {
	if (!probe.code.trim() || probe.code.length > 2000 || UNSAFE_PROBE_RE.test(probe.code)) {
		return { status: "rejected_unsafe", output: "探针代码包含非只读操作或超出 2000 字符上限，已拒绝执行。" };
	}
	const safeEnv: Record<string, string> = {
		CI: "true",
		NO_COLOR: "1",
		...(process.env.PATH ? { PATH: process.env.PATH } : {}),
		...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
		...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
		...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
		...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
		...(process.env.TMP ? { TMP: process.env.TMP } : {}),
		...(process.env.HOME ? { HOME: process.env.HOME } : {}),
		...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
	};
	const cmd = probe.lang === "node" ? process.execPath : "python";
	const args = probe.lang === "node" ? ["--no-warnings", "--input-type=module", "-e", probe.code] : ["-I", "-c", probe.code];
	try {
		const out = execFileSync(cmd, args, {
			cwd: worktreePath,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 128 * 1024,
			timeout: 4000,
			windowsHide: true,
			env: safeEnv,
		}).trim();
		return { status: "passed", exitCode: 0, output: out.slice(-400) };
	} catch (err: any) {
		if (err?.code === "ENOENT") {
			return { status: "unavailable", output: `${cmd} 不可用，跳过探针。` };
		}
		if (err?.killed || err?.signal || /ETIMEDOUT/i.test(String(err?.code ?? err?.message ?? ""))) {
			return { status: "unavailable", output: "反例探针执行超时（4s），未采用。" };
		}
		const combined = `${String(err?.stdout ?? "")}\n${String(err?.stderr ?? err?.message ?? "")}`.trim();
		return {
			status: "failed_as_counterexample",
			exitCode: typeof err?.status === "number" ? err.status : 1,
			output: combined.slice(-600) || "assertion failed",
		};
	}
}

/** 用客观只读反例探针校验盲审/对抗裁决：accept 若探针实际失败则自动翻转为 rework，消除同源放水 */
export function verifyCheckerVerdictWithProbe(verdict: CheckerVerdict, worktreePath?: string): CheckerVerdict {
	if (!verdict.probe || !worktreePath) return verdict;
	const res = runAdversarialProbe(worktreePath, verdict.probe);
	if (verdict.verdict === "accept" && res.status === "failed_as_counterexample") {
		return {
			...verdict,
			verdict: "rework",
			evidence: `${verdict.evidence} [可执行反例推翻 accept（exitCode=${res.exitCode}）] ${res.output}`.slice(0, 6000),
		};
	}
	if (verdict.verdict === "rework" && res.status === "failed_as_counterexample") {
		return {
			...verdict,
			evidence: `${verdict.evidence} [可执行反例已复现（exitCode=${res.exitCode}）] ${res.output}`.slice(0, 6000),
		};
	}
	if (verdict.verdict === "rework" && res.status === "passed") {
		return {
			...verdict,
			evidence: `${verdict.evidence} [反例探针退出码 0，未复现该假设缺陷]`.slice(0, 6000),
		};
	}
	if (res.status === "rejected_unsafe") {
		return {
			...verdict,
			evidence: `${verdict.evidence} [反例探针因含非只读操作被安全拦截]`.slice(0, 6000),
		};
	}
	return verdict;
}

export function adversarialProbePromptNote(sameFamily: boolean, isChallenger: boolean): string {
	if (!sameFamily && !isChallenger) return "";
	const tag = sameFamily ? "【同源对抗模式（Devil's Advocate）】你与执行者属于同一底层模型家族，请先预设 2 个最可能击穿实现的边界/异常输入逐行核对。" : "";
	const probeHint =
		`如需系统在只读隔离副本代为实跑一条只读复现探针，可在 JSON 中附可选字段 "probe":{"lang":"node|python","code":"import assert..."}（仅限只读导入与断言，禁止写文件/删改/外联）。`;
	return [tag, probeHint].filter(Boolean).join(" ");
}

export function inlineDiffForReview(root: string, from: string, to: string, maxChars = 12_000): { text: string; truncated: boolean } | undefined {
	try {
		const out = execFileSync("git", ["-C", root, "diff", "--no-color", "--no-renames", "--unified=3", from, to], {
			encoding: "utf8",
			maxBuffer: 512 * 1024,
			timeout: 3000,
			windowsHide: true,
		}).trim();
		if (!out) return undefined;
		return out.length > maxChars
			? { text: `${out.slice(0, maxChars)}\n…（diff 共 ${out.length} 字符，已截断；如需查看其余部分请调用 git_diff 或 read）`, truncated: true }
			: { text: out, truncated: false };
	} catch {
		return undefined;
	}
}

export type ReadOnlyTestCommand = {
	lang: "node" | "python" | "go" | "rust";
	label: string;
	command: string;
	args: string[];
};

/** Detect a safe, read-only unit test runner for Node/TS, Go, Rust, or Python repositories. */
export function detectReadOnlyTestCommand(worktreePath: string): ReadOnlyTestCommand | undefined {
	try {
		const testDir = join(worktreePath, "test");
		if (existsSync(testDir)) {
			const nodeFiles = readdirSync(testDir)
				.filter((f) => /\.test\.m?[jt]s$/i.test(f))
				.slice(0, 6)
				.map((f) => `test/${f}`);
			if (nodeFiles.length) {
				return { lang: "node", label: nodeFiles.join("、"), command: process.execPath, args: ["--test", ...nodeFiles] };
			}
		}
		if (existsSync(join(worktreePath, "go.mod"))) {
			return { lang: "go", label: "go test ./...", command: "go", args: ["test", "./..."] };
		}
		if (existsSync(join(worktreePath, "Cargo.toml"))) {
			return { lang: "rust", label: "cargo test --quiet", command: "cargo", args: ["test", "--quiet"] };
		}
		const hasPyConfig = existsSync(join(worktreePath, "pyproject.toml")) || existsSync(join(worktreePath, "pytest.ini"));
		const hasPyTests = ["tests", "test"].some((dir) => {
			const full = join(worktreePath, dir);
			if (!existsSync(full)) return false;
			try {
				return readdirSync(full).some((f) => /^test_.*\.py$|_test\.py$/i.test(f));
			} catch {
				return false;
			}
		});
		if (hasPyConfig || hasPyTests) {
			return { lang: "python", label: "pytest -q", command: "pytest", args: ["-q"] };
		}
		const tscJs = join(worktreePath, "node_modules", "typescript", "bin", "tsc");
		if (existsSync(join(worktreePath, "tsconfig.json")) && existsSync(tscJs)) {
			return { lang: "node", label: "tsc --noEmit", command: process.execPath, args: [tscJs, "--noEmit"] };
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Pure read-only snapshot of repo unit tests inside the reviewed worktree for reviewers without bash. */
export function collectReadOnlyTestSnapshot(worktreePath: string): string | undefined {
	const spec = detectReadOnlyTestCommand(worktreePath);
	if (!spec) return undefined;
	try {
		const out = execFileSync(spec.command, spec.args, {
			cwd: worktreePath,
			encoding: "utf8",
			maxBuffer: 256 * 1024,
			timeout: spec.lang === "node" ? 5000 : 12000,
			windowsHide: true,
		}).trim();
		const tail =
			spec.lang === "node"
				? out.split("\n").filter((l) => /^(?:ℹ|#|ok|not ok) /.test(l)).slice(-6).join("\n")
				: out.split("\n").slice(-8).join("\n");
		return `已运行 [${spec.lang}] ${spec.label}：全部通过。\n${tail}`.trim();
	} catch (err: any) {
		if (err?.code === "ENOENT" || err?.killed || err?.signal || /ETIMEDOUT/i.test(String(err?.code ?? err?.message ?? ""))) {
			return undefined;
		}
		const combined = `${String(err?.stdout ?? "")}\n${String(err?.stderr ?? err?.message ?? "")}`.trim();
		return `已运行 [${spec.lang}] ${spec.label}：存在失败（必须判 rework）。\n${combined.slice(-1200)}`;
	}
}

const own = (task: BoardTask, controller: string) => task.controllerId === controller || !task.controllerId && task.lastAttempt?.controllerId === controller;

/** Return non-dropped changes not superseded via basedOn by a newer change in the same set. */
export function effectiveTaskChanges(store: ChangeStore, ids: string[]): string[] {
	const active = [...new Set(ids)].filter((id) => {
		const record = store.get(id);
		return !!record && record.status !== "dropped";
	});
	const hasDescendant = (ancestorId: string): boolean => active.some((id) => {
		if (id === ancestorId) return false;
		const seen = new Set<string>();
		let cur = store.get(id)?.basedOn;
		while (cur && !seen.has(cur)) {
			if (cur === ancestorId) return true;
			seen.add(cur);
			cur = store.get(cur)?.basedOn;
		}
		return false;
	});
	return active.filter((id) => !hasDescendant(id));
}

/** Claims and checker decisions share Durable transactions; scans never call a model. */
export function createTaskWorkflow(deps: DispatchDeps, available: Set<string>, enqueue: EnqueueWorkflowJob) {
	const { config, changes, hub, project } = deps;
	async function advance(tx: Tx, controller: ConversationId, at: number): Promise<boolean> {
		if ((await tx.doc(Workflow)).controllers[String(controller)]?.paused) return false;
		const board = await tx.doc(Board), jobs = await tx.doc(Jobs);
		const tasks = board.order.map((id) => board.tasks[id]).filter((item): item is BoardTask => !!item && own(item, String(controller)));
		const prevStatus = new Map(tasks.map((item) => [item.id, item.status]));
		let waiting = false;
		let progressed = false;
		for (const item of tasks) {
			const execution = item.workflowJobs?.findLast((job) => job.kind === "execute");
			if (execution && jobs.jobs[execution.jobId]?.status === "running") { waiting = true; continue; }
			// Monitor 自动自愈：若后台执行 job 已终态但任务仍锁在 doing/activeDispatch，自动释放过时锁并转 blocked
			if (execution && item.status === "doing" && item.activeDispatch && jobs.jobs[execution.jobId]?.callId === item.activeDispatch && ["done", "failed", "cancelled"].includes(jobs.jobs[execution.jobId]!.status) && !item.recoveries?.some((r) => ["prepared", "running"].includes(r.status))) {
				const finishedJob = jobs.jobs[execution.jobId]!;
				delete item.activeDispatch;
				item.status = "blocked";
				const note = `Monitor 自动解锁：后台作业 ${finishedJob.id} 已结束（${finishedJob.status}），已释放过时占用锁，请核对证据后恢复。`;
				item.notes.push(note);
				appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: "monitor", to: item.id, kind: "blocker", text: note, at });
				item.updatedAt = at;
				progressed = true;
				continue;
			}
			if (item.activeDispatch) { waiting = true; continue; }
			const check = item.checksByMember?.at(-1);
			if (check?.status === "running") {
				const job = check.jobId ? jobs.jobs[check.jobId] : undefined;
				if (job?.status === "running") { waiting = true; continue; }
				const report = job ? (await tx.doc(Results, controller, `dispatch:${job.piTask}`, null)).result : null;
				if (item.latestResult !== check.sourceResultId || item.status !== "review") { check.status = "failed"; check.evidence = "交付版本或任务状态已变化，旧复核不生效。"; continue; }
				if (check.sourceChangeId && changes.get(check.sourceChangeId)?.head !== check.sourceHead) { check.status = "failed"; check.evidence = "代码版本已变化，当前复核作废。"; item.status = "blocked"; item.notes.push(check.evidence); continue; }
				const rawVerdict = job?.status === "done" && report?.status === "done" ? checkerVerdict(report.text, check.sourceResultId) : undefined;
				const sourceChange = check.sourceChangeId ? changes.get(check.sourceChangeId) : undefined;
				const verdict = rawVerdict ? verifyCheckerVerdictWithProbe(rawVerdict, sourceChange?.path) : undefined;
				if (report) check.resultId = report.id;
				const reviewChange = job?.changeId ? changes.get(job.changeId) : undefined;
				if (!verdict || reviewChange && (reviewChange.head !== reviewChange.base || !!reviewChange.message)) {
					check.status = "failed"; check.evidence = !verdict ? "独立复核失败或缺少绑定当前交付的 JSON 结论，需人工处理。" : "复核成员修改了被审查代码，未将结论当作通过。";
					item.status = "blocked"; item.notes.push(check.evidence); item.updatedAt = at; continue;
				}
				check.status = verdict.verdict === "accept" ? "accepted" : verdict.verdict === "rework" ? "rework" : "blocked"; check.evidence = verdict.evidence;
				const source = (await tx.doc(Results, controller, check.sourceResultId, null)).result;
				const refusal = verdict.verdict === "accept" ? completionRefusal(board, item, source, verdict.evidence, config, changes) : undefined;
				if (refusal) {
					check.status = "blocked"; check.evidence = refusal; item.status = "blocked"; item.notes.push(refusal);
					appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `reviewer:${check.member}`, to: item.id, kind: "blocker", text: refusal, at });
				} else if (source) {
					recordReview(item, source, verdict.verdict, verdict.evidence, at);
					if (verdict.verdict !== "accept") {
						appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `reviewer:${check.member}`, to: item.id, kind: verdict.verdict === "rework" ? "review" : "blocker", text: verdict.evidence, at });
					}
				}
				item.updatedAt = at;
			}
			// ---- 对抗测试阶段（Challenger）：在最终通过前攻击边界输入与不变式 ----
			if (item.challenge?.status === "running") {
				const ch = item.challenge;
				const job = ch.jobId ? jobs.jobs[ch.jobId] : undefined;
				if (job?.status === "running") { waiting = true; continue; }
				const report = job ? (await tx.doc(Results, controller, `dispatch:${job.piTask}`, null)).result : null;
				if (item.latestResult !== ch.sourceResultId || item.status !== "review") {
					ch.status = "failed"; ch.evidence = "交付版本或任务状态已变化，旧对抗测试作废。"; continue;
				}
				if (ch.sourceChangeId && changes.get(ch.sourceChangeId)?.head !== ch.sourceHead) {
					ch.status = "failed"; ch.evidence = "代码版本已变化，对抗测试作废。"; item.status = "blocked"; item.notes.push(ch.evidence);
					appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `challenger:${ch.member}`, to: item.id, kind: "blocker", text: ch.evidence, at });
					continue;
				}
				const rawVerdict = job?.status === "done" && report?.status === "done" ? checkerVerdict(report.text, ch.sourceResultId) : undefined;
				const chSourceChange = ch.sourceChangeId ? changes.get(ch.sourceChangeId) : undefined;
				const verdict = rawVerdict ? verifyCheckerVerdictWithProbe(rawVerdict, chSourceChange?.path) : undefined;
				if (report) ch.resultId = report.id;
				const chChange = job?.changeId ? changes.get(job.changeId) : undefined;
				if (!verdict || chChange && (chChange.head !== chChange.base || !!chChange.message)) {
					ch.status = "failed";
					ch.evidence = !verdict ? "对抗测试失败或缺少绑定当前交付的 JSON 裁决，需人工处理。" : "对抗测试成员越界修改了被测代码，结论作废。";
					item.status = "blocked"; item.notes.push(ch.evidence); item.updatedAt = at;
					appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `challenger:${ch.member}`, to: item.id, kind: "blocker", text: ch.evidence, at });
					continue;
				}
				ch.evidence = verdict.evidence;
				const source = (await tx.doc(Results, controller, ch.sourceResultId, null)).result;
				if (verdict.verdict === "accept") {
					ch.status = "passed";
					appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `challenger:${ch.member}`, to: item.id, kind: "review", text: `对抗测试通过：${verdict.evidence}`, at });
					if (!item.reviewer) {
						const refusal = completionRefusal(board, item, source, verdict.evidence, config, changes);
						if (refusal) {
							ch.status = "blocked"; ch.evidence = refusal; item.status = "blocked"; item.notes.push(refusal);
							appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `challenger:${ch.member}`, to: item.id, kind: "blocker", text: refusal, at });
						} else if (source) {
							recordReview(item, source, "accept", verdict.evidence, at);
						}
					}
					item.updatedAt = at;
				} else {
					ch.status = verdict.verdict === "rework" ? "rework" : "blocked";
					if (source) recordReview(item, source, verdict.verdict, `对抗测试发现边界缺陷：${verdict.evidence}`, at);
					appendBoardMessage(board, { controllerId: String(controller), taskId: item.id, from: `challenger:${ch.member}`, to: item.id, kind: verdict.verdict === "rework" ? "review" : "blocker", text: `对抗测试发现缺陷：${verdict.evidence}`, at });
					item.updatedAt = at;
				}
			}
			if (item.status === "review" && item.challenger && item.latestResult && !item.activeDispatch && item.challenge?.sourceResultId !== item.latestResult) {
				const source = (await tx.doc(Results, controller, item.latestResult, null)).result;
				const member = item.challenger.member;
				if (!source || source.status !== "done" || member === source.member || !available.has(member)) {
					item.status = "blocked"; item.notes.push("对抗测试（Challenger）未启动：交付未成功、测试员与执行者相同或成员不可用。"); continue;
				}
				const effectiveChanges = effectiveTaskChanges(changes, item.changes);
				const changeId = item.lastAttempt?.changeId ?? effectiveChanges.at(-1) ?? item.changes.at(-1);
				const changed = changeId ? changes.get(changeId) : undefined;
				if (changeId && (!changed || changed.status === "dropped" || changed.message)) {
					item.status = "blocked"; item.notes.push("原交付代码副本不存在、已丢弃或提交未成功，未启动对抗测试。"); continue;
				}
				if (effectiveChanges.length > 1) {
					item.status = "blocked"; item.notes.push("交付涉及多个未集成活动代码分支，需要联合集成后再进行对抗测试。"); continue;
				}
				if (changed?.files.length && (config.agents[member]?.workspace === "none" || !config.isolation.enabled)) {
					item.status = "blocked"; item.notes.push("代码对抗测试需要启用隔离且成员可读取独立工作区。"); continue;
				}
				if (changed?.files.length && item.scope && checkFilesScope(changed.files, item.scope).length) {
					item.status = "blocked"; item.notes.push(`交付代码违反任务路径契约（${formatScopeSummary(item.scope)}），未进入对抗测试。`); continue;
				}
				const preDiff = changed?.files.length ? inlineDiffForReview(changed.root, changes.range(changed)[0], changed.head) : undefined;
				const testSnapshot = changed?.files.length ? collectReadOnlyTestSnapshot(changed.path) : undefined;
				const chunkCount = Math.max(1, Math.ceil(source.text.length / 8000));
				const inputs = changed?.files.length ? [] : Array.from({ length: chunkCount }, (_, index) => ({ result_id: source.id, offset: index * 8000, limit: 8000 }));
				const summary = changed?.files.length
					? `\n代码改动 #${changed.id}（共 ${changed.files.length} 个文件，+${changed.add} -${changed.del}）：${preDiff ? `\n\`\`\`diff\n${preDiff.text}\n\`\`\`` : ""}${testSnapshot ? `\n\n【只读测试实跑快照】\n${testSnapshot}` : ""}`
					: "";
				const coderModel = item.lastAttempt?.model ?? config.agents[source.member]?.defaultModel;
				const challengerModel = item.challenger.model ?? config.agents[member]?.defaultModel;
				const challengerSameFamily = isSameModelFamily(coderModel, challengerModel);
				const probeNote = adversarialProbePromptNote(challengerSameFamily, true);
				const args: DispatchArgs = {
					task: `对抗测试（Challenger）任务 ${item.id}：${item.title}。你的职责不是附和执行者，而是主动构造极端/边界/异常/并发/单位混淆反例去推翻实现。\n验收标准：${item.acceptance ?? "逐条验证边界条件、参数校验与异常行为"}${summary}\n${probeNote ? `${probeNote}\n` : ""}请严格只读核查真实实现与测试反例；发现可复现漏洞即判 rework 并写出清晰复现条件；全部边界健壮则判 accept。仅输出单行 JSON：{"verdict":"accept|rework|block","result_id":"${source.id}","evidence":"具体边界验证结论或可复现反例"}。`,
					...(inputs.length ? { inputs } : {}),
					...(changed?.files.length ? { based_on: changed.id, readonly: true } : { readonly: true }),
					...(item.challenger.model ? { model: item.challenger.model } : {}),
				};
				const job = await enqueue(tx, controller, `challenger:${item.id}:${source.id}`, member, args, item.challenger.model);
				item.challenge = { sourceResultId: source.id, member, status: "running", jobId: job.id, at, ...(changed?.files.length ? { sourceChangeId: changed.id, sourceHead: changed.head } : {}) };
				item.workflowJobs ??= []; item.workflowJobs.push({ jobId: job.id, kind: "review", sourceResultId: source.id });
				board.updatedAt = at;
				return true;
			}
			if (item.status === "review" && item.reviewer && item.latestResult && !item.activeDispatch && !item.checksByMember?.some((entry) => entry.sourceResultId === item.latestResult)) {
				const source = (await tx.doc(Results, controller, item.latestResult, null)).result;
				const member = item.reviewer.member;
				if (!source || source.status !== "done" || member === source.member || !available.has(member)) { item.status = "blocked"; item.notes.push("独立复核未启动：交付未成功、复核成员与执行者相同或成员不可用。"); continue; }
				const permissions = config.agents[member]?.api;
				if (permissions && (memberToolNames(permissions).some((tool) => ["write", "edit", "bash"].includes(tool)) || permissions.httpTools?.some((tool) => tool.method === "POST"))) { item.status = "blocked"; item.notes.push("自动独立复核要求只读 API 成员，不授予写入、编辑、Shell 或 POST；请配置专用复核成员。"); continue; }
				const effectiveChanges = effectiveTaskChanges(changes, item.changes);
				const changeId = item.lastAttempt?.changeId ?? effectiveChanges.at(-1) ?? item.changes.at(-1);
				const changed = changeId ? changes.get(changeId) : undefined;
				if (changeId && (!changed || changed.status === "dropped" || changed.message)) { item.status = "blocked"; item.notes.push("原交付代码副本不存在、已丢弃或提交未成功，未对其他代码版本复核。"); continue; }
				if (effectiveChanges.length > 1) { item.status = "blocked"; item.notes.push("交付涉及多个未集成活动代码分支，需要联合集成验证后复核，未只审查单个分支即标完成。"); continue; }
				if (changed?.files.length && (config.agents[member]?.workspace === "none" || !config.isolation.enabled)) { item.status = "blocked"; item.notes.push("代码复核需要启用隔离且复核成员能够读取独立代码工作区。"); continue; }
				if (changed?.files.length && item.scope && checkFilesScope(changed.files, item.scope).length) { item.status = "blocked"; item.notes.push(`交付代码违反任务路径契约（${formatScopeSummary(item.scope)}），未进入独立复核。`); continue; }
				const blindReview = !!item.reviewer.blind && !!changed?.files.length;
				if (!blindReview && source.text.length > 64000) { item.status = "blocked"; item.notes.push("交付超过自动复核单次交接上限（64000 字符），需总控拆分证据后复核；未将截断结果当作完整验收。"); continue; }
				const chunkCount = Math.max(1, Math.ceil(source.text.length / 8000));
				const reviewInputs = blindReview ? [] : Array.from({ length: chunkCount }, (_, index) => ({ result_id: source.id, offset: index * 8000, limit: 8000 }));
				const scopeNote = item.scope ? `\n路径契约：${formatScopeSummary(item.scope)}` : "";
				const preDiff = changed?.files.length ? inlineDiffForReview(changed.root, changes.range(changed)[0], changed.head) : undefined;
				const testOnlyBranch = !!item.scope?.forbid?.some((p) => p === "src/" || p === "src");
				const testSnapshot = changed?.files.length && !testOnlyBranch ? collectReadOnlyTestSnapshot(changed.path) : undefined;
				const codeSummary = changed?.files.length
					? `\n代码改动 #${changed.id}（${changes.range(changed)[0].slice(0, 12)}..${changed.head.slice(0, 12)}，共 ${changed.files.length} 个文件，+${changed.add} -${changed.del}）：\n${changed.files.slice(0, 30).map((f) => `  - ${f.path} (+${f.add} -${f.del})`).join("\n")}${changed.files.length > 30 ? `\n  - …共 ${changed.files.length} 个文件` : ""}${preDiff ? `\n\n【预提取客观 git_diff】\n\`\`\`diff\n${preDiff.text}\n\`\`\`\n${preDiff.truncated ? "diff 已截断，可按需调用 git_diff / read 查看其余文件。" : "以上已是完整改动补丁；请直接对照验收标准做出精炼单行 JSON 裁决，无需再调用 read / list_files / git_diff。"}` : "\n请结合工作区只读检查（git_diff / outline_file / find_symbol / search_code / list_files / read）核对真实代码实现与边界情况，不要仅凭执行者自述判断。"}${testSnapshot ? `\n\n【工作区只读测试实跑快照】\n${testSnapshot}` : ""}`
					: "";
				const coderModel = item.lastAttempt?.model ?? config.agents[source.member]?.defaultModel;
				const reviewerModel = item.reviewer.model ?? config.agents[member]?.defaultModel;
				const reviewerSameFamily = isSameModelFamily(coderModel, reviewerModel);
				const reviewProbeNote = adversarialProbePromptNote(reviewerSameFamily, false);
				const projectRules = readProjectReviewRules(changed?.root ?? config.workdir);
				const projectRulesBlock = projectRules ? `\n【项目自定义盲审规则（.pi-agent/review-rules.md）】\n${projectRules}` : "";
				const blindNote = blindReview
					? `\n【代码盲审模式（Blind Review）】为消除迎合偏见（Sycophancy），系统已隐去执行者的主观自述解释。请按验收标准逐条核对清单：① 每项功能与返回结构字段；② 所有参数范围校验、异常抛错条件与边界输入（缺失校验分支必须判 rework）；③ 百分比 Pct（0..100 需/100）与小数比例 Rate（>=0 直接乘）等单位口径不得混淆（误除100或误乘100必须判 rework）；④ 若存在或要求同步更新既有测试，测试必须实际全部通过（快照失败必须判 rework）。${reviewProbeNote ? ` ${reviewProbeNote}` : ""}${projectRulesBlock} 信息充足时直接一步输出单行 JSON 裁决；当前待签名交付版本为 result_id="${source.id}"。`
					: `\n核对引用中的完整交付和证据；资料不足应 block，发现缺陷应 rework。${reviewProbeNote ? ` ${reviewProbeNote}` : ""}${projectRulesBlock}`;
				const args: DispatchArgs = { task: `独立复核任务 ${item.id}：${item.title}。你不是执行者，不得修改交付或代码，不得降低验收标准。\n验收标准：${item.acceptance ?? "逐项核对结论与证据"}${scopeNote}\n机器规则：${JSON.stringify(item.checks ?? [])}${codeSummary}${blindNote}\n仅输出简明单行 JSON（不要长篇分析）：{"verdict":"accept|rework|block","result_id":"${source.id}","evidence":"一句话依据或具体缺口"}。`, ...(reviewInputs.length ? { inputs: reviewInputs } : {}), ...(changed?.files.length ? { based_on: changed.id, readonly: true } : {}), ...(item.reviewer.model ? { model: item.reviewer.model } : {}) };
				const job = await enqueue(tx, controller, `checker:${item.id}:${source.id}`, member, args, item.reviewer.model);
				item.checksByMember ??= []; item.checksByMember.push({ sourceResultId: source.id, member, status: "running", jobId: job.id, at, ...(changed?.files.length ? { sourceChangeId: changed.id, sourceHead: changed.head } : {}) });
				item.workflowJobs ??= []; item.workflowJobs.push({ jobId: job.id, kind: "review", sourceResultId: source.id }); board.updatedAt = at; return true;
			}
			if (!item.automation || !taskReadiness(board, item).ready) { if ((item.reviewer || item.challenger) && item.status === "doing") waiting = true; continue; }
			if (item.reviewer && item.automation.member === item.reviewer.member) { item.status = "blocked"; item.notes.push("执行者和独立复核者不能相同。"); continue; }
			if (item.challenger && item.automation.member === item.challenger.member) { item.status = "blocked"; item.notes.push("执行者和对抗测试员不能相同。"); continue; }
			if (!available.has(item.automation.member)) { item.status = "blocked"; item.notes.push("自动执行成员不可用；请检查 /agents 后人工恢复。"); continue; }
			if (item.dispatches.length && item.review?.verdict !== "rework") continue;
			let args: DispatchArgs;
			if (item.dispatches.length) {
				const prevReworks = item.recoveries?.filter((r) => r.id.startsWith(`workflow-rework:${item.id}:`)).length ?? 0;
				const hasReworkCause = (item.checksByMember?.some((e) => e.status === "rework") ?? false) || item.challenge?.status === "rework";
				const loopStalled = detectWorkflowStalls(board, jobs, String(controller), at).some((s) => s.kind === "loop" && s.taskId === item.id);
				const needsEscalate = hasReworkCause && (prevReworks >= item.automation.maxReworks || loopStalled);
				if (needsEscalate && item.automation.escalateTo && !item.escalated && available.has(item.automation.escalateTo.member) && item.automation.escalateTo.member !== item.reviewer?.member && item.automation.escalateTo.member !== item.challenger?.member) {
					const esc = item.automation.escalateTo;
					const fromMember = item.automation.member;
					try {
						const prepared = await prepareRecovery(
							tx,
							controller,
							config,
							changes,
							{
								id: item.id,
								action: "reassign",
								member: esc.member,
								note: `Monitor 自动升档接管（原成员 ${fromMember} ${loopStalled ? "陷入重复返工循环" : "返工次数已达上限"}）：${item.review!.evidence}\n请基于原代码改动精准修复并验证后交付。`,
							},
							`workflow-escalate:${item.id}:${item.latestResult}`,
							at,
						);
						if (!prepared.dispatch) continue;
						args = { ...prepared.dispatch, ...(esc.model ? { model: esc.model } : {}) };
						item.escalated = { from: fromMember, to: esc.member, ...(esc.model ? { model: esc.model } : {}), reason: (item.review?.evidence ?? "rework loop").slice(0, 200), at };
						item.automation = { ...item.automation, member: esc.member, ...(esc.model ? { model: esc.model } : {}) };
						appendBoardMessage(board, {
							controllerId: String(controller),
							taskId: item.id,
							from: "monitor",
							to: item.id,
							kind: "handoff",
							text: `自动升档接管：${fromMember} → ${esc.member}${esc.model ? `/${esc.model}` : ""}（保留原分支修复缺陷）`,
							at,
						});
					} catch (error) {
						item.status = "blocked";
						item.notes.push(`Monitor 自动升档未启动：${error instanceof Error ? error.message : String(error)}`);
						continue;
					}
				} else if (!hasReworkCause || prevReworks >= item.automation.maxReworks) {
					item.status = "blocked";
					item.notes.push("独立复核/对抗测试返工次数已达上限，保留证据交给人工处理。");
					continue;
				} else {
					try {
						const prepared = await prepareRecovery(tx, controller, config, changes, { id: item.id, action: "resume", note: `独立复核要求返工：${item.review!.evidence}\n请针对上述具体缺口精准修复，并在工作区运行一条不含分号 ; 与管道符的单条命令（如 node --test <目标测试文件> 或 node --check <文件>）确认后立即交付。` }, `workflow-rework:${item.id}:${item.latestResult}`, at);
						if (!prepared.dispatch) continue; args = prepared.dispatch;
					} catch (error) { item.status = "blocked"; item.notes.push(`自动返工未启动：${error instanceof Error ? error.message : String(error)}`); continue; }
				}
			} else {
				const dependencies = item.deps.map((id) => board.tasks[id]!);
				if (dependencies.length > 8 || dependencies.some((dependency) => !dependency.latestResult || (dependency.controllerId ?? dependency.lastAttempt?.controllerId ?? String(controller)) !== String(controller))) { item.status = "blocked"; item.notes.push("自动交接需要最多 8 个同总控且有交付引用的前置结果；请拆分任务或显式交接，未静默省略依赖。"); continue; }
				const changeIds = effectiveTaskChanges(changes, dependencies.flatMap((dependency) => dependency.changes));
				if (changeIds.length && (config.agents[item.automation.member]?.workspace === "none" || !config.isolation.enabled || changeIds.some((id) => !changes.get(id) || changes.get(id)?.status === "dropped"))) { item.status = "blocked"; item.notes.push("前置代码需要可用的隔离改动和编码成员，未在缺少前置代码时盲目执行。"); continue; }
				let basedOn = changeIds[0];
				if (changeIds.length > 1) {
					if (!deps.integrations) { item.status = "blocked"; item.notes.push("集成运行时尚未就绪。"); continue; }
					if (!item.integrationId) {
						try { const merged = await deps.integrations.create(tx, controller, changeIds, `workflow-integration:${item.id}:${changeIds.map((id) => `${id}:${changes.get(id)!.head}`).join(":")}`); item.integrationId = merged.id; return true; }
						catch (error) { item.status = "blocked"; item.notes.push(`无法启动联合集成：${String(error)}`); continue; }
					}
					const merged = (await tx.doc(Integrations)).records[item.integrationId];
					if (!merged || ["preparing", "merging", "repairing", "testing"].includes(merged.integration!.status)) { waiting = true; continue; }
					if (merged.integration!.status !== "passed") { item.status = "blocked"; item.notes.push(`前置联合集成 #${merged.id} ${merged.integration!.status}：${merged.message ?? "查看集成记录"}`); continue; }
					basedOn = merged.id;
				}
				const inputs: NonNullable<DispatchArgs["inputs"]> = [];
				for (const dependency of dependencies) {
					const depResult = (await tx.doc(Results, controller, dependency.latestResult!, null)).result;
					const total = depResult?.text.length ?? 0;
					const chunks = Math.max(1, Math.ceil(total / 8000));
					for (let offset = 0; offset < chunks * 8000 && inputs.length < 8; offset += 8000) {
						inputs.push({ result_id: dependency.latestResult!, offset, limit: 8000 });
						if (offset + 8000 >= total) break;
					}
				}
				args = { task_id: item.id, task: `${item.title}\n${item.detail ?? ""}\n验收标准：${item.acceptance ?? "提供可核对的结果与依据"}`, inputs, ...(basedOn ? { based_on: basedOn } : {}), ...(item.automation.model ? { model: item.automation.model } : {}) };
			}
			const firstDispatch = item.dispatches.length === 0;
			const job = await enqueue(tx, controller, `workflow:${item.id}:${item.dispatches.length}:${item.latestResult ?? "initial"}`, item.automation.member, args, args.model);
			item.activeDispatch = job.callId; item.status = "doing";
			if (!item.dispatches.includes(job.callId)) item.dispatches.push(job.callId);
			item.workflowJobs ??= []; item.workflowJobs.push({ jobId: job.id, kind: "execute" }); board.updatedAt = at;
			await appendUxEvent(tx, {
				sessionId: String(controller),
				taskId: item.id,
				eventType: firstDispatch ? "TASK_START" : "HUMAN_RESUMED",
				payload: { member: item.automation.member },
				createdAt: at,
			});
			progressed = true;
			break;
		}
		for (const item of tasks) {
			if (prevStatus.get(item.id) !== "blocked" && item.status === "blocked") {
				await appendUxEvent(tx, {
					sessionId: String(controller),
					taskId: item.id,
					eventType: "BLOCKED_FOR_HUMAN",
					payload: { reason: item.notes.at(-1) ?? "blocked" },
					createdAt: at,
				});
			}
		}
		const stalls = detectWorkflowStalls(board, jobs, String(controller), at);
		if (stalls.length) {
			const wfState = (await tx.doc(Workflow)).controllers[String(controller)] ??= {};
			const stallKey = createHash("sha1").update(JSON.stringify(stalls.map((s) => [s.kind, s.taskId, s.jobId ?? ""]))).digest("hex").slice(0, 16);
			if (wfState.stallKey !== stallKey) {
				wfState.stallKey = stallKey;
				for (const st of stalls.slice(0, 3)) {
					appendBoardMessage(board, { controllerId: String(controller), taskId: st.taskId, from: "monitor", to: st.taskId, kind: "blocker", text: `[${st.kind}] ${st.detail}`, at });
				}
			}
		}
		return progressed || waiting;
	}
	const task = defineTask<{ controller: string }, { phase: "scan" }, { stopped: boolean }>({
		name: "lemma.task-workflow", version: 1, initial: () => ({ phase: "scan" }),
		phases: { scan: async (running, runtime, context) => {
			const conversation = await runtime.conversation(runtime.conversationId, context);
			let active = false, changed = false;
			await runtime.commit(async (tx) => {
				const board = await tx.doc(Board), before = JSON.stringify(board);
				active = await advance(tx, runtime.conversationId, runtime.now()); changed = JSON.stringify(board) !== before;
				if (changed) board.updatedAt = runtime.now();
				if (!active) {
					const state = (await tx.doc(Workflow)).controllers[running.input.controller];
					const items = board.order.map((id) => board.tasks[id]).filter((item) => item && own(item, running.input.controller));
					const summaryKey = createHash("sha256").update(JSON.stringify(items.map((item) => [item!.id, item!.status, item!.latestResult ?? null, item!.checksByMember?.at(-1)?.status ?? null, item!.notes.at(-1) ?? null]))).digest("hex");
					if (conversation && state && !state.paused && state.summaryKey !== summaryKey) {
						await conversation.submit(tx, { type: "input", content: `【协作推进结果】${items.map((item) => `${item!.id}:${item!.status}${item!.checksByMember?.at(-1) ? `，独立复核 ${item!.checksByMember.at(-1)!.status}` : ""}`).join("；")}。这是系统状态通知；查看 ready_tasks 和失败证据，汇报已完成、受阻与等待人工决定的事项，不重复派发已完成或自动执行中的任务。`, whenBusy: "steer", onAbort: "keep", requestId: `${JOB_REQUEST_PREFIX}workflow:${runtime.taskId}`, entry: { kind: JOB_REPORT_ENTRY, data: { job: `workflow:${runtime.taskId}`, agent: "team", status: "done" } } });
						state.summaryKey = summaryKey;
					}
					return { status: "terminal", outcome: { status: "completed", result: { stopped: true } } };
				}
			}, context);
			if (changed) { const board = await runtime.snapshot(Board, context); if (board) try { project.writeAssign(board as BoardState); } catch {} hub.changed(); }
			if (active) await runtime.sleepUntil(runtime.now() + (changed ? 1 : 250), { phase: "scan" }, context);
		} },
		abort: async (_task, runtime, context) => { await runtime.commit(async (tx) => {
			const state = await tx.doc(Workflow); state.controllers[String(runtime.conversationId)] = { ...state.controllers[String(runtime.conversationId)], taskId: String(runtime.taskId), paused: true };
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context); },
	});
	return { task, async ensure(tx: Tx, controller: ConversationId) {
		const board = await tx.doc(Board);
		if (!Object.values(board.tasks).some((item) => own(item, String(controller)) && (item.automation && ["todo", "doing"].includes(item.status) || (item.reviewer || item.challenger) && ["doing", "review"].includes(item.status) || item.checksByMember?.some((check) => check.status === "running") || item.challenge?.status === "running"))) return;
		const state = await tx.doc(Workflow), previous = state.controllers[String(controller)];
		if (previous?.paused) return;
		const existing = previous?.taskId ? await tx.task(Number(previous.taskId) as TaskId) : undefined;
		if (existing && !["terminal", "completing"].includes(existing.state.status)) return;
		const id = await tx.createTask(task, { controller: String(controller) }, { ownership: { kind: "conversation" }, conversationId: controller, background: true });
		state.controllers[String(controller)] = { ...previous, taskId: String(id) };
	} };
}
