import { createInterface } from "node:readline";
import { discoverLocalAccounts, type DiscoveredAccount } from "./account-discovery.ts";
import { type AppConfig, type Price, type ProxyConfig } from "./config.ts";
import { saveCredential } from "./credentials.ts";
import { orchestratorKeyWarning } from "./models.ts";
import type { SettingsDraft } from "./settings.ts";

export interface OnboardingPreset {
	id: "deepseek" | "anthropic" | "openai" | "glm" | "kimi" | "custom";
	label: string;
	type: "openai-compatible" | "anthropic-compatible";
	protocol: "openai" | "anthropic";
	baseUrl: string;
	defaultModel: string;
	compactModel?: string;
	apiKeyEnv?: string[];
	price?: Price;
}

export const ONBOARDING_PRESETS: OnboardingPreset[] = [
	{
		id: "deepseek",
		label: "DeepSeek（官方推荐 · 高性价比编码）",
		type: "openai-compatible",
		protocol: "openai",
		baseUrl: "https://api.deepseek.com",
		defaultModel: "deepseek-chat",
		compactModel: "deepseek-chat",
		apiKeyEnv: ["DEEPSEEK_API_KEY", "PI_ORCHESTRATOR_API_KEY"],
		price: { input: 0.27, output: 1.1, cacheRead: 0.07 },
	},
	{
		id: "anthropic",
		label: "Anthropic Claude",
		type: "anthropic-compatible",
		protocol: "anthropic",
		baseUrl: "https://api.anthropic.com",
		defaultModel: "claude-sonnet-5-5",
		compactModel: "claude-haiku-5-5",
		apiKeyEnv: ["ANTHROPIC_API_KEY", "PI_ORCHESTRATOR_API_KEY"],
		price: { input: 3, output: 15, cacheRead: 0.3 },
	},
	{
		id: "openai",
		label: "OpenAI (GPT / Codex)",
		type: "openai-compatible",
		protocol: "openai",
		baseUrl: "https://api.openai.com/v1",
		defaultModel: "gpt-4.1",
		compactModel: "gpt-4.1-mini",
		apiKeyEnv: ["OPENAI_API_KEY", "PI_ORCHESTRATOR_API_KEY"],
		price: { input: 2, output: 8, cacheRead: 0.5 },
	},
	{
		id: "glm",
		label: "智谱 GLM Coding Plan",
		type: "openai-compatible",
		protocol: "openai",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		defaultModel: "glm-5.3",
		compactModel: "glm-5.3-flash",
		apiKeyEnv: ["ZHIPU_API_KEY", "GLM_API_KEY", "PI_ORCHESTRATOR_API_KEY"],
	},
	{
		id: "kimi",
		label: "Kimi / Moonshot",
		type: "openai-compatible",
		protocol: "openai",
		baseUrl: "https://api.moonshot.cn/v1",
		defaultModel: "kimi-k2.5",
		compactModel: "moonshot-v1-8k",
		apiKeyEnv: ["MOONSHOT_API_KEY", "KIMI_API_KEY", "PI_ORCHESTRATOR_API_KEY"],
	},
	{
		id: "custom",
		label: "自定义 OpenAI / Anthropic 兼容中转站",
		type: "openai-compatible",
		protocol: "openai",
		baseUrl: "",
		defaultModel: "",
		apiKeyEnv: ["PI_ORCHESTRATOR_API_KEY"],
	},
];

export interface OnboardingPlanInput {
	mode: "native" | "byok" | "relay";
	preset?: string;
	type?: "anthropic-compatible" | "openai-compatible";
	baseUrl?: string;
	modelId?: string;
	/** 支持逗号或换行分隔多把 Key，自动落盘 ~/.lemma/credentials.json 组成轮转池 */
	secret?: string;
	relayUrl?: string;
	strategy?: "order" | "rotate";
	enableBridge?: boolean;
	enableProxy?: boolean;
	redactAction?: "mask" | "warn" | "block";
	compactModel?: string;
	perRunUsd?: number | null;
}

function splitSecretList(raw: string | undefined): string[] {
	if (!raw?.trim()) return [];
	return [...new Set(raw.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean))];
}

function resolvePreset(id: string | undefined): OnboardingPreset {
	return ONBOARDING_PRESETS.find((p) => p.id === id) ?? ONBOARDING_PRESETS[0]!;
}

