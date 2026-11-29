// UX 体验遥测（第六维指标）与失败七维归因分类回归测试。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { classifyFailureAttribution } from "../src/coding-benchmark-suite.ts";
import { appendUxEvent, computeUxMetrics, measurePostApplyEdits, snapshotAppliedFiles, UxTelemetry } from "../src/ux-telemetry.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

// 1. 验证失败七维归因标签映射全覆盖
const baseTraj = {
	routingMatched: true,
	routingDetail: "",
	usedFastPath: false,
	blindReviewTriggered: false,
	blindReviewSettled: false,
	multiModulePlanned: false,
	scopeChecked: false,
	integrationCalled: false,
	loopDetected: false,
	preFlightIntercepts: 0,
	selfHealed: false,
	tokenTruncated: false,
};

assert.equal(
	classifyFailureAttribution({ tier: 1, arm: "lemma-adaptive", status: "ASSERTION_FAIL", trajectory: { ...baseTraj, routingMatched: false, usedFastPath: false }, scopeViolationsCaught: 0, integrationPassed: false }),
	"ROUTING_MISCLASSIFICATION",
);
assert.equal(
	classifyFailureAttribution({ tier: 3, arm: "lemma-adaptive", status: "ASSERTION_FAIL", trajectory: { ...baseTraj, multiModulePlanned: true, integrationCalled: false }, scopeViolationsCaught: 0, integrationPassed: false }),
	"DECOMPOSITION_ERROR",
);
assert.equal(
	classifyFailureAttribution({ tier: 2, arm: "lemma-adaptive", status: "ASSERTION_FAIL", trajectory: baseTraj, scopeViolationsCaught: 0, integrationPassed: false, lastToolError: "read_result|没有结构化交付" }),
	"HANDOFF_DISTORTION",
);
assert.equal(
	classifyFailureAttribution({ tier: 3, arm: "lemma-adaptive", status: "ASSERTION_FAIL", trajectory: baseTraj, scopeViolationsCaught: 2, integrationPassed: false }),
	"SCOPE_ESCAPE_ATTEMPT",
);
assert.equal(
	classifyFailureAttribution({ tier: 2, arm: "lemma-adaptive", status: "TIMEOUT", trajectory: { ...baseTraj, blindReviewTriggered: true, blindReviewSettled: false }, scopeViolationsCaught: 0, integrationPassed: false }),
	"VERIFICATION_FAILURE",
);
assert.equal(
	classifyFailureAttribution({ tier: 3, arm: "lemma-adaptive", status: "ASSERTION_FAIL", trajectory: { ...baseTraj, integrationCalled: true }, scopeViolationsCaught: 0, integrationPassed: false }),
	"MERGE_SEMANTIC_LOSS",
);
assert.equal(
	classifyFailureAttribution({ tier: 2, arm: "lemma-adaptive", status: "LOOP_DETECTED", trajectory: { ...baseTraj, loopDetected: true }, scopeViolationsCaught: 0, integrationPassed: false }),
	"LOOP_OR_TIMEOUT",
);
check(true, "七维标准失败归因标签映射确定性覆盖全部 7 类归因");

