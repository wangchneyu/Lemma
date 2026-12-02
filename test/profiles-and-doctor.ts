// 阶段 A 测试：三档场景研发预设（economy / strict / overnight）、异构混编推荐、
// lemma doctor / /doctor 一键环境与仓库体检、以及 Admin GET /api/doctor & POST /api/profile 接口。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { formatDoctorReport, runDoctorCheck } from "../src/doctor.ts";
import { applyWorkflowProfile, profilePromptLine, recommendHeterogeneousMix, WORKFLOW_PROFILES } from "../src/profiles.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const workRoot = mkdtempSync(join(tmpdir(), "lemma-stage-a-"));

try {
	// ---- 1. 三档 Workflow Profile 切换与配置校验 ----
	const cfg = testConfig(join(workRoot, "repo"));
	mkdirSync(cfg.workdir, { recursive: true });
	writeFileSync(join(cfg.workdir, ".gitignore"), "*.sqlite*\nworktrees/\n.pi-agent/\n");
	writeFileSync(join(cfg.workdir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
	writeFileSync(join(cfg.workdir, "index.ts"), "export function ping(x: number): number { return x + 1; }\n");
	execFileSync("git", ["-C", cfg.workdir, "init", "-q"], { windowsHide: true });
	execFileSync("git", ["-C", cfg.workdir, "add", "-A"], { windowsHide: true });
	execFileSync("git", ["-C", cfg.workdir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { windowsHide: true });

	assert.equal(Object.keys(WORKFLOW_PROFILES).length, 3);
	applyWorkflowProfile(cfg, "strict");
	assert.equal(cfg.profile, "strict");
	assert(cfg.autonomy.maxRepairAttempts >= 3);
	assert(profilePromptLine("strict")?.includes("[档位:strict]"));

	applyWorkflowProfile(cfg, "overnight");
	assert.equal(cfg.profile, "overnight");
	assert(cfg.budget.perRunUsd === null || cfg.budget.perRunUsd >= 5);
	assert(profilePromptLine("overnight")?.includes("夜间") || profilePromptLine("overnight")?.includes("[档位:overnight]"));

	applyWorkflowProfile(cfg, "economy");
	assert.equal(cfg.profile, "economy");
	assert(cfg.autonomy.maxRepairAttempts <= 2);
	assert.equal(profilePromptLine(undefined), undefined);

	// 校验 config.ts 拒绝非法 profile
	const badCfgDir = join(workRoot, "bad-profile");
	mkdirSync(badCfgDir, { recursive: true });
	writeFileSync(join(badCfgDir, "pi-agent.config.json"), JSON.stringify({ profile: "turbo-illegal" }), "utf8");
	assert.throws(() => loadConfig(join(badCfgDir, "pi-agent.config.json")), /economy.*strict.*overnight/);

	// 异构混编推荐
	const recMixed = recommendHeterogeneousMix(cfg, [
		{ kind: "claude", available: true },
		{ kind: "deepseek", available: true },
	]);
	assert.equal(recMixed.recommendedProfile, "economy");
	assert.equal(recMixed.coder, "deepseek");
	assert.equal(recMixed.reviewer, "claude");

	const recStrongOnly = recommendHeterogeneousMix(cfg, [{ kind: "claude", available: true }]);
	assert.equal(recStrongOnly.recommendedProfile, "strict");
	check(true, "三档 Workflow Profiles 应用、非法 profile 拒绝与异构混编推荐测试通过");

	// ---- 2. runDoctorCheck & formatDoctorReport ----
	const healthyDoctor = runDoctorCheck(cfg, {
		cwd: cfg.workdir,
		agents: [
			{ kind: "claude", transport: "cli", available: true },
			{ kind: "deepseek", transport: "api", available: true },
		],
		runCmd: (cmd, args) => {
			if (cmd === "git" && args[0] === "--version") return { ok: true, stdout: "git version 2.49.0", stderr: "" };
			if (cmd === "git") return { ok: true, stdout: "true", stderr: "" };
			if (cmd === "gh" && args[0] === "--version") return { ok: true, stdout: "gh version 2.96.0", stderr: "" };
			if (cmd === "gh" && args[0] === "auth") return { ok: true, stdout: "Logged in", stderr: "" };
			if (cmd === "docker" && args[0] === "--version") return { ok: true, stdout: "Docker version 29.7.2", stderr: "" };
			if (cmd === "docker" && args[0] === "info") return { ok: true, stdout: "29.7.2", stderr: "" };
			if (/pwsh|powershell/i.test(cmd)) return { ok: true, stdout: "7.5.0", stderr: "" };
			if (cmd === "bash") return { ok: true, stdout: "GNU bash, version 5.2", stderr: "" };
			return { ok: false, stdout: "", stderr: "unexpected" };
		},
	});
	assert.equal(healthyDoctor.repoStats?.totalFiles, 1);
	assert.equal(healthyDoctor.recommendation.coder, "deepseek");
	assert.equal(healthyDoctor.recommendation.reviewer, "claude");
	assert.equal(healthyDoctor.checks.find((c) => c.id === "shell")?.status, "ok");
	const healthyText = formatDoctorReport(healthyDoctor);
	assert(healthyText.includes("Lemma 环境与仓库体检") && healthyText.includes("编码=deepseek") && healthyText.includes("盲审=claude"));

	if (process.platform === "win32") {
		const wslDoctor = runDoctorCheck({ ...cfg, shell: { mode: "bash", agentFirstEnv: true } }, {
			cwd: cfg.workdir,
			agents: [{ kind: "deepseek", transport: "api", available: true }],
			runCmd: (cmd, args) => {
				if (cmd === "git") return { ok: true, stdout: "git version 2.49.0", stderr: "" };
				if (cmd === "where" && args[0] === "bash") return { ok: true, stdout: "C:\\Windows\\System32\\bash.exe", stderr: "" };
				return { ok: false, stdout: "", stderr: "ENOENT" };
			},
		});
		const wslCheck = wslDoctor.checks.find((c) => c.id === "shell");
		assert.equal(wslCheck?.status, "warn");
		assert(wslCheck?.detail.includes("WSL"));
	}

	// 模拟缺少 gh 登录、开启 sandbox 但缺 docker 的告警场景
	const warnCfg = { ...cfg, isolation: { ...cfg.isolation, sandbox: { enabled: true } } };
	const warnDoctor = runDoctorCheck(warnCfg, {
		cwd: cfg.workdir,
		agents: [],
		runCmd: (cmd, args) => {
			if (cmd === "git" && args[0] === "--version") return { ok: true, stdout: "git version 2.49.0", stderr: "" };
			if (cmd === "git") return { ok: true, stdout: "true", stderr: "" };
			if (cmd === "gh" && args[0] === "--version") return { ok: true, stdout: "gh version 2.96.0", stderr: "" };
			if (cmd === "gh" && args[0] === "auth") return { ok: false, stdout: "", stderr: "not logged in" };
			return { ok: false, stdout: "", stderr: "ENOENT" };
		},
	});
	assert(warnDoctor.warnCount >= 3, `应捕获 gh 未登录 / 缺 docker / 无可用成员告警（实际 warnCount=${warnDoctor.warnCount}）`);

	// 2b. pnpm 仓库健康与异常 shim 诊断
	writeFileSync(join(cfg.workdir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
	const pnpmOkDoctor = runDoctorCheck(cfg, {
		cwd: cfg.workdir,
		agents: [{ kind: "deepseek", transport: "api", available: true }],
		runCmd: (cmd, args) => {
			if (cmd === "git" && args[0] === "--version") return { ok: true, stdout: "git version 2.49.0", stderr: "" };
			if (cmd === "git") return { ok: true, stdout: "true", stderr: "" };
			if (cmd === "gh") return { ok: true, stdout: "gh version 2.96.0", stderr: "" };
			if (cmd === "pwsh" || cmd === "bash") return { ok: true, stdout: "7.6.3", stderr: "" };
			if (cmd === "pnpm" || cmd === "pnpm.cmd") return { ok: true, stdout: "10.6.0", stderr: "" };
			return { ok: false, stdout: "", stderr: "" };
		},
	});
	assert.equal(pnpmOkDoctor.checks.find((c) => c.id === "pnpm")?.status, "ok");

	const pnpmWarnDoctor = runDoctorCheck(cfg, {
		cwd: cfg.workdir,
		agents: [{ kind: "deepseek", transport: "api", available: true }],
		runCmd: (cmd, args) => {
			if (cmd === "git" && args[0] === "--version") return { ok: true, stdout: "git version 2.49.0", stderr: "" };
			if (cmd === "git") return { ok: true, stdout: "true", stderr: "" };
			if (cmd === "gh") return { ok: true, stdout: "gh version 2.96.0", stderr: "" };
			if (cmd === "pwsh" || cmd === "bash") return { ok: true, stdout: "7.6.3", stderr: "" };
			if (cmd === "pnpm" || cmd === "pnpm.cmd") return { ok: false, stdout: "", stderr: "Cannot find module pnpm" };
			return { ok: false, stdout: "", stderr: "" };
		},
	});
	const pnpmWarn = pnpmWarnDoctor.checks.find((c) => c.id === "pnpm");
	assert.equal(pnpmWarn?.status, "warn");
	assert(pnpmWarn?.hint?.includes("corepack"));

	check(true, "runDoctorCheck 健康态与缺失工具链/pnpm告警诊断、格式化报告全通过");

	// ---- 3. Admin HTTP: GET /api/state, GET /api/doctor, POST /api/profile ----
	const orch = fauxOrchestrator();
	const app = await openApp(cfg, orch, ctx);
	const admin = await startAdmin({
		app,
		config: cfg,
		configPath: join(cfg.workdir, "pi-agent.config.json"),
		orchestrator: { ...orch, describe: "faux" },
		port: 0,
		context: ctx,
	});
	try {
		const stateJson = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
		assert.equal(stateJson.profile, "economy");
		assert(Array.isArray(stateJson.profiles) && stateJson.profiles.length === 3);

		const doctorResp = await fetch(`${admin.url}/api/doctor`);
		assert.equal(doctorResp.status, 200);
		const doctorJson = (await doctorResp.json()) as any;
		assert(Array.isArray(doctorJson.checks) && doctorJson.checks.some((c: any) => c.id === "repo"));

		const switchResp = await fetch(`${admin.url}/api/profile`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: JSON.stringify({ profile: "strict" }),
		});
		assert.equal(switchResp.status, 200);
		const switchJson = (await switchResp.json()) as any;
		assert.equal(switchJson.ok, true);
		assert.equal(switchJson.profile, "strict");

		const badSwitch = await fetch(`${admin.url}/api/profile`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: admin.url },
			body: JSON.stringify({ profile: "bad-mode" }),
		});
		assert.equal(badSwitch.status, 400);
		check(true, "Admin /api/state、/api/doctor 与 /api/profile 端到端接口测试通过");
	} finally {
		await admin.close();
	}
} finally {
	try {
		rmSync(workRoot, { recursive: true, force: true });
	} catch {
		// Windows SQLite WAL 句柄退出时释放
	}
}

console.log("\n阶段 A（三档预设与一键体检 Doctor）测试全部通过 ✅");
