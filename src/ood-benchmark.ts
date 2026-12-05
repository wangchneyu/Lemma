// OOD 外部仓库基准抽样与评测引擎（对应评测规范维度一：外部仓库盲测通过率、回归破坏率、Diff Minimalism）：
// 1. 支持加载 SWE-bench / Multi-SWE-bench 风格 JSON / JSONL 清单；
// 2. 按改动跨度映射至 Tier 1–3，使用可复现伪随机数发生器（mulberry32）分层均匀抽样（默认 30–50 题）；
// 3. 严格冻结系统 Prompt 与任务原文（verbatim problem_statement），禁止针对特定外部样本微调 Prompt；
// 4. 在独立 Git Worktree / 克隆隔离环境中对比 single 与 lemma-adaptive（等预算），并在结束后打上 test_patch
//    运行 fail_to_pass 与 pass_to_pass 验证，输出 OOD Pass Rate、Regression Rate、Diff Minimalism 与七维归因。
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { MutableModels, Usage } from "@earendil-works/pi-ai";
import { openApp } from "./app.ts";
import { createMemberTools, memberProvider } from "./api-member.ts";
import { Board, type BoardState } from "./board.ts";
import { applyChange } from "./change-ops.ts";
import { normalizeConfig, type AppConfig } from "./config.ts";
import { unlinkWorktreeJunctions } from "./git.ts";
import { resolveOrchestratorKey } from "./models.ts";
import {
	analyzeConversationMessages,
	classifyFailureAttribution,
	pickLatestActiveChange,
	type BenchmarkStatus,
	type FailureAttribution,
} from "./coding-benchmark-suite.ts";

export type OodArm = "single" | "lemma-adaptive";
export type OodTier = 1 | 2 | 3;

export interface OodBenchmarkInstance {
	instance_id: string;
	repo?: string;
	repo_path?: string;
	base_commit?: string;
	problem_statement: string;
	gold_patch?: string;
	test_patch?: string;
	expected_changed_files?: string[];
	fail_to_pass?: string[];
	pass_to_pass?: string[];
	test_command?: string;
	install_command?: string;
	build_command?: string;
	dataset?: string;
	tier_hint?: OodTier;
}

export interface OodSamplingOptions {
	count?: number;
	seed?: number;
	tiers?: readonly OodTier[];
}

export interface OodRunBudget {
	maxRequests: number;
	timeoutMs: number;
	blindWaitMs: number;
}

export interface OodDiffMinimalism {
	actualLines: number;
	goldLines: number | null;
	minimalismRatio: number | null;
}

export interface OodRunResult {
	instanceId: string;
	repo: string;
	tier: OodTier;
	arm: OodArm;
	status: BenchmarkStatus;
	resolved: boolean;
	failToPassPassed: number;
	failToPassTotal: number;
	passToPassFailed: number;
	passToPassTotal: number;
	regressionRate: number;
	diffMinimalism: OodDiffMinimalism;
	durationMs: number;
	requests: number;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number } | null;
	promptVerbatim: string;
	failureAttribution?: FailureAttribution;
	error?: string;
}

export interface OodArmSummary {
	arm: OodArm;
	total: number;
	resolved: number;
	resolvedRate: number;
	regressionFailures: number;
	regressionRate: number;
	avgDiffMinimalismRatio: number | null;
	avgDurationS: number;
	totalRequests: number;
	totalTokens: number;
	byTier: Record<string, { total: number; resolved: number; resolvedRate: number; regressionRate: number }>;
	failureAttributionCounts: Record<string, number>;
}

export interface OodBenchmarkReport {
	seed: number;
	sampleCount: number;
	budget: OodRunBudget;
	frozenPromptPolicy: "verbatim-no-tuning";
	arms: Record<string, OodArmSummary>;
	netGainVsSingle: number | null;
	runs: OodRunResult[];
}

const DEFAULT_OOD_BUDGET: Record<OodTier, OodRunBudget> = {
	1: { maxRequests: 16, timeoutMs: 180_000, blindWaitMs: 0 },
	2: { maxRequests: 28, timeoutMs: 240_000, blindWaitMs: 45_000 },
	3: { maxRequests: 42, timeoutMs: 360_000, blindWaitMs: 45_000 },
};

