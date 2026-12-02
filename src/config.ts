// 读取 pi-agent.config.json，并自动找到本机 CLI 的真实入口（避开 .cmd/.ps1 外壳）。
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { validateBusinessTools, type HttpBusinessTool } from "./business-tools.ts";
import { validateMcpGrants, type McpGrant } from "./mcp-tools.ts";
import { isWorkflowProfileId, type WorkflowProfileId } from "./profiles.ts";

/** claude / codex / gemini 是本机 CLI；deepseek 是 Pi 原生的 API 成员（Pi Durable 子对话 + 内置读写工具） */
export type BuiltinAgentKind = "claude" | "codex" | "gemini" | "deepseek";
/** Stable member identity, independent of provider or execution transport. */
export type AgentId = string;
/** Compatibility alias for persisted records and existing adapters. */
export type AgentKind = AgentId;
/** 走本机 CLI 的成员 */
export const CLI_KINDS = ["claude", "codex", "gemini"] as const;

/**
 * API 成员：不需要本机装 CLI，pi-agent 直接调模型 API，在 Pi Durable 里开一个子对话，
 * 用内置的 read / write / edit / bash 工具在（隔离的）工作目录里干活。
 */
export interface ApiMemberConfig {
	mcpServers?: McpGrant[];
	httpTools?: HttpBusinessTool[];
	/** Reference into the local credential store; never the secret itself. */
	credential?: string;
	/** Explicit file/shell grants. Custom API members default to no tools. */
	tools?: ("read" | "write" | "edit" | "bash")[];
	/** openai-compatible：OpenAI Chat Completions 协议（DeepSeek 官方、各种中转站）；anthropic-compatible：Anthropic Messages 协议 */
	type: "openai-compatible" | "anthropic-compatible";
	baseUrl: string;
	/** 读取密钥的环境变量名，按顺序尝试 */
	apiKeyEnv: string[];
	/** 多 Key 轮转池（可选）：按会话粘性绑定，遇 429 自动故障切换 */
	apiKeys?: string[];
	/** 本机凭据池（~/.lemma/credentials.json 的多个 ID） */
	credentials?: string[];
	contextWindow?: number;
	maxTokens?: number;
	/** 一次派工里最多几轮工具调用 */
	maxTurns?: number;
	/**
	 * bash 工具：allowlist 只放行 bashAllow 里开头的命令（不能用 ; && | > 等串接、重定向），
	 * all 全部放行，off 不给 bash（只能读写文件）
	 */
	bash: "allowlist" | "all" | "off";
	bashAllow: string[];
}

/** 每 100 万 tokens 的美元单价，用来估算不自报花费的 CLI（Codex、Gemini）和总调度的花费 */
export interface Price {
	input: number;
	output: number;
	cacheRead?: number;
}

/** 成员可用的一个模型：总调度按任务难度从清单里挑 */
export interface ModelOption {
	id: string;
	/** economy：简单、机械的活；standard：日常默认；premium：复杂设计、疑难问题 */
	tier: "economy" | "standard" | "premium";
	/** 给总调度看的说明：适合什么任务 */
	note?: string;
	price?: Price;
}

export type CliPermissionMode = "readonly" | "workspace" | "auto";

export interface AgentConfig {
	name?: string;
	instructions?: string;
	/** code: existing worktree/check flow; none: conversation and results only. */
	workspace?: "code" | "none";
	/** CLI 权限模式：readonly 只读检查 / workspace 隔离目录放行编辑 / auto 全自动确认 */
	permissionMode?: CliPermissionMode;
	enabled: boolean;
	/** 给总调度看的角色说明 */
	description: string;
	/** 手动指定启动命令，例如 ["node", "C:/.../codex.js"]；不填则自动探测 */
	command?: string[];
	/** 追加到 CLI 的参数，例如权限/沙箱模式（模型不要写在这里，用 models / defaultModel） */
	extraArgs: string[];
	/** 总调度可以选的模型；为空时不传模型参数，用 CLI 自己的默认 */
	models: ModelOption[];
	/** 总调度没指定时用的模型；不填就用 CLI 自己的默认 */
	defaultModel?: string;
	timeoutMinutes: number;
	/** 返回给总调度的最大字符数，超出截断 */
	maxOutputChars: number;
	/** API 成员的接入方式（只有 API 成员有） */
	api?: ApiMemberConfig;
}

export interface OrchestratorConfig {
	credential?: string;
	/**
	 * anthropic-compatible：Anthropic Messages 协议（官方或中转站）
	 * openai-compatible：OpenAI Chat Completions 协议（中转站、Ollama、DeepSeek 等）
	 * builtin：pi-ai 内置 provider（如 anthropic / openai / google），读对应环境变量
	 */
	type: "anthropic-compatible" | "openai-compatible" | "builtin";
	provider?: string;
	modelId: string;
	/** 可供总控原生选择器切换的额外模型 ID；使用同一 provider、地址和凭据。 */
	modelIds?: string[];
	/** 打开总控选择器时读取当前服务的 /models 目录，不发送聊天请求。 */
	discoverModels?: boolean;
	baseUrl?: string;
	/** 读取密钥的环境变量名，按顺序尝试 */
	apiKeyEnv?: string[];
	/** 若环境变量里没有，从 ~/.claude/settings.json 的 env.ANTHROPIC_AUTH_TOKEN 读取 */
	apiKeyFromClaudeSettings?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	maxTurns?: number;
	/** 总调度模型的单价（中转站模型没有内置定价，配上才能算出总调度花了多少） */
	price?: Price;
}

export interface DockerSandboxConfig {
	/** 是否将编码成员 bash 命令放入 Docker 容器沙盒中执行（默认关闭，保持本地 worktree 原生行为） */
	enabled: boolean;
	/** 容器镜像，默认 node:22-alpine */
	image?: string;
	/** 容器网络隔离策略：默认 none（断网），按需设为 bridge */
	network?: "none" | "bridge";
	/** 单条命令超时秒数，默认 60 */
	timeoutSec?: number;
	/** 内存上限，如 1g / 512m */
	memory?: string;
	/** CPU 上限，如 1.5 */
	cpus?: string;
}

