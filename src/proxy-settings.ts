import type { AppConfig, ProxyConfig } from "./config.ts";
import type { SettingsDraft } from "./settings.ts";

export interface ProxySettingsPatch {
	enabled?: boolean;
	captureCli?: Partial<ProxyConfig["captureCli"]>;
	redactEnabled?: boolean;
	redactAction?: ProxyConfig["redact"]["action"];
	/** 传 null 或空串表示清除压缩模型映射 */
	compactModel?: string | null;
}

/**
 * 更新本地网关偏好（启用状态 / CLI 接管范围 / 脱敏 / 压缩模型）。
 * 不改动 key 池、上游地址、分组或桥接配置；所有字段经 normalizeProxy 统一校验。
 */
export function applyProxySettingsDraft(
	draft: SettingsDraft,
	current: AppConfig,
	patch: ProxySettingsPatch,
): { next: AppConfig; proxy: ProxyConfig } {
	const base = current.proxy;
	if (!base) throw new Error("当前配置没有本地网关设置。");
	if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw new Error("enabled 需要为布尔值。");
	if (patch.redactEnabled !== undefined && typeof patch.redactEnabled !== "boolean") throw new Error("redactEnabled 需要为布尔值。");
	if (patch.redactAction !== undefined && !["mask", "warn", "block"].includes(patch.redactAction)) {
		throw new Error("redactAction 需要为 mask、warn 或 block。");
	}

	const captureCli = { ...base.captureCli };
	if (patch.captureCli !== undefined) {
		if (!patch.captureCli || typeof patch.captureCli !== "object" || Array.isArray(patch.captureCli)) {
			throw new Error("captureCli 需要为对象。");
		}
		for (const key of ["claude", "codex", "gemini"] as const) {
			const value = patch.captureCli[key];
			if (value === undefined) continue;
			if (typeof value !== "boolean") throw new Error(`captureCli.${key} 需要为布尔值。`);
			captureCli[key] = value;
		}
	}

	let compactModel = base.compactModel;
	if (patch.compactModel !== undefined) {
		if (patch.compactModel === null || patch.compactModel.trim() === "") compactModel = undefined;
		else compactModel = patch.compactModel.trim();
	}

	const nextProxy: ProxyConfig = {
		...base,
		enabled: patch.enabled ?? base.enabled,
		captureCli,
		redact: {
			...base.redact,
			enabled: patch.redactEnabled ?? base.redact.enabled,
			action: patch.redactAction ?? base.redact.action,
		},
	};
	if (compactModel) nextProxy.compactModel = compactModel;
	else delete nextProxy.compactModel;

	const next = draft.apply((raw) => { raw.proxy = nextProxy; });
	return { next, proxy: next.proxy! };
}