/** 确定性 32-bit 伪随机数发生器（用于可复现外部基准分层抽样） */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** 从 Unified Diff 解析涉及修改的文件列表及净增删行数（+/- 非头行）。 */
export function extractPatchFilesAndLines(patchText?: string): { files: string[]; lines: number } {
	if (!patchText || !patchText.trim()) return { files: [], lines: 0 };
	const files = new Set<string>();
	let lines = 0;
	for (const raw of patchText.split(/\r?\n/)) {
		if (raw.startsWith("diff --git ")) {
			const m = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
			if (m?.[2]) files.add(m[2].trim());
			continue;
		}
		if (raw.startsWith("+++ ")) {
			const pathPart = raw.slice(4).trim().replace(/^b\//, "");
			if (pathPart && pathPart !== "/dev/null") files.add(pathPart);
			continue;
		}
		if (raw.startsWith("--- ") || raw.startsWith("@@")) continue;
		if (raw.startsWith("+") || raw.startsWith("-")) lines += 1;
	}
	return { files: [...files], lines };
}

/** 按修改跨度将外部题目映射为 Lemma Tier 1（单文件）、Tier 2（双文件）或 Tier 3（>=3 文件）。 */
export function mapOodTier(instance: Pick<OodBenchmarkInstance, "tier_hint" | "expected_changed_files" | "gold_patch">): OodTier {
	if (instance.tier_hint === 1 || instance.tier_hint === 2 || instance.tier_hint === 3) return instance.tier_hint;
	const explicit = instance.expected_changed_files?.filter(Boolean) ?? [];
	const files = explicit.length ? explicit : extractPatchFilesAndLines(instance.gold_patch).files;
	if (files.length <= 1) return 1;
	if (files.length === 2) return 2;
	return 3;
}

/** 从 JSON / JSONL 清单文件加载外部 SWE-bench / Multi-SWE-bench 题目。 */
export function loadOodManifest(manifestPath: string): OodBenchmarkInstance[] {
	const raw = readFileSync(manifestPath, "utf8").trim();
	if (!raw) return [];
	if (raw.startsWith("[")) {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) throw new Error(`OOD 清单 ${manifestPath} JSON 根节点必须为数组。`);
		return parsed.filter((x): x is OodBenchmarkInstance => Boolean(x && typeof x === "object" && typeof (x as any).instance_id === "string"));
	}
	const items: OodBenchmarkInstance[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const row = JSON.parse(trimmed) as OodBenchmarkInstance;
		if (!row.instance_id || typeof row.problem_statement !== "string") {
			throw new Error(`OOD 清单行缺少 instance_id 或 problem_statement：${trimmed.slice(0, 80)}`);
		}
		items.push(row);
	}
	return items;
}

/** 按 Tier 1–3 确定性分层随机抽样 30–50 题（或不超过清单总数）。 */
export function sampleOodInstances(
	instances: readonly OodBenchmarkInstance[],
	options: OodSamplingOptions = {},
): OodBenchmarkInstance[] {
	const seed = options.seed ?? 42;
	const targetTiers = options.tiers?.length ? [...new Set(options.tiers)].sort() : ([1, 2, 3] as OodTier[]);
	const buckets = new Map<OodTier, OodBenchmarkInstance[]>([
		[1, []],
		[2, []],
		[3, []],
	]);
	for (const inst of instances) {
		const t = mapOodTier(inst);
		if (targetTiers.includes(t)) buckets.get(t)!.push(inst);
	}

	const rng = mulberry32(seed);
	const shuffle = <T>(arr: T[]): T[] => {
		const copy = [...arr];
		for (let i = copy.length - 1; i > 0; i--) {
			const j = Math.floor(rng() * (i + 1));
			[copy[i], copy[j]] = [copy[j]!, copy[i]!];
		}
		return copy;
	};

	const shuffled = new Map<OodTier, OodBenchmarkInstance[]>();
	let available = 0;
	for (const t of targetTiers) {
		const s = shuffle(buckets.get(t) ?? []);
		shuffled.set(t, s);
		available += s.length;
	}

	const desired = Math.min(options.count ?? Math.min(30, available), available);
	const picked: OodBenchmarkInstance[] = [];
	const usedIds = new Set<string>();

	const baseQuota = Math.floor(desired / targetTiers.length);
	for (const t of targetTiers) {
		const list = shuffled.get(t) ?? [];
		for (const item of list.slice(0, baseQuota)) {
			picked.push(item);
			usedIds.add(item.instance_id);
		}
	}

	// 剩余名额按 Tier 轮询补齐，确保某一 Tier 题目偏少时总样本数不缩水
	while (picked.length < desired) {
		let progressed = false;
		for (const t of targetTiers) {
			if (picked.length >= desired) break;
			const next = (shuffled.get(t) ?? []).find((x) => !usedIds.has(x.instance_id));
			if (next) {
				picked.push(next);
				usedIds.add(next.instance_id);
				progressed = true;
			}
		}
		if (!progressed) break;
	}
	return picked;
}

/** 冻结外部 Prompt 原文：严禁添加任何针对特定外部题目或基准集的 Prompt 调整。 */
export function buildOodTaskPrompt(instance: Pick<OodBenchmarkInstance, "problem_statement">): string {
	return instance.problem_statement.trim();
}

