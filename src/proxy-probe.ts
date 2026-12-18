import type { AppConfig } from "./config.ts";
import { readCredential } from "./credentials.ts";
import { resolveKeyPool } from "./proxy.ts";
import { memberKey } from "./api-member.ts";

export type ProbeProtocol = "anthropic" | "openai" | "gemini";

export interface ProbeInput {
	kind?: string;
	protocol?: string;
	index?: number;
	member?: string;
	/** 仅用于对未保存端点做临时探测；不会写入配置或日志 */
	baseUrl?: string;
	type?: string;
	secret?: string;
	model?: string;
}

export interface ProbeResult {
	ok: boolean;
	status?: number;
	latencyMs: number;
	endpoint: string;
	models?: string[];
	modelCount?: number;
	detail: string;
}

interface ResolvedProbe {
	protocol: ProbeProtocol;
	baseUrl: string;
	key?: string;
	label: string;
}

function toProtocol(value: string | undefined): ProbeProtocol | undefined {
	if (value === "anthropic" || value === "openai" || value === "gemini") return value;
	if (value === "anthropic-compatible") return "anthropic";
	if (value === "openai-compatible") return "openai";
	if (value === "gemini-compatible") return "gemini";
	return undefined;
}

function normalizeBaseUrl(raw: string): string {
	const text = raw.trim().replace(/\/+$/, "");
	let url: URL;
	try { url = new URL(text); } catch { throw new Error("Base URL 需要是有效的 http/https 地址。"); }
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Base URL 仅支持 http/https 地址。");
	if (url.username || url.password) throw new Error("Base URL 不能包含用户名或密码。");
	return text;
}

function firstEnv(names: string[] | undefined): string | undefined {
	for (const name of names ?? []) {
		const value = process.env[name]?.trim();
		if (value) return value.split(/[\r\n,;]+/)[0]?.trim();
	}
	return undefined;
}

/** 解析探测目标（总控/上游/分组目标/API 成员/临时端点），只读配置，不写入。 */
export function resolveProbeTarget(config: AppConfig, input: ProbeInput): ResolvedProbe {
	const kind = String(input.kind ?? "");
	if (kind === "orchestrator") {
		const o = config.orchestrator;
		const protocol = toProtocol(o.type) ?? toProtocol(o.provider);
		if (!protocol) throw new Error("当前总控为内置 Provider，不支持本地连通性探测。");
		if (!o.baseUrl) throw new Error("总控未配置 Base URL，无需探测。");
		const key = readCredential(o.credential) ?? firstEnv(o.apiKeyEnv);
		return { protocol, baseUrl: normalizeBaseUrl(o.baseUrl), key, label: `总控 ${o.modelId}` };
	}
	if (kind === "upstream") {
		const protocol = toProtocol(String(input.protocol ?? ""));
		if (!protocol) throw new Error("protocol 需要为 anthropic、openai 或 gemini。");
		const upstream = config.proxy?.upstreams?.[protocol];
		if (!upstream?.baseUrl) throw new Error(`${protocol} 上游未配置 Base URL。`);
		return { protocol, baseUrl: normalizeBaseUrl(upstream.baseUrl), key: resolveKeyPool(upstream)[0], label: `${protocol} 上游` };
	}
	if (kind === "group") {
		const protocol = toProtocol(String(input.protocol ?? ""));
		if (!protocol) throw new Error("protocol 需要为 anthropic、openai 或 gemini。");
		const group = config.proxy?.groups?.[protocol];
		if (!group) throw new Error(`${protocol} 分组不存在。`);
		const index = input.index;
		if (index === undefined || !Number.isInteger(index) || index < 0 || index >= group.targets.length) throw new Error("上游目标不存在。");
		const target = group.targets[index]!;
		return {
			protocol: toProtocol(target.protocol) ?? protocol,
			baseUrl: normalizeBaseUrl(target.baseUrl),
			key: resolveKeyPool(target)[0],
			label: target.name || target.baseUrl,
		};
	}
	if (kind === "member") {
		const id = String(input.member ?? "").trim();
		const agent = id ? config.agents[id] : undefined;
		if (!agent?.api) throw new Error("没有该 API 成员。");
		const protocol = agent.api.type === "anthropic-compatible" ? "anthropic" : "openai";
		return {
			protocol,
			baseUrl: normalizeBaseUrl(agent.api.baseUrl),
			key: memberKey(agent.api).key,
			label: agent.name || id,
		};
	}
	if (input.baseUrl) {
		const protocol = toProtocol(input.type) ?? "openai";
		const secrets = String(input.secret ?? "").split(/[\r\n,;]+/).map((part) => part.trim()).filter(Boolean);
		return { protocol, baseUrl: normalizeBaseUrl(input.baseUrl), key: secrets[0], label: "自定义端点" };
	}
	throw new Error("未知的探测目标。");
}

