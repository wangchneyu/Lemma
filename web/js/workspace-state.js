// Workspace 共享状态、偏好与 URL 同步。只依赖 util/route，不触碰具体视图。
import { $ } from "./util.js";
import { workspaceHash } from "./workspace-route.js";

/** 由入口注入的外壳能力（渲染、切换、刷新等），供拆分模块回调。 */
export const ui = {};

/** 抑制 hash 回写（深链还原时使用）。 */
export const hashState = { suppressed: false };

export const THEME_KEY = "pi-agent-theme";

export const REVIEW_W_KEY = "lemma-ws-review-width";

export const MODE_HINTS = {
	auto: "自动选择执行方式，代码改动会保留供你审阅",
	fast: "单跳直通编码成员，独立 Worktree 分支待你审阅合入",
	race: "并行启动 2~3 路独立 Worktree 竞速探索，按验收通过与最小 Diff 择优保留",
	orchestrate: "总控协调分工 · 独立执行 · 审查交付",
};

export const PRESETS = {
	inspect: { mode: "orchestrate", blind: false, prompt: "先阅读当前仓库，介绍项目用途、主要模块和运行方式。先不要修改代码。" },
	auto: { mode: "auto", blind: true, prompt: "检查 src/ 中当前模块边界并完成最小安全修复，确保现有单测通过。" },
	race: { mode: "race", blind: false, prompt: "针对关键路径缺陷给出两种独立实现方案并用单测验证，保留最简且通过验收的分支。" },
	blind: { mode: "fast", blind: true, prompt: "修改目标函数并强化参数校验；完成后触发黑盒盲审与只读反例校验。" },
	orchestrate: { mode: "orchestrate", blind: false, prompt: "拆解跨模块功能改动：先定义接口契约，再并行实现并联合验证。" },
};

export const state = {
	mode: "orchestrate",
	centerTab: "feed",
	feedEmpty: true,
	feedScrollTop: 0,
	topology: null,
	jobOutput: {},
	pendingTask: null,
	presenting: false,
	selectedNode: null,
	teamOpen: false,
	teamAutoOpened: false,
	sendingMessage: false,
	reviewTab: "diff",
	busyRun: false,
	connected: false,
	reviewCollapsed: true,
	reviewFocused: false,
	conversation: "default",
	conversations: [],
	appState: null,
	changes: [],
	cards: [],
	items: [],
	hasMore: false,
	loadingHistory: false,
	live: { busy: false, turns: 0, partial: "", tools: [], inbox: [] },
	workbenchStream: null,
	selectedChangeId: null,
	selectedDetail: null,
	selectedDraft: null,
	raceSelected: new Set(),
	cmdIndex: 0,
	/** 按 changeId 存储未发送的行级批注：{ [changeId]: Array<{ id, file, line, note }> } */
	lineComments: new Map(),
	/** 当前正在编辑的行批注目标：{ file, line } | null */
	draftingComment: null,
	/** 上次选择的成员（成员清单加载完成后再恢复选中） */
	pendingMember: "",
	/** 上次选择的执行模型（成员清单加载完成后再恢复选中） */
	pendingModel: "",
	/** 审查证据弹窗当前关注的任务（null 为全会话） */
	evidenceTask: null,
	/** 审查证据状态筛选：all / failed / passed / active */
	evidenceFilter: "all",
	/** 打开的任务派工日志：{ jobId, taskId } | null */
	taskLog: null,
	/** 侧栏对话搜索关键词 */
	convQuery: "",
	/** 侧栏搜索键盘光标（-1 表示未选中） */
	convCursor: -1,
	/** 正在重命名的对话 ID */
	renamingConversation: "",
	/** Feed 渲染窗口：默认只渲染最近 N 条，滚动到顶部再展开 */
	feedWindow: 150,
	/** 审查证据搜索 */
	evidenceQuery: "",
	/** 资源中心连通性测试结果：probe key -> { pending, ok, text, title } */
	resourceProbe: {},
	/** 任务日志：跟随与搜索 */
	taskLogFollow: true,
	taskLogQuery: "",
	/** 打开的任务详情 ID */
	taskDetailId: null,
	/** Diff 并排模式 */
	diffSplit: false,
	/** Diff 折行模式 */
	diffWrap: false,
	/** 已读文件：changeId -> Set<path> */
	readMarks: new Map(),
};

export const CHANGE_STATUS_LABEL = { running: "执行中", pending: "待审阅", empty: "无改动", applied: "已合入", dropped: "已丢弃", conflict: "有冲突" };

export const PREFS_KEY = "lemma-ws-prefs";

export function loadPrefs() {
	try {
		const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
		return {
			mode: ["auto", "fast", "race", "orchestrate"].includes(raw.mode) ? raw.mode : "orchestrate",
			blind: raw.blind !== false,
			member: typeof raw.member === "string" ? raw.member : "",
			model: typeof raw.model === "string" ? raw.model : "",
			threadContext: raw.threadContext !== false,
			race: Array.isArray(raw.race) ? raw.race.filter((id) => typeof id === "string").slice(0, 3) : [],
		};
	} catch {
		return { mode: "orchestrate", blind: true, member: "", model: "", threadContext: true, race: [] };
	}
}

export const prefs = loadPrefs();

export function savePrefs() {
	try {
		localStorage.setItem(PREFS_KEY, JSON.stringify({
			mode: state.mode,
			blind: Boolean($("#wsBlindReview")?.checked),
			member: $("#wsMemberSelect")?.value ?? prefs.member,
			model: $("#wsModelSelect")?.value ?? prefs.model ?? "",
			threadContext: Boolean($("#wsThreadContext")?.checked),
			race: [...state.raceSelected],
		}));
	} catch {}
}

export function syncHash() {
	if (hashState.suppressed) return;
	const next = workspaceHash(state.centerTab, state.selectedChangeId);
	if (location.hash === next) return;
	try { history.replaceState(null, "", `${location.pathname}${location.search}${next}`); } catch {}
}

export function applyTheme(next) {
	document.documentElement.dataset.theme = next;
	try { localStorage.setItem(THEME_KEY, next); } catch {}
}