export function applyOnboardingPlan(
	draft: SettingsDraft,
	current: AppConfig,
	input: OnboardingPlanInput,
): { next: AppConfig; summary: string } {
	if (!["native", "byok", "relay"].includes(input.mode)) {
		throw new Error("onboarding mode 需要为 native、byok 或 relay。");
	}
	const redactAction = input.redactAction ?? current.proxy?.redact.action ?? "mask";
	if (!["mask", "warn", "block"].includes(redactAction)) throw new Error("脱敏策略需要为 mask、warn 或 block。");
	const strategy = input.strategy ?? "rotate";
	if (strategy !== "order" && strategy !== "rotate") throw new Error("路由策略需要为 order 或 rotate。");

	const secrets = splitSecretList(input.secret);
	const credIds = secrets.map((s) => saveCredential(s));
	let summary = "";

	const next = draft.apply((raw) => {
		const rawOrch = (raw.orchestrator ?? { ...current.orchestrator }) as AppConfig["orchestrator"];
		const rawAgents = (raw.agents ?? { ...current.agents }) as AppConfig["agents"];
		const rawProxy = ((raw.proxy ?? current.proxy ?? {}) as Partial<ProxyConfig>);
		const rawBudget = (raw.budget ?? { ...current.budget }) as AppConfig["budget"];

		if (input.perRunUsd !== undefined) rawBudget.perRunUsd = input.perRunUsd;

		if (input.mode === "native") {
			raw.orchestrator = { ...rawOrch, apiKeyFromClaudeSettings: true };
			raw.proxy = {
				...(current.proxy!),
				...rawProxy,
				enabled: input.enableProxy ?? true,
				mode: "byok",
				redact: { ...(current.proxy!.redact), ...(rawProxy.redact ?? {}), enabled: true, action: redactAction },
			};
			summary = "已保留本机已有登录态/凭据并启用本地网关脱敏";
		} else if (input.mode === "relay") {
			const relayUrl = input.relayUrl?.trim().replace(/\/+$/, "");
			if (!relayUrl) throw new Error("托管中转模式需要填写云端 Relay 地址（relayUrl）。");
			const type = input.type ?? current.orchestrator.type ?? "anthropic-compatible";
			const effectiveType = type === "builtin" ? "anthropic-compatible" : type;
			const targetBase = `${relayUrl}/${effectiveType === "openai-compatible" ? "openai" : "anthropic"}`;
			const sameEndpoint =
				current.orchestrator.type === effectiveType &&
				(current.orchestrator.baseUrl ?? "").replace(/\/+$/, "") === targetBase;
			const modelId = input.modelId?.trim() || (effectiveType === "anthropic-compatible" ? "claude-sonnet-5-5" : "gpt-4.1");
			const cred = credIds[0] ?? current.proxy?.relay.credential ?? (sameEndpoint ? current.orchestrator.credential : undefined);
			const nextOrch: AppConfig["orchestrator"] = {
				...rawOrch,
				type: effectiveType,
				baseUrl: targetBase,
				modelId,
				apiKeyFromClaudeSettings: false,
				apiKeyEnv: cred ? [] : ["LEMMA_RELAY_TOKEN", "PI_ORCHESTRATOR_API_KEY"],
			};
			if (cred) nextOrch.credential = cred;
			else delete nextOrch.credential;
			raw.orchestrator = nextOrch;
			raw.proxy = {
				...(current.proxy!),
				...rawProxy,
				enabled: input.enableProxy ?? true,
				mode: "relay",
				relay: {
					url: relayUrl,
					tokenEnv: rawProxy.relay?.tokenEnv ?? ["LEMMA_RELAY_TOKEN"],
					...(cred ? { credential: cred } : {}),
					routeMembers: true,
				},
				redact: { ...(current.proxy!.redact), ...(rawProxy.redact ?? {}), enabled: true, action: redactAction },
			};
			summary = `已接入云端托管平台（${relayUrl}），全部成员统一走 Relay 结算`;
		} else {
			const preset = resolvePreset(input.preset);
			const type = input.type ?? preset.type;
			const baseUrl = (input.baseUrl?.trim() || preset.baseUrl).replace(/\/+$/, "");
			if (!baseUrl) throw new Error("请填写服务商 API Base URL。");
			const modelId = input.modelId?.trim() || preset.defaultModel;
			if (!modelId) throw new Error("请填写默认模型 ID。");
			const protocol = type === "anthropic-compatible" ? "anthropic" : "openai";
			const sameEndpoint =
				current.orchestrator.type === type &&
				(current.orchestrator.baseUrl ?? "").replace(/\/+$/, "") === baseUrl;
			const primaryCred = credIds[0] ?? (sameEndpoint ? current.orchestrator.credential : undefined);

			const nextOrch: AppConfig["orchestrator"] = {
				...rawOrch,
				type,
				baseUrl,
				modelId,
				apiKeyFromClaudeSettings: type === "anthropic-compatible" && credIds.length === 0 ? Boolean(rawOrch.apiKeyFromClaudeSettings) : false,
				apiKeyEnv: credIds.length > 0 ? [] : (preset.apiKeyEnv ?? ["PI_ORCHESTRATOR_API_KEY"]),
				...(preset.price ? { price: preset.price } : {}),
			};
			if (primaryCred) nextOrch.credential = primaryCred;
			else delete nextOrch.credential;
			raw.orchestrator = nextOrch;

			const prevUpstreams = rawProxy.upstreams ?? current.proxy!.upstreams;
			const nextUpstreams = {
				...prevUpstreams,
				[protocol]: {
					...prevUpstreams[protocol],
					baseUrl,
					...(credIds.length ? { credentials: credIds } : {}),
				},
			};

			const bridgeEnabled = Boolean(input.enableBridge && type === "openai-compatible");
			const compactModel = input.compactModel?.trim() || preset.compactModel;
			const existingGroups = rawProxy.groups ?? {};
			const targetGroup = {
				strategy,
				targets: [
					{
						name: preset.id,
						protocol,
						baseUrl,
						model: modelId,
						...(credIds.length ? { credentials: credIds } : { apiKeyEnv: prevUpstreams[protocol]?.apiKeyEnv }),
					},
				],
			} as const;

			raw.proxy = {
				...(current.proxy!),
				...rawProxy,
				enabled: input.enableProxy ?? true,
				mode: "byok",
				redact: { ...(current.proxy!.redact), ...(rawProxy.redact ?? {}), enabled: true, action: redactAction },
				...(compactModel ? { compactModel } : {}),
				upstreams: nextUpstreams,
				groups: {
					...existingGroups,
					[protocol]: targetGroup,
					...(bridgeEnabled
						? {
								anthropic: {
									strategy,
									targets: [
										{
											name: `${preset.id}-bridge`,
											protocol: "openai",
											baseUrl,
											model: modelId,
											...(credIds.length ? { credentials: credIds } : { apiKeyEnv: prevUpstreams.openai?.apiKeyEnv }),
										},
									],
								},
							}
						: {}),
				},
				...(bridgeEnabled
					? {
							anthropicBridge: {
								enabled: true,
								baseUrl,
								...(credIds.length ? { credentials: credIds } : {}),
								modelMap: {
									"claude-sonnet-5-5": modelId,
									"claude-opus-5-5": modelId,
									"claude-haiku-5-5": compactModel ?? modelId,
								},
							},
						}
					: {}),
			};

			// 同步启用 API 编程成员（如 DeepSeek），使开箱即有总控 + 编程成员协同
			if (type === "openai-compatible" && rawAgents.deepseek?.api) {
				rawAgents.deepseek = {
					...rawAgents.deepseek,
					enabled: true,
					defaultModel: modelId,
					models: rawAgents.deepseek.models?.length
						? rawAgents.deepseek.models
						: [{ id: modelId, tier: "standard", ...(preset.price ? { price: preset.price } : {}) }],
					api: {
						...rawAgents.deepseek.api,
						baseUrl,
						...(credIds.length ? { credentials: credIds } : {}),
					},
				};
				raw.agents = rawAgents;
			}
			summary = `已配置 ${preset.label}（${modelId}）· 网关${strategy === "order" ? "主备容灾" : "粘性轮转"}${credIds.length > 1 ? `（${credIds.length} Key 池）` : ""}${bridgeEnabled ? " + Claude 桥接" : ""}`;
		}

		raw.budget = rawBudget;
	});

	return { next, summary };
}

