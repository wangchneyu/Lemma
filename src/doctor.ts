// `lemma doctor` / `/doctor` 一键体检模块：
// 自动检测 Git 仓库、GitHub CLI 登录态、Docker 沙盒运行时、总控/成员可用性、Repo Map 规模与诊断工具链，
// 并给出场景化研发档位（economy / strict / overnight）与异构混编建议。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { detectDiagnosticChecks } from "./code-tools.ts";
import type { AppConfig } from "./config.ts";
import { detectGithubRepo } from "./issue-workflow.ts";
import { orchestratorKeyWarning } from "./models.ts";
import { recommendHeterogeneousMix, WORKFLOW_PROFILES, type MixRecommendation, type WorkflowProfileId } from "./profiles.ts";
import { buildRepoMap } from "./repo-map.ts";
import { detectAgents, type AgentAvailability } from "./tools.ts";

export interface DoctorCommandResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

export type DoctorCmdRunner = (cmd: string, args: string[], cwd?: string) => DoctorCommandResult;

export interface DoctorCheckItem {
	id: string;
	label: string;
	status: "ok" | "warn" | "info";
	detail: string;
	hint?: string;
}

export interface DoctorReport {
	cwd: string;
	profile: WorkflowProfileId;
	checks: DoctorCheckItem[];
	members: { kind: string; mode: string; available: boolean; reason?: string }[];
	repoStats?: {
		totalFiles: number;
		edgeCount: number;
		diagnostics: string[];
		hasRules: boolean;
		githubRepo?: string;
	};
	recommendation: MixRecommendation;
	okCount: number;
	warnCount: number;
}

function defaultRunCmd(cmd: string, args: string[], cwd?: string): DoctorCommandResult {
	const res = spawnSync(cmd, args, {
		cwd,
		encoding: "utf8",
		timeout: 5000,
		windowsHide: true,
	});
	if (res.error) {
		return { ok: false, stdout: (res.stdout ?? "").trim(), stderr: res.error.message };
	}
	return {
		ok: res.status === 0,
		stdout: (res.stdout ?? "").trim(),
		stderr: (res.stderr ?? "").trim(),
	};
}

