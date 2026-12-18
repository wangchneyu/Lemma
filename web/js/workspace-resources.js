// 资源中心：本机订阅 / CLI / API / 中转端点、成员接线、网关偏好与会话费用概览。
import { $, AGENT_LABEL, esc, money, post, short, toast } from "./util.js";
import { state, ui } from "./workspace-state.js";

export const AUTH_MODE_LABEL = { oauth: "订阅登录", "api-key": "API Key", "key-pool": "多 Key 池", none: "未配置" };
export const RESOURCE_KIND_LABEL = { cli: "本机 CLI", api: "API 成员", relay: "云端 Relay" };
export const PROTOCOL_LABEL = { anthropic: "Anthropic 协议", openai: "OpenAI 兼容", gemini: "Gemini 协议" };
const PROVIDER_LABEL = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", deepseek: "DeepSeek", relay: "托管 Relay" };
const CAPTURE_KEYS = ["claude", "codex", "gemini"];
export const MEMBER_BASH_ALLOW = [
	"npm test", "npm run", "npm run test", "npm run lint", "npm run typecheck", "npm run build",
	"npx tsc", "node", "node --test", "git status", "git diff", "git log", "git show",
];

export function providerLabel(provider) {
	return PROVIDER_LABEL[provider] ?? AGENT_LABEL[provider] ?? String(provider ?? "");
}