export interface IsolationConfig {
	/** 每次派工在独立的 git worktree 里干活（工作目录是 git 仓库时生效） */
	enabled: boolean;
	/** 主目录里被 git 忽略、但干活需要的目录（依赖等），用目录联接挂到 worktree 里，不复制 */
	linkDirs: string[];
	/**
	 * 依赖目录挂载方式：
	 * - "auto"（默认）：常规仓用 junction，Windows + pnpm 仓自动跳过根 node_modules junction（避免 ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH）
	 * - "junction"：强制使用目录联接
	 * - "off"：不挂载任何忽略目录
	 */
	linkMode?: "auto" | "junction" | "off";
	/** 可选 Docker 容器沙盒设置（用于隔离运行不受信任测试/构建脚本） */
	sandbox?: DockerSandboxConfig;
}

/** 角色：总调度拆任务时给每项任务定角色，派工时按角色找成员（像真人团队按岗位分工） */
export interface RoleConfig {
	name: string;
	/** 首选成员 */
	agent: AgentKind;
	/** 首选成员用的模型（不填用成员的默认） */
	model?: string;
	/** 首选成员不可用时依次尝试 */
	fallback?: AgentKind[];
	/** 这个角色负责什么 */
	note?: string;
}

export interface BudgetConfig {
	/** User-chosen estimate for parallel admission; zero disables reservations. */
	reservePerDispatchUsd?: number;
	/** 一次运行（你的一次输入）里成员花费的上限，美元；超过后不再派工。null 表示不限 */
	perRunUsd: number | null;
}

export type AutonomyCheck = { name: string; command: string; args: string[]; timeoutSeconds?: number };

export interface ProxyUpstreamConfig {
	baseUrl?: string;
	apiKeyEnv?: string[];
	apiKeys?: string[];
	credentials?: string[];
}

export interface RedactPatternConfig {
	kind: string;
	prefix?: string;
	regex?: string;
	minLength?: number;
}

export interface AnthropicBridgeConfig {
	enabled: boolean;
	baseUrl?: string;
	apiKeyEnv?: string[];
	apiKeys?: string[];
	credentials?: string[];
	modelMap?: Record<string, string>;
}

export interface ProxyGroupTargetConfig {
	name?: string;
	protocol?: "anthropic" | "openai" | "gemini";
	baseUrl: string;
	model?: string;
	apiKeyEnv?: string[];
	apiKeys?: string[];
	credentials?: string[];
}

export interface ProxyGroupConfig {
	strategy: "order" | "rotate";
	targets: ProxyGroupTargetConfig[];
}

export interface ProxyConfig {
	enabled: boolean;
	mode: "byok" | "relay";
	relay: {
		url?: string;
		tokenEnv: string[];
		credential?: string;
		routeMembers?: boolean;
	};
	captureCli: {
		claude: boolean;
		codex: boolean;
		gemini: boolean;
	};
	sticky: {
		enabled: boolean;
		ttlSeconds: number;
		cooldownSeconds: number;
	};
	redact: {
		enabled: boolean;
		action: "mask" | "warn" | "block";
		restoreInResponse: boolean;
		allowlist: string[];
		customPatterns: RedactPatternConfig[];
	};
	modelMap?: Record<string, string>;
	compactModel?: string;
	anthropicBridge?: AnthropicBridgeConfig;
	groups?: Partial<Record<"anthropic" | "openai" | "gemini", ProxyGroupConfig>>;
	upstreams: {
		anthropic: ProxyUpstreamConfig;
		openai: ProxyUpstreamConfig;
		gemini: ProxyUpstreamConfig;
	};
}

export interface AppConfig {
	/** 场景化研发档位：economy（省钱日常）、strict（严审上线）、overnight（夜间无人值守） */
	profile?: WorkflowProfileId;
	execution?: { maxConcurrent?: number; perMember?: number; perService?: number };
	/** Domain/controller guidance, shared by the terminal and web application. */
	collaboration?: { instructions: string };
	/** 命名会话的分工表目录；项目目标与规则仍从工作目录读取。 */
	projectStateDir?: string;
	autonomy: {
		enabled: boolean;
		maxRepairAttempts: number;
		resultMaxChars: number;
		checks: AutonomyCheck[];
	};
	/** 子调度：总调度把较大的子目标整块交给子负责人（Pi Durable 子对话，同模型、同派工工具，只有一层） */
	lead: { enabled: boolean };
	orchestrator: OrchestratorConfig;
	workdir: string;
	storage: string;
	/** 启动子 CLI 前要去掉的环境变量（正则） */
	stripEnv: string[];
	agents: Record<AgentKind, AgentConfig>;
	isolation: IsolationConfig;
	budget: BudgetConfig;
	roles: RoleConfig[];
	/** 终端进程内嵌的后台网页（只监听 127.0.0.1） */
	web: { enabled: boolean; port: number };
	/** API 成员 Shell 执行器与 Agent-First 环境变量策略（Windows 默认优先 PowerShell 7，避免落入 WSL） */
	shell?: ShellConfig;
	/** 本地统一模型代理网关与多 Key / 中转路由配置 */
	proxy?: ProxyConfig;
}

export interface ShellConfig {
	mode: "auto" | "pwsh" | "bash" | "custom";
	path?: string;
	agentFirstEnv?: boolean;
}

