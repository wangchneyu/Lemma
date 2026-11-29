// CLI permissionMode 参数映射 + 受控 stdin 交互放行 + /api/jobs/:id/respond 测试。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { permissionArgsFor } from "../src/agents.ts";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { detectCliRuntimeState, runCli } from "../src/cli-runner.ts";
import { Jobs, type JobsState } from "../src/jobs.ts";
import { createOrchestratorModel } from "../src/models.ts";
import { check, testConfig } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "lemma-cli-perm-"));
const workdir = join(root, "repo");
mkdirSync(workdir, { recursive: true });

try {
	// 1) permissionArgsFor 清除冲突标志并正确映射 readonly / workspace / auto
	const claudeRo = permissionArgsFor("claude", "readonly", ["--permission-mode", "acceptEdits", "--dangerously-skip-permissions", "--allowedTools", "Bash(npm test:*)"]);
	assert.deepEqual(claudeRo, ["--permission-mode", "plan", "--allowedTools", "Bash(npm test:*)"]);
	const claudeAuto = permissionArgsFor("claude", "auto", ["--permission-mode=plan"]);
	assert.deepEqual(claudeAuto, ["--permission-mode", "bypassPermissions"]);

	const codexRo = permissionArgsFor("codex", "readonly", ["-c", 'sandbox_mode="workspace-write"', "--full-auto", "--model", "gpt-5"]);
	assert.deepEqual(codexRo, ["-c", 'sandbox_mode="read-only"', "--model", "gpt-5"]);
	const codexAuto = permissionArgsFor("codex", "auto", ["--sandbox", "read-only"]);
	assert.deepEqual(codexAuto, ["--full-auto"]);

	const gemRo = permissionArgsFor("gemini", "readonly", ["--approval-mode", "auto_edit", "--yolo"]);
	assert.deepEqual(gemRo, ["--approval-mode", "default", "--skip-trust"]);
	const gemAuto = permissionArgsFor("gemini", "auto", ["--approval-mode=default", "--skip-trust"]);
	assert.deepEqual(gemAuto, ["--approval-mode", "yolo", "--skip-trust"]);
	check(true, "permissionArgsFor 正确剥离冲突参数并映射 Claude / Codex / Gemini 权限模式");

	// 2) runCli keepStdinOpen + JobHub.sendInput + /api/jobs/:id/respond 闭环
	const script = join(root, "prompt-cli.mjs");
	writeFileSync(
		script,
		[
			"process.stdout.write('Allow tool bash? [Y/n]\\n');",
			"process.stdin.setEncoding('utf8');",
			"process.stdin.once('data', (chunk) => {",
			"  process.stdout.write(chunk.trim().toLowerCase() === 'y' ? 'APPROVED_DONE\\n' : 'DENIED_DONE\\n');",
			"  process.exit(0);",
			"});",
		].join("\n"),
	);

	const cfg = testConfig(workdir);
	cfg.autonomy = { enabled: false, maxRepairAttempts: 0, resultMaxChars: 4000, checks: [] };
	const orch = createOrchestratorModel({ type: "anthropic-compatible", modelId: "claude-sonnet-5-5", apiKeyFromClaudeSettings: false });
	const app = await openApp(cfg, orch, BACKGROUND_CONTEXT, { memory: true });
	const admin = await startAdmin({ app, config: cfg, configPath: join(root, "cfg.json"), orchestrator: orch, port: 0, context: BACKGROUND_CONTEXT });

	try {
		// 先挂一个无 stdin 的运行任务 J_NO_STDIN -> respond approve 返回 409
		const sigClosed = app.jobs.register("J_NO_STDIN");
		await app.harness.commit(async (tx) => {
			const doc = (await tx.doc(Jobs)) as JobsState;
			doc.jobs["J_NO_STDIN"] = {
				id: "J_NO_STDIN",
				agent: "claude",
				callId: "c-no-stdin",
				piTask: "1",
				task: "non-interactive run",
				status: "running",
				startedAt: Date.now(),
			};
		}, BACKGROUND_CONTEXT);
		const closedRes = await fetch(`${admin.url}/api/jobs/J_NO_STDIN/respond`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "approve" }),
		});
		check(closedRes.status === 409 && !sigClosed.aborted, "非交互 CLI（stdin 已关闭）时 POST /api/jobs/:id/respond 返回 409 提示中止重跑");

		const cancelRes = await fetch(`${admin.url}/api/jobs/J_NO_STDIN/respond`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "cancel" }),
		});
		check(cancelRes.status === 200 && sigClosed.aborted, "POST /api/jobs/:id/respond action=cancel 可直接中止受阻派工");
		app.jobs.release("J_NO_STDIN");

		// 再起一个 keepStdinOpen 的交互子进程挂载到 J_INT，通过 HTTP /api/jobs/J_INT/respond 放行
		const sigInt = app.jobs.register("J_INT");
		await app.harness.commit(async (tx) => {
			const doc = (await tx.doc(Jobs)) as JobsState;
			doc.jobs["J_INT"] = {
				id: "J_INT",
				agent: "claude",
				callId: "c-int",
				piTask: "2",
				task: "interactive approval check",
				status: "running",
				startedAt: Date.now(),
			};
		}, BACKGROUND_CONTEXT);

		let waiterResolve!: () => void;
		const waitingSeen = new Promise<void>((resolve) => {
			waiterResolve = resolve;
		});

		const runPromise = runCli({
			command: process.execPath,
			args: [script],
			cwd: workdir,
			keepStdinOpen: true,
			timeoutMs: 10_000,
			signal: sigInt,
			onReady: ({ writeStdin }) => {
				app.jobs.attachStdin("J_INT", writeStdin);
			},
			onLine: (line, stream) => {
				const st = detectCliRuntimeState(line, stream);
				if (st) {
					app.jobs.setRuntimeState("J_INT", st.state, st.detail);
					if (st.state === "waiting_input") waiterResolve();
				}
			},
		});

		await waitingSeen;
		check(app.jobs.blockedJobs().some((b) => b.id === "J_INT" && b.state === "waiting_input" && b.canInput), "JobHub.blockedJobs 识别到 J_INT 等待交互且可写 stdin");

		const stateBefore = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
		const jobMeta = stateBefore.jobs.find((j: any) => j.id === "J_INT");
		check(jobMeta?.runtimeState === "waiting_input" && jobMeta?.canInput === true, "/api/state 透出运行中任务的 runtimeState 与 canInput");

		const approveRes = await fetch(`${admin.url}/api/jobs/J_INT/respond`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "approve" }),
		});
		const outcome = await runPromise;
		app.jobs.release("J_INT");
		check(approveRes.status === 200 && outcome.exitCode === 0 && outcome.stdout.includes("APPROVED_DONE"), "POST /api/jobs/:id/respond action=approve 成功向交互子进程写入确认并完成执行");
	} finally {
		await admin.close();
		await app.harness.close(BACKGROUND_CONTEXT);
	}

	console.log("cli-permission: all tests passed");
} finally {
	rmSync(root, { recursive: true, force: true });
}