function runGit(cwd: string, args: string[], input?: string): { code: number; stdout: string; stderr: string } {
	const r = spawnSync("git", args, {
		cwd,
		input,
		encoding: "utf8",
		windowsHide: true,
		timeout: 30_000,
	});
	return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** 从本地源码目录或 GitHub owner/repo 仓库克隆并切出 base_commit，必要时安装依赖，搭建干净隔离测试仓库。 */
export function prepareOodWorkspace(instance: OodBenchmarkInstance): string {
	const root = mkdtempSync(join(tmpdir(), "lemma-ood-"));
	const srcRepo = instance.repo_path;
	if (srcRepo && existsSync(srcRepo)) {
		const clone = spawnSync("git", ["clone", "--no-hardlinks", srcRepo, root], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 60_000,
		});
		if (clone.status !== 0) {
			throw new Error(`克隆 OOD 仓库失败（${instance.instance_id}）：${clone.stderr ?? clone.stdout}`);
		}
		if (instance.base_commit) {
			const co = runGit(root, ["checkout", "--force", instance.base_commit]);
			if (co.code !== 0) throw new Error(`切出 base_commit=${instance.base_commit} 失败：${co.stderr}`);
		}
	} else if (instance.repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(instance.repo)) {
		const cacheRoot = join(tmpdir(), "lemma-ood-cache", `${instance.repo.replace("/", "__")}_${(instance.base_commit ?? "head").slice(0, 12)}`);
		const gitEnv = {
			...process.env,
			GIT_CONFIG_COUNT: "3",
			GIT_CONFIG_KEY_0: "http.proxy",
			GIT_CONFIG_VALUE_0: "",
			GIT_CONFIG_KEY_1: "https.proxy",
			GIT_CONFIG_VALUE_1: "",
			GIT_CONFIG_KEY_2: "core.longpaths",
			GIT_CONFIG_VALUE_2: "true",
		};
		const cacheValid = existsSync(join(cacheRoot, ".git")) && runGit(cacheRoot, ["rev-parse", "--verify", "HEAD"]).code === 0;
		if (!cacheValid) {
			try { rmSync(cacheRoot, { recursive: true, force: true }); } catch {}
			mkdirSync(cacheRoot, { recursive: true });
			const remoteUrl = `https://github.com/${instance.repo}.git`;
			spawnSync("git", ["init", "-q", cacheRoot], { env: gitEnv, windowsHide: true });
			spawnSync("git", ["-C", cacheRoot, "remote", "add", "origin", remoteUrl], { env: gitEnv, windowsHide: true });
			const fetchRef = instance.base_commit || "HEAD";
			let fetched = spawnSync("git", ["-C", cacheRoot, "fetch", "--depth=1", "--quiet", "origin", fetchRef], {
				env: gitEnv,
				encoding: "utf8",
				windowsHide: true,
				timeout: 120_000,
			});
			if (fetched.status !== 0) {
				fetched = spawnSync("git", ["-C", cacheRoot, "fetch", "--depth=1", "--quiet", "origin", fetchRef], {
					env: gitEnv,
					encoding: "utf8",
					windowsHide: true,
					timeout: 120_000,
				});
			}
			if (fetched.status !== 0) {
				rmSync(cacheRoot, { recursive: true, force: true });
				throw new Error(`拉取远程仓库 ${instance.repo}@${fetchRef} 失败：${fetched.stderr ?? fetched.stdout}`);
			}
			spawnSync("git", ["-C", cacheRoot, "-c", "core.longpaths=true", "checkout", "--force", "--quiet", "FETCH_HEAD"], { env: gitEnv, windowsHide: true });
		}
		const clone = spawnSync("git", ["clone", "-c", "core.longpaths=true", "--no-hardlinks", cacheRoot, root], {
			env: gitEnv,
			encoding: "utf8",
			windowsHide: true,
			timeout: 60_000,
		});
		if (clone.status !== 0) {
			throw new Error(`克隆缓存仓库失败（${instance.instance_id}）：${clone.stderr ?? clone.stdout}`);
		}
	} else {
		throw new Error(`样本 ${instance.instance_id} 的本地仓库路径不存在：${instance.repo_path ?? instance.repo ?? "(未指定)"}`);
	}
	if (instance.install_command && !existsSync(join(root, "node_modules")) && !existsSync(join(root, ".venv"))) {
		const insEnv = { ...process.env, UV_LINK_MODE: "copy" };
		let ins = spawnSync(instance.install_command, { cwd: root, shell: true, encoding: "utf8", timeout: 300_000, windowsHide: true, env: insEnv });
		if (ins.status !== 0 && /uv-trampoline|os error/i.test(`${ins.stderr ?? ""}${ins.stdout ?? ""}`)) {
			try { rmSync(join(root, ".venv"), { recursive: true, force: true }); } catch {}
			ins = spawnSync(instance.install_command, { cwd: root, shell: true, encoding: "utf8", timeout: 300_000, windowsHide: true, env: insEnv });
		}
		if (ins.status !== 0) {
			throw new Error(`安装 OOD 依赖失败（${instance.instance_id}）：${(ins.stderr || ins.stdout || "").slice(-400)}`);
		}
		if (instance.build_command) {
			const bld = spawnSync(instance.build_command, { cwd: root, shell: true, encoding: "utf8", timeout: 240_000, windowsHide: true });
			if (bld.status !== 0) {
				throw new Error(`预构建 OOD 仓库失败（${instance.instance_id}）：${(bld.stderr || bld.stdout || "").slice(-400)}`);
			}
		}
		// 恢复 install_command/build_command 可能改动的已有文件，避免污染 Diff Minimalism 与后续 git diff
		runGit(root, ["checkout", "--", "."]);
	}
	runGit(root, ["config", "user.name", "lemma-ood-bench"]);
	runGit(root, ["config", "user.email", "lemma-ood@example.com"]);
	return root;
}