function endpointHost(url) {
	try { return new URL(url).host; } catch { return String(url ?? "").replace(/^https?:\/\//, "").split("/")[0] || ""; }
}

function priceLabel(price) {
	if (!price) return "未配置计价";
	const cache = price.cacheRead != null ? ` · 缓存读 $${price.cacheRead}/M` : "";
	return `输入 $${price.input}/M · 输出 $${price.output}/M${cache}`;
}

/** 将界面上的探测键映射为 /api/proxy/probe 请求体（纯函数）。 */
export function probeRequest(key) {
	const value = String(key ?? "");
	if (value === "orchestrator") return { kind: "orchestrator" };
	if (value.startsWith("member:")) return { kind: "member", member: value.slice(7) };
	if (value.startsWith("upstream:")) return { kind: "upstream", protocol: value.slice(9) };
	const match = value.match(/^group:([^:]+):(\d+)$/);
	if (match) return { kind: "group", protocol: match[1], index: Number(match[2]) };
	throw new Error("未知的探测目标。");
}

/** 构建 /api/proxy/routes 请求体（纯函数，供弹窗与单测使用）。 */
export function buildProxyTargetRequest(values) {
	const protocol = ["anthropic", "openai", "gemini"].includes(values.protocol) ? values.protocol : "";
	if (!protocol) throw new Error("请选择协议分组。");
	const action = values.action === "set-strategy" ? "set-strategy" : values.action === "remove-target" ? "remove-target" : "save-target";
	if (action === "set-strategy") {
		return { path: "/api/proxy/routes", body: { action, protocol, strategy: values.strategy === "order" ? "order" : "rotate" } };
	}
	if (action === "remove-target") {
		const index = Number(values.index);
		if (!Number.isInteger(index) || index < 0) throw new Error("要删除的上游目标无效。");
		return { path: "/api/proxy/routes", body: { action, protocol, index } };
	}
	const baseUrl = String(values.baseUrl ?? "").trim().replace(/\/+$/, "");
	if (!baseUrl) throw new Error("请填写上游 Base URL。");
	const name = String(values.name ?? "").trim();
	const model = String(values.model ?? "").trim();
	const secret = String(values.secret ?? "").trim();
	const target = {
		baseUrl,
		...(name ? { name } : {}),
		...(model ? { model } : {}),
		...(secret ? { secret } : {}),
	};
	const index = values.index === undefined || values.index === null || values.index === "" ? undefined : Number(values.index);
	if (index !== undefined && (!Number.isInteger(index) || index < 0)) throw new Error("要编辑的上游目标下标无效。");
	return { path: "/api/proxy/routes", body: { action, protocol, ...(index !== undefined ? { index } : {}), target } };
}

function probeControlHtml(key, probes, label = "测试") {
	const item = probes?.[key];
	const result = item
		? `<span class="ws-res-probe-result" data-tone="${item.pending ? "pending" : item.ok ? "ok" : "bad"}" title="${esc(item.title || "")}">${esc(item.pending ? "测试中…" : item.ok ? `✓ ${item.text}` : `✗ ${item.text}`)}</span>`
		: "";
	return `<span class="ws-res-probe-wrap"><button type="button" class="ws-mini-btn" data-resource-probe="${esc(key)}"${item?.pending ? " disabled" : ""}>${esc(label)}</button>${result}</span>`;
}

/** 把 /api/state 归一化为资源中心视图模型（纯函数，便于单测）。 */
export function buildResourceOverview(appState) {
	const proxy = appState?.proxyStatus ?? {};
	const captureCli = { claude: true, codex: true, gemini: true, ...(proxy.captureCli ?? {}) };
	const accounts = (Array.isArray(proxy.discoveredAccounts) ? proxy.discoveredAccounts : []).map((account) => ({
		provider: String(account.provider ?? ""),
		name: providerLabel(account.provider),
		kind: account.kind ?? "cli",
		kindLabel: RESOURCE_KIND_LABEL[account.kind] ?? account.kind ?? "",
		detected: Boolean(account.detected),
		authMode: account.authMode ?? "none",
		authLabel: AUTH_MODE_LABEL[account.authMode] ?? account.authMode ?? "",
		source: account.source ?? "",
		keyCount: Number(account.keyCount ?? 0),
		baseUrl: account.baseUrl ?? "",
		host: endpointHost(account.baseUrl ?? ""),
	}));

	const agentStats = appState?.agentStats ?? {};
	const rawAgents = Array.isArray(appState?.agents) ? appState.agents : [];
	const members = rawAgents.map((agent) => {
		const isApi = agent.transport === "api";
		const stats = agentStats[agent.kind] ?? null;
		const api = agent.api ?? null;
		const apiKeyCount = isApi ? Number(api?.keyCount ?? 0) : 0;
		// 多 Key API 成员即使网关未全局启用也会走本地代理轮转池（与 proxy.shouldRouteApiMember 一致）。
		const captured = isApi
			? Boolean(proxy.enabled) || apiKeyCount > 1
			: Boolean(proxy.enabled) && CAPTURE_KEYS.includes(agent.kind) && Boolean(captureCli[agent.kind]);
		const price = agent.price ?? null;
		return {
			kind: agent.kind,
			label: providerLabel(agent.kind),
			transport: isApi ? "api" : "cli",
			transportLabel: isApi ? "API" : "CLI",
			workspace: agent.workspace ?? "code",
			isCoding: (agent.workspace ?? "code") !== "none",
			available: Boolean(agent.available),
			enabled: Boolean(agent.enabled),
			reason: agent.reason ?? "",
			model: agent.defaultModel || (isApi ? "未指定模型" : "CLI 默认模型"),
			modelCount: Number(agent.modelCount ?? (Array.isArray(agent.models) ? agent.models.length : 0)),
			baseUrl: api?.baseUrl ?? null,
			host: endpointHost(api?.baseUrl ?? ""),
			keySource: isApi ? (api?.keySource ?? "") : "CLI 本地登录 / 环境变量",
			keyCount: apiKeyCount,
			throughGateway: captured,
			gatewayLabel: captured ? "经本地网关" : isApi ? "直连 API" : proxy.enabled ? "CLI 未接管" : "网关未启用",
			price,
			priceLabel: price ? priceLabel(price) : isApi ? "未配置计价（费用未知）" : "按订阅 / CLI 计价",
			cost: Number(stats?.cost ?? 0),
			total: Number(stats?.total ?? 0),
			done: Number(stats?.done ?? 0),
			error: Number(stats?.error ?? 0),
		};
	});

	const groups = Object.entries(proxy.groups ?? {}).map(([protocol, group]) => ({
		protocol,
		protocolLabel: PROTOCOL_LABEL[protocol] ?? protocol,
		rawStrategy: group?.strategy === "order" ? "order" : "rotate",
		strategyLabel: group?.strategy === "order" ? "主备顺序容灾" : "缓存粘性轮转",
		targets: (Array.isArray(group?.targets) ? group.targets : []).map((target) => ({
			name: target?.name ?? "",
			protocol: target?.protocol ?? protocol,
			host: target?.host ?? endpointHost(target?.baseUrl ?? ""),
			baseUrl: target?.baseUrl ?? "",
			model: target?.model ?? "",
			keyCount: Number(target?.keyCount ?? 0),
		})),
	}));

	const upstreams = Object.entries(proxy.upstreams ?? {}).map(([protocol, upstream]) => ({
		protocol,
		protocolLabel: PROTOCOL_LABEL[protocol] ?? protocol,
		baseUrl: upstream?.baseUrl ?? null,
		host: endpointHost(upstream?.baseUrl ?? ""),
		keyCount: Number(upstream?.keyCount ?? 0),
	}));

	const ledger = Array.isArray(appState?.costLedger) ? appState.costLedger : [];
	const ledgerKnown = ledger.reduce((sum, entry) => sum + (typeof entry?.costUsd === "number" ? entry.costUsd : 0), 0);
	const ledgerUnknown = ledger.filter((entry) => entry?.costUsd === null).length;
	const statsCost = members.reduce((sum, member) => sum + member.cost, 0);
	const budget = appState?.budget ?? {};
	const resources = appState?.resources ?? {};

	const orchestratorRaw = appState?.orchestrator ?? {};
	const orchestrator = {
		describe: orchestratorRaw.describe ?? orchestratorRaw.modelId ?? "未配置",
		type: orchestratorRaw.type ?? "unknown",
		protocolLabel: orchestratorRaw.type === "openai-compatible" ? "OpenAI 兼容"
			: orchestratorRaw.type === "anthropic-compatible" ? "Anthropic 兼容"
				: orchestratorRaw.type === "builtin" ? "内置 Provider" : String(orchestratorRaw.type ?? "未配置"),
		modelId: orchestratorRaw.modelId ?? "",
		baseUrl: orchestratorRaw.baseUrl ?? "",
		host: endpointHost(orchestratorRaw.baseUrl ?? ""),
		keySource: orchestratorRaw.keySource ?? "",
		hasCredential: Boolean(orchestratorRaw.hasCredential),
		maxTurns: Number(orchestratorRaw.maxTurns ?? 40),
		priceLabel: orchestratorRaw.price ? priceLabel(orchestratorRaw.price) : "未配置计价",
	};

	const detectedAccounts = accounts.filter((account) => account.detected);
	const codingMembers = members.filter((member) => member.isCoding);
	const availableCoding = codingMembers.filter((member) => member.available);
	const rawPool = proxy.pool ?? {};
	const pool = {
		activeStickyCount: Number(rawPool.activeStickyCount ?? 0),
		channels: Array.isArray(rawPool.channels) ? rawPool.channels.map((channel) => ({
			poolId: String(channel?.poolId ?? ""),
			label: String(channel?.label ?? ""),
			protocol: String(channel?.protocol ?? ""),
			healthy: channel?.healthy !== false,
			remainingSec: Number(channel?.remainingSec ?? 0),
			successes: Number(channel?.successes ?? 0),
			failures: Number(channel?.failures ?? 0),
			failovers: Number(channel?.failovers ?? 0),
		})) : [],
		cooledKeys: Array.isArray(rawPool.cooledKeys) ? rawPool.cooledKeys.map((key) => ({
			poolId: String(key?.poolId ?? ""),
			label: String(key?.label ?? ""),
			remainingSec: Number(key?.remainingSec ?? 0),
		})) : [],
	};
	const gateway = {
		enabled: Boolean(proxy.enabled),
		mode: proxy.mode === "relay" ? "relay" : "byok",
		modeLabel: proxy.mode === "relay" ? "云端托管 Relay" : "本地 BYOK / 多通道",
		listenUrl: proxy.listenUrl ?? null,
		bridgeEnabled: Boolean(proxy.bridgeEnabled),
		relayUrl: proxy.relayUrl ?? null,
		redactEnabled: Boolean(proxy.redactEnabled),
		redactAction: proxy.redactAction ?? "mask",
		redactLabel: { mask: "占位符脱敏", warn: "仅告警", block: "命中拦截" }[proxy.redactAction] ?? "占位符脱敏",
		captureCli,
		capturedCount: CAPTURE_KEYS.filter((key) => captureCli[key]).length,
		compactModel: proxy.compactModel ?? null,
		modelMapCount: Number(proxy.modelMapCount ?? Object.keys(proxy.modelMap ?? {}).length),
		groups,
		upstreams,
		pool,
		totals: {
			requests: Number(proxy.totals?.requests ?? 0),
			retries: Number(proxy.totals?.retries ?? 0),
			blocked: Number(proxy.totals?.blocked ?? 0),
			redacted: Number(proxy.totals?.redacted ?? 0),
		},
	};

	const usage = {
		ledgerKnown,
		ledgerUnknown,
		statsCost,
		budgetLimit: budget.perRunUsd ?? null,
		budgetSpent: Number(budget.spent ?? 0),
		reservedUsd: Number(resources.reservedUsd ?? 0),
	};

	const diagnostics = [];
	if (appState && !appState.canEditSettings) {
		diagnostics.push({ tone: "info", text: "当前入口不支持在网页修改配置；请用 npm start 打开的后台或终端命令配置。", action: null, actionLabel: "" });
	}
	if (appState?.needsOnboarding) {
		diagnostics.push({ tone: "warn", text: "总控还没有可用密钥。接入 API / 中转，或使用本机 Claude 登录态作为总控。", action: "connect", actionLabel: "接入模型" });
	}
	if (appState && codingMembers.length > 0 && availableCoding.length === 0) {
		diagnostics.push({ tone: "warn", text: "没有可用编码成员：检查成员的启用状态、默认模型与密钥来源。", action: "connect", actionLabel: "添加成员" });
	}
	if (appState && codingMembers.length === 0 && rawAgents.length === 0) {
		diagnostics.push({ tone: "warn", text: "配置里还没有成员；先接入一个总控/API 资源即可开始。", action: "connect", actionLabel: "接入模型" });
	}
	if (appState && !gateway.enabled) {
		diagnostics.push({ tone: "info", text: "本地网关尚未启用：启用后 CLI 成员会经网关接管，可统一计量、脱敏与 429 容灾。", action: "toggle-proxy", actionLabel: "启用网关" });
	}
	if (appState && detectedAccounts.length === 0) {
		diagnostics.push({ tone: "info", text: "未检测到本机订阅 / CLI 登录态或环境变量密钥；可直接添加 API 或中转端点。", action: "connect", actionLabel: "接入 API" });
	}
	if (appState && usage.budgetLimit === null) {
		diagnostics.push({ tone: "info", text: "尚未设置单轮预算上限；建议在“执行设置”或 /limits edit 中配置。", action: null, actionLabel: "" });
	}

	return {
		orchestrator,
		gateway,
		accounts,
		members,
		usage,
		diagnostics,
		presets: Array.isArray(appState?.onboardingPresets) ? appState.onboardingPresets : [],
		canEdit: Boolean(appState?.canEditSettings),
		hasClaudeLogin: accounts.some((account) => account.provider === "claude" && account.authMode === "oauth" && account.detected),
	};
}

function diagnosticHtml(item) {
	return `<div class="ws-res-diag" data-tone="${esc(item.tone)}">
		<span class="ws-res-diag-dot" aria-hidden="true"></span>
		<span class="ws-res-diag-text">${esc(item.text)}</span>
		${item.action ? `<button type="button" class="ws-mini-btn" data-resource-action="${esc(item.action)}">${esc(item.actionLabel || "处理")}</button>` : ""}
	</div>`;
}

function accountHtml(account) {
	return `<article class="ws-res-account${account.detected ? " on" : ""}" data-resource-account="${esc(account.provider)}">
		<header class="ws-res-account-head">
			<span class="ws-res-dot" data-on="${account.detected}"></span>
			<strong>${esc(account.name)}</strong>
			<span class="ws-res-chip">${esc(account.kindLabel)}</span>
			<span class="ws-res-chip" data-tone="${account.detected ? "ok" : "muted"}">${esc(account.authLabel)}</span>
			${account.keyCount ? `<span class="ws-res-chip mono">×${account.keyCount}</span>` : ""}
		</header>
		<p class="ws-res-account-source">${esc(account.source || "—")}</p>
		<p class="ws-res-account-url mono" title="${esc(account.baseUrl)}">${esc(account.host || account.baseUrl || "—")}</p>
	</article>`;
}

function memberHtml(member, probes) {
	return `<article class="ws-res-member" data-resource-member="${esc(member.kind)}" data-available="${member.available}">
		<header class="ws-res-member-head">
			<strong>${esc(member.label)}</strong>
			<span class="ws-res-chip mono">${esc(member.kind)}</span>
			<span class="ws-res-chip">${esc(member.transportLabel)}</span>
			<span class="ws-res-chip" data-tone="${member.available ? "ok" : "bad"}">${member.available ? "可用" : "不可用"}</span>
			${member.enabled ? "" : `<span class="ws-res-chip" data-tone="muted">已停用</span>`}
		</header>
		<dl class="ws-res-member-meta">
			<div><dt>模型</dt><dd class="mono">${esc(member.model)}${member.modelCount > 1 ? ` <small>+${member.modelCount - 1}</small>` : ""}</dd></div>
			<div><dt>${member.transport === "api" ? "端点" : "接入"}</dt><dd class="mono">${esc(member.host || "本机 CLI 登录态")}</dd></div>
			<div><dt>密钥来源</dt><dd>${esc(member.keySource || "—")}${member.keyCount ? `（${member.keyCount} 把）` : ""}</dd></div>
			<div><dt>网关</dt><dd><span class="ws-res-chip" data-tone="${member.throughGateway ? "ok" : "muted"}">${esc(member.gatewayLabel)}</span></dd></div>
			<div><dt>计价</dt><dd>${esc(member.priceLabel)}</dd></div>
			<div><dt>本会话</dt><dd>${member.total ? `${member.total} 次 · ${money(member.cost)}` : "尚未派工"}</dd></div>
		</dl>
		${member.available ? "" : `<p class="ws-res-member-reason">${esc(member.reason || "等待可用配置")}</p>`}
		${member.transport === "api" ? `<footer class="ws-res-member-foot">${probeControlHtml(`member:${member.kind}`, probes, "测试连通")}</footer>` : ""}
	</article>`;
}

function gatewayHtml(gateway, probes) {
	const captureRows = CAPTURE_KEYS.map((key) => `
		<label class="ws-res-capture">
			<input type="checkbox" data-resource-capture="${key}"${gateway.captureCli[key] ? " checked" : ""} />
			<span>${esc(providerLabel(key))}</span>
		</label>`).join("");
	const groupRows = gateway.groups.length
		? gateway.groups.map((group) => `
			<div class="ws-res-group">
				<div class="ws-res-group-head">
					<strong>${esc(group.protocolLabel)}</strong>
					<span class="ws-res-group-tools">
						<select class="ws-select ws-res-strategy" data-resource-group-strategy="${esc(group.protocol)}" aria-label="${esc(group.protocolLabel)} 路由策略">
							<option value="rotate"${group.rawStrategy === "rotate" ? " selected" : ""}>rotate · 粘性轮转</option>
							<option value="order"${group.rawStrategy === "order" ? " selected" : ""}>order · 顺序容灾</option>
						</select>
						<button type="button" class="ws-mini-btn" data-resource-target-add="${esc(group.protocol)}">＋ 目标</button>
					</span>
				</div>
				${group.targets.length ? group.targets.map((target, index) => `
					<div class="ws-res-target">
						<span class="ws-res-target-main mono">
							<strong>${esc(target.name || target.host || "target")}</strong>
							<span>${esc(target.host || "—")}</span>
							${target.model ? `<span>模型 ${esc(target.model)}</span>` : ""}
							<span>${target.keyCount ? `${target.keyCount} Key` : "未检测到 Key"}</span>
						</span>
						<span class="ws-res-target-actions">
							${probeControlHtml(`group:${group.protocol}:${index}`, probes)}
							<button type="button" class="ws-mini-btn" data-resource-target-edit="${esc(group.protocol)}:${index}">编辑</button>
							<button type="button" class="ws-mini-btn" data-resource-target-remove="${esc(group.protocol)}:${index}">删除</button>
						</span>
					</div>`).join("") : `<div class="ws-res-empty-inline">未配置目标</div>`}
			</div>`).join("")
		: `<div class="ws-res-empty-inline">尚未配置上游分组（接入 API / 中转后会自动生成，或直接添加一个中转目标）。</div>
			<div class="ws-res-empty-actions"><button type="button" class="ws-btn" data-resource-target-add="openai">＋ 添加中转 / 上游目标</button></div>`;
	const upstreamRows = gateway.upstreams.map((upstream) => `
		<div class="ws-res-kv">
			<span>${esc(upstream.protocolLabel)}</span>
			<strong class="mono" title="${esc(upstream.baseUrl ?? "")}">${esc(upstream.host || "—")}</strong>
			<em class="mono">${upstream.keyCount ? `${upstream.keyCount} Key` : "未检测到 Key"}</em>
			<span class="ws-res-kv-action">${probeControlHtml(`upstream:${upstream.protocol}`, probes)}</span>
		</div>`).join("");
	return `<section class="ws-res-section" aria-label="本地网关与中转">
		<header class="ws-res-section-head">
			<div><h3>本地网关与中转</h3><p>所有 CLI/API 成员的统一入口：多 Key 轮转、429 容灾、脱敏与请求计量。</p></div>
			<div class="ws-res-section-tools">
				<span class="ws-res-chip" data-tone="${gateway.enabled ? "ok" : "muted"}">${gateway.enabled ? "运行中" : "未启用"}</span>
				<button type="button" class="ws-btn ${gateway.enabled ? "" : "ws-btn-primary"}" data-resource-action="toggle-proxy">${gateway.enabled ? "停用网关" : "启用网关"}</button>
			</div>
		</header>
		<div class="ws-res-gateway-grid">
			<div class="ws-res-gateway-panel">
				<div class="ws-res-kv"><span>模式</span><strong>${esc(gateway.modeLabel)}</strong><em class="mono">${esc(gateway.listenUrl || "随内核服务")}</em></div>
				<div class="ws-res-kv"><span>请求统计</span><strong>${gateway.totals.requests} 次</strong><em class="mono">重试 ${gateway.totals.retries} · 拦截 ${gateway.totals.blocked} · 脱敏 ${gateway.totals.redacted}</em></div>
				<div class="ws-res-kv"><span>出站脱敏</span><strong>${gateway.redactEnabled ? "开启" : "关闭"}</strong><em>${esc(gateway.redactLabel)}</em></div>
				<div class="ws-res-kv"><span>跨协议桥接</span><strong>${gateway.bridgeEnabled ? "开启" : "关闭"}</strong><em>Anthropic ↔ OpenAI</em></div>
				<div class="ws-res-kv"><span>压缩 / 模型映射</span><strong class="mono">${esc(gateway.compactModel || "未设置")}</strong><em>${gateway.modelMapCount} 条映射</em></div>
				${gateway.relayUrl ? `<div class="ws-res-kv"><span>云端 Relay</span><strong class="mono">${esc(endpointHost(gateway.relayUrl))}</strong><em>${esc(gateway.relayUrl)}</em></div>` : ""}
				<div class="ws-res-subhead">CLI 接管范围</div>
				<div class="ws-res-capture-row">${captureRows}</div>
				<p class="ws-res-note">启用后，以上 CLI 成员的请求经由本地网关发送；关闭某一项则直连 CLI 自身登录态。</p>
				<div class="ws-res-subhead">通道健康 / Key 池</div>
				${gateway.pool.channels.length ? `<div class="ws-res-pool-list">${gateway.pool.channels.map((channel) => `<div class="ws-res-pool-row">
					<span class="ws-res-chip" data-tone="${channel.healthy ? "ok" : "warn"}">${channel.healthy ? "正常" : `冷却 ${channel.remainingSec}s`}</span>
					<span class="mono ws-res-pool-name" title="${esc(channel.poolId)}">${esc(channel.label || channel.poolId || channel.protocol || "channel")}</span>
					<span class="mono ws-res-pool-stats">成功 ${channel.successes} · 失败 ${channel.failures} · 切换 ${channel.failovers}</span>
				</div>`).join("")}</div>` : `<div class="ws-res-empty-inline">暂无网关通道调用记录；发起一次成员调用后显示 Key 池健康与冷却。</div>`}
				<p class="ws-res-note">粘性会话 ${gateway.pool.activeStickyCount} 个${gateway.pool.cooledKeys.length ? ` · 冷却中 Key ${gateway.pool.cooledKeys.length} 把` : ""}。请求失败时按分组策略自动切换候选，冷却结束后恢复。</p>
			</div>
			<div class="ws-res-gateway-panel">
				<div class="ws-res-subhead">上游基址</div>
				${upstreamRows || `<div class="ws-res-empty-inline">暂无上游配置</div>`}
				<div class="ws-res-subhead">上游分组 / 中转</div>
				${groupRows}
			</div>
		</div>
	</section>`;
}

function usageHtml(overview) {
	const { usage, members } = overview;
	const known = usage.ledgerKnown || usage.statsCost;
	return `<section class="ws-res-section" aria-label="本会话用量与预算">
		<header class="ws-res-section-head">
			<div><h3>用量与预算</h3><p>按成员汇总本会话派工；费用来自网关/成员回执，未知费用单独标注不混入估算。</p></div>
		</header>
		<div class="ws-res-usage-grid">
			<div class="ws-res-usage-cards">
				<div class="ws-res-mini"><span>已知花费</span><strong>${money(known)}</strong></div>
				<div class="ws-res-mini"><span>费用未知</span><strong>${usage.ledgerUnknown} 次</strong></div>
				<div class="ws-res-mini"><span>单轮预算</span><strong>${usage.budgetLimit == null ? "不限" : money(usage.budgetLimit)}</strong><small>本会话已花费 ${money(usage.budgetSpent)}</small></div>
				<div class="ws-res-mini"><span>并行预留</span><strong>${money(usage.reservedUsd)}</strong><small>估算，不是实际账单</small></div>
			</div>
			<div class="ws-res-usage-list">
				${members.length ? members.map((member) => `<div class="ws-res-usage-row">
					<span class="ws-res-avatar" aria-hidden="true">${esc(member.label.slice(0, 1))}</span>
					<span class="ws-res-usage-name"><strong>${esc(member.label)}</strong><small>${esc(member.transportLabel)} · ${esc(member.model)}</small></span>
					<span class="ws-res-usage-num mono">${member.total ? `${member.total} 次` : "—"}</span>
					<span class="ws-res-usage-num mono">${member.error ? `失败 ${member.error}` : member.done ? `完成 ${member.done}` : ""}</span>
					<span class="ws-res-usage-cost mono">${money(member.cost)}</span>
				</div>`).join("") : `<div class="ws-res-empty">还没有成员配置。</div>`}
			</div>
		</div>
	</section>`;
}

/** 渲染资源中心 HTML（纯函数，便于测试与局部重绘）。 */
export function renderResourcesHtml(appState, probes = {}) {
	if (!appState) {
		return `<div class="ws-res-wrap"><div class="ws-diff-placeholder">正在读取本机资源与成员接线…</div></div>`;
	}
	const view = buildResourceOverview(appState);
	const { orchestrator, gateway, accounts, members, diagnostics } = view;
	const detected = accounts.filter((account) => account.detected).length;
	const codingMembers = members.filter((member) => member.isCoding);
	const availableCoding = codingMembers.filter((member) => member.available);
	const apiMembers = members.filter((member) => member.transport === "api");
	const cliMembers = members.filter((member) => member.transport === "cli");
	const capturedMembers = members.filter((member) => member.throughGateway);
	const knownCost = view.usage.ledgerKnown || view.usage.statsCost;
	return `<div class="ws-res-wrap">
		<header class="ws-res-header">
			<div>
				<div class="ws-section-kicker">LOCAL RESOURCES · 订阅 / 中转 / 多 Agent</div>
				<h2>资源中心</h2>
				<p>把本机已有的 Claude / Codex / Gemini 登录态、API Key 池与自定义中转站统一接入；成员绑定真实资源，网关结算与网关托管都在这里看清。</p>
			</div>
			<div class="ws-res-head-actions">
				${view.canEdit ? `<button type="button" class="ws-btn ws-btn-primary" data-resource-action="connect">＋ 接入 API / 中转</button>` : ""}
				${view.canEdit && view.hasClaudeLogin ? `<button type="button" class="ws-btn" data-resource-action="use-native" title="将本机 Claude Code 登录态设为总控并启用本地网关">用本机 Claude 登录态作总控</button>` : ""}
				<button type="button" class="ws-btn" data-resource-action="refresh">重新扫描</button>
			</div>
		</header>
		${diagnostics.length ? `<div class="ws-res-diag-list">${diagnostics.map(diagnosticHtml).join("")}</div>` : ""}
		<div class="ws-res-cards">
			<article class="ws-res-card">
				<span class="ws-res-card-label">总控</span>
				<strong class="ws-res-card-value" title="${esc(orchestrator.describe)}">${esc(short(orchestrator.describe, 30))}</strong>
				<span class="ws-res-card-sub">${esc(orchestrator.protocolLabel)}${orchestrator.host ? ` · ${esc(orchestrator.host)}` : ""}</span>
				<span class="ws-res-card-sub">${esc(orchestrator.keySource || (orchestrator.hasCredential ? "本机凭据" : "未检测到密钥"))} · ${esc(orchestrator.priceLabel)}</span>
				${orchestrator.baseUrl ? `<div class="ws-res-card-actions">${probeControlHtml("orchestrator", probes, "测试连通")}</div>` : ""}
			</article>
			<article class="ws-res-card">
				<span class="ws-res-card-label">本地网关</span>
				<strong class="ws-res-card-value">${gateway.enabled ? "运行中" : "未启用"}</strong>
				<span class="ws-res-card-sub">${esc(gateway.modeLabel)} · 接管 ${gateway.capturedCount}/${CAPTURE_KEYS.length} 个 CLI</span>
				<span class="ws-res-card-sub">请求 ${gateway.totals.requests} · 重试 ${gateway.totals.retries} · 脱敏 ${gateway.totals.redacted}</span>
			</article>
			<article class="ws-res-card">
				<span class="ws-res-card-label">编码成员</span>
				<strong class="ws-res-card-value">${availableCoding.length}/${codingMembers.length} 可用</strong>
				<span class="ws-res-card-sub">${apiMembers.length} API · ${cliMembers.length} CLI · ${capturedMembers.length} 经网关托管</span>
				<span class="ws-res-card-sub">${esc(codingMembers.filter((member) => member.available).map((member) => member.label).join(" / ") || "暂无可用编码成员")}</span>
			</article>
			<article class="ws-res-card">
				<span class="ws-res-card-label">本会话花费</span>
				<strong class="ws-res-card-value">${money(knownCost)}</strong>
				<span class="ws-res-card-sub">${view.usage.ledgerUnknown ? `${view.usage.ledgerUnknown} 次费用未知 · ` : ""}预算 ${view.usage.budgetLimit == null ? "不限" : money(view.usage.budgetLimit)}</span>
				<span class="ws-res-card-sub">已花费 ${money(view.usage.budgetSpent)} · 预留 ${money(view.usage.reservedUsd)}</span>
			</article>
		</div>
		<section class="ws-res-section" aria-label="本机已发现资源">
			<header class="ws-res-section-head">
				<div><h3>本机已发现资源</h3><p>只读扫描本机订阅/CLI 配置、环境变量与托管 Relay，不读取、不显示任何明文密钥。</p></div>
				<span class="ws-res-chip" data-tone="${detected ? "ok" : "muted"}">${detected}/${accounts.length} 已就绪</span>
			</header>
			${accounts.length ? `<div class="ws-res-account-grid">${accounts.map(accountHtml).join("")}</div>` : `<div class="ws-res-empty">未扫描到任何本机资源。</div>`}
		</section>
		<section class="ws-res-section" aria-label="成员与接线">
			<header class="ws-res-section-head">
				<div><h3>成员与接线</h3><p>每个成员绑定一个真实资源：模型、端点、密钥来源、网关托管与计价一目了然。</p></div>
				<span class="ws-res-chip">${members.length} 成员</span>
			</header>
			${members.length ? `<div class="ws-res-member-list">${members.map((member) => memberHtml(member, probes)).join("")}</div>` : `<div class="ws-res-empty">还没有成员配置。</div>`}
		</section>
		${gatewayHtml(gateway, probes)}
		${usageHtml(view)}
	</div>`;
}

/** 仅当内容变化时重绘，避免 SSE 刷新重置滚动位置与勾选交互。 */
export function renderResources() {
	const box = $("#wsResourcesView");
	if (!box) return;
	const html = renderResourcesHtml(state.appState, state.resourceProbe ?? {});
	if (box._lastHtml === html) return;
	box._lastHtml = html;
	box.innerHTML = html;
}

/** 构建资源接入请求体（纯函数，供弹窗与单测使用）。 */
export function buildResourceRequest(values) {
	const target = values.target === "member" ? "member" : "orchestrator";
	const type = values.type === "anthropic-compatible" ? "anthropic-compatible" : "openai-compatible";
	const baseUrl = String(values.baseUrl ?? "").trim().replace(/\/+$/, "");
	const modelId = String(values.modelId ?? "").trim();
	const secret = String(values.secret ?? "").trim();
	const preset = String(values.preset ?? "custom").trim() || "custom";
	if (!baseUrl) throw new Error("请填写 API Base URL。");
	if (!modelId) throw new Error("请填写默认模型 ID。");
	if (target === "orchestrator") {
		return {
			path: "/api/onboarding",
			body: {
				mode: "byok", preset, type, baseUrl, modelId,
				...(secret ? { secret } : {}),
				strategy: values.strategy === "order" ? "order" : "rotate",
				enableBridge: Boolean(values.enableBridge), enableProxy: true,
			},
			successText: `${values.presetLabel || preset}（${modelId}）已接入总控并启用本地网关`,
		};
	}
	const id = String(values.memberId ?? "").trim();
	if (!/^[a-z][a-z0-9_]{0,47}$/.test(id)) throw new Error("成员 ID 需以小写字母开头，仅含小写字母/数字/下划线，最长 48 位。");
	const name = String(values.memberName ?? "").trim() || id;
	return {
		path: "/api/agents",
		body: {
			id, name,
			description: `${name}：接入自 ${baseUrl} 的编码成员`,
			type, baseUrl, defaultModel: modelId,
			enabled: true, workspace: "code",
			tools: ["read", "write", "edit", "bash"],
			bashAllow: MEMBER_BASH_ALLOW,
			...(secret ? { secret } : {}),
		},
		successText: `已添加编码成员 ${name}（${id}）`,
	};
}

function renderResourceDialog(dialog, presets) {
	const first = presets.find((preset) => preset.id === "deepseek") ?? presets[0] ?? null;
	const selectedId = first?.id ?? "";
	dialog.innerHTML = `<div class="ws-cmd-head ws-res-dialog-head">
			<div><strong>接入 API / 中转资源</strong><span class="ws-evidence-scope mono">密钥仅写入本机凭据，绝不回显、不入库</span></div>
			<button type="button" class="ws-btn" data-resource-dialog-close>关闭</button>
		</div>
		<form class="ws-res-form" id="wsResourceForm" autocomplete="off">
			<div class="ws-res-form-grid">
				<label class="ws-res-field"><span>接入方式</span>
					<select name="target">
						<option value="orchestrator">设为总控并启用本地网关</option>
						<option value="member">添加为编码成员（隔离 worktree）</option>
					</select>
				</label>
				<label class="ws-res-field"><span>服务商 / 中转预设</span>
					<select name="preset">${presets.map((preset) => `<option value="${esc(preset.id)}"${preset.id === selectedId ? " selected" : ""}>${esc(preset.label)}</option>`).join("") || `<option value="custom">自定义</option>`}</select>
				</label>
				<label class="ws-res-field"><span>协议</span>
					<select name="type">
						<option value="openai-compatible"${first?.type !== "anthropic-compatible" ? " selected" : ""}>openai-compatible（OpenAI 兼容 / 多数中转）</option>
						<option value="anthropic-compatible"${first?.type === "anthropic-compatible" ? " selected" : ""}>anthropic-compatible（Anthropic / Claude 中转）</option>
					</select>
				</label>
				<label class="ws-res-field"><span>默认模型 ID</span>
					<input name="modelId" value="${esc(first?.defaultModel ?? "")}" placeholder="例如 deepseek-chat / claude-sonnet-5-5" />
				</label>
				<label class="ws-res-field ws-res-field-full"><span>API Base URL（官方或自定义中转）</span>
					<input name="baseUrl" type="url" value="${esc(first?.baseUrl ?? "")}" placeholder="https://api.deepseek.com" />
				</label>
				<label class="ws-res-field ws-res-field-full"><span>API Key / Token（可填多把，换行或逗号分隔自动组成轮转池）</span>
					<textarea name="secret" rows="2" placeholder="sk-...（留空则沿用环境变量或已有本机凭据）" autocomplete="new-password"></textarea>
				</label>
				<label class="ws-res-field" data-resource-target="member" hidden><span>成员 ID（小写字母开头）</span>
					<input name="memberId" placeholder="例如 relay_coder" autocomplete="off" />
				</label>
				<label class="ws-res-field" data-resource-target="member" hidden><span>成员显示名</span>
					<input name="memberName" placeholder="例如 中转编码成员" autocomplete="off" />
				</label>
				<label class="ws-res-field" data-resource-target="orchestrator"><span>网关多 Key 策略</span>
					<select name="strategy">
						<option value="rotate" selected>rotate · 缓存粘性轮转</option>
						<option value="order">order · 主备顺序容灾</option>
					</select>
				</label>
			</div>
			<label class="ws-res-check" data-resource-target="orchestrator"><input type="checkbox" name="enableBridge" checked /> 同时启用 Anthropic↔OpenAI 桥接（让 Claude Code 也能走这个 API / 中转）</label>
			<p class="ws-res-form-hint">设为总控：更新 orchestrator 并启用本地网关；添加为编码成员：新增 API 成员，默认 tools 为 read/write/edit/bash，代码区可编辑（Bash 走常见命令前缀白名单）。</p>
			<p class="ws-res-form-error" data-resource-error role="alert" hidden></p>
			<div class="ws-res-form-foot">
				<button type="button" class="ws-btn" data-resource-dialog-close>取消</button>
				<button type="submit" class="ws-btn ws-btn-primary"${state.appState?.canEditSettings ? "" : " disabled"}>保存并接入</button>
			</div>
		</form>`;
	const form = dialog.querySelector("#wsResourceForm");
	const targetEl = form.querySelector('[name="target"]');
	const presetEl = form.querySelector('[name="preset"]');
	const typeEl = form.querySelector('[name="type"]');
	const baseEl = form.querySelector('[name="baseUrl"]');
	const modelEl = form.querySelector('[name="modelId"]');
	const syncTarget = () => {
		const isMember = targetEl.value === "member";
		form.querySelectorAll('[data-resource-target="member"]').forEach((node) => { node.hidden = !isMember; });
		form.querySelectorAll('[data-resource-target="orchestrator"]').forEach((node) => { node.hidden = isMember; });
	};
	const syncPreset = () => {
		const preset = presets.find((item) => item.id === presetEl.value);
		if (!preset || preset.id === "custom") return;
		typeEl.value = preset.type === "anthropic-compatible" ? "anthropic-compatible" : "openai-compatible";
		baseEl.value = preset.baseUrl ?? "";
		modelEl.value = preset.defaultModel ?? "";
	};
	targetEl.addEventListener("change", syncTarget);
	presetEl.addEventListener("change", syncPreset);
	syncTarget();
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const errorEl = form.querySelector('[data-resource-error]');
		const submitBtn = form.querySelector('button[type="submit"]');
		errorEl.hidden = true;
		errorEl.textContent = "";
		if (submitBtn) submitBtn.disabled = true;
		try {
			const values = {
				target: targetEl.value,
				preset: presetEl.value,
				presetLabel: presets.find((item) => item.id === presetEl.value)?.label ?? presetEl.value,
				type: typeEl.value,
				baseUrl: baseEl.value,
				modelId: modelEl.value,
				secret: form.querySelector('[name="secret"]').value,
				strategy: form.querySelector('[name="strategy"]')?.value,
				enableBridge: Boolean(form.querySelector('[name="enableBridge"]')?.checked),
				memberId: form.querySelector('[name="memberId"]')?.value,
				memberName: form.querySelector('[name="memberName"]')?.value,
			};
			const request = buildResourceRequest(values);
			const result = await post(request.path, request.body);
			dialog.close();
			toast(result?.summary || request.successText);
			await ui.refreshAll?.();
		} catch (error) {
			errorEl.textContent = error instanceof Error ? error.message : String(error);
			errorEl.hidden = false;
		} finally {
			if (submitBtn) submitBtn.disabled = false;
		}
	});
}

