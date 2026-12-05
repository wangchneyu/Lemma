// Lemma 场景化研发档位（Workflow Profiles）与异构混编推荐：
// 把快路、盲审、路径契约、隔离与无人值守规则封装为三套开箱即用的研发预设。
import type { AppConfig } from "./config.ts";
import type { CodingRouteBudgetMode } from "./lagrangian-router.ts";

export type WorkflowProfileId = "economy" | "strict" | "overnight";

export interface WorkflowProfileSpec {
	id: WorkflowProfileId;
	label: string;
	summary: string;
	highlights: string[];
	promptDirective: string;
}

export const WORKFLOW_PROFILES: Record<WorkflowProfileId, WorkflowProfileSpec> = {
	economy: {
		id: "economy",
		label: "省钱日常档（Economy）",
		summary: "单文件小改优先快路 2 跳直出；中大型改动由高性价比成员并行实现，强成员只看客观 diff 盲审。",
		highlights: [
			"单文件低风险任务默认 fast_path: true（免建分工表与过度编排税）",
			"默认开启 Git Worktree 隔离，保留预算封顶与最多 2 次自动修复",
			"推荐配比：便宜 API 编码 + 强模型只读盲审",
		],
		promptDirective: "[档位:economy] 单文件低风险优先 fast_path:true；核心多文件才 plan_tasks+盲审，严控冗余轮次。",
	},
	strict: {
		id: "strict",
		label: "严审上线档（Strict）",
		summary: "核心模块默认 strict 验收、路径契约（scope）、独立盲审与对抗测试，可选配合 Docker 断网沙盒。",
		highlights: [
			"plan_tasks 强制锁定 scope:{allow,forbid}、mode:\"strict\" 与 blind 盲审",
			"自动修复上限提至 3 次，关键路径推荐挂接 challenger 对抗反例验证",
			"合入前必须通过联合集成测试并由人工 /apply 或 Draft PR 审阅",
		],
		promptDirective: "[档位:strict] 关键任务必开 mode:\"strict\"+scope:{allow,forbid}+reviewer:{blind:true}，集成测试全绿方可申请合入。",
	},
	overnight: {
		id: "overnight",
		label: "夜间无人值守档（Overnight）",
		summary: "面向批量 GitHub Issue 与长程任务：自动阶段接力、遇阻升档、晨间简报与证据链 Draft PR 输出。",
		highlights: [
			"适合 /issue batch、--issue 或长程无人值守；自动产生成果与 MORNING-BRIEF.md",
			"遇死循环或返工上限优先触发 Monitor 升档或记录阻塞转人工，绝不卡死空烧",
			"严禁向 main/master 自动合并或推送，全部输出隔离 Draft PR 待人工清晨拍板",
		],
		promptDirective: "[档位:overnight] 异步无人值守模式：按严格验收推进多任务，遇长程上限及时阶段接力，所有改动留隔离分支等人工确认。",
	},
};

export function isWorkflowProfileId(value: unknown): value is WorkflowProfileId {
	return value === "economy" || value === "strict" || value === "overnight";
}

/** 将指定档位策略非破坏性地应用到当前运行配置上（不覆盖密钥/模型等用户凭据） */
export function applyWorkflowProfile(config: AppConfig, profileId: WorkflowProfileId): AppConfig {
	config.profile = profileId;
	if (profileId === "economy") {
		config.autonomy.enabled = true;
		config.autonomy.maxRepairAttempts = Math.min(config.autonomy.maxRepairAttempts || 2, 2);
	} else if (profileId === "strict") {
		config.autonomy.enabled = true;
		config.autonomy.maxRepairAttempts = Math.max(config.autonomy.maxRepairAttempts || 0, 3);
	} else if (profileId === "overnight") {
		config.autonomy.enabled = true;
		config.autonomy.maxRepairAttempts = Math.max(config.autonomy.maxRepairAttempts || 0, 3);
		if (config.budget.perRunUsd !== null && config.budget.perRunUsd < 5) {
			config.budget.perRunUsd = 5;
		}
	}
	return config;
}

/** 将场景档位映射到 V3 零 Token 路由器的预算偏好模式 */
export function profileToRoutingBudgetMode(profileId?: WorkflowProfileId): CodingRouteBudgetMode {
	if (profileId === "economy") return "economy";
	if (profileId === "strict" || profileId === "overnight") return "quality";
	return "balanced";
}

/** 返回注入到总调度 system prompt 的单行档位指令（未显式设置时返回 undefined，零额外开销） */
export function profilePromptLine(profileId?: WorkflowProfileId): string | undefined {
	if (!profileId || !isWorkflowProfileId(profileId)) return undefined;
	return WORKFLOW_PROFILES[profileId].promptDirective;
}

export interface MixRecommendation {
	recommendedProfile: WorkflowProfileId;
	coder?: string;
	reviewer?: string;
	reason: string;
}

/** 根据已就绪的本地 CLI 与 API 成员能力，智能推荐最划算的异构编码/盲审混编组合 */
export function recommendHeterogeneousMix(
	config: AppConfig,
	detected: { kind: string; available: boolean }[],
): MixRecommendation {
	const avail = new Set(detected.filter((a) => a.available).map((a) => a.kind));
	const enabled = (kind: string) => avail.has(kind) && config.agents[kind]?.enabled !== false;

	const strongReviewer = ["claude", "codex", "gemini"].find(enabled);
	const economyCoder = ["deepseek", "gemini"].find((k) => enabled(k) && k !== strongReviewer) ?? (enabled("deepseek") ? "deepseek" : undefined);

	if (economyCoder && strongReviewer && economyCoder !== strongReviewer) {
		return {
			recommendedProfile: "economy",
			coder: economyCoder,
			reviewer: strongReviewer,
			reason: `已同时检测到高性价比编码成员（${economyCoder}）与强推理审查成员（${strongReviewer}），最适合异构混编省钱档。`,
		};
	}
	if (strongReviewer) {
		return {
			recommendedProfile: "strict",
			coder: strongReviewer,
			reviewer: strongReviewer,
			reason: `当前仅有强推理成员（${strongReviewer}）就绪，建议先用严审档保证单轮质量；若再配一个 DeepSeek Key 即可进一步降低约 60%+ API 成本。`,
		};
	}
	if (economyCoder) {
		return {
			recommendedProfile: "economy",
			coder: economyCoder,
			reason: `当前检测到 ${economyCoder} 就绪；建议按需补充 Claude/Codex 做异构盲审以防止单一弱模型边界漏检。`,
		};
	}
	return {
		recommendedProfile: "economy",
		reason: "尚未检测到可用编码/审查成员；运行 /setup 或配置环境变量（DEEPSEEK_API_KEY / ANTHROPIC_API_KEY 等）后即可开始协同。",
	};
}