/** 运行环境、Git/GitHub/Docker、成员可用性与当前代码仓库一键诊断 */
export function runDoctorCheck(
	config: AppConfig,
	opts?: {
		cwd?: string;
		runCmd?: DoctorCmdRunner;
		agents?: AgentAvailability[];
	},
): DoctorReport {
	const cwd = opts?.cwd ?? config.workdir;
	const runCmd = opts?.runCmd ?? defaultRunCmd;
	const checks: DoctorCheckItem[] = [];

	// 1. Git 与工作区状态
	const gitVer = runCmd("git", ["--version"], cwd);
	const insideGit = gitVer.ok ? runCmd("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], cwd) : { ok: false, stdout: "", stderr: "" };
	const ghRepo = insideGit.ok ? detectGithubRepo(cwd) : undefined;
	if (!gitVer.ok) {
		checks.push({ id: "git", label: "Git 与 Worktree 隔离", status: "warn", detail: "未检测到 git CLI", hint: "安装 Git 以启用隔离 worktree 与联合集成能力。" });
	} else if (!insideGit.ok) {
		checks.push({ id: "git", label: "Git 与 Worktree 隔离", status: "warn", detail: `${gitVer.stdout.split(/\r?\n/)[0]} · 当前目录非 Git 仓库`, hint: "在项目目录运行 `git init` 后即可开启独立分支隔离。" });
	} else {
		checks.push({
			id: "git",
			label: "Git 与 Worktree 隔离",
			status: "ok",
			detail: `${gitVer.stdout.split(/\r?\n/)[0]} · 工作区就绪${ghRepo ? ` (${ghRepo.owner}/${ghRepo.repo})` : ""}`,
		});
	}

	// 2. GitHub CLI (Issue / Draft PR / PR Sync)
	const ghVer = runCmd("gh", ["--version"], cwd);
	if (!ghVer.ok) {
		checks.push({
			id: "gh",
			label: "GitHub 闭环 (gh CLI)",
			status: "info",
			detail: "未安装 gh CLI（/issue 仍可走公开 REST 只读回退，Draft PR / pr sync 需安装 gh）",
			hint: "安装 GitHub CLI 并执行 `gh auth login` 即可开启 /issue -> Draft PR -> /pr sync 全链路。",
		});
	} else {
		const ghAuth = runCmd("gh", ["auth", "status"], cwd);
		checks.push({
			id: "gh",
			label: "GitHub 闭环 (gh CLI)",
			status: ghAuth.ok ? "ok" : "warn",
			detail: `${ghVer.stdout.split(/\r?\n/)[0]} · ${ghAuth.ok ? "已登录" : "未登录"}`,
			...(ghAuth.ok ? {} : { hint: "运行 `gh auth login` 授权仓库权限。" }),
		});
	}

	// 3. Docker 沙盒运行时
	const dockerVer = runCmd("docker", ["--version"], cwd);
	const sandboxEnabled = Boolean(config.isolation.sandbox?.enabled);
	if (!dockerVer.ok) {
		checks.push({
			id: "docker",
			label: "Docker 隔离沙盒",
			status: sandboxEnabled ? "warn" : "info",
			detail: sandboxEnabled ? "已配置 isolation.sandbox.enabled=true，但本机未找到 docker CLI" : "未检测到 docker CLI（可选能力，默认本地 worktree 隔离不受影响）",
			...(sandboxEnabled ? { hint: "启动 Docker Desktop 或关闭 isolation.sandbox.enabled。" } : {}),
		});
	} else {
		const dockerDaemon = runCmd("docker", ["info", "--format", "{{.ServerVersion}}"], cwd);
		checks.push({
			id: "docker",
			label: "Docker 隔离沙盒",
			status: dockerDaemon.ok ? "ok" : sandboxEnabled ? "warn" : "info",
			detail: `${dockerVer.stdout.split(/\r?\n/)[0]} · ${dockerDaemon.ok ? `Daemon ${dockerDaemon.stdout || "在线"}` : "守护进程未启动"} (${sandboxEnabled ? "当前已启用沙盒" : "可选未开启"})`,
			...(!dockerDaemon.ok && sandboxEnabled ? { hint: "先启动 Docker 守护进程再运行沙盒任务。" } : {}),
		});
	}

	// 4. 总控模型与团队成员可用性
	const orchWarn = orchestratorKeyWarning(config.orchestrator);
	checks.push({
		id: "orchestrator",
		label: "总调度模型",
		status: orchWarn ? "warn" : "ok",
		detail: `${config.orchestrator.modelId} (${config.orchestrator.type})${orchWarn ? ` · ${orchWarn}` : " · 凭据就绪"}`,
		...(orchWarn ? { hint: "运行 `/setup` 或配置对应环境变量（如 DEEPSEEK_API_KEY / ANTHROPIC_API_KEY）。" } : {}),
	});

	const detected = opts?.agents ?? detectAgents(config);
	const members = detected.map((a) => ({
		kind: a.kind,
		mode: a.transport ?? (config.agents[a.kind]?.api ? "api" : "cli"),
		available: a.available,
		...(a.reason ? { reason: a.reason } : {}),
	}));
	const availCount = members.filter((m) => m.available).length;
	checks.push({
		id: "members",
		label: "可执行成员",
		status: availCount > 0 ? "ok" : "warn",
		detail: availCount > 0
			? `${availCount}/${members.length} 个就绪：${members.filter((m) => m.available).map((m) => `${m.kind}(${m.mode})`).join("、")}`
			: "暂无可用成员",
		...(availCount === 0 ? { hint: "至少启用一个本地 CLI（claude / codex / gemini）或配置 API 成员密钥。" } : {}),
	});

	// 5. 仓库结构地图与语言诊断工具链
	let repoStats: DoctorReport["repoStats"];
	try {
		const map = buildRepoMap(cwd, { maxTokens: 400 });
		const diag = detectDiagnosticChecks(cwd).map((d) => d.label);
		const hasRules = existsSync(join(cwd, ".pi-agent", "RULES.md"));
		repoStats = {
			totalFiles: map.totalFiles,
			edgeCount: map.edgeCount,
			diagnostics: diag,
			hasRules,
			...(ghRepo ? { githubRepo: `${ghRepo.owner}/${ghRepo.repo}` } : {}),
		};
		checks.push({
			id: "repo",
			label: "代码感知与自检工具链",
			status: "ok",
			detail: `已扫描 ${map.totalFiles} 个源文件 / ${map.edgeCount} 条依赖边 · 诊断工具：${diag.length ? diag.join("、") : "按单文件语法校验"} · RULES.md：${hasRules ? "已配置" : "未创建"}`,
		});
	} catch (err) {
		checks.push({
			id: "repo",
			label: "代码感知与自检工具链",
			status: "warn",
			detail: err instanceof Error ? err.message : String(err),
		});
	}

	const recommendation = recommendHeterogeneousMix(config, detected);
	const profile = config.profile ?? "economy";
	return {
		cwd,
		profile,
		checks,
		members,
		...(repoStats ? { repoStats } : {}),
		recommendation,
		okCount: checks.filter((c) => c.status === "ok").length,
		warnCount: checks.filter((c) => c.status === "warn").length,
	};
}

/** 将 DoctorReport 格式化为终端可直接阅读的体检报告文本 */
export function formatDoctorReport(report: DoctorReport): string {
	const tag = { ok: "[OK]  ", warn: "[WARN]", info: "[INFO]" } as const;
	const profileSpec = WORKFLOW_PROFILES[report.profile];
	const lines: string[] = [
		`Lemma 环境与仓库体检（${report.cwd}）`,
		`当前研发档位：${profileSpec.label} · 体检通过 ${report.okCount} 项 · 告警 ${report.warnCount} 项`,
		"",
	];
	for (const item of report.checks) {
		lines.push(`${tag[item.status]} ${item.label}：${item.detail}`);
		if (item.hint) lines.push(`       ↳ 建议：${item.hint}`);
	}
	lines.push(
		"",
		"团队混编与档位建议：",
		`- 推荐档位：/profile ${report.recommendation.recommendedProfile}（${WORKFLOW_PROFILES[report.recommendation.recommendedProfile].label}）`,
		...(report.recommendation.coder || report.recommendation.reviewer
			? [`- 推荐分工：编码=${report.recommendation.coder ?? "-"} · 盲审=${report.recommendation.reviewer ?? "-"}`]
			: []),
		`- 依据：${report.recommendation.reason}`,
	);
	return lines.join("\n");
}