export function openResourceDialog(presetId) {
	const dialog = $("#wsResourceDialog");
	if (!dialog) return;
	const presets = Array.isArray(state.appState?.onboardingPresets) ? state.appState.onboardingPresets : [];
	renderResourceDialog(dialog, presets);
	if (presetId) {
		const presetEl = dialog.querySelector('[name="preset"]');
		if (presetEl && [...presetEl.options].some((option) => option.value === presetId)) {
			presetEl.value = presetId;
			presetEl.dispatchEvent(new Event("change"));
		}
	}
	if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
}

export function closeResourceDialog() {
	const dialog = $("#wsResourceDialog");
	if (dialog && dialog.open) dialog.close();
}

export async function runResourceAction(action) {
	if (action === "connect") { openResourceDialog(); return; }
	if (action === "refresh") {
		await ui.refreshAll?.();
		toast("已重新扫描本机资源");
		return;
	}
	if (action === "toggle-proxy") {
		const next = !state.appState?.proxyStatus?.enabled;
		await post("/api/proxy", { enabled: next });
		toast(next ? "已启用本地网关" : "已停用本地网关");
		await ui.refreshAll?.();
		return;
	}
	if (action === "use-native") {
		const result = await post("/api/onboarding", { mode: "native", enableProxy: true });
		toast(result?.summary || "已启用本机 Claude 登录态作为总控");
		await ui.refreshAll?.();
	}
}