/** 统计最终工作区相对 HEAD 的实际增删行数（自动忽略 Lemma 运行期产物），并与 Gold Patch 比较 Diff Minimalism。 */
export function measureDiffMinimalism(repoDir: string, goldPatch?: string): OodDiffMinimalism {
	const pathspecs = [
		".",
		":(exclude)worktrees",
		":(exclude)node_modules",
		":(exclude).venv",
		":(exclude)venv",
		":(exclude)__pycache__",
		":(exclude)*.egg-info",
		":(exclude).lemma*",
		":(exclude)*.sqlite*",
	];
	runGit(repoDir, ["add", "-A", "--", ...pathspecs]);
	const stat = runGit(repoDir, ["diff", "--cached", "--numstat", "HEAD", "--", ...pathspecs]);
	let actualLines = 0;
	for (const line of stat.stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const [addRaw, delRaw] = trimmed.split(/\s+/);
		const add = addRaw === "-" ? 0 : Number.parseInt(addRaw ?? "0", 10) || 0;
		const del = delRaw === "-" ? 0 : Number.parseInt(delRaw ?? "0", 10) || 0;
		actualLines += add + del;
	}
	runGit(repoDir, ["reset", "HEAD", "--quiet"]);
	const gold = extractPatchFilesAndLines(goldPatch);
	const goldLines = goldPatch && gold.lines > 0 ? gold.lines : null;
	return {
		actualLines,
		goldLines,
		minimalismRatio: goldLines ? Number((actualLines / goldLines).toFixed(3)) : null,
	};
}

