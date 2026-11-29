// UX 体验遥测（第六维指标）与失败七维归因分类回归测试。
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { classifyFailureAttribution } from "../src/coding-benchmark-suite.ts";
import { appendUxEvent, computeUxMetrics, UxTelemetry } from "../src/ux-telemetry.ts";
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
	assert.equal((snap2?.events as any[])?.length, 6, "UxTelemetry 随 SQLite 重启完整保留");
	check(true, "UxTelemetry 事件记录、计算指标与 SQLite 重启持久化及 /api/state 透出全部验证通过");
} finally {
	await app2.harness.close(ctx);
	try { rmSync(cfg.workdir, { recursive: true, force: true }); } catch {}
}
console.log("\nUX 遥测与七维归因测试通过 ✅");