export async function setResourceCapture(provider, enabled) {
	if (!CAPTURE_KEYS.includes(provider)) return;
	await post("/api/proxy", { captureCli: { [provider]: Boolean(enabled) } });
	toast(`${providerLabel(provider)} ${enabled ? "已交由本地网关接管" : "已切回直连 CLI"}`);
	await ui.refreshAll?.();
}

/** 打开中转/上游目标编辑弹窗；protocol 为默认分组（未指定时可在弹窗中选择）。 */
export function openProxyTargetDialog(protocol, index, target = null) {
	const dialog = $("#wsProxyTargetDialog");
	if (!dialog) return;
	const editing = index !== undefined && index !== null;
	const selectedProtocol = ["anthropic", "openai", "gemini"].includes(protocol) ? protocol : "openai";
	const protocolOptions = [
		["openai", "OpenAI 兼容（多数中转 / DeepSeek）"],
		["anthropic", "Anthropic 协议"],
		["gemini", "Gemini 协议"],
	].map(([value, label]) => `<option value="${value}"${value === selectedProtocol ? " selected" : ""}>${label}</option>`).join("");
	dialog.innerHTML = `<div class="ws-cmd-head ws-res-dialog-head">
			<div><strong>${editing ? "编辑中转 / 上游目标" : "添加中转 / 上游目标"}</strong><span class="ws-evidence-scope mono">密钥只写入本机凭据池，不回显</span></div>
			<button type="button" class="ws-btn" data-proxy-dialog-close>关闭</button>
		</div>
		<form class="ws-res-form" id="wsProxyTargetForm" autocomplete="off">
			<div class="ws-res-form-grid">
				<label class="ws-res-field"><span>协议分组（这类 CLI 请求走哪条通道）</span>
					<select name="protocol"${editing ? " disabled" : ""}>${protocolOptions}</select>
				</label>
				<label class="ws-res-field"><span>目标名称（可选）</span>
					<input name="name" value="${esc(target?.name ?? "")}" placeholder="例如 relay-main" autocomplete="off" />
				</label>
				<label class="ws-res-field ws-res-field-full"><span>上游 Base URL</span>
					<input name="baseUrl" type="url" required value="${esc(target?.baseUrl ?? "")}" placeholder="https://api.deepseek.com" />
				</label>
				<label class="ws-res-field"><span>模型映射（可选）</span>
					<input name="model" value="${esc(target?.model ?? "")}" placeholder="例如 deepseek-chat" />
				</label>
				<label class="ws-res-field ws-res-field-full"><span>API Key（可填多把，换行或逗号分隔；${editing ? "留空保留现有 Key 池" : "仅写入本机凭据"}）</span>
					<textarea name="secret" rows="2" placeholder="${editing ? "留空保留现有 Key 池" : "sk-...（留空则沿用环境变量）"}" autocomplete="new-password"></textarea>
				</label>
			</div>
			<p class="ws-res-form-hint">目标加入该协议分组后，会按照分组策略（rotate 粘性轮转 / order 主备顺序）参与故障切换；支持多 Key 自动轮转与 429 冷却，保存后可立即点「测试」探测连通性与鉴权。</p>
			<p class="ws-res-form-error" data-proxy-error role="alert" hidden></p>
			<div class="ws-res-form-foot">
				<button type="button" class="ws-btn" data-proxy-dialog-close>取消</button>
				<button type="submit" class="ws-btn ws-btn-primary"${state.appState?.canEditSettings ? "" : " disabled"}>${editing ? "保存目标" : "添加目标"}</button>
			</div>
		</form>`;
	const form = dialog.querySelector("#wsProxyTargetForm");
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const errorEl = form.querySelector("[data-proxy-error]");
		const submitBtn = form.querySelector('button[type="submit"]');
		errorEl.hidden = true;
		errorEl.textContent = "";
		if (submitBtn) submitBtn.disabled = true;
		try {
			const request = buildProxyTargetRequest({
				action: "save-target",
				protocol: form.querySelector('[name="protocol"]').value,
				index: editing ? index : undefined,
				name: form.querySelector('[name="name"]').value,
				baseUrl: form.querySelector('[name="baseUrl"]').value,
				model: form.querySelector('[name="model"]').value,
				secret: form.querySelector('[name="secret"]').value,
			});
			const result = await post(request.path, request.body);
			dialog.close();
			toast(result.summary || (editing ? "已更新上游目标" : "已添加上游目标"));
			await ui.refreshAll?.();
		} catch (error) {
			errorEl.textContent = error instanceof Error ? error.message : String(error);
			errorEl.hidden = false;
		} finally {
			if (submitBtn) submitBtn.disabled = false;
		}
	});
	if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
}