// 2. 验证 UxTelemetry 持久化跨重启恢复与 /api/state 曝光第六维指标
const ctx = BACKGROUND_CONTEXT;
const cfg = testConfig();
const orch = fauxOrchestrator();
const app = await openApp(cfg, orch, ctx);
try {
	await app.harness.commit(async (tx) => {
		await appendUxEvent(tx, { sessionId: "s1", taskId: "T1", eventType: "TASK_START", createdAt: 1000 });
		await appendUxEvent(tx, { sessionId: "s1", taskId: "T2", eventType: "TASK_START", createdAt: 2000 });
		await appendUxEvent(tx, { sessionId: "s1", taskId: "T2", eventType: "BLOCKED_FOR_HUMAN", payload: { reason: "rework limit" }, createdAt: 3000 });
		await appendUxEvent(tx, { sessionId: "s1", taskId: "T2", eventType: "HUMAN_RESUMED", createdAt: 9000 });
		await appendUxEvent(tx, { sessionId: "s1", eventType: "APPLIED", payload: { lines: 100 }, createdAt: 10_000 });
		await appendUxEvent(tx, { sessionId: "s1", eventType: "POST_APPLY_EDITED", payload: { lines: 15 }, createdAt: 12_000 });
	}, ctx);
	const snap1 = await app.harness.snapshot(UxTelemetry, ctx);
	const m1 = computeUxMetrics((snap1?.events ?? []) as any);
	assert.equal(m1.zeroTouchRate, 0.5, "2 个任务中 1 个零干预直通 => zeroTouchRate = 0.5");
	assert.equal(m1.meanTimeToUnblockMs, 6000, "9000 - 3000 = 6000ms 平均解阻耗时");
	assert.equal(m1.postApplyEditRate, 0.15, "15 / 100 = 0.15 二次修改率");

	const admin = await startAdmin({ app, config: cfg, configPath: "test-only.json", orchestrator: { ...orch, describe: "faux" }, port: 0, context: ctx });
	try {
		const res = await fetch(`${admin.url}/api/state`);
		const data = (await res.json()) as any;
		assert.equal(data.uxTelemetry.zeroTouchTasks, 1);
		assert.equal(data.uxTelemetry.meanTimeToUnblockMs, 6000);
		assert.equal(data.uxTelemetry.postApplyEditRate, 0.15);

		// 验证前端 views.js 正确包含 UX 第六维指标卡片
		const viewsJs = await (await fetch(`${admin.url}/js/views.js`)).text();
		assert.ok(viewsJs.includes('data-card="ux-telemetry"'), "Web 前端 views.js 包含 UX 体验卡");
		assert.ok(viewsJs.includes("人机协同体验（UX 第六维指标）") && viewsJs.includes("zeroTouchRate") && viewsJs.includes("postApplyEditRate"), "Web 前端渲染零干预率与二次修改率");

		// 验证通过 Web /api/changes/:id/apply 合并真实改动也会持久化 APPLIED UX 事件
		const repoDir = mkdtempSync(join(tmpdir(), "ux-web-apply-"));
		try {
			const g = (args: string[]) => spawnSync("git", args, { cwd: repoDir, encoding: "utf8", windowsHide: true });
			g(["init", "-b", "main"]);
			g(["config", "user.name", "test"]);
			g(["config", "user.email", "test@example.com"]);
			writeFileSync(join(repoDir, "app.txt"), "line1\n", "utf8");
			g(["add", "app.txt"]);
			g(["commit", "-m", "init"]);
			const base = g(["rev-parse", "HEAD"]).stdout.trim();
			g(["checkout", "-b", "feat"]);
			writeFileSync(join(repoDir, "app.txt"), "line1\nline2\nline3\n", "utf8");
			g(["add", "app.txt"]);
			g(["commit", "-m", "feat"]);
			const head = g(["rev-parse", "HEAD"]).stdout.trim();
			g(["checkout", "main"]);

			const worktreePath = join(repoDir, ".wt-feat");
			mkdirSync(worktreePath, { recursive: true });
			const now = Date.now();
			app.changes.upsert({
				id: "uxc1",
				callId: "ux-call-1",
				root: repoDir,
				subdir: "",
				path: worktreePath,
				branch: "feat",
				base,
				head,
				agent: "coder",
				task: "web apply test",
				status: "pending",
				files: [{ path: "app.txt", add: 2, del: 0 }],
				add: 2,
				del: 0,
				createdAt: now,
				updatedAt: now,
				message: "",
			});
			const applyRes = await fetch(`${admin.url}/api/changes/uxc1/apply`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			assert.equal(applyRes.status, 200);
			const afterState = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
			assert.equal(afterState.uxTelemetry.appliedLines, 102, "Web /apply 后 appliedLines 从 100 累加到 102");

			// 验证合入后人工二次修改行数计算
			const snap = snapshotAppliedFiles(repoDir, ["app.txt"]);
			writeFileSync(join(repoDir, "app.txt"), "line1\nline2-edited\nline3\n", "utf8");
			assert.equal(measurePostApplyEdits(repoDir, snap), 2, "合入后人工替换 1 行计为 2 行编辑（1 删 + 1 增）");
		} finally {
			try { rmSync(repoDir, { recursive: true, force: true }); } catch {}
		}
	} finally {
		await admin.close();
	}
} finally {
	await app.harness.close(ctx);
}

// 重启同存储验证持久化未丢
const orch2 = fauxOrchestrator();
const app2 = await openApp(cfg, orch2, ctx);
try {
	const snap2 = await app2.harness.snapshot(UxTelemetry, ctx);
	assert.equal((snap2?.events as any[])?.length, 7, "UxTelemetry 随 SQLite 重启完整保留（含 Web /apply 事件）");
	check(true, "UxTelemetry 事件记录、计算指标与 SQLite 重启持久化及 /api/state 透出全部验证通过");
} finally {
	await app2.harness.close(ctx);
	try { rmSync(cfg.workdir, { recursive: true, force: true }); } catch {}
}
console.log("\nUX 遥测与七维归因测试通过 ✅");
