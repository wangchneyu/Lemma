// 仅供离线界面测试的固定状态，不进入生产页面或执行入口。
const at = 1796729400000;
export const parallel = {
	connected: true, conversation: "test-collaboration", items: [{ id: 1, type: "user", text: "为购物车实现优惠码校验与金额计算：并行完成两个模块，独立审查后联合测试。", at }],
	live: { busy: true, tools: [], partial: "" },
	appState: {
		conversation: { id: "test-collaboration" }, orchestrator: { modelId: "controller-test" },
		agents: [{ kind: "codex", available: true }, { kind: "deepseek", available: true }, { kind: "claude", available: true }],
		project: { tasks: [
			{ id: "T1", title: "实现优惠码规则与边界校验", owner: "codex", status: "doing", deps: [], createdAt: at + 1000, changes: ["C1"], reviewer: { member: "claude" } },
			{ id: "T2", title: "实现购物车金额与舍入规则", owner: "deepseek", status: "doing", deps: [], createdAt: at + 1000, changes: ["C2"], reviewer: { member: "claude" } },
			{ id: "T3", title: "联调模块并验证完整结算流程", owner: "codex", status: "todo", deps: ["T1", "T2"], createdAt: at + 1000, changes: [] },
		] }, jobs: [], integrations: [],
	},
	topology: {
		lanes: [{ id: "session-codex", agent: "codex", session: "session-codex", model: "coder-test" }, { id: "session-deepseek", agent: "deepseek", session: "session-deepseek", model: "executor-test" }],
		bars: [{ key: "D1", lane: "session-codex", agent: "codex", task: "实现优惠码校验：统一大小写、去除首尾空格，并拒绝无效输入。", running: true, status: "open", changeId: "C1", start: at + 2000 }, { key: "D2", lane: "session-deepseek", agent: "deepseek", task: "实现购物车金额计算：折扣、数量与两位小数舍入，保持模块接口一致。", running: true, status: "open", changeId: "C2", start: at + 2000 }],
		boardEvents: [{ id: "M1", from: "controller", to: "codex", kind: "contract", text: "两个成员共同遵守 amount 以分为单位的接口契约；T3 等待两项前置任务验收。", at: at + 1500 }],
	},
	changes: [{ id: "C1", agent: "codex", status: "running", filesCount: 0, branch: "codex/coupon-rules", task: "优惠码校验", createdAt: at + 2000 }, { id: "C2", agent: "deepseek", status: "running", filesCount: 0, branch: "codex/cart-totals", task: "金额计算", createdAt: at + 2000 }],
	cards: [],
};

export function delivered() {
	const state = structuredClone(parallel);
	state.live.busy = false;
	for (const task of state.appState.project.tasks) task.status = "done";
	for (const bar of state.topology.bars) { bar.running = false; bar.status = "done"; }
	for (const change of state.changes) { change.status = "pending"; change.filesCount = 1; }
	state.appState.project.tasks[0].checksByMember = [{ member: "claude", sourceChangeId: "C1", status: "accepted", evidence: "已复核空值、大小写与金额边界，接口契约一致。", at: at + 40_000 }];
	state.appState.integrations = [{ id: "I1", status: "passed", changeStatus: "pending", sources: [{ id: "C1" }, { id: "C2" }], checks: [{ name: "购物车全量回归", passed: true, exitCode: 0, at: at + 60_000 }] }];
	state.changes.unshift({ id: "I1", agent: "integration", status: "pending", filesCount: 2, add: 42, del: 5, branch: "codex/integration-I1", task: "联合集成", createdAt: at + 50_000 });
	return state;
}