function modelUrls(protocol: ProbeProtocol, baseUrl: string): string[] {
	const clean = baseUrl.replace(/\/+$/, "");
	const hasVersion = /\/v\d+(?:beta\d*)?$/i.test(clean);
	if (protocol === "anthropic") return hasVersion ? [`${clean}/models`] : [`${clean}/v1/models`, `${clean}/models`];
	if (protocol === "gemini") return hasVersion ? [`${clean}/models`] : [`${clean}/v1beta/models`, `${clean}/v1/models`];
	return hasVersion ? [`${clean}/models`] : [`${clean}/v1/models`, `${clean}/models`];
}

function endpointOf(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.host}${parsed.pathname}`;
	} catch {
		return url;
	}
}

function scrubSecrets(text: string, secrets: (string | undefined)[]): string {
	let out = text;
	for (const secret of secrets) {
		if (secret && secret.length >= 4) out = out.split(secret).join("***");
	}
	return out.replace(/\s+/g, " ").slice(0, 240);
}

function parseModels(json: any): string[] {
	const raw = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
	const ids: string[] = [];
	for (const item of raw) {
		const id = typeof item === "string" ? item : item?.id ?? item?.name ?? item?.model;
		if (typeof id === "string" && id.trim()) ids.push(id.trim().replace(/^models\//, ""));
	}
	return [...new Set(ids)];
}

/**
 * 轻量连通性探测：只请求模型列表接口（不发送聊天/生成请求），不返回、不记录密钥。
 * 404 表示端点可达但未实现 /models；401/403 表示鉴权失败；重定向会被拒绝以避免凭据转发。
 */
export async function probeConfiguredEndpoint(
	config: AppConfig,
	input: ProbeInput,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = 6000,
): Promise<ProbeResult> {
	let target: ResolvedProbe;
	try {
		target = resolveProbeTarget(config, input);
	} catch (error) {
		return { ok: false, latencyMs: 0, endpoint: "", detail: error instanceof Error ? error.message : String(error) };
	}
	const headers: Record<string, string> = { accept: "application/json", "user-agent": "lemma-probe/1.0" };
	if (target.key) {
		if (target.protocol === "anthropic") {
			headers["x-api-key"] = target.key;
			headers["anthropic-version"] = "2023-06-01";
		} else if (target.protocol === "gemini") {
			headers["x-goog-api-key"] = target.key;
		} else {
			headers.authorization = `Bearer ${target.key}`;
		}
	}
	const urls = modelUrls(target.protocol, target.baseUrl);
	const started = Date.now();
	let last: ProbeResult | undefined;
	for (const url of urls) {
		let response: Response;
		try {
			response = await fetchImpl(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
		} catch (error) {
			const raw = error instanceof Error ? error.message : String(error);
			const detail = /timeout|abort/i.test(raw) || (error as { name?: string })?.name === "TimeoutError" ? `请求超时（${timeoutMs}ms）` : `无法连接：${scrubSecrets(raw, [target.key])}`;
			return { ok: false, latencyMs: Date.now() - started, endpoint: endpointOf(url), detail };
		}
		const latencyMs = Date.now() - started;
		const status = response.status;
		if (status >= 300 && status < 400) {
			return { ok: false, status, latencyMs, endpoint: endpointOf(url), detail: `端点返回重定向（HTTP ${status}），已停止探测以避免凭据被转发到其他主机` };
		}
		if (response.ok) {
			let json: unknown;
			try { json = await response.json(); } catch { json = undefined; }
			const models = parseModels(json);
			return {
				ok: true,
				status,
				latencyMs,
				endpoint: endpointOf(url),
				...(models.length ? { models: models.slice(0, 8), modelCount: models.length } : {}),
				detail: `连通成功（HTTP ${status}${models.length ? `，发现 ${models.length} 个模型` : ""}）`,
			};
		}
		if (status === 404) {
			last = { ok: false, status, latencyMs, endpoint: endpointOf(url), detail: "端点可达，但未找到模型列表接口（HTTP 404）；可能仍可正常调用模型" };
			continue;
		}
		if (status === 401 || status === 403) {
			return {
				ok: false,
				status,
				latencyMs,
				endpoint: endpointOf(url),
				detail: target.key ? `鉴权失败（HTTP ${status}）：密钥无效或无权限` : `需要鉴权（HTTP ${status}）：未检测到可用密钥`,
			};
		}
		return { ok: false, status, latencyMs, endpoint: endpointOf(url), detail: `端点返回 HTTP ${status}` };
	}
	return last ?? { ok: false, latencyMs: Date.now() - started, endpoint: endpointOf(urls[0] ?? target.baseUrl), detail: "探测未获得结果" };
}