const DEFAULTS: AppConfig = {
	lead: { enabled: true },
	autonomy: { enabled: false, maxRepairAttempts: 2, resultMaxChars: 4000, checks: [] },
	shell: { mode: "auto", agentFirstEnv: true },
	orchestrator: {
		type: "anthropic-compatible",
		modelId: "claude-sonnet-5-5",
		apiKeyEnv: ["PI_ORCHESTRATOR_API_KEY"],
		apiKeyFromClaudeSettings: true,
		maxTurns: 40,
	},
	workdir: ".",
	storage: "./data/session.sqlite",
	stripEnv: ["^CLAUDECODE$", "^CLAUDE_CODE_", "^ANTHROPIC_"],
	agents: {
		claude: {
			enabled: true,
			description: "Claude Code：擅长读懂代码库、重构、写代码和文档、细致的代码审查。",
			// acceptEdits 只放行改文件；跑测试是 Bash 命令，单独放开这几类（其他命令仍会被拒绝）
			extraArgs: ["--permission-mode", "acceptEdits", "--allowedTools", "Bash(npm test:*)", "Bash(npm run:*)", "Bash(npx:*)", "Bash(node:*)", "Bash(git init:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)"],
			models: [],
			timeoutMinutes: 30,
			maxOutputChars: 20000,
		},
		codex: {
			enabled: true,
			description: "OpenAI Codex（ChatGPT）：擅长实现功能、跑命令和测试、调试报错。",
			extraArgs: ["-c", 'sandbox_mode="workspace-write"'],
			models: [],
			timeoutMinutes: 30,
			maxOutputChars: 20000,
		},
		gemini: {
			enabled: true,
			description: "Google Gemini CLI：上下文窗口大，适合通读大量文件、资料调研、给第二意见。",
			// --skip-trust：无头模式下 Gemini 拒绝在未信任的目录运行；只对本次调用生效
			extraArgs: ["--approval-mode", "auto_edit", "--skip-trust"],
			models: [],
			timeoutMinutes: 30,
			maxOutputChars: 20000,
		},
		deepseek: {
			enabled: true,
			description: "DeepSeek（API 成员，Pi 原生）：便宜，适合按清楚的设计写代码、写测试、改小 bug。",
			extraArgs: [],
			// 模型名不写死：DeepSeek 的模型名会变，在配置里填实际可用的（见 api-docs.deepseek.com）
			models: [],
			timeoutMinutes: 30,
			maxOutputChars: 20000,
			api: {
				type: "openai-compatible",
				baseUrl: "https://api.deepseek.com",
				apiKeyEnv: ["DEEPSEEK_API_KEY"],
				contextWindow: 128_000,
				maxTokens: 8192,
				maxTurns: 40,
				bash: "allowlist",
				bashAllow: [
					"npm test",
					"npm run",
					"npm run test",
					"npm run lint",
					"npm run typecheck",
					"npm run build",
					"npx tsc",
					"node",
					"node --test",
					"pnpm test",
					"yarn test",
					"pytest",
					"python -m pytest",
					"cargo test",
					"go test",
					"git init",
					"git status",
					"git diff",
					"git log",
					"ls",
					"pwd",
					"cat",
					"head",
					"tail",
					"wc",
					"grep",
					"rg",
				],
			},
		},
	},
	isolation: { enabled: true, linkDirs: ["node_modules", ".venv", "venv"] },
	budget: { perRunUsd: 3 },
	roles: [
		{ name: "架构", agent: "claude", model: "claude-opus-5-5", note: "整体方案、模块划分、跨模块的复杂改动" },
		{ name: "设计", agent: "codex", note: "接口和实现方案设计" },
		{ name: "编码", agent: "deepseek", fallback: ["gemini", "codex"], note: "按设计实现功能、写测试（DeepSeek 便宜；没配密钥时由 Gemini / Codex 顶上）" },
		{ name: "审查", agent: "claude", model: "claude-sonnet-5-5", note: "代码审查、找问题、核对验收标准" },
	],
	web: { enabled: true, port: 8787 },
	proxy: {
		enabled: false,
		mode: "byok",
		relay: { tokenEnv: ["LEMMA_RELAY_TOKEN"], routeMembers: true },
		captureCli: { claude: true, codex: true, gemini: true },
		sticky: { enabled: true, ttlSeconds: 300, cooldownSeconds: 60 },
		redact: { enabled: true, action: "mask", restoreInResponse: false, allowlist: [], customPatterns: [] },
		upstreams: {
			anthropic: { baseUrl: "https://api.anthropic.com", apiKeyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] },
			openai: { baseUrl: "https://api.openai.com", apiKeyEnv: ["OPENAI_API_KEY"] },
			gemini: { baseUrl: "https://generativelanguage.googleapis.com", apiKeyEnv: ["GEMINI_API_KEY"] },
		},
	},
};

/** 各 CLI 指定模型的参数 */
export const MODEL_FLAGS: Record<AgentKind, string[]> = {
	claude: ["--model"],
	codex: ["-m", "--model"],
	gemini: ["-m", "--model"],
	deepseek: [],
};

/** 去掉 extraArgs 里写死的模型参数，返回剩下的参数和其中的模型 */
export function splitModelArgs(kind: AgentKind, args: string[]): { rest: string[]; model?: string } {
	const flags = MODEL_FLAGS[kind] ?? [];
	const rest: string[] = [];
	let model: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		const eq = flags.find((f) => a.startsWith(`${f}=`));
		if (eq) model = a.slice(eq.length + 1);
		else if (flags.includes(a) && i + 1 < args.length) model = args[++i];
		else rest.push(a);
	}
	return { rest, model };
}

export function loadConfig(path = "pi-agent.config.json"): AppConfig {
	const file = resolve(path);
	const raw = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<AppConfig>) : {};
	return normalizeConfig(raw, file);
}

