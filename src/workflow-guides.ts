// 渐进式披露（Progressive Disclosure）：将低频高阶的多 Agent 细则拆出常驻系统提示，按需通过 get_workflow_guide(topic) 加载。

export type WorkflowGuideTopic = "handoff" | "recovery" | "review" | "integration" | "git" | "routing";

export const WORKFLOW_GUIDES: Record<WorkflowGuideTopic, { title: string; summary: string; body: string }> = {
	handoff: {
		title: "跨成员交接、分页读取与阶段接力",
		summary: "inputs 分片交接、read_result、context_mode、save_handoff 与 post_board_message",
		body: [
			"【跨成员交接与分页规则】",
			"1. 跨成员交接使用 ask_* 的 inputs，按 result_id、offset、limit（默认且单段上限 8000）交付原文片段；若交付超过 8000 字且有后续偏移，必须在 inputs 中追加多段切片（如 offset:8000）或先用 read_result 读完需求契约全文，严禁只交接前一段让下游靠猜测实现。",
			"2. 有依赖的任务必须等前置任务验收完成才能派工；优先复用同一任务已验收结果及可信证据，结构化交接优先 inputs.field 只送必要字段；资料过期或要求独立核查时重查并说明原因。",
			"3. ask_* 默认仅增量发送变更后的背景（auto）；怀疑原会话缺失或需完整核对时传 context_mode:\"full\"。",
			"4. 跨分支接口/契约变更时用 post_board_message 广播给相关成员；长程多轮里程碑节点调用 save_handoff 固化 .pi-agent/HANDOFF.md 后执行 /handoff 清零冗余上下文。",
			"5. 业务工具 POST 失败时可能已在远端生效，先核对状态，不自动盲目重试。",
		].join("\n"),
	},
	recovery: {
		title: "受阻恢复、停滞排查与就绪队列",
		summary: "recover_task (inspect/resume/supply/reassign) 与 ready_tasks 监控告警",
		body: [
			"【受阻恢复与监控规则】",
			"1. 受阻或被取消后，先调用 recover_task(action:\"inspect\") 查清失败依据；再按需选 resume（续接原成员）、supply（补全资料）或 reassign（换人接手）。",
			"2. 按 recover_task 返回的 dispatch 参数调用对应 ask_*，只修失败部分；严禁重跑已验收的前置任务、严禁降低验收标准、恢复同一任务严禁重新调用 plan_tasks 另起炉灶。",
			"3. ready_tasks 返回系统计算的就绪队列与等待原因；若返回 stalls 监控告警（loop / stale_lock / idle_wait），说明存在重复返工或锁占用，应先停下排查或介入升档/解锁。",
		].join("\n"),
	},
	review: {
		title: "独立复核、代码盲审（Blind Review）与对抗测试（Challenger）",
		summary: "mode 严格档位、reviewer.blind、challenger、automation 与 escalateTo 升档",
		body: [
			"【独立复核与质量防线规则】",
			"1. plan_tasks 支持 mode:\"fast\"|\"standard\"|\"strict\"、automation:{member,model?,maxReworks?,escalateTo?}、reviewer:{member,model?,blind?} 与 challenger:{member,model?}。",
			"2. reviewer 与 challenger 必须不同于执行成员，acceptance 须写明功能、参数校验与边界条件（strict 强制代码盲审与具体依据）。",
			"3. 代码盲审（blind:true）不向复核员传递执行者自述，仅基于真实 git_diff 与只读测试快照裁决；challenger 会在最终验收前构造边界反例主动攻击。",
			"4. 预设 checks 仅校验成员纯文本汇报，不检查代码文件；编码任务严禁把函数签名或代码片段填入 checks（容易误拦已通过测试的代码）。首次派工后标准锁定，不可绕过标 done。",
		].join("\n"),
	},
	integration: {
		title: "多分支联合集成与冲突修复",
		summary: "integrate_changes(wait:true)、rerun_id、repair_integration 与 request_apply 确认",
		body: [
			"【多分支联合集成规则】",
			"1. 多个成员代码分支需要联调时，直接调用 integrate_changes(changes:[完整改动编号], wait:true) 原生挂起等待合流与全部检查，一次往返拿到结果（无需再额外轮询 read_integration）。",
			"2. 若来源或主目录更新导致旧集成过期，传 rerun_id + wait:true 重验；若出现合并冲突（conflict）或跨模块检查失败（failed），调用 repair_integration(..., wait:true) 在独立修复副本解决冲突并重跑全部检查。",
			"3. 集成只修改独立副本，最终应用进主工作区必须调用 request_apply(changes:[...], summary:...) 在终端弹窗确认或由用户执行 /apply。",
		].join("\n"),
	},
	git: {
		title: "Git 仓库协同与受控推送策略",
		summary: "repo_git 自主提交与分叉/敏感文件/PR 前人工确认闸门",
		body: [
			"【Git 工作台与推送规范】",
			"1. 通过 repo_git 可自主执行 status、fetch、pull --ff-only、干净工作区 commit 与无分叉快进 push。",
			"2. 一旦遇到远端分叉（behind > 0）、强推需求、合并冲突、敏感文件（.env / sqlite / 密钥）、未通过检查或开启了“推送前人工确认”，系统会自动拦截并生成待人工确认单，在后台网页 GitLens 工作台由人类拍板，严禁绕过。",
			"3. 若要为隔离改动分支生成带完整盲审与集成证据的 Draft PR，引导用户使用 /pr <改动ID> 或在网页 Git 工作台点击「创建 Draft PR」。",
		].join("\n"),
	},
	routing: {
		title: "自适应分级路由、分片并行与异步后台派工",
		summary: "Tier 1 快路、Tier 2 盲审、Tier 3 scope 契约并行、shards 与 background/wait_jobs",
		body: [
			"【分级路由与并行调度规范】",
			"1. 只读问答：总控用只读代码工具 1 跳直答，或 ask_* 传 readonly:true 免建 worktree。",
			"2. Tier 1 单文件低风险改动：ask_* 传 fast_path:true，跳过分工表与冗余上下文，改动超过 2 个文件自动升级保留分支。",
			"3. Tier 2 核心逻辑（2 文件或高风险）：plan_tasks 声明 automation + reviewer:{member,blind:true} + mode:\"strict\"，由 Durable 自动流转实现与盲审返工。",
			"4. Tier 3 多模块并行：先在 plan_tasks 冻结精确导出名、签名与抛错契约，锁定各自 scope:{allow,forbid}（大量同类模块改造可用 plan_tasks.shards 一键批拆）→ 同轮并行派工（测试分支仅见桩代码，应按契约写测试并用 node --check 收尾）→ 验收后 integrate_changes(..., wait:true)。",
			"5. 异步后台派工：耗时任务传 background:true 立即拿 Jn；需要结果再调 wait_jobs(mode:\"any\"|\"all\")，切勿同一轮既开 background 又立即 wait_jobs；无用后台任务用 cancel_job 取消。",
		].join("\n"),
	},
};

export const WORKFLOW_GUIDE_CATALOG = (Object.keys(WORKFLOW_GUIDES) as WorkflowGuideTopic[])
	.map((k) => `${k}(${WORKFLOW_GUIDES[k].summary})`)
	.join("、");

export function getWorkflowGuide(topic: string): string {
	const key = topic.trim().toLowerCase() as WorkflowGuideTopic;
	const entry = WORKFLOW_GUIDES[key];
	if (!entry) {
		return `未知指南主题 "${topic}"。可用主题：${(Object.keys(WORKFLOW_GUIDES) as WorkflowGuideTopic[]).join("、")}。`;
	}
	return `# ${entry.title}\n\n${entry.body}`;
}
