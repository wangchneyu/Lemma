import type { AppConfig, ProxyConfig, ProxyGroupConfig, ProxyGroupTargetConfig } from "./config.ts";
import { saveCredential } from "./credentials.ts";
import type { SettingsDraft } from "./settings.ts";

export type ProxyProtocolName = "anthropic" | "openai" | "gemini";

export interface ProxyRouteTargetInput {
	name?: string;
	protocol?: string;
	baseUrl: string;
	model?: string;
	/** 支持多行/逗号分隔多把 Key，写入本机凭据池 */
	secret?: string;
}

export interface ProxyRoutesPatch {
	action: "set-strategy" | "save-target" | "remove-target";
	protocol: ProxyProtocolName;
	strategy?: "order" | "rotate";
	/** 编辑/删除已有目标时的下标；不传表示追加新目标 */
	index?: number;
	target?: ProxyRouteTargetInput;
}

function parseProtocol(value: unknown, label = "protocol"): ProxyProtocolName {
	if (value === "anthropic" || value === "openai" || value === "gemini") return value;
	throw new Error(`${label} 需要为 anthropic、openai 或 gemini。`);
}

function validateBaseUrl(raw: unknown): string {
	const text = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
	if (!text) throw new Error("Base URL 不能为空。");
	let url: URL;
	try { url = new URL(text); } catch { throw new Error("Base URL 需要是有效的 http/https 地址。"); }
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Base URL 仅支持 http/https 地址。");
	if (url.username || url.password) throw new Error("Base URL 不能包含用户名或密码，请把密钥填写到 API Key 字段。");
	return text;
}

function splitSecretList(raw: string | undefined): string[] {
	if (!raw?.trim()) return [];
	return [...new Set(raw.split(/[\r\n,;]+/).map((part) => part.trim()).filter(Boolean))];
}

function hostOf(url: string): string {
	try { return new URL(url).host; } catch { return url; }
}

/**
 * 编辑本地网关的上游分组/目标（中转站、协议端点、主备/轮转策略）。
 * key 只保存到本机凭据库，配置仅保留凭据引用；不触碰其他代理设置。
 */
export function applyProxyRoutesDraft(
	draft: SettingsDraft,
	current: AppConfig,
	patch: ProxyRoutesPatch,
): { next: AppConfig; proxy: ProxyConfig; summary: string } {
	const base = current.proxy;
	if (!base) throw new Error("当前配置没有本地网关设置。");
	const protocol = parseProtocol(patch.protocol);
	const groups: NonNullable<ProxyConfig["groups"]> = base.groups ? structuredClone(base.groups) : {};
	let summary = "";

	if (patch.action === "set-strategy") {
		if (patch.strategy !== "order" && patch.strategy !== "rotate") throw new Error("strategy 需要为 order 或 rotate。");
		const group = groups[protocol];
		if (!group) throw new Error(`${protocol} 分组还不存在，请先添加一个上游目标。`);
		group.strategy = patch.strategy;
		summary = `${protocol} 分组策略已切换为 ${patch.strategy === "order" ? "主备顺序容灾" : "缓存粘性轮转"}`;
	} else if (patch.action === "save-target") {
		const input = patch.target;
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("target 需要为对象。");
		const baseUrl = validateBaseUrl(input.baseUrl);
		const group: ProxyGroupConfig = groups[protocol] ?? { strategy: "rotate", targets: [] };
		let existing: ProxyGroupTargetConfig | undefined;
		if (patch.index !== undefined) {
			if (!Number.isInteger(patch.index) || patch.index < 0 || patch.index >= group.targets.length) throw new Error("要编辑的上游目标不存在。");
			existing = group.targets[patch.index];
		}
		const nextTarget: ProxyGroupTargetConfig = { ...(existing ?? {}), baseUrl };
		if (input.name !== undefined) {
			const name = String(input.name).trim();
			if (name) nextTarget.name = name;
			else delete nextTarget.name;
		}
		if (input.model !== undefined) {
			const model = String(input.model).trim();
			if (model) nextTarget.model = model;
			else delete nextTarget.model;
		}
		if (input.protocol !== undefined && String(input.protocol).trim()) {
			nextTarget.protocol = parseProtocol(String(input.protocol).trim(), "target.protocol");
		}
		const secret = typeof input.secret === "string" ? input.secret : "";
		const secrets = splitSecretList(secret);
		if (secrets.length) {
			nextTarget.credentials = secrets.map((part) => saveCredential(part));
			delete nextTarget.apiKeys;
			delete nextTarget.apiKeyEnv;
		}
		if (patch.index !== undefined) {
			group.targets[patch.index] = nextTarget;
		} else {
			if (!group.targets.length) group.strategy = group.strategy ?? "rotate";
			group.targets.push(nextTarget);
		}
		groups[protocol] = group;
		const label = nextTarget.name || hostOf(baseUrl);
		summary = `已${patch.index !== undefined ? "更新" : "添加"} ${protocol} 上游目标 ${label}${secrets.length ? `（${secrets.length} 把 Key）` : ""}`;
	} else if (patch.action === "remove-target") {
		const group = groups[protocol];
		if (!group) throw new Error(`${protocol} 分组不存在。`);
		if (patch.index === undefined || !Number.isInteger(patch.index) || patch.index < 0 || patch.index >= group.targets.length) {
			throw new Error("要删除的上游目标不存在。");
		}
		const [removed] = group.targets.splice(patch.index, 1);
		if (!group.targets.length) delete groups[protocol];
		summary = `已删除 ${protocol} 上游目标 ${removed?.name || hostOf(removed?.baseUrl ?? "")}`;
	} else {
		throw new Error("action 需要为 set-strategy、save-target 或 remove-target。");
	}

	const nextProxy: ProxyConfig = { ...base };
	if (Object.keys(groups).length) nextProxy.groups = groups;
	else delete nextProxy.groups;
	const next = draft.apply((raw) => { raw.proxy = nextProxy; });
	return { next, proxy: next.proxy!, summary };
}
