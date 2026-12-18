// 首次运行 / 未配置状态引导：工作区空态里的单步接入卡片与预设拦截依据。
import { $, esc } from "./util.js";
import { state } from "./workspace-state.js";

/** 根据 /api/state 判断当前是否需要展示首次配置引导（纯函数）。 */
export function buildSetupGuide(appState) {
	if (!appState) return null;
	const agents = Array.isArray(appState.agents) ? appState.agents : [];
	const codingMembers = agents.filter((agent) => agent && agent.available && (agent.workspace ?? "code") !== "none");
	const accounts = Array.isArray(appState.proxyStatus?.discoveredAccounts) ? appState.proxyStatus.discoveredAccounts : [];
	const detected = accounts.filter((account) => account && account.detected);
	const needsKey = Boolean(appState.needsOnboarding);
	const noCoding = codingMembers.length === 0;
	const needed = needsKey || noCoding;
	const hasClaudeLogin = accounts.some((account) => account?.provider === "claude" && account?.detected && account?.authMode === "oauth");
	const canEdit = Boolean(appState.canEditSettings);
	if (!needed) return { needed: false, needsKey, noCoding, canEdit, hasClaudeLogin, detectedCount: detected.length, accountCount: accounts.length, codingCount: codingMembers.length, title: "", summary: "" };
	const title = needsKey ? "先接入一个模型资源，再开始协作" : "还没有可用的编码成员";
	const orchestrator = appState.orchestrator ?? {};
	const orchestratorText = needsKey ? "未配置可用密钥" : (orchestrator.currentModel || orchestrator.modelId || orchestrator.describe || "已配置");
	const summary = `总控：${orchestratorText} · 编码成员：${codingMembers.length} 可用 · 本机扫描：${detected.length}/${accounts.length} 个资源已就绪`;
	return {
		needed: true, needsKey, noCoding, canEdit, hasClaudeLogin,
		detectedCount: detected.length, accountCount: accounts.length, codingCount: codingMembers.length,
		title, summary,
	};
}

/** 渲染工作区空态中的首次配置引导（纯函数；无需引导时返回空字符串）。 */
export function renderSetupGuideHtml(appState) {
	const guide = buildSetupGuide(appState);
	if (!guide?.needed) return "";
	const actions = [
		guide.canEdit ? `<button type="button" class="ws-btn ws-btn-primary" data-setup-action="connect">＋ 接入 API / 中转</button>` : "",
		guide.canEdit && guide.hasClaudeLogin ? `<button type="button" class="ws-btn" data-setup-action="use-native" title="将本机 Claude Code 登录态设为总控并启用本地网关">用本机 Claude 登录态作总控</button>` : "",
		`<button type="button" class="ws-btn" data-setup-action="resources">查看资源中心</button>`,
		`<button type="button" class="ws-btn" data-setup-action="refresh" title="重新只读扫描本机订阅、CLI 与 Key">重新扫描</button>`,
	].filter(Boolean).join("");
	const steps = [
		guide.needsKey ? "接入 API Key / 中转站，或复用本机 Claude 登录态作为总控；多把 Key 可自动组成轮转池。" : "添加或启用至少一个编码成员（API 成员或本机 CLI），确认模型与密钥来源可用。",
		"在输入框选择「协同开发 / 单成员 / 并行竞速」，也可以直接用快捷预设开始。",
		"成员在独立 Git Worktree / 分支中执行，经过独立审查与联合集成后，由你确认合并（不会自动 commit）。",
	].map((text, index) => `<li><span class="mono">${index + 1}</span>${esc(text)}</li>`).join("");
	return `<section class="ws-setup" aria-label="首次配置引导">
		<header class="ws-setup-head">
			<div>
				<div class="ws-section-kicker">GETTING STARTED · 本地资源接入</div>
				<strong class="ws-setup-title">${esc(guide.title)}</strong>
				<p class="ws-setup-summary">${esc(guide.summary)}</p>
			</div>
			<div class="ws-setup-badges">
				<span class="ws-res-chip" data-tone="${guide.needsKey ? "warn" : "ok"}">总控 ${guide.needsKey ? "待配置" : "已就绪"}</span>
				<span class="ws-res-chip" data-tone="${guide.noCoding ? "warn" : "ok"}">编码成员 ${guide.codingCount}</span>
				<span class="ws-res-chip" data-tone="${guide.detectedCount ? "ok" : "muted"}">本机资源 ${guide.detectedCount}/${guide.accountCount}</span>
			</div>
		</header>
		<ol class="ws-setup-steps">${steps}</ol>
		${guide.canEdit ? "" : `<p class="ws-setup-note">当前入口不支持在网页修改配置；请在终端运行 lemma 并执行 /onboarding 完成首次配置。</p>`}
		<div class="ws-setup-actions">${actions}</div>
	</section>`;
}

/** 同步空态引导 DOM，仅在内容变化时写入。 */
export function renderSetupGuide() {
	const host = $("#wsSetupGuide");
	if (!host) return;
	const html = renderSetupGuideHtml(state.appState);
	if (host._lastHtml === html) return;
	host._lastHtml = html;
	host.innerHTML = html;
	host.hidden = !html;
}