/** Validate an in-memory candidate before writing any configuration file. */
export function normalizeConfig(raw: Partial<AppConfig>, path = "pi-agent.config.json"): AppConfig {
	const file = resolve(path);
	const base = dirname(file);
	const agents: Record<AgentKind, AgentConfig> = {};
	for (const kind of new Set([...Object.keys(DEFAULTS.agents), ...Object.keys(raw.agents ?? {})])) {
		if (!/^[a-z][a-z0-9_]{0,47}$/.test(kind) || ["__proto__", "constructor", "prototype", "lead", "all", "orchestrator"].includes(kind)) throw new Error(`无效成员 ID：${kind}（使用小写字母、数字和下划线，避开系统保留名）`);
		const builtin = Object.hasOwn(DEFAULTS.agents, kind) ? DEFAULTS.agents[kind] : undefined;
		const supplied = raw.agents?.[kind];
		if (supplied !== undefined && (!supplied || typeof supplied !== "object" || Array.isArray(supplied))) throw new Error(`成员 ${kind} 需要配置对象。`);
		const merged: AgentConfig = { enabled: true, description: kind, extraArgs: [], models: [], timeoutMinutes: 30, maxOutputChars: 4000, workspace: builtin ? "code" : "none", ...builtin, ...supplied };
		if (builtin?.api || supplied?.api) {
			merged.api = { type: "openai-compatible", baseUrl: "", apiKeyEnv: [], bash: "off", bashAllow: [], ...builtin?.api, ...supplied?.api };
			if (!builtin) merged.api.tools ??= [];
		}
		if (!builtin && !merged.api) throw new Error(`自定义成员 ${kind} 需要 api 配置。`);
		if (merged.workspace === "none" && !merged.api) throw new Error(`成员 ${kind} 的 workspace=none 只适用于 API 执行方式。`);
		if (merged.api && merged.workspace === "none") merged.api.tools ??= [];
		if (!["code", "none"].includes(merged.workspace!)) throw new Error(`成员 ${kind} 的 workspace 需要 code 或 none。`);
		if (!Array.isArray(merged.models) || merged.models.some((m) => !m || typeof m.id !== "string" || !m.id.trim() || !["economy", "standard", "premium"].includes(m.tier))) throw new Error(`成员 ${kind} 的 models 需要有效模型 ID 和 tier。`);
		if (typeof merged.enabled !== "boolean" || typeof merged.description !== "string" || !Array.isArray(merged.extraArgs) || merged.extraArgs.some((arg) => typeof arg !== "string")) throw new Error(`成员 ${kind} 的开关、说明或附加参数无效。`);
		if (merged.permissionMode !== undefined && !["readonly", "workspace", "auto"].includes(merged.permissionMode)) throw new Error(`成员 ${kind} 的 permissionMode 需要为 readonly、workspace 或 auto。`);
		if (merged.defaultModel !== undefined && (typeof merged.defaultModel !== "string" || !merged.defaultModel.trim())) throw new Error(`成员 ${kind} 需要有效 defaultModel。`);
		if (!Number.isFinite(merged.timeoutMinutes) || merged.timeoutMinutes <= 0 || !Number.isSafeInteger(merged.maxOutputChars) || merged.maxOutputChars < 1) throw new Error(`成员 ${kind} 的超时和结果长度需要为正数。`);
		if (merged.api) {
			const api = merged.api;
			validateBusinessTools(api.httpTools);
			validateMcpGrants(api.mcpServers);
			const toolNames = [...(api.tools ?? []), ...(api.httpTools ?? []).map((tool) => tool.id), ...(api.mcpServers ?? []).flatMap((grant) => grant.tools.map((tool) => `mcp_${grant.id}_${tool.name}`))];
			if (new Set(toolNames).size !== toolNames.length) throw new Error("成员工具名称冲突，请调整连接或工具 ID。");
			if (api.credential !== undefined && (typeof api.credential !== "string" || !/^local-[a-f0-9-]{36}$/.test(api.credential))) throw new Error(`成员 ${kind} 的本机凭据引用无效。`);
			if (api.credentials !== undefined && (!Array.isArray(api.credentials) || api.credentials.some((c) => typeof c !== "string" || !/^local-[a-f0-9-]{36}$/.test(c)))) throw new Error(`成员 ${kind} 的本机凭据池引用无效。`);
			if (api.apiKeys !== undefined && (!Array.isArray(api.apiKeys) || api.apiKeys.some((k) => typeof k !== "string" || !k.trim()))) throw new Error(`成员 ${kind} 的 apiKeys 需要非空字符串数组。`);
			if (!["openai-compatible", "anthropic-compatible"].includes(api.type) || !["off", "allowlist", "all"].includes(api.bash)) throw new Error(`成员 ${kind} 的 API 协议或 bash 配置无效。`);
			if (!Array.isArray(api.apiKeyEnv) || api.apiKeyEnv.some((key) => typeof key !== "string" || !key.trim()) || !Array.isArray(api.bashAllow) || api.bashAllow.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error(`成员 ${kind} 的 API 凭据与命令白名单需要字符串数组。`);
			for (const [name, value] of [["maxTurns", api.maxTurns], ["maxTokens", api.maxTokens], ["contextWindow", api.contextWindow]] as const) if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error(`成员 ${kind} 的 api.${name} 需要正整数。`);
			if (api.tools !== undefined && (!Array.isArray(api.tools) || api.tools.some((name) => !["read", "write", "edit", "bash"].includes(name)))) throw new Error(`成员 ${kind} 的 api.tools 无效。`);
			let url: URL; try { url = new URL(api.baseUrl); } catch { throw new Error(`成员 ${kind} 需要有效的 api.baseUrl。`); }
			if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error(`成员 ${kind} 的 api.baseUrl 需要 HTTP(S) 地址且不包含凭据。`);
		}
		// 兼容旧配置：extraArgs 里写死的 -m/--model 当作默认模型
		const { rest, model } = splitModelArgs(kind, merged.extraArgs);
		merged.extraArgs = rest;
		merged.defaultModel ??= model;
		if (merged.api) merged.defaultModel ??= merged.models[0]?.id;
		if (merged.defaultModel && !merged.models.some((m) => m.id === merged.defaultModel)) {
			merged.models = [{ id: merged.defaultModel, tier: "standard" }, ...merged.models];
		}
		agents[kind] = merged;
	}
	const config: AppConfig = {
		...DEFAULTS,
		...raw,
		orchestrator: { ...DEFAULTS.orchestrator, ...(raw.orchestrator ?? {}) },
		agents,
		isolation: { ...DEFAULTS.isolation, ...(raw.isolation ?? {}) },
		budget: { ...DEFAULTS.budget, ...(raw.budget ?? {}) },
		autonomy: { ...DEFAULTS.autonomy, ...(raw.autonomy ?? {}) },
		lead: { ...DEFAULTS.lead, ...(raw.lead ?? {}) },
		roles: raw.roles ?? (Object.values(agents).some((member) => member.enabled && member.workspace !== "none") ? DEFAULTS.roles : []),
		web: { ...DEFAULTS.web, ...(raw.web ?? {}) },
	};
	if (config.profile !== undefined && !isWorkflowProfileId(config.profile)) {
		throw new Error(`profile 必须为 economy、strict 或 overnight（收到：${String(config.profile)}）。`);
	}
	if (config.collaboration && typeof config.collaboration.instructions !== "string") throw new Error("collaboration.instructions 需要为字符串。");
	if (config.isolation.linkMode !== undefined && config.isolation.linkMode !== "auto" && config.isolation.linkMode !== "junction" && config.isolation.linkMode !== "off") {
		throw new Error("isolation.linkMode 仅支持 auto、junction 或 off。");
	}
	if (config.isolation.sandbox?.network !== undefined && config.isolation.sandbox.network !== "none" && config.isolation.sandbox.network !== "bridge") {
		throw new Error("isolation.sandbox.network 仅支持 none 或 bridge。");
	}
	if (config.isolation.sandbox?.timeoutSec !== undefined && (!Number.isFinite(config.isolation.sandbox.timeoutSec) || config.isolation.sandbox.timeoutSec <= 0)) {
		throw new Error("isolation.sandbox.timeoutSec 需要正数秒。");
	}
	for (const value of Object.values(config.execution ?? {})) if (!Number.isSafeInteger(value) || value < 1 || value > 64) throw new Error("并发上限需要 1–64 的整数。");
	if (config.budget.reservePerDispatchUsd !== undefined && (!Number.isFinite(config.budget.reservePerDispatchUsd) || config.budget.reservePerDispatchUsd < 0)) throw new Error("派工预算预留需要非负金额。");
	if (config.budget.perRunUsd !== null && (!Number.isFinite(config.budget.perRunUsd) || config.budget.perRunUsd < 0)) throw new Error("每轮预算需要非负金额或 null。");
	for (const [id, member] of Object.entries(agents)) {
		if ((member.name !== undefined && (typeof member.name !== "string" || !member.name.trim())) || (member.instructions !== undefined && typeof member.instructions !== "string")) throw new Error(`成员 ${id} 的名称与指令需要为有效字符串。`);
	}
	if (!Array.isArray(config.roles) || config.roles.some((role) => !role || !role.name || !Object.hasOwn(agents, role.agent) || (role.fallback !== undefined && (!Array.isArray(role.fallback) || role.fallback.some((id) => !Object.hasOwn(agents, id)))))) throw new Error("roles 必须引用已配置的成员 ID。");
	config.workdir = isAbsolute(config.workdir) ? config.workdir : resolve(base, config.workdir);
	if (config.orchestrator.credential !== undefined && (typeof config.orchestrator.credential !== "string" || !/^local-[a-f0-9-]{36}$/.test(config.orchestrator.credential))) throw new Error("总控的本机凭据引用无效。");
	if (config.orchestrator.modelIds !== undefined && (!Array.isArray(config.orchestrator.modelIds) || config.orchestrator.modelIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 200))) throw new Error("orchestrator.modelIds 需要是非空模型 ID 的数组。");
	if (config.orchestrator.discoverModels !== undefined && typeof config.orchestrator.discoverModels !== "boolean") throw new Error("orchestrator.discoverModels 需要为布尔值。");
	config.storage = isAbsolute(config.storage) ? config.storage : resolve(base, config.storage);
	config.autonomy = normalizeAutonomy(config.autonomy);
	config.shell = normalizeShell(raw.shell);
	config.proxy = normalizeProxy(raw.proxy);
	return config;
}

