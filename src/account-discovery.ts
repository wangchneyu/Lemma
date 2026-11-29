import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeSettingsEnv, type AppConfig } from "./config.ts";
import { readCredential } from "./credentials.ts";
import { resolveKeyPool } from "./proxy.ts";

export interface DiscoveredAccount {
	provider: string;
	kind: "cli" | "api" | "relay";
	detected: boolean;
	authMode: "oauth" | "api-key" | "key-pool" | "none";
	source: string;
	keyCount: number;
	baseUrl?: string;
}

function readJsonSafe(file: string): Record<string, any> | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : undefined;
	} catch {
		return undefined;
	}
}

function readEnvFileVar(file: string, key: string): string | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const lines = readFileSync(file, "utf8").split(/\r?\n/);
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq <= 0) continue;
			const k = trimmed.slice(0, eq).trim();
			if (k === key) return trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "") || undefined;
		}
	} catch {}
	return undefined;
}

function readTomlTopString(file: string, key: string): string | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const lines = readFileSync(file, "utf8").split(/\r?\n/);
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			if (trimmed.startsWith("[")) break; // 只读顶层键
			const m = trimmed.match(new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`));
			if (m) return m[1];
		}
	} catch {}
	return undefined;
}

/**
 * 发现本机已有订阅账号、CLI 本地配置、环境变量与配置池（只读检测，绝不返回任何明文凭据）。
 * 设置 `LEMMA_NO_ACCOUNTS=1` 时跳过本机 CLI 凭据文件扫描。
 */
export function discoverLocalAccounts(config: AppConfig, homeDir = homedir()): DiscoveredAccount[] {
	if (process.env.LEMMA_NO_ACCOUNTS === "1") return [];
	const out: DiscoveredAccount[] = [];
	const up = config.proxy?.upstreams;

	// 1. Claude Code（订阅 OAuth / settings.json / 网关 key 池）
	{
		const pool = resolveKeyPool(up?.anthropic ?? { apiKeyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] });
		const claudeCfg = claudeSettingsEnv();
		const creds = readJsonSafe(join(homeDir, ".claude", ".credentials.json"));
		const claudeJson = readJsonSafe(join(homeDir, ".claude.json"));
		const hasOauth = Boolean(creds?.claudeAiOauth?.accessToken || claudeJson?.oauthAccount);
		const keyCount = pool.length + (claudeCfg.token && !pool.includes(claudeCfg.token) ? 1 : 0);
		if (keyCount > 1) {
			out.push({ provider: "claude", kind: "cli", detected: true, authMode: "key-pool", source: "proxy.upstreams.anthropic 多 Key 池", keyCount, baseUrl: up?.anthropic.baseUrl ?? claudeCfg.baseUrl });
		} else if (keyCount === 1) {
			out.push({ provider: "claude", kind: "cli", detected: true, authMode: "api-key", source: claudeCfg.token && !pool.length ? "~/.claude/settings.json" : "环境变量 / 配置池", keyCount: 1, baseUrl: up?.anthropic.baseUrl ?? claudeCfg.baseUrl });
		} else if (hasOauth) {
			out.push({ provider: "claude", kind: "cli", detected: true, authMode: "oauth", source: "~/.claude OAuth 登录态", keyCount: 0 });
		} else {
			out.push({ provider: "claude", kind: "cli", detected: false, authMode: "none", source: "未检测到凭据", keyCount: 0 });
		}
	}

	// 2. Codex / OpenAI（auth.json / config.toml / 网关 key 池）
	{
		const pool = resolveKeyPool(up?.openai ?? { apiKeyEnv: ["OPENAI_API_KEY"] });
		const codexAuth = readJsonSafe(join(homeDir, ".codex", "auth.json"));
		const codexBase = readTomlTopString(join(homeDir, ".codex", "config.toml"), "openai_base_url");
		const hasAuthKey = typeof codexAuth?.OPENAI_API_KEY === "string" && !!codexAuth.OPENAI_API_KEY.trim();
		const hasOauth = Boolean(codexAuth?.tokens?.access_token || codexAuth?.access_token);
		const keyCount = pool.length || (hasAuthKey ? 1 : 0);
		if (keyCount > 1) {
			out.push({ provider: "codex", kind: "cli", detected: true, authMode: "key-pool", source: "proxy.upstreams.openai 多 Key 池", keyCount, baseUrl: up?.openai.baseUrl ?? codexBase });
		} else if (keyCount === 1) {
			out.push({ provider: "codex", kind: "cli", detected: true, authMode: "api-key", source: pool.length ? "环境变量 / 配置池" : "~/.codex/auth.json", keyCount: 1, baseUrl: up?.openai.baseUrl ?? codexBase });
		} else if (hasOauth) {
			out.push({ provider: "codex", kind: "cli", detected: true, authMode: "oauth", source: "~/.codex OAuth 登录态", keyCount: 0, baseUrl: codexBase });
		} else {
			out.push({ provider: "codex", kind: "cli", detected: false, authMode: "none", source: "未检测到凭据", keyCount: 0 });
		}
	}

	// 3. Gemini CLI（~/.gemini/.env / oauth_creds.json / 网关 key 池）
	{
		const pool = resolveKeyPool(up?.gemini ?? { apiKeyEnv: ["GEMINI_API_KEY"] });
		const gemEnvPath = join(homeDir, ".gemini", ".env");
		const gemKey = readEnvFileVar(gemEnvPath, "GEMINI_API_KEY");
		const gemBase = readEnvFileVar(gemEnvPath, "GOOGLE_GEMINI_BASE_URL");
		const gemOauth = readJsonSafe(join(homeDir, ".gemini", "oauth_creds.json"));
		const hasOauth = Boolean(gemOauth?.access_token || gemOauth?.refresh_token);
		const keyCount = pool.length || (gemKey ? 1 : 0);
		if (keyCount > 1) {
			out.push({ provider: "gemini", kind: "cli", detected: true, authMode: "key-pool", source: "proxy.upstreams.gemini 多 Key 池", keyCount, baseUrl: up?.gemini.baseUrl ?? gemBase });
		} else if (keyCount === 1) {
			out.push({ provider: "gemini", kind: "cli", detected: true, authMode: "api-key", source: pool.length ? "环境变量 / 配置池" : "~/.gemini/.env", keyCount: 1, baseUrl: up?.gemini.baseUrl ?? gemBase });
		} else if (hasOauth) {
			out.push({ provider: "gemini", kind: "cli", detected: true, authMode: "oauth", source: "~/.gemini OAuth 登录态", keyCount: 0, baseUrl: gemBase });
		} else {
			out.push({ provider: "gemini", kind: "cli", detected: false, authMode: "none", source: "未检测到凭据", keyCount: 0 });
		}
	}

	// 4. API 成员（DeepSeek 等）
	for (const [kind, agent] of Object.entries(config.agents)) {
		if (!agent.enabled || !agent.api) continue;
		const keys = resolveKeyPool(agent.api);
		out.push({
			provider: kind,
			kind: "api",
			detected: keys.length > 0,
			authMode: keys.length > 1 ? "key-pool" : keys.length === 1 ? "api-key" : "none",
			source: keys.length > 1 ? `多 Key 池 (${keys.length})` : keys.length === 1 ? "配置环境变量 / 本机凭据" : "未配置密钥",
			keyCount: keys.length,
			baseUrl: agent.api.baseUrl,
		});
	}

	// 5. Hosted Relay 云端中转
	if (config.proxy?.relay.url) {
		const relayTok = config.proxy.relay.tokenEnv.some((e) => Boolean(process.env[e]?.trim())) || Boolean(readCredential(config.proxy.relay.credential));
		out.push({
			provider: "relay",
			kind: "relay",
			detected: relayTok,
			authMode: relayTok ? "api-key" : "none",
			source: relayTok ? "云端中转令牌已就绪" : "缺少 relay 令牌",
			keyCount: relayTok ? 1 : 0,
			baseUrl: config.proxy.relay.url,
		});
	}

	return out;
}