function runTestSpec(repoDir: string, spec: string): boolean {
	const trimmed = spec.trim();
	if (!trimmed) return true;
	const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((t) => t.replace(/^["']|["']$/g, "")) ?? [];
	const hasShellMeta = /[|;&><$`]/.test(trimmed);
	const winCmdShim = process.platform === "win32" && /^(npm|npx|pnpm|yarn|corepack|uv)$/i.test(tokens[0] ?? "");
	const res = !hasShellMeta && !winCmdShim && tokens.length > 0
		? spawnSync(tokens[0]!, tokens.slice(1), { cwd: repoDir, encoding: "utf8", timeout: 180_000, windowsHide: true })
		: spawnSync(trimmed, { cwd: repoDir, shell: true, encoding: "utf8", timeout: 180_000, windowsHide: true });
	return res.status === 0;
}

/** 在成员交卷后应用隐藏 test_patch 并分别验证 fail_to_pass 与 pass_to_pass。 */
export function runOodVerification(repoDir: string, instance: OodBenchmarkInstance): {
	failToPassPassed: number;
	failToPassTotal: number;
	passToPassFailed: number;
	passToPassTotal: number;
	regressionRate: number;
	applyPatchError?: string;
} {
	if (instance.test_patch && instance.test_patch.trim()) {
		// 先将被 test_patch 覆盖的已有测试文件还原回基线提交，避免与模型在测试文件上的临时改动冲突
		for (const testFile of extractPatchFilesAndLines(instance.test_patch).files) {
			runGit(repoDir, ["checkout", "HEAD", "--", testFile]);
		}
		const patch = runGit(repoDir, ["apply", "--whitespace=nowarn", "-"], instance.test_patch);
		if (patch.code !== 0) {
			return {
				failToPassPassed: 0,
				failToPassTotal: instance.fail_to_pass?.length ?? (instance.test_command ? 1 : 0),
				passToPassFailed: instance.pass_to_pass?.length ?? 0,
				passToPassTotal: instance.pass_to_pass?.length ?? 0,
				regressionRate: instance.pass_to_pass?.length ? 1 : 0,
				applyPatchError: patch.stderr.trim() || "test_patch 应用失败",
			};
		}
	}

	if (instance.build_command && !runTestSpec(repoDir, instance.build_command)) {
		return {
			failToPassPassed: 0,
			failToPassTotal: instance.fail_to_pass?.length ?? (instance.test_command ? 1 : 0),
			passToPassFailed: instance.pass_to_pass?.length ?? 0,
			passToPassTotal: instance.pass_to_pass?.length ?? 0,
			regressionRate: instance.pass_to_pass?.length ? 1 : 0,
			applyPatchError: `构建命令失败：${instance.build_command}`,
		};
	}

	const f2pSpecs = instance.fail_to_pass?.length
		? instance.fail_to_pass
		: instance.test_command
			? [instance.test_command]
			: [];
	const p2pSpecs = instance.pass_to_pass ?? [];

	let failToPassPassed = 0;
	for (const spec of f2pSpecs) {
		if (runTestSpec(repoDir, spec)) failToPassPassed += 1;
	}
	let passToPassFailed = 0;
	for (const spec of p2pSpecs) {
		if (!runTestSpec(repoDir, spec)) passToPassFailed += 1;
	}
	const regressionRate = p2pSpecs.length > 0 ? Number((passToPassFailed / p2pSpecs.length).toFixed(4)) : 0;
	return {
		failToPassPassed,
		failToPassTotal: f2pSpecs.length,
		passToPassFailed,
		passToPassTotal: p2pSpecs.length,
		regressionRate,
	};
}

function summarizeArm(arm: OodArm, runs: readonly OodRunResult[]): OodArmSummary {
	const total = runs.length;
	const resolved = runs.filter((r) => r.resolved).length;
	const regressionFailures = runs.filter((r) => r.passToPassFailed > 0).length;
	const p2pTotalAll = runs.reduce((s, r) => s + r.passToPassTotal, 0);
	const p2pFailedAll = runs.reduce((s, r) => s + r.passToPassFailed, 0);
	const ratios = runs.map((r) => r.diffMinimalism.minimalismRatio).filter((x): x is number => x !== null);

	const byTier: OodArmSummary["byTier"] = {};
	for (const t of [1, 2, 3] as OodTier[]) {
		const sub = runs.filter((r) => r.tier === t);
		if (!sub.length) continue;
		const subResolved = sub.filter((r) => r.resolved).length;
		const subP2pTotal = sub.reduce((s, r) => s + r.passToPassTotal, 0);
		const subP2pFail = sub.reduce((s, r) => s + r.passToPassFailed, 0);
		byTier[`tier${t}`] = {
			total: sub.length,
			resolved: subResolved,
			resolvedRate: Number((subResolved / sub.length).toFixed(4)),
			regressionRate: subP2pTotal > 0 ? Number((subP2pFail / subP2pTotal).toFixed(4)) : 0,
		};
	}

	const failureAttributionCounts: Record<string, number> = {};
	for (const r of runs) {
		if (r.failureAttribution) {
			failureAttributionCounts[r.failureAttribution] = (failureAttributionCounts[r.failureAttribution] ?? 0) + 1;
		}
	}

	return {
		arm,
		total,
		resolved,
		resolvedRate: total > 0 ? Number((resolved / total).toFixed(4)) : 0,
		regressionFailures,
		regressionRate: p2pTotalAll > 0 ? Number((p2pFailedAll / p2pTotalAll).toFixed(4)) : 0,
		avgDiffMinimalismRatio: ratios.length ? Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(3)) : null,
		avgDurationS: total > 0 ? Number((runs.reduce((s, r) => s + r.durationMs, 0) / total / 1000).toFixed(2)) : 0,
		totalRequests: runs.reduce((s, r) => s + r.requests, 0),
		totalTokens: runs.reduce((s, r) => s + (r.usage?.totalTokens ?? 0), 0),
		byTier,
		failureAttributionCounts,
	};
}

/** 根据累计样本结果汇总并构造完整 OOD 报告。 */
export function buildOodReport(
	runs: readonly OodRunResult[],
	options: {
		arms: readonly OodArm[];
		seed?: number;
		sampleCount: number;
		budgetOverride?: Partial<OodRunBudget>;
	},
): OodBenchmarkReport {
	const armSummaries: Record<string, OodArmSummary> = {};
	for (const arm of options.arms) {
		armSummaries[arm] = summarizeArm(arm, runs.filter((r) => r.arm === arm));
	}
	const singleSummary = armSummaries["single"];
	const lemmaSummary = armSummaries["lemma-adaptive"];
	const netGainVsSingle = singleSummary && lemmaSummary
		? Number((lemmaSummary.resolvedRate - singleSummary.resolvedRate).toFixed(4))
		: null;

	return {
		seed: options.seed ?? 42,
		sampleCount: options.sampleCount,
		budget: { ...DEFAULT_OOD_BUDGET[2], ...options.budgetOverride },
		frozenPromptPolicy: "verbatim-no-tuning",
		arms: armSummaries,
		netGainVsSingle,
		runs: [...runs],
	};
}

/** 对抽样后的 OOD 样本执行单 Agent 与 Lemma 等预算对比评测。 */
export async function runOodBenchmark(options: {
	base: AppConfig;
	instances: readonly OodBenchmarkInstance[];
	runtime: (instance: OodBenchmarkInstance, arm: OodArm, repoDir: string) => {
		models: MutableModels;
		ref: { provider: string; modelId: string };
	};
	arms?: readonly OodArm[];
	simulated?: boolean;
	seed?: number;
	budgetOverride?: Partial<OodRunBudget>;
	initialRuns?: readonly OodRunResult[];
	signal?: AbortSignal;
	onProgress?: (run: OodRunResult, index: number, total: number, report: OodBenchmarkReport) => void;
}): Promise<OodBenchmarkReport> {
	const arms = options.arms?.length ? options.arms : (["single", "lemma-adaptive"] as const);
	const simulated = options.simulated ?? false;
	const targetIds = new Set(options.instances.map((i) => i.instance_id));
	const runs: OodRunResult[] = (options.initialRuns ?? []).filter(
		(r) => targetIds.has(r.instanceId) && arms.includes(r.arm) && r.usage !== null,
	);
	const completedKeys = new Set(runs.map((r) => `${r.instanceId}::${r.arm}`));
	const seenScopeIds = new Set<string>();
	const keyEnv = options.base.orchestrator.apiKeyEnv?.[0] ?? "DEEPSEEK_API_KEY";
	const prevKeyVal = process.env[keyEnv];
	const key = simulated
		? "fixture-placeholder-not-a-real-key"
		: resolveOrchestratorKey(options.base.orchestrator) ?? prevKeyVal;
	if (key) process.env[keyEnv] = key;

	try {

	for (const instance of options.instances) {
		const tier = mapOodTier(instance);
		const budget: OodRunBudget = { ...DEFAULT_OOD_BUDGET[tier], ...options.budgetOverride };

		for (const arm of arms) {
			if (completedKeys.has(`${instance.instance_id}::${arm}`)) {
				continue;
			}
			const repo = prepareOodWorkspace(instance);
			let app: Awaited<ReturnType<typeof openApp>> | undefined;
			const started = performance.now();
			let requests = 0;
			let timedOut = false;
			let loopDetected = false;
			let tokenTruncated = false;
			let multiModulePlanned = false;
			let scopeChecked = false;
			let integrationCalled = false;
			let scopeViolationsCaught = 0;
			let lastToolError: string | undefined;
			let error: string | undefined;
			const observations: Usage[] = [];
			const pending: Promise<void>[] = [];

			const controller = new AbortController();
			const onParentAbort = () => controller.abort();
			options.signal?.addEventListener("abort", onParentAbort, { once: true });
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort(new Error("TIMEOUT"));
			}, budget.timeoutMs);

			try {
				const rt = options.runtime(instance, arm, repo);
				const models = new Proxy(rt.models, {
					get(target, prop) {
						if (prop === "streamSimple") {
							return (model: any, input: any, settings: any) => {
								const trace = analyzeConversationMessages(input?.messages ?? [], seenScopeIds);
								if (trace.multiModulePlanned) multiModulePlanned = true;
								if (trace.scopeChecked) scopeChecked = true;
								if (trace.integrationCalled) integrationCalled = true;
								if (trace.lastToolError) lastToolError = trace.lastToolError;
								if (trace.newScopeViolations > 0) scopeViolationsCaught += trace.newScopeViolations;
								if (trace.loopDetected) {
									loopDetected = true;
									const err = new Error(`LOOP_DETECTED${trace.loopDetail ? `: ${trace.loopDetail}` : ""}`);
									controller.abort(err);
									throw err;
								}
								if (requests >= budget.maxRequests) {
									timedOut = true;
									throw new Error(`OOD 请求上限已达 ${budget.maxRequests}`);
								}
								requests += 1;
								const stream = target.streamSimple(model, input, {
									...settings,
									temperature: 0,
									maxRetries: simulated ? 0 : 2,
								});
								pending.push(
									stream.result().then(
										(msg) => {
											observations.push(msg.usage);
											if (msg.stopReason === "length") tokenTruncated = true;
										},
										() => {},
									),
								);
								return stream;
							};
						}
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				});

				const o = options.base.orchestrator;
				const apiType = o.type === "anthropic-compatible" ? ("anthropic-compatible" as const) : ("openai-compatible" as const);
				const baseUrl = simulated
					? "http://fixture.invalid"
					: rt.models.getModel(rt.ref.provider, rt.ref.modelId)?.baseUrl ?? "http://fixture.invalid";
				const makeMember = (desc: string, tools: ("read" | "write" | "edit" | "bash")[], bash: "allowlist" | "off") => ({
					enabled: true,
					description: desc,
					workspace: "code" as const,
					extraArgs: [],
					models: [{ id: rt.ref.modelId, tier: "standard" as const, ...(o.price ? { price: o.price } : {}) }],
					defaultModel: rt.ref.modelId,
					timeoutMinutes: 3,
					maxOutputChars: 8000,
					api: {
						type: apiType,
						baseUrl,
						apiKeyEnv: [keyEnv],
						tools,
						bash,
						bashAllow: bash === "off"
							? []
							: [
									"node",
									"npm",
									"npx",
									"pnpm",
									"yarn",
									"python",
									"pytest",
									"py",
									"uv",
									".venv\\Scripts\\python.exe",
									".venv/Scripts/python.exe",
									".venv\\Scripts\\pytest.exe",
									".venv/Scripts/pytest.exe",
								],
						maxTurns: Math.max(budget.maxRequests, 20),
						maxTokens: 12_288,
					},
				});

				const config = normalizeConfig({
					workdir: repo,
					storage: join(repo, ".lemma-ood.sqlite"),
					orchestrator: { ...o, maxTurns: Math.max(budget.maxRequests, 24) },
					isolation: { enabled: arm !== "single", linkDirs: ["node_modules", ".venv", "venv"] },
					autonomy: { enabled: false, checks: [], maxRepairAttempts: 0, resultMaxChars: 4000 },
					budget: { perRunUsd: simulated ? null : options.base.budget.perRunUsd },
					lead: { enabled: false },
					web: { enabled: false, port: 0 },
					roles: [
						{ name: "编码", agent: "coder", note: "实现功能修复与修改" },
						...(tier === 3 ? [{ name: "测试", agent: "tester", note: "补充与验证测试" }] : []),
						...(tier >= 2 && arm === "lemma-adaptive" ? [{ name: "审查", agent: "auditor", note: "只读盲审" }] : []),
					],
					agents: {
						...Object.fromEntries(["claude", "codex", "gemini", "deepseek"].map((id) => [id, { enabled: false }])),
						coder: makeMember("负责修复目标仓库问题", ["read", "write", "edit", "bash"], "allowlist"),
						...(tier === 3 ? { tester: makeMember("负责独立验证修复", ["read", "write", "edit", "bash"], "allowlist") } : {}),
						...(tier >= 2 && arm === "lemma-adaptive" ? { auditor: makeMember("只读代码盲审成员", ["read"], "off") } : {}),
					},
				} as Partial<AppConfig>);

				const simulatedProviders = simulated
					? ["coder", "tester", "auditor"].map((id) => rt.models.getProvider(memberProvider(id))).filter((p) => p !== undefined)
					: [];
				const singleExt = arm === "single"
					? createMemberTools("single", config.agents.coder.api!, { workspace: "code" })
					: undefined;

				app = await openApp(config, { models, ref: rt.ref }, BACKGROUND_CONTEXT, {
					memory: true,
					extensions: singleExt ? [singleExt] : [],
					settings: {
						retry: simulated ? { enabled: false, maxRetries: 0 } : { enabled: true, maxRetries: 4 },
						stream: { timeoutMs: simulated ? 45_000 : 90_000, maxRetries: simulated ? 0 : 2 },
						compaction: { enabled: false },
						afterFailedRun: "keep",
					},
				});
				for (const provider of simulatedProviders) models.setProvider(provider);
				await app.root.configure({ compaction: { enabled: false } }, BACKGROUND_CONTEXT);
				if (singleExt) await app.root.configure({ extensions: [singleExt], cwd: repo }, BACKGROUND_CONTEXT);

				// 严格保持外部题目原文输入（verbatim problem_statement），绝不做任何特定题型 Prompt 调整
				const promptVerbatim = buildOodTaskPrompt(instance);
				const runCtx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
				if (tier === 1 && arm === "lemma-adaptive") {
					const fast = await app.fastDispatch(app.root.id, promptVerbatim, { member: "coder", autoConfirmApply: false, signal: controller.signal });
					if (fast.result.isError) error = fast.result.text;
					if (fast.changeId) {
						const applied = await applyChange(app.changes, fast.changeId);
						if (!applied.ok) error = applied.message;
					}
				} else {
					const submission = await app.root.submit({ type: "input", content: promptVerbatim }, BACKGROUND_CONTEXT);
					await submission.wait(runCtx);
					if (tier >= 2 && arm === "lemma-adaptive") {
						const waitDeadline = Date.now() + Math.max(budget.blindWaitMs, budget.timeoutMs - (performance.now() - started));
						while (Date.now() < waitDeadline && !controller.signal.aborted) {
							const snap = (await app.harness.snapshot(Board, BACKGROUND_CONTEXT)) as BoardState | undefined;
							const autoTasks = Object.values(snap?.tasks ?? {}).filter((t) => t.status !== "dropped");
							const active = autoTasks.some(
								(t) =>
									Boolean(t.activeDispatch) ||
									(Boolean(t.automation) && t.status !== "done" && t.status !== "blocked") ||
									t.checksByMember?.some((c) => c.status === "running") ||
									t.challenge?.status === "running",
							);
							if (!active) break;
							await new Promise((r) => setTimeout(r, 120));
						}
					}
					if (arm !== "single") {
						const allChanges = app.changes.list();
						const intChange = allChanges.find((c) => c.integration?.status === "passed");
						if (intChange) {
							const applied = await applyChange(app.changes, intChange.id);
							if (!applied.ok) error = applied.message;
						} else {
							const latest = pickLatestActiveChange(allChanges);
							if (latest && latest.status !== "applied") {
								const applied = await applyChange(app.changes, latest.id);
								if (!applied.ok) error = applied.message;
							}
						}
					}
				}

				await Promise.all(pending);
				// 在测试验收与 diff 统计前拆除所有残留孤立 worktree（先解绑 Windows NTFS junction 再删除目录，避免 Jest/Vitest Haste Map 误扫）
				const worktreesDir = join(repo, "worktrees");
				if (existsSync(worktreesDir)) {
					unlinkWorktreeJunctions(worktreesDir);
					try { rmSync(worktreesDir, { recursive: true, force: true }); } catch {}
					runGit(repo, ["worktree", "prune"]);
				}
				const diffMinimalism = measureDiffMinimalism(repo, instance.gold_patch);
				const verify = runOodVerification(repo, instance);
				if (verify.applyPatchError && !error) error = verify.applyPatchError;

				const boardSnap = (await app.harness.snapshot(Board, BACKGROUND_CONTEXT)) as BoardState | undefined;
				const tasksList = Object.values(boardSnap?.tasks ?? {});
				const blindTriggered = tasksList.some((t) => Boolean(t.reviewer?.blind) || (t.checksByMember?.length ?? 0) > 0);
				const blindSettled = tasksList.some((t) => t.status === "done" || t.checksByMember?.some((c) => c.status === "accepted"));
				const integrationPassed = app.changes.list().some((c) => c.integration?.status === "passed");

				const resolved = !error && !timedOut && !loopDetected &&
					verify.failToPassPassed === verify.failToPassTotal &&
					verify.passToPassFailed === 0;

				const status: BenchmarkStatus = loopDetected
					? "LOOP_DETECTED"
					: timedOut
						? "TIMEOUT"
						: tokenTruncated && !resolved
							? "TOKEN_TRUNCATED"
							: resolved
								? "PASS"
								: "ASSERTION_FAIL";

				const validObs = observations.filter((u) => u.totalTokens > 0);
				const usage = validObs.length
					? validObs.reduce(
							(acc, v) => ({
								input: acc.input + v.input,
								output: acc.output + v.output,
								cacheRead: acc.cacheRead + v.cacheRead,
								cacheWrite: acc.cacheWrite + v.cacheWrite,
								totalTokens: acc.totalTokens + v.totalTokens,
							}),
							{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
						)
					: null;

				const failureAttribution = resolved
					? undefined
					: classifyFailureAttribution({
							tier,
							arm,
							status,
							trajectory: {
								routingMatched: true,
								routingDetail: "",
								usedFastPath: tier === 1 && arm === "lemma-adaptive",
								blindReviewTriggered: blindTriggered,
								blindReviewSettled: blindSettled,
								multiModulePlanned,
								scopeChecked,
								integrationCalled,
								loopDetected,
								preFlightIntercepts: 0,
								selfHealed: false,
								tokenTruncated,
							},
							scopeViolationsCaught,
							integrationPassed,
							lastToolError,
							error,
						});

				runs.push({
					instanceId: instance.instance_id,
					repo: instance.repo ?? instance.repo_path ?? "local",
					tier,
					arm,
					status,
					resolved,
					failToPassPassed: verify.failToPassPassed,
					failToPassTotal: verify.failToPassTotal,
					passToPassFailed: verify.passToPassFailed,
					passToPassTotal: verify.passToPassTotal,
					regressionRate: verify.regressionRate,
					diffMinimalism,
					durationMs: Math.round(performance.now() - started),
					requests,
					usage,
					promptVerbatim,
					...(failureAttribution ? { failureAttribution } : {}),
					...(error ? { error } : {}),
				});
				const partialReport = buildOodReport(runs, {
					arms,
					seed: options.seed,
					sampleCount: options.instances.length,
					budgetOverride: options.budgetOverride,
				});
				options.onProgress?.(runs.at(-1)!, runs.length, options.instances.length * arms.length, partialReport);
			} catch (err) {
				await Promise.allSettled(pending);
				const validObs = observations.filter((u) => u.totalTokens > 0);
				const partialUsage = validObs.length
					? validObs.reduce(
							(acc, v) => ({
								input: acc.input + v.input,
								output: acc.output + v.output,
								cacheRead: acc.cacheRead + v.cacheRead,
								cacheWrite: acc.cacheWrite + v.cacheWrite,
								totalTokens: acc.totalTokens + v.totalTokens,
							}),
							{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
						)
					: null;
				runs.push({
					instanceId: instance.instance_id,
					repo: instance.repo ?? instance.repo_path ?? "local",
					tier,
					arm,
					status: loopDetected ? "LOOP_DETECTED" : timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
					resolved: false,
					failToPassPassed: 0,
					failToPassTotal: instance.fail_to_pass?.length ?? 0,
					passToPassFailed: 0,
					passToPassTotal: instance.pass_to_pass?.length ?? 0,
					regressionRate: 0,
					diffMinimalism: { actualLines: 0, goldLines: null, minimalismRatio: null },
					durationMs: Math.round(performance.now() - started),
					requests,
					usage: partialUsage,
					promptVerbatim: buildOodTaskPrompt(instance),
					failureAttribution: "LOOP_OR_TIMEOUT",
					error: err instanceof Error ? err.message : String(err),
				});
				const partialReport = buildOodReport(runs, {
					arms,
					seed: options.seed,
					sampleCount: options.instances.length,
					budgetOverride: options.budgetOverride,
				});
				options.onProgress?.(runs.at(-1)!, runs.length, options.instances.length * arms.length, partialReport);
			} finally {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onParentAbort);
				if (app) await app.harness.close(BACKGROUND_CONTEXT).catch(() => {});
				try { rmSync(repo, { recursive: true, force: true }); } catch {}
			}
		}
	}
	} finally {
		if (prevKeyVal === undefined) delete process.env[keyEnv];
		else process.env[keyEnv] = prevKeyVal;
	}

	return buildOodReport(runs, {
		arms,
		seed: options.seed,
		sampleCount: options.instances.length,
		budgetOverride: options.budgetOverride,
	});
}

/** 渲染 Markdown 格式的外部盲测评估报告。 */
export function formatOodMarkdownReport(report: OodBenchmarkReport): string {
	const lines = [
		"# OOD 外部基准评测报告",
		"",
		`- **样本量**: ${report.sampleCount} 题 (seed=${report.seed})`,
		`- **Prompt 策略**: \`${report.frozenPromptPolicy}\`（冻结系统 Prompt，不针对外部题微调）`,
		report.netGainVsSingle !== null
			? `- **相对 Single 等预算净增益**: ${(report.netGainVsSingle * 100 >= 0 ? "+" : "")}${(report.netGainVsSingle * 100).toFixed(1)} 个百分点`
			: "",
		"",
		"| 实验臂 | 解决率 (Resolved Rate) | 回归破坏率 (Regression Rate) | Diff Minimalism 比值 | 平均耗时 (s) | 总请求数 |",
		"| :--- | ---: | ---: | ---: | ---: | ---: |",
	].filter(Boolean);

	for (const summary of Object.values(report.arms)) {
		lines.push(
			`| \`${summary.arm}\` | ${(summary.resolvedRate * 100).toFixed(1)}% (${summary.resolved}/${summary.total}) | ${(summary.regressionRate * 100).toFixed(2)}% | ${summary.avgDiffMinimalismRatio ?? "—"} | ${summary.avgDurationS.toFixed(2)} | ${summary.totalRequests} |`,
		);
	}
	return lines.join("\n");
}

/** 写入 OOD 报告 JSON 文件到磁盘（自动建目录）。 */
export function writeOodReport(outPath: string, report: OodBenchmarkReport): void {
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