function validateHttpUrl(value: string, label: string): string {
	let parsed: URL;
	try { parsed = new URL(value); } catch { throw new Error(`${label} 需要有效的 HTTP(S) 地址。`); }
	if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error(`${label} 需要 HTTP(S) 地址且不包含凭据。`);
	return value.replace(/\/+$/, "");
}

function normalizeProxyUpstream(raw: unknown, fallback: ProxyUpstreamConfig, label: string): ProxyUpstreamConfig {
	if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error(`${label} 需要为对象。`);
	const input = (raw ?? {}) as ProxyUpstreamConfig;
	const merged: ProxyUpstreamConfig = {
		...(fallback.baseUrl ? { baseUrl: fallback.baseUrl } : {}),
		...(fallback.apiKeyEnv ? { apiKeyEnv: [...fallback.apiKeyEnv] } : {}),
		...input,
	};
	if (merged.baseUrl !== undefined) merged.baseUrl = validateHttpUrl(merged.baseUrl, `${label}.baseUrl`);
	for (const [k, list] of [["apiKeyEnv", merged.apiKeyEnv], ["apiKeys", merged.apiKeys], ["credentials", merged.credentials]] as const) {
		if (list !== undefined && (!Array.isArray(list) || list.some((x) => typeof x !== "string" || !x.trim()))) throw new Error(`${label}.${k} 需要非空字符串数组。`);
	}
	if (merged.credentials?.some((id) => !/^local-[a-f0-9-]{36}$/.test(id))) throw new Error(`${label}.credentials 包含无效的本机凭据 ID。`);
	return merged;
}