export function needsFirstRunOnboarding(config: AppConfig, flags: Set<string>): boolean {
	if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
	if (flags.has("--no-onboarding") || process.env.CI || process.env.LEMMA_NO_ONBOARDING === "1") return false;
	return Boolean(orchestratorKeyWarning(config.orchestrator));
}

function formatAccountLine(a: DiscoveredAccount): string {
	const icon = a.detected ? "●" : "○";
	return `  ${icon} ${a.provider.padEnd(9)} ${a.detected ? `${a.authMode}${a.keyCount > 1 ? ` ×${a.keyCount}` : ""} · ${a.source}` : "未检测到"}`;
}

export function createBootPrompter(): {
	question(title: string, secret?: boolean): Promise<string>;
	close(): void;
} {
	const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
	return {
		question(title: string) {
			return new Promise((resolve) => rl.question(`${title}: `, (ans) => resolve(ans.trim())));
		},
		close() {
			rl.close();
		},
	};
}

export interface OnboardingSelectOption {
	value: string;
	label: string;
	description?: string;
}

export async function runTerminalOnboarding(deps: {
	config: AppConfig;
	draftFactory: () => SettingsDraft;
	ask: (prompt: { title: string; value?: string; secret?: boolean }) => Promise<string>;
	select?: (options: {
		title: string;
		lines?: string[];
		items: OnboardingSelectOption[];
		hint?: string;
	}) => Promise<string | undefined>;
	commit: (draft: SettingsDraft, next: AppConfig, controller: boolean) => Promise<void>;
	log: (line: string) => void;
}): Promise<boolean> {
	const { config, draftFactory, ask, select, commit, log } = deps;
	const discovered = discoverLocalAccounts(config);
	const scanLines = discovered.length
		? ["本机已有方案扫描结果：", ...discovered.map(formatAccountLine)]
		: undefined;
	const requireSelect = async (options: {
		title: string;
		lines?: string[];
		items: OnboardingSelectOption[];
		hint?: string;
	}): Promise<string> => {
		const picked = await select!(options);
		if (picked === undefined) throw new Error("配置已取消，未保存。");
		return picked;
	};

	let modeChoice: "byok" | "relay" | "native";
	if (select) {
		const picked = await select({
			title: "欢迎使用 Lemma · 引理 — 请选择接入方式",
			lines: scanLines,
			items: [
				{ value: "byok", label: "自带 API Key / Coding Plan（推荐）", description: "支持多 Key 防 429 粘性轮转池" },
				{ value: "relay", label: "云端托管平台（Hosted Relay）", description: "单一 Token 驱动全团队" },
				{ value: "native", label: "复用本机已有 CLI / 环境变量", description: "保留现有登录态并启用本地网关脱敏" },
				{ value: "skip", label: "暂不配置，稍后再说", description: "随时可输入 /onboarding 或 /setup" },
			],
		});
		if (!picked || picked === "skip") {
			log("已跳过引导；随时可输入 /onboarding 或 /setup 进行配置。");
			return false;
		}
		modeChoice = picked as "byok" | "relay" | "native";
	} else {
		log("\n欢迎使用 Lemma · 引理（多 Agent 编码协同 + 本地统一代理网关）");
		if (discovered.length) {
			log("本机已有方案扫描结果：");
			for (const item of discovered) log(formatAccountLine(item));
		}
		log("\n请选择接入方式（直接回车跳过本次引导）：");
		log("  1) 自带 API Key / Coding Plan（支持粘贴多 Key 组成防 429 粘性轮转池，推荐）");
		log("  2) 接入云端托管平台（Hosted Relay，单一 Token 驱动全团队）");
		log("  3) 复用本机已有 CLI 登录态 / 环境变量并仅启用本地网关脱敏");
		const raw = (await ask({ title: "输入选项 [1/2/3，留空跳过]" })).trim();
		if (!raw) {
			log("已跳过引导；随时可输入 /onboarding 或 /setup 进行配置。");
			return false;
		}
		modeChoice = raw === "2" ? "relay" : raw === "3" ? "native" : "byok";
	}

	const askRedact = async (): Promise<"mask" | "warn" | "block"> => {
		if (select) {
			const picked = await requireSelect({
				title: "选择出站敏感信息脱敏策略",
				items: [
					{ value: "mask", label: "mask · 自动打码脱敏（推荐）", description: "发现密钥/Token 后替换为占位符再出站" },
					{ value: "warn", label: "warn · 仅告警放行", description: "记录脱敏警告但不改动请求内容" },
					{ value: "block", label: "block · 直接阻断出站", description: "检测到敏感信息时拒绝转发请求" },
				],
			});
			return picked === "warn" || picked === "block" ? picked : "mask";
		}
		const redactChoice = (await ask({ title: "出站敏感信息脱敏策略 [mask/warn/block，默认 mask]", value: "mask" })).trim().toLowerCase();
		return redactChoice === "warn" || redactChoice === "block" ? redactChoice : "mask";
	};

	let plan: OnboardingPlanInput;
	if (modeChoice === "relay") {
		const relayUrl = (await ask({ title: "云端 Relay 地址（例如 https://relay.example.com）" })).trim();
		if (!relayUrl) throw new Error("未填写 Relay 地址，已取消引导。");
		const secret = await ask({ title: "输入平台 Token（隐藏输入，将存入 ~/.lemma/credentials.json）", secret: true });
		const modelId = (await ask({ title: "总控默认模型 ID（留空默认 claude-sonnet-5-5）", value: "claude-sonnet-5-5" })).trim();
		plan = {
			mode: "relay",
			relayUrl,
			secret,
			modelId: modelId || "claude-sonnet-5-5",
			redactAction: await askRedact(),
			enableProxy: true,
		};
	} else if (modeChoice === "native") {
		plan = {
			mode: "native",
			enableProxy: true,
			redactAction: await askRedact(),
		};
	} else {
		let preset: OnboardingPreset;
		if (select) {
			const presetId = await requireSelect({
				title: "选择模型 / Coding Plan 服务商",
				items: ONBOARDING_PRESETS.map((p) => ({
					value: p.id,
					label: p.label,
					description: p.defaultModel ? `${p.defaultModel} · ${p.baseUrl}` : "自定义地址与模型",
				})),
			});
			preset = resolvePreset(presetId);
		} else {
			log("\n可选预设厂商：");
			ONBOARDING_PRESETS.forEach((p, idx) => log(`  ${idx + 1}) ${p.label}`));
			const presetRaw = (await ask({ title: "选择预设编号 [1-6，默认 1 DeepSeek]", value: "1" })).trim();
			const idx = Math.max(0, Math.min(ONBOARDING_PRESETS.length - 1, (Number(presetRaw) || 1) - 1));
			preset = ONBOARDING_PRESETS[idx]!;
		}

		const baseUrl = preset.id === "custom" ? (await ask({ title: "填写 API Base URL" })).trim() : preset.baseUrl;
		const modelId = (await ask({ title: `默认模型 ID${preset.defaultModel ? `（默认 ${preset.defaultModel}）` : ""}`, value: preset.defaultModel })).trim() || preset.defaultModel;
		const secret = await ask({ title: "输入 API Key（支持逗号分隔多把 Key 组成防 429 池，隐藏输入）", secret: true });

		let strategy: "order" | "rotate";
		if (select) {
			const picked = await requireSelect({
				title: "选择多通道 / 多 Key 路由策略",
				items: [
					{ value: "rotate", label: "rotate · 粘性轮转（推荐）", description: "按会话哈希绑定通道，遇到 429 自动切换并冷却" },
					{ value: "order", label: "order · 主备容灾", description: "优先主通道，故障时按序降级到备用通道" },
				],
			});
			strategy = picked === "order" ? "order" : "rotate";
		} else {
			const strategyRaw = (await ask({ title: "多通道/多 Key 路由策略：rotate（粘性轮转） / order（主备容灾）[默认 rotate]", value: "rotate" })).trim().toLowerCase();
			strategy = strategyRaw === "order" ? "order" : "rotate";
		}

		const hasClaudeCli = discovered.some((a) => a.provider === "claude");
		let enableBridge = false;
		if (preset.type === "openai-compatible" && hasClaudeCli) {
			if (select) {
				const br = await requireSelect({
					title: "检测到本机有 Claude CLI：是否启用轻量协议桥接？",
					lines: ["启用后，可用当前 OpenAI 兼容 API 直接驱动本机 Claude CLI 成员"],
					items: [
						{ value: "no", label: "暂不启用", description: "Claude CLI 保留原有登录态" },
						{ value: "yes", label: "启用协议桥接", description: "由本地代理将 Anthropic 请求转为 OpenAI 兼容格式" },
					],
				});
				enableBridge = br === "yes";
			} else {
				const br = (await ask({ title: "检测到本机有 Claude CLI：是否启用轻量协议桥接以该 API 驱动 Claude CLI？[y/N]", value: "n" })).trim().toLowerCase();
				enableBridge = br === "y" || br === "yes";
			}
		}

		plan = {
			mode: "byok",
			preset: preset.id,
			type: preset.type,
			baseUrl,
			modelId,
			secret,
			strategy,
			enableBridge,
			enableProxy: true,
			redactAction: await askRedact(),
		};
	}

	const draft = draftFactory();
	const { next, summary } = applyOnboardingPlan(draft, config, plan);
	await commit(draft, next, true);
	log(`✓ 初始化完成：${summary}`);
	log("你可以直接尝试输入：");
	log("  • 帮我梳理当前仓库的整体架构和核心模块");
	log("  • 给关键模块补齐单元测试并运行验证");
	log("  • /agents 查看可用成员 · /web 查看本地后台观测面板");
	return true;
}