export function closeProxyTargetDialog() {
	const dialog = $("#wsProxyTargetDialog");
	if (dialog && dialog.open) dialog.close();
}

export async function setProxyGroupStrategy(protocol, strategy) {
	const request = buildProxyTargetRequest({ action: "set-strategy", protocol, strategy });
	const result = await post(request.path, request.body);
	toast(result.summary || "分组策略已更新");
	await ui.refreshAll?.();
}

export async function removeProxyTarget(protocol, index) {
	const request = buildProxyTargetRequest({ action: "remove-target", protocol, index });
	const result = await post(request.path, request.body);
	toast(result.summary || "已删除上游目标");
	await ui.refreshAll?.();
}

/** 探测已配置上游/目标/成员/总控的连通性（只请求模型列表，不产生生成调用）。 */
export async function probeResource(key) {
	if (!state.resourceProbe) state.resourceProbe = {};
	state.resourceProbe[key] = { pending: true };
	renderResources();
	try {
		const result = await post("/api/proxy/probe", probeRequest(key));
		state.resourceProbe[key] = result.ok
			? { ok: true, pending: false, text: `${Number(result.latencyMs ?? 0)}ms${result.modelCount ? ` · ${result.modelCount} 模型` : ""}`, title: result.detail || "" }
			: { ok: false, pending: false, text: short(result.detail || "连接失败", 24), title: result.detail || "" };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		state.resourceProbe[key] = { ok: false, pending: false, text: short(message, 24), title: message };
	}
	renderResources();
}