function normalizeModelMap(raw: unknown, label: string): Record<string, string> | undefined {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} 需要为字符串映射对象。`);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (!k.trim() || typeof v !== "string" || !v.trim()) throw new Error(`${label} 的键和目标模型 ID 需要非空字符串。`);
		out[k.trim()] = v.trim();
	}
	return Object.keys(out).length ? out : undefined;
}

export function normalizeProxy(raw: unknown): ProxyConfig {
	const d = DEFAULTS.proxy!;
	if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error("proxy 需要为对象。");
	const input = (raw ?? {}) as Partial<ProxyConfig>;
	if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("proxy.enabled 需要为布尔值。");
	const mode = input.mode ?? d.mode;
	if (mode !== "byok" && mode !== "relay") throw new Error("proxy.mode 需要为 byok 或 relay。");
	const relayInput = (input.relay ?? {}) as Partial<ProxyConfig["relay"]>;
	const tokenEnv = relayInput.tokenEnv ?? d.relay.tokenEnv;
	if (!Array.isArray(tokenEnv) || tokenEnv.some((x) => typeof x !== "string" || !x.trim())) throw new Error("proxy.relay.tokenEnv 需要字符串数组。");
	if (relayInput.credential !== undefined && (typeof relayInput.credential !== "string" || !/^local-[a-f0-9-]{36}$/.test(relayInput.credential))) throw new Error("proxy.relay.credential 无效。");
	if (relayInput.routeMembers !== undefined && typeof relayInput.routeMembers !== "boolean") throw new Error("proxy.relay.routeMembers 需要为布尔值。");
	const relayUrl = relayInput.url !== undefined ? validateHttpUrl(relayInput.url, "proxy.relay.url") : undefined;
	if ((input.enabled ?? d.enabled) && mode === "relay" && !relayUrl) throw new Error("启用 relay 模式时需要配置 proxy.relay.url。");
	const cap = { ...d.captureCli, ...(input.captureCli ?? {}) };
	for (const [k, v] of Object.entries(cap)) if (typeof v !== "boolean") throw new Error(`proxy.captureCli.${k} 需要为布尔值。`);
	const sticky = { ...d.sticky, ...(input.sticky ?? {}) };
	if (typeof sticky.enabled !== "boolean" || !Number.isFinite(sticky.ttlSeconds) || sticky.ttlSeconds < 0 || !Number.isFinite(sticky.cooldownSeconds) || sticky.cooldownSeconds < 1) {
		throw new Error("proxy.sticky 配置无效（ttlSeconds 需 >= 0，cooldownSeconds 需 >= 1）。");
	}
	const redactIn = input.redact ?? ({} as Partial<ProxyConfig["redact"]>);
	const redactAction = redactIn.action ?? d.redact.action;
	if (redactAction !== "mask" && redactAction !== "warn" && redactAction !== "block") throw new Error("proxy.redact.action 需要为 mask、warn 或 block。");
	const allowlist = redactIn.allowlist ?? d.redact.allowlist;
	if (!Array.isArray(allowlist) || allowlist.some((x) => typeof x !== "string")) throw new Error("proxy.redact.allowlist 需要字符串数组。");
	const customPatterns = (redactIn.customPatterns ?? d.redact.customPatterns).map((p, idx) => {
		if (!p || typeof p !== "object" || typeof p.kind !== "string" || !/^[A-Z0-9_]{2,32}$/.test(p.kind)) throw new Error(`proxy.redact.customPatterns[${idx}].kind 需要 2–32 位大写字母/数字/下划线。`);
		if (!p.prefix && !p.regex) throw new Error(`proxy.redact.customPatterns[${idx}] 需要指定 prefix 或 regex。`);
		if (p.regex !== undefined) {
			try { new RegExp(p.regex); } catch (e) { throw new Error(`proxy.redact.customPatterns[${idx}].regex 正则无效：${e instanceof Error ? e.message : String(e)}`); }
		}
		if (p.minLength !== undefined && (!Number.isSafeInteger(p.minLength) || p.minLength < 1)) throw new Error(`proxy.redact.customPatterns[${idx}].minLength 需要正整数。`);
		return { kind: p.kind, ...(p.prefix ? { prefix: p.prefix } : {}), ...(p.regex ? { regex: p.regex } : {}), ...(p.minLength ? { minLength: p.minLength } : {}) };
	});
	const modelMap = normalizeModelMap(input.modelMap, "proxy.modelMap");
	if (input.compactModel !== undefined && (typeof input.compactModel !== "string" || !input.compactModel.trim())) throw new Error("proxy.compactModel 需要非空模型 ID。");
	let anthropicBridge: AnthropicBridgeConfig | undefined;
	if (input.anthropicBridge !== undefined) {
		if (!input.anthropicBridge || typeof input.anthropicBridge !== "object" || Array.isArray(input.anthropicBridge)) throw new Error("proxy.anthropicBridge 需要为对象。");
		if (typeof input.anthropicBridge.enabled !== "boolean") throw new Error("proxy.anthropicBridge.enabled 需要为布尔值。");
		const up = normalizeProxyUpstream(input.anthropicBridge, {}, "proxy.anthropicBridge");
		const bridgeMap = normalizeModelMap(input.anthropicBridge.modelMap, "proxy.anthropicBridge.modelMap");
		anthropicBridge = { enabled: input.anthropicBridge.enabled, ...up, ...(bridgeMap ? { modelMap: bridgeMap } : {}) };
	}
	let groups: ProxyConfig["groups"];
	if (input.groups !== undefined) {
		if (!input.groups || typeof input.groups !== "object" || Array.isArray(input.groups)) throw new Error("proxy.groups 需要为对象。");
		const outGroups: Partial<Record<"anthropic" | "openai" | "gemini", ProxyGroupConfig>> = {};
		for (const proto of ["anthropic", "openai", "gemini"] as const) {
			const g = input.groups[proto];
			if (g === undefined) continue;
			if (!g || typeof g !== "object" || Array.isArray(g)) throw new Error(`proxy.groups.${proto} 需要为对象。`);
			if (g.strategy !== "order" && g.strategy !== "rotate") throw new Error(`proxy.groups.${proto}.strategy 需要为 order 或 rotate。`);
			if (!Array.isArray(g.targets) || !g.targets.length) throw new Error(`proxy.groups.${proto}.targets 需要非空数组。`);
			outGroups[proto] = {
				strategy: g.strategy,
				targets: g.targets.map((t, idx) => {
					const label = `proxy.groups.${proto}.targets[${idx}]`;
					if (!t || typeof t !== "object" || typeof t.baseUrl !== "string") throw new Error(`${label} 需要对象及 baseUrl。`);
					if (t.protocol !== undefined && !["anthropic", "openai", "gemini"].includes(t.protocol)) throw new Error(`${label}.protocol 需要为 anthropic、openai 或 gemini。`);
					if (t.name !== undefined && (typeof t.name !== "string" || !t.name.trim())) throw new Error(`${label}.name 需要非空字符串。`);
					if (t.model !== undefined && (typeof t.model !== "string" || !t.model.trim())) throw new Error(`${label}.model 需要非空字符串。`);
					const up = normalizeProxyUpstream(t, {}, label);
					return {
						...(t.name ? { name: t.name.trim() } : {}),
						...(t.protocol ? { protocol: t.protocol } : {}),
						baseUrl: validateHttpUrl(t.baseUrl, `${label}.baseUrl`),
						...(t.model ? { model: t.model.trim() } : {}),
						...(up.apiKeyEnv ? { apiKeyEnv: up.apiKeyEnv } : {}),
						...(up.apiKeys ? { apiKeys: up.apiKeys } : {}),
						...(up.credentials ? { credentials: up.credentials } : {}),
					};
				}),
			};
		}
		if (Object.keys(outGroups).length) groups = outGroups;
	}
	const upIn = (input.upstreams ?? {}) as Partial<ProxyConfig["upstreams"]>;
	return {
		enabled: input.enabled ?? d.enabled,
		mode,
		relay: {
			...(relayUrl ? { url: relayUrl } : {}),
			tokenEnv: [...tokenEnv],
			...(relayInput.credential ? { credential: relayInput.credential } : {}),
			routeMembers: relayInput.routeMembers ?? d.relay.routeMembers,
		},
		captureCli: cap,
		sticky,
		redact: {
			enabled: redactIn.enabled ?? d.redact.enabled,
			action: redactAction,
			restoreInResponse: redactIn.restoreInResponse ?? d.redact.restoreInResponse,
			allowlist: [...allowlist],
			customPatterns,
		},
		...(modelMap ? { modelMap } : {}),
		...(input.compactModel ? { compactModel: input.compactModel.trim() } : {}),
		...(anthropicBridge ? { anthropicBridge } : {}),
		...(groups ? { groups } : {}),
		upstreams: {
			anthropic: normalizeProxyUpstream(upIn.anthropic, d.upstreams.anthropic, "proxy.upstreams.anthropic"),
			openai: normalizeProxyUpstream(upIn.openai, d.upstreams.openai, "proxy.upstreams.openai"),
			gemini: normalizeProxyUpstream(upIn.gemini, d.upstreams.gemini, "proxy.upstreams.gemini"),
		},
	};
}

export function normalizeAutonomy(raw: unknown): AppConfig["autonomy"] {
	if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error("autonomy 需要为对象。");
	const input = (raw ?? {}) as Partial<AppConfig["autonomy"]>;
	if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("autonomy.enabled 需要为布尔值。");
	if (input.checks !== undefined && !Array.isArray(input.checks)) throw new Error("autonomy.checks 需要为数组。");
	const autonomy: AppConfig["autonomy"] = {
		enabled: input.enabled ?? DEFAULTS.autonomy.enabled,
		maxRepairAttempts: input.maxRepairAttempts ?? DEFAULTS.autonomy.maxRepairAttempts,
		resultMaxChars: input.resultMaxChars ?? DEFAULTS.autonomy.resultMaxChars,
		checks: (input.checks ?? DEFAULTS.autonomy.checks).map((check) => {
			if (!check || typeof check !== "object" || typeof check.name !== "string" || !check.name.trim() || typeof check.command !== "string" || !check.command.trim() || !Array.isArray(check.args) || check.args.some((a) => typeof a !== "string")) {
				throw new Error("autonomy.checks 需要 name、command 和 args 字符串数组。");
			}
			if (check.timeoutSeconds !== undefined && (!Number.isFinite(check.timeoutSeconds) || check.timeoutSeconds <= 0 || check.timeoutSeconds > 1800)) {
				throw new Error("验收超时需要大于 0 且不超过 1800 秒。");
			}
			return { name: check.name.trim(), command: check.command.trim(), args: [...check.args], ...(check.timeoutSeconds !== undefined ? { timeoutSeconds: check.timeoutSeconds } : {}) };
		}),
	};
	if (!Number.isInteger(autonomy.maxRepairAttempts) || autonomy.maxRepairAttempts < 0 || autonomy.maxRepairAttempts > 3) throw new Error("autonomy.maxRepairAttempts 需要是 0–3 的整数。");
	if (!Number.isInteger(autonomy.resultMaxChars) || autonomy.resultMaxChars < 500 || autonomy.resultMaxChars > 20_000) throw new Error("autonomy.resultMaxChars 需要是 500–20000 的整数。");
	return autonomy;
}

export function normalizeShell(raw: unknown): ShellConfig {
	if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new Error("shell 需要为对象。");
	const input = (raw ?? {}) as Partial<ShellConfig>;
	const mode = input.mode ?? DEFAULTS.shell!.mode;
	if (mode !== "auto" && mode !== "pwsh" && mode !== "bash" && mode !== "custom") {
		throw new Error(`shell.mode 仅支持 auto、pwsh、bash 或 custom（收到：${String(mode)}）。`);
	}
	if (input.path !== undefined && (typeof input.path !== "string" || !input.path.trim())) {
		throw new Error("shell.path 需要非空字符串。");
	}
	if (mode === "custom" && !input.path?.trim()) {
		throw new Error("shell.mode 为 custom 时必须配置 shell.path。");
	}
	if (input.agentFirstEnv !== undefined && typeof input.agentFirstEnv !== "boolean") {
		throw new Error("shell.agentFirstEnv 需要为布尔值。");
	}
	return {
		mode,
		...(input.path?.trim() ? { path: input.path.trim() } : {}),
		agentFirstEnv: input.agentFirstEnv ?? DEFAULTS.shell!.agentFirstEnv,
	};
}

/** Windows 下探测 PowerShell 7 优先路径，避开 WSL bash.exe */
export function resolveWindowsPwshCandidates(configuredPath?: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const out: string[] = [];
	const pushUnique = (item: string | undefined) => {
		const trimmed = item?.trim();
		if (trimmed && !out.includes(trimmed)) out.push(trimmed);
	};
	pushUnique(configuredPath);
	const localPwsh = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "PowerShell", "7", "pwsh.exe") : undefined;
	for (const candidate of [env.LEMMA_PWSH_PATH, localPwsh, "C:\\Program Files\\PowerShell\\7\\pwsh.exe"]) {
		const trimmed = candidate?.trim();
		if (trimmed && existsSync(trimmed)) pushUnique(trimmed);
	}
	pushUnique("pwsh");
	pushUnique("powershell");
	return out;
}

function sameRepoPath(a: string, b: string): boolean {
	const left = resolve(a), right = resolve(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function repoRootSync(dir: string): string {
	let cur = resolve(dir);
	while (true) {
		if (existsSync(join(cur, ".git"))) return cur;
		const parent = dirname(cur);
		if (parent === cur) return resolve(dir);
		cur = parent;
	}
}

export function sameConfigRepoRoot(targetRoot: string, config: Pick<AppConfig, "workdir">): boolean {
	return sameRepoPath(repoRootSync(targetRoot), repoRootSync(config.workdir));
}

export function autonomyChecksForRoot(targetRoot: string, config: Pick<AppConfig, "workdir" | "autonomy">): AutonomyCheck[] {
	const resolvedTarget = repoRootSync(targetRoot);
	if (sameRepoPath(resolvedTarget, repoRootSync(config.workdir))) return config.autonomy.checks;
	const targetConfigPath = join(resolvedTarget, "pi-agent.config.json");
	if (!existsSync(targetConfigPath)) return [];
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(readFileSync(targetConfigPath, "utf8")) as Record<string, unknown>;
	} catch (error) {
		throw new Error(`目标仓库 ${targetConfigPath} 解析失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const rawAutonomy = parsed?.autonomy as Record<string, unknown> | undefined;
	if (rawAutonomy && rawAutonomy.enabled === false) return [];
	return normalizeAutonomy(rawAutonomy).checks;
}

