// 人机协同产品体验遥测（第六维指标）：基于 Pi Durable 持久化于 session.sqlite，
// 追踪任务开始、阻塞转人工、人工恢复、合并应用与合入后二次修改。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";

export type UxEventType =
	| "TASK_START"
	| "BLOCKED_FOR_HUMAN"
	| "HUMAN_RESUMED"
	| "APPLIED"
	| "POST_APPLY_EDITED";

export type UxTelemetryEvent = {
	id: string;
	session_id: string;
	task_id?: string;
	event_type: UxEventType;
	payload_json?: string;
	created_at: number;
};

export interface UxMetricsSummary {
	totalEvents: number;
	totalTasksStarted: number;
	zeroTouchTasks: number;
	zeroTouchRate: number | null;
	unblockCount: number;
	meanTimeToUnblockMs: number | null;
	appliedLines: number;
	postApplyEditedLines: number;
	postApplyEditRate: number | null;
}

export const UX_TELEMETRY_DDL = `CREATE TABLE IF NOT EXISTS ux_telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  task_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ux_telemetry_session ON ux_telemetry_events(session_id, created_at);`;

export const UxTelemetry = defineDoc<{ events: UxTelemetryEvent[] }>({
	kind: "lemma.ux-telemetry",
	version: 1,
	scope: "session",
	initial: () => ({ events: [] as UxTelemetryEvent[] }),
	checkpointWhen: () => false,
});

export async function appendUxEvent(
	tx: Tx,
	input: { sessionId: string; taskId?: string; eventType: UxEventType; payload?: Record<string, unknown>; createdAt?: number },
): Promise<UxTelemetryEvent> {
	const doc = await tx.doc(UxTelemetry);
	const events = (doc.events ?? []) as UxTelemetryEvent[];
	const ev: UxTelemetryEvent = {
		id: `ux:${events.length + 1}`,
		session_id: input.sessionId,
		...(input.taskId ? { task_id: input.taskId } : {}),
		event_type: input.eventType,
		...(input.payload ? { payload_json: JSON.stringify(input.payload) } : {}),
		created_at: input.createdAt ?? Date.now(),
	};
	events.push(ev);
	if (events.length > 500) events.splice(0, events.length - 500);
	doc.events = events;
	return ev;
}

export function computeUxMetrics(events: readonly UxTelemetryEvent[]): UxMetricsSummary {
	const startedTasks = new Set<string>();
	const intervenedTasks = new Set<string>();
	const blockedAt = new Map<string, number>();
	const unblockDurations: number[] = [];
	let appliedLines = 0;
	let postApplyEditedLines = 0;

	for (const ev of events) {
		const key = `${ev.session_id}::${ev.task_id ?? "session"}`;
		if (ev.event_type === "TASK_START" && ev.task_id) startedTasks.add(key);
		if (ev.event_type === "BLOCKED_FOR_HUMAN") {
			if (ev.task_id) intervenedTasks.add(key);
			blockedAt.set(key, ev.created_at);
		}
		if (ev.event_type === "HUMAN_RESUMED") {
			if (ev.task_id) intervenedTasks.add(key);
			const prev = blockedAt.get(key);
			if (prev !== undefined && ev.created_at >= prev) {
				unblockDurations.push(ev.created_at - prev);
				blockedAt.delete(key);
			}
		}
		if (ev.event_type === "APPLIED" || ev.event_type === "POST_APPLY_EDITED") {
			try {
				const p = ev.payload_json ? (JSON.parse(ev.payload_json) as Record<string, unknown>) : {};
				const lines = typeof p.lines === "number" && p.lines >= 0 ? p.lines : 0;
				if (ev.event_type === "APPLIED") appliedLines += lines;
				else postApplyEditedLines += lines;
			} catch {}
		}
	}

	const totalTasksStarted = startedTasks.size;
	const zeroTouchTasks = [...startedTasks].filter((k) => !intervenedTasks.has(k)).length;
	return {
		totalEvents: events.length,
		totalTasksStarted,
		zeroTouchTasks,
		zeroTouchRate: totalTasksStarted > 0 ? zeroTouchTasks / totalTasksStarted : null,
		unblockCount: unblockDurations.length,
		meanTimeToUnblockMs: unblockDurations.length
			? Math.round(unblockDurations.reduce((a, b) => a + b, 0) / unblockDurations.length)
			: null,
		appliedLines,
		postApplyEditedLines,
		postApplyEditRate: appliedLines > 0 ? postApplyEditedLines / appliedLines : null,
	};
}

/** 拍摄已合入文件在当前工作区的文本快照，用于计算后续人工二次修改行数。 */
export function snapshotAppliedFiles(repoDir: string, files: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rel of files) {
		const full = join(repoDir, rel);
		out[rel] = existsSync(full) ? readFileSync(full, "utf8") : "";
	}
	return out;
}

/** 统计单文件合入快照与人工二次修改后文本之间变更的行数（新增 + 删除）。 */
export function countEditedLinesBetweenSnapshots(
	baseline: Record<string, string>,
	current: Record<string, string>,
): number {
	const paths = new Set([...Object.keys(baseline), ...Object.keys(current)]);
	let edited = 0;
	for (const rel of paths) {
		const before = (baseline[rel] ?? "").split(/\r?\n/);
		const after = (current[rel] ?? "").split(/\r?\n/);
		const beforeFreq = new Map<string, number>();
		for (const line of before) beforeFreq.set(line, (beforeFreq.get(line) ?? 0) + 1);
		let common = 0;
		for (const line of after) {
			const n = beforeFreq.get(line) ?? 0;
			if (n > 0) {
				common += 1;
				beforeFreq.set(line, n - 1);
			}
		}
		edited += (before.length - common) + (after.length - common);
	}
	return edited;
}

/** 从工作区重新读取之前已合入的文件列表，计算人工二次修改总行数（Post-Apply Edit）。 */
export function measurePostApplyEdits(repoDir: string, baseline: Record<string, string>): number {
	const current = snapshotAppliedFiles(repoDir, Object.keys(baseline));
	return countEditedLinesBetweenSnapshots(baseline, current);
}