let npmRootCache: string | undefined;
function npmGlobalRoot(): string | undefined {
	if (npmRootCache !== undefined) return npmRootCache;
	const guess = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules") : undefined;
	if (guess && existsSync(guess)) return (npmRootCache = guess);
	try {
		npmRootCache = execSync("npm root -g", { encoding: "utf8", windowsHide: true }).trim();
	} catch {
		npmRootCache = "";
	}
	return npmRootCache || undefined;
}

const NPM_PACKAGES: Partial<Record<AgentKind, { pkg: string; bin: string }>> = {
	claude: { pkg: "@anthropic-ai/claude-code", bin: "claude" },
	codex: { pkg: "@openai/codex", bin: "codex" },
	gemini: { pkg: "@google/gemini-cli", bin: "gemini" },
};

function isRunnableEntry(entry: string): boolean {
	if (process.platform !== "win32" || !/\.exe$/i.test(entry)) return true;
	let fd: number | undefined;
	try {
		fd = openSync(entry, "r");
		const header = Buffer.alloc(2);
		return readSync(fd, header, 0, 2, 0) === 2 && header[0] === 0x4d && header[1] === 0x5a;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** 返回 [可执行文件, ...前置参数]；找不到或二进制未安装完整返回 undefined */
export function resolveCommand(kind: AgentKind, agent: AgentConfig): string[] | undefined {
	if (agent.api) return undefined; // API 成员不需要 CLI
	if (agent.command && agent.command.length > 0) return agent.command;
	const npm = NPM_PACKAGES[kind];
	if (!npm) return undefined;
	const root = npmGlobalRoot();
	if (!root) return undefined;
	const { pkg, bin } = npm;
	const pkgDir = join(root, ...pkg.split("/"));
	const pkgJson = join(pkgDir, "package.json");
	if (!existsSync(pkgJson)) return undefined;
	const meta = JSON.parse(readFileSync(pkgJson, "utf8")) as { bin?: string | Record<string, string> };
	const rel = typeof meta.bin === "string" ? meta.bin : meta.bin?.[bin];
	if (!rel) return undefined;
	const entry = join(pkgDir, rel);
	if (!existsSync(entry)) return undefined;
	if (/\.(c|m)?js$/i.test(entry)) return [process.execPath, entry];
	if (!isRunnableEntry(entry)) return undefined;
	return [entry];
}

/** 读取 ~/.claude/settings.json 里 Claude CLI 用的中转站地址和 token（不打印） */
export function claudeSettingsEnv(): { baseUrl?: string; token?: string; error?: string } {
	const file = join(homedir(), ".claude", "settings.json");
	if (!existsSync(file)) return {};
	try {
		const env = (JSON.parse(readFileSync(file, "utf8")) as { env?: Record<string, string> }).env ?? {};
		return { baseUrl: env.ANTHROPIC_BASE_URL, token: env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}
