import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { claudeSettingsEnv, type AgentKind, type ApiMemberConfig, type AppConfig, type Price, type ProxyUpstreamConfig } from "./config.ts";
import { readCredential, readCredentials } from "./credentials.ts";
import type { TokenUsage } from "./agents.ts";
import { anthropicToOpenAiRequest, OpenAiToAnthropicSseTranslator, openAiToAnthropicJsonResponse } from "./bridge.ts";
import { Redactor, StreamUnredactor } from "./redact.ts";

function calculateUsageCost(price: Price | undefined, usage: TokenUsage): number | undefined {
	if (!price) return undefined;
	const fresh = Math.max(0, usage.input - (usage.cacheRead ?? 0));
	return (fresh * price.input + (usage.cacheRead ?? 0) * (price.cacheRead ?? price.input) + usage.output * price.output) / 1_000_000;
}

export type ProxyProtocol = "anthropic" | "openai" | "gemini";

export interface IssuedProxyToken {
	token: string;
	agent: AgentKind;
	protocol: ProxyProtocol;
	taskId?: string;
	sessionId?: string;
	callId?: string;
	model?: string;
}

export interface ProxyUsageEvent {
	agent: AgentKind;
	protocol: ProxyProtocol;
	taskId?: string;
	sessionId?: string;
	callId?: string;
	model?: string;
	usage: TokenUsage & { cacheWrite?: number };
	costUsd?: number;
	status: number;
	redactedCount: number;
	retries: number;
}

export interface ProxyBudgetCheck {
	allowed: boolean;
	message?: string;
}

export interface LocalProxyDeps {
	getConfig: () => AppConfig;
	checkBudget?: (meta: IssuedProxyToken) => Promise<ProxyBudgetCheck> | ProxyBudgetCheck;
	onUsage?: (event: ProxyUsageEvent) => Promise<void> | void;
	/** 可选持久化粘性表路径（仅保存密钥 SHA-256 哈希，不保存明文密钥） */
	affinityFile?: string;
	/** 仅测试覆盖用：注入自定义 fetch，默认使用全局 fetch */
	fetchImpl?: typeof fetch;
	now?: () => number;
}

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
	"host",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"content-length",
	"accept-encoding",
]);

/** 解析 API 成员或协议通道的密钥池（去重保序，兼容环境变量与本机凭据库） */
export function resolveKeyPool(source: {
	apiKeys?: string[];
	credentials?: string[];
	apiKeyEnv?: string[];
	credential?: string;
	extraKeys?: (string | undefined)[];
}): string[] {
	const raw: string[] = [];
	if (source.apiKeys?.length) raw.push(...source.apiKeys);
	if (source.credentials?.length) raw.push(...readCredentials(source.credentials));
	for (const envName of source.apiKeyEnv ?? []) {
		const v = process.env[envName];
		if (v) raw.push(...v.split(/[\r\n,]+/));
	}
	if (source.credential) {
		const c = readCredential(source.credential);
		if (c) raw.push(c);
	}
	for (const k of source.extraKeys ?? []) if (k) raw.push(k);
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		const trimmed = item.trim();
		if (trimmed && !seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

/** 拼接上游 baseUrl 与子路径，自动消除常见的重复 `/v1` 或 `/v1beta` 前缀 */
export function joinUpstreamUrl(baseUrl: string, subpath: string, search: string): string {
	const cleanBase = baseUrl.replace(/\/+$/, "");
	let cleanSub = subpath.startsWith("/") ? subpath : `/${subpath}`;
	try {
		const basePath = new URL(cleanBase).pathname.replace(/\/+$/, "");
		if (basePath && (cleanSub === basePath || cleanSub.startsWith(`${basePath}/`))) {
			cleanSub = cleanSub.slice(basePath.length) || "/";
		}
	} catch {
		/* 已在上游配置校验过 URL */
	}
	return `${cleanBase}${cleanSub}${search}`;
}

export function parseRetryAfterMs(headers: Headers, bodyText: string, defaultSeconds: number, now: number): number {
	const raw = headers.get("retry-after");
	if (raw) {
		const sec = Number(raw);
		if (Number.isFinite(sec) && sec > 0) return Math.min(sec * 1000, 3600_000);
		const at = Date.parse(raw);
		if (Number.isFinite(at) && at > now) return Math.min(at - now, 3600_000);
	}
	const m = bodyText.match(/retry[-_\s]*after[^0-9]*([0-9]+(?:\.[0-9]+)?)\s*(s|sec|seconds|ms)?/i);
	if (m) {
		const n = Number(m[1]);
		if (Number.isFinite(n) && n > 0) {
			return Math.min((m[2]?.toLowerCase() === "ms" ? n : n * 1000), 3600_000);
		}
	}
	return Math.max(1000, defaultSeconds * 1000);
}

export function shouldFailoverStatus(status: number, bodyText: string): boolean {
	if (status === 429 || status === 503 || status === 529) return true;
	if (status === 402 || status === 403 || status === 401) {
		return /insufficient[_\s-]?(?:quota|balance|credit)|rate[_\s-]?limit|quota[_\s-]?exceeded|exceeded your current quota|余额不足/i.test(bodyText);
	}
	return false;
}

/** 识别上游因跨渠道/跨账号思考块签名不匹配而拒收历史消息的 400 错误（不应拉黑当前健康 Key） */
export function isSignatureRefused(status: number, bodyText: string): boolean {
	if (status !== 400 || !bodyText) return false;
	return /invalid[^"\n]*signature|thought[_ ]?signature|signature[^"\n]*(?:invalid|mismatch|expired|verify|unrecognized)|redacted_thinking|encrypted_content/i.test(bodyText);
}

/**
 * 在不改动本地持久化历史的前提下，仅为当前这一次出站请求剥离不兼容的思考签名块，
 * 避免切换上游通道或账号后因签名域不同而反复 400 失败。
 */
export function stripIncompatibleSignatures(protocol: ProxyProtocol, body: Buffer): { body: Buffer; stripped: boolean } {
	if (!body.length) return { body, stripped: false };
	let parsed: any;
	try {
		parsed = JSON.parse(body.toString("utf8"));
	} catch {
		return { body, stripped: false };
	}
	if (!parsed || typeof parsed !== "object") return { body, stripped: false };
	let stripped = false;

	if (protocol === "anthropic" && Array.isArray(parsed.messages)) {
		for (const msg of parsed.messages) {
			if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
			const filtered = msg.content.filter((block: any) => {
				if (block && typeof block === "object" && (block.type === "thinking" || block.type === "redacted_thinking")) {
					stripped = true;
					return false;
				}
				return true;
			});
			if (filtered.length !== msg.content.length) {
				msg.content = filtered.length ? filtered : [{ type: "text", text: " " }];
			}
		}
	} else if (protocol === "gemini" && Array.isArray(parsed.contents)) {
		for (const content of parsed.contents) {
			if (!content || typeof content !== "object" || !Array.isArray(content.parts)) continue;
			for (const part of content.parts) {
				if (!part || typeof part !== "object") continue;
				if ("thoughtSignature" in part) {
					delete part.thoughtSignature;
					stripped = true;
				}
				if ("thought_signature" in part) {
					delete part.thought_signature;
					stripped = true;
				}
			}
		}
	} else if (protocol === "openai" && Array.isArray(parsed.input)) {
		const filtered = parsed.input.filter((item: any) => {
			if (item && typeof item === "object" && item.type === "reasoning" && typeof item.encrypted_content === "string") {
				stripped = true;
				return false;
			}
			return true;
		});
		if (filtered.length !== parsed.input.length) parsed.input = filtered;
	}

	if (!stripped) return { body, stripped: false };
	return { body: Buffer.from(JSON.stringify(parsed), "utf8"), stripped: true };
}

const MAX_STICKY_ENTRIES = 4096;

function keyHashOf(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export interface UpstreamCandidate {
	cooldownId: string;
	key: string;
	baseUrl: string;
	protocol: ProxyProtocol;
	model?: string;
	label: string;
}

export interface ProxyChannelHealth {
	poolId: string;
	label: string;
	protocol: string;
	healthy: boolean;
	remainingSec: number;
	successes: number;
	failures: number;
	failovers: number;
}

/** 粘性 Key / 多上游路由组管理器：支持 order 主备与 rotate 轮转 + Prompt Cache 粘性 + 429 冷却 + 哈希持久化 */
export class StickyKeyPool {
	private readonly sticky = new Map<string, { keyHash: string; expiresAt: number }>();
	private readonly cooldown = new Map<string, number>();
	private readonly rrCursor = new Map<string, number>();
	private readonly channelStats = new Map<string, { poolId: string; keyHash: string; label: string; protocol: string; successes: number; failures: number; failovers: number }>();
	private readonly now: () => number;
	private readonly affinityFile?: string;

	constructor(now: () => number = () => Date.now(), affinityFile?: string) {
		this.now = now;
		this.affinityFile = affinityFile;
		this.load();
	}

	private load(): void {
		if (!this.affinityFile || !existsSync(this.affinityFile)) return;
		try {
			const raw = JSON.parse(readFileSync(this.affinityFile, "utf8")) as Record<string, { keyHash?: unknown; expiresAt?: unknown }>;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
			const t = this.now();
			for (const [k, v] of Object.entries(raw)) {
				if (v && typeof v.keyHash === "string" && typeof v.expiresAt === "number" && v.expiresAt > t) {
					this.sticky.set(k, { keyHash: v.keyHash, expiresAt: v.expiresAt });
					if (this.sticky.size >= MAX_STICKY_ENTRIES) break;
				}
			}
		} catch {
			/* 损坏或不可读的粘性缓存忽略即可 */
		}
	}

	private persist(): void {
		if (!this.affinityFile) return;
		const t = this.now();
		const out: Record<string, { keyHash: string; expiresAt: number }> = {};
		for (const [k, v] of this.sticky.entries()) {
			if (v.expiresAt > t) out[k] = v;
		}
		const tmp = `${this.affinityFile}.${randomUUID()}.tmp`;
		try {
			mkdirSync(dirname(this.affinityFile), { recursive: true });
			writeFileSync(tmp, `${JSON.stringify(out)}\n`, { mode: 0o600, flag: "wx" });
			renameSync(tmp, this.affinityFile);
		} catch {
			/* 持久化失败不影响内存路由 */
		} finally {
			try { rmSync(tmp, { force: true }); } catch {}
		}
	}

	private cooldownKey(poolId: string, cooldownId: string): string {
		return `${poolId}\0${cooldownId}`;
	}

	pickFromCandidates<T extends { cooldownId: string }>(
		poolId: string,
		candidates: T[],
		sessionKey: string | undefined,
		stickyEnabled: boolean,
		strategy: "order" | "rotate" = "rotate",
	): T[] {
		if (!candidates.length) return [];
		const t = this.now();
		const healthy: T[] = [];
		const resting: { item: T; until: number }[] = [];
		for (const item of candidates) {
			const until = this.cooldown.get(this.cooldownKey(poolId, item.cooldownId)) ?? 0;
			if (until <= t) {
				if (until > 0) this.cooldown.delete(this.cooldownKey(poolId, item.cooldownId));
				healthy.push(item);
			} else {
				resting.push({ item, until });
			}
		}

		// 若池内全部候选都在冷却，按最早解禁时间兜底放行，避免假死
		const baseList = healthy.length
			? healthy
			: resting.sort((a, b) => a.until - b.until).map((r) => r.item);

		const ordered: T[] = [];
		if (stickyEnabled && sessionKey) {
			const stickKey = `${poolId}\0${sessionKey}`;
			const hit = this.sticky.get(stickKey);
			if (hit && hit.expiresAt > t) {
				const matched = baseList.find((c) => c.cooldownId === hit.keyHash);
				if (matched) ordered.push(matched);
			} else if (hit && hit.expiresAt <= t) {
				this.sticky.delete(stickKey);
			}
		}

		let remainder = baseList;
		if (strategy === "rotate") {
			const cursor = this.rrCursor.get(poolId) ?? 0;
			remainder = baseList.map((_, idx) => baseList[(cursor + idx) % baseList.length]!);
			this.rrCursor.set(poolId, (cursor + 1) % Math.max(1, baseList.length));
		}
		for (const item of remainder) {
			if (!ordered.includes(item)) ordered.push(item);
		}
		return ordered;
	}

	pickCandidates(poolId: string, keys: string[], sessionKey: string | undefined, stickyEnabled: boolean): string[] {
		const wrapped = keys.map((k) => ({ cooldownId: keyHashOf(k), raw: k }));
		return this.pickFromCandidates(poolId, wrapped, sessionKey, stickyEnabled, "rotate").map((w) => w.raw);
	}

	private ensureChannelStat(poolId: string, cooldownId: string, meta?: { label?: string; protocol?: string }) {
		const ck = this.cooldownKey(poolId, cooldownId);
		let stat = this.channelStats.get(ck);
		if (!stat) {
			stat = {
				poolId,
				keyHash: cooldownId,
				label: meta?.label || poolId,
				protocol: meta?.protocol || (poolId.startsWith("proto:") ? poolId.slice(6) : "unknown"),
				successes: 0,
				failures: 0,
				failovers: 0,
			};
			this.channelStats.set(ck, stat);
		} else {
			if (meta?.label) stat.label = meta.label;
			if (meta?.protocol) stat.protocol = meta.protocol;
		}
		return stat;
	}

	markSuccessById(
		poolId: string,
		sessionKey: string | undefined,
		cooldownId: string,
		ttlSeconds: number,
		stickyEnabled: boolean,
		meta?: { label?: string; protocol?: string; failover?: boolean },
	): void {
		this.cooldown.delete(this.cooldownKey(poolId, cooldownId));
		const stat = this.ensureChannelStat(poolId, cooldownId, meta);
		stat.successes++;
		if (meta?.failover) stat.failovers++;
		if (stickyEnabled && sessionKey && ttlSeconds > 0) {
			const stickKey = `${poolId}\0${sessionKey}`;
			if (this.sticky.size >= MAX_STICKY_ENTRIES && !this.sticky.has(stickKey)) {
				const oldest = this.sticky.keys().next().value;
				if (oldest !== undefined) this.sticky.delete(oldest);
			}
			this.sticky.set(stickKey, { keyHash: cooldownId, expiresAt: this.now() + ttlSeconds * 1000 });
			this.persist();
		}
	}

	markFailedById(
		poolId: string,
		sessionKey: string | undefined,
		cooldownId: string,
		cooldownMs: number,
		meta?: { label?: string; protocol?: string },
	): void {
		this.cooldown.set(this.cooldownKey(poolId, cooldownId), this.now() + cooldownMs);
		const stat = this.ensureChannelStat(poolId, cooldownId, meta);
		stat.failures++;
		if (sessionKey) {
			const stickKey = `${poolId}\0${sessionKey}`;
			if (this.sticky.get(stickKey)?.keyHash === cooldownId) {
				this.sticky.delete(stickKey);
				this.persist();
			}
		}
	}

	markSuccess(poolId: string, sessionKey: string | undefined, key: string, ttlSeconds: number, stickyEnabled: boolean): void {
		this.markSuccessById(poolId, sessionKey, keyHashOf(key), ttlSeconds, stickyEnabled);
	}

	markFailed(poolId: string, sessionKey: string | undefined, key: string, cooldownMs: number): void {
		this.markFailedById(poolId, sessionKey, keyHashOf(key), cooldownMs);
	}

	status(): {
		activeStickyCount: number;
		cooledKeys: { poolId: string; label?: string; keyHash: string; remainingSec: number }[];
		channels: ProxyChannelHealth[];
	} {
		const t = this.now();
		let activeStickyCount = 0;
		for (const v of this.sticky.values()) if (v.expiresAt > t) activeStickyCount++;
		const cooledKeys: { poolId: string; label?: string; keyHash: string; remainingSec: number }[] = [];
		for (const [ck, until] of this.cooldown.entries()) {
			if (until <= t) continue;
			const sep = ck.indexOf("\0");
			const poolId = sep >= 0 ? ck.slice(0, sep) : ck;
			const cooldownId = sep >= 0 ? ck.slice(sep + 1) : "";
			const stat = this.channelStats.get(ck);
			cooledKeys.push({ poolId, ...(stat?.label ? { label: stat.label } : {}), keyHash: cooldownId, remainingSec: Math.ceil((until - t) / 1000) });
		}
		const channels: ProxyChannelHealth[] = [...this.channelStats.entries()].map(([ck, stat]) => {
			const until = this.cooldown.get(ck) ?? 0;
			const remainingSec = until > t ? Math.ceil((until - t) / 1000) : 0;
			return {
				poolId: stat.poolId,
				label: stat.label,
				protocol: stat.protocol,
				healthy: remainingSec === 0,
				remainingSec,
				successes: stat.successes,
				failures: stat.failures,
				failovers: stat.failovers,
			};
		});
		return { activeStickyCount, cooledKeys, channels };
	}
}

export interface RedactionAuditEntry {
	at: number;
	agent: AgentKind;
	protocol: ProxyProtocol;
	action: "mask" | "warn" | "block";
	count: number;
	kinds: string[];
}

export interface ProxyModelStat {
	model: string;
	requests: number;
	errors: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheHitRate: number | null;
	medianTtftMs: number | null;
	medianTps: number | null;
	avgDurationMs: number;
	costUsd: number;
}

export interface ProxyRequestLogEntry {
	at: number;
	agent: AgentKind;
	protocol: ProxyProtocol;
	poolId: string;
	requestedModel?: string;
	targetModel?: string;
	targetLabel: string;
	status: number;
	ok: boolean;
	bridged: boolean;
	retries: number;
	redactedCount: number;
	blocked?: boolean;
	durationMs: number;
	ttftMs: number | null;
	tps: number | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	costUsd?: number;
}

export interface ProxyGatewaySnapshot {
	enabled: boolean;
	mode: "byok" | "relay";
	listenUrl: string | null;
	bridgeEnabled: boolean;
	totals: {
		requests: number;
		retries: number;
		blocked: number;
		redacted: number;
	};
	pool: {
		activeStickyCount: number;
		cooledKeys: { poolId: string; label?: string; keyHash: string; remainingSec: number }[];
		channels: ProxyChannelHealth[];
	};
	models: ProxyModelStat[];
	recentRedactions: RedactionAuditEntry[];
	recentRequests: ProxyRequestLogEntry[];
}

function medianOf(nums: number[]): number | null {
	if (!nums.length) return null;
	const sorted = [...nums].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

function isCompactPrompt(body: Record<string, unknown>): boolean {
	const chunks: string[] = [];
	if (typeof body.system === "string") chunks.push(body.system.slice(0, 600));
	else if (Array.isArray(body.system)) {
		for (const b of body.system as any[]) if (typeof b?.text === "string") chunks.push(b.text.slice(0, 400));
	}
	const lastUser = Array.isArray(body.messages) ? [...(body.messages as any[])].reverse().find((m) => m?.role === "user") : undefined;
	if (typeof lastUser?.content === "string") chunks.push(lastUser.content.slice(0, 600));
	else if (Array.isArray(lastUser?.content)) {
		for (const b of lastUser.content) if (typeof b?.text === "string") chunks.push(b.text.slice(0, 400));
	}
	const text = chunks.join("\n");
	return /(?:^|\s)\/compact\b|summarize the conversation(?: above| so far)|write a concise summary of the conversation|压缩上下文/i.test(text);
}

/** 旁路解析非流式 JSON 或 SSE 流中各厂商的 Token 用量与模型 ID */
export class UsageSniffer {
	private readonly protocol: ProxyProtocol;
	private readonly sse: boolean;
	private lineBuf = "";
	private dataLines: string[] = [];
	model?: string;
	inputTokens = 0;
	outputTokens = 0;
	cacheReadTokens = 0;
	cacheWriteTokens = 0;
	private seenMessageStart = false;

	constructor(protocol: ProxyProtocol, contentType: string | null) {
		this.protocol = protocol;
		this.sse = (contentType ?? "").toLowerCase().includes("text/event-stream");
	}

	push(chunkText: string): void {
		if (!this.sse) {
			this.lineBuf += chunkText;
			return;
		}
		this.lineBuf += chunkText;
		for (;;) {
			const nl = this.lineBuf.indexOf("\n");
			if (nl < 0) break;
			const rawLine = this.lineBuf.slice(0, nl).replace(/\r$/, "");
			this.lineBuf = this.lineBuf.slice(nl + 1);
			this.processSseLine(rawLine);
		}
	}

	finish(): void {
		if (!this.sse) {
			const raw = this.lineBuf.trim();
			this.lineBuf = "";
			if (raw) this.parsePayload(raw);
			return;
		}
		if (this.lineBuf.trim()) {
			this.processSseLine(this.lineBuf.replace(/\r$/, ""));
			this.lineBuf = "";
		}
		this.flushSseEvent();
	}

	private processSseLine(line: string): void {
		if (line === "") {
			this.flushSseEvent();
			return;
		}
		if (line.startsWith("data:")) {
			this.dataLines.push(line.slice(5).trimStart());
		}
	}

	private flushSseEvent(): void {
		if (!this.dataLines.length) return;
		const payload = this.dataLines.join("\n").trim();
		this.dataLines = [];
		if (payload && payload !== "[DONE]") this.parsePayload(payload);
	}

	private parsePayload(jsonText: string): void {
		let obj: any;
		try {
			obj = JSON.parse(jsonText);
		} catch {
			return;
		}
		if (!obj || typeof obj !== "object") return;
		if (typeof obj.model === "string" && obj.model) this.model = obj.model;
		if (typeof obj.message?.model === "string" && obj.message.model) this.model = obj.message.model;
		if (typeof obj.response?.model === "string" && obj.response.model) this.model = obj.response.model;
		if (typeof obj.modelVersion === "string" && obj.modelVersion) this.model = obj.modelVersion;

		if (this.protocol === "anthropic") {
			const u = obj.message?.usage ?? obj.usage;
			if (!u || typeof u !== "object") return;
			if (obj.type === "message_start" || !this.sse) {
				this.seenMessageStart = true;
				if (typeof u.input_tokens === "number") this.inputTokens = u.input_tokens;
				if (typeof u.cache_read_input_tokens === "number") this.cacheReadTokens = u.cache_read_input_tokens;
				if (typeof u.cache_creation_input_tokens === "number") this.cacheWriteTokens = u.cache_creation_input_tokens;
				if (typeof u.output_tokens === "number") this.outputTokens = Math.max(this.outputTokens, u.output_tokens);
			} else {
				// message_delta 等增量事件报告最终累计 output_tokens
				if (!this.seenMessageStart && typeof u.input_tokens === "number") this.inputTokens = Math.max(this.inputTokens, u.input_tokens);
				if (typeof u.cache_read_input_tokens === "number") this.cacheReadTokens = Math.max(this.cacheReadTokens, u.cache_read_input_tokens);
				if (typeof u.cache_creation_input_tokens === "number") this.cacheWriteTokens = Math.max(this.cacheWriteTokens, u.cache_creation_input_tokens);
				if (typeof u.output_tokens === "number") this.outputTokens = Math.max(this.outputTokens, u.output_tokens);
			}
			return;
		}

		if (this.protocol === "openai") {
			const u = obj.response?.usage ?? obj.usage;
			if (!u || typeof u !== "object") return;
			const input = u.input_tokens ?? u.prompt_tokens;
			const output = u.output_tokens ?? u.completion_tokens;
			const cached = u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens;
			if (typeof input === "number") this.inputTokens = Math.max(this.inputTokens, input);
			if (typeof output === "number") this.outputTokens = Math.max(this.outputTokens, output);
			if (typeof cached === "number") this.cacheReadTokens = Math.max(this.cacheReadTokens, cached);
			return;
		}

		if (this.protocol === "gemini") {
			const m = obj.usageMetadata ?? obj.response?.usageMetadata;
			if (!m || typeof m !== "object") return;
			const cached = typeof m.cachedContentTokenCount === "number" ? m.cachedContentTokenCount : 0;
			const prompt = typeof m.promptTokenCount === "number" ? m.promptTokenCount : 0;
			const candidates = typeof m.candidatesTokenCount === "number" ? m.candidatesTokenCount : 0;
			const thoughts = typeof m.thoughtsTokenCount === "number" ? m.thoughtsTokenCount : 0;
			if (prompt > 0) this.inputTokens = Math.max(this.inputTokens, Math.max(0, prompt - cached));
			if (cached > 0) this.cacheReadTokens = Math.max(this.cacheReadTokens, cached);
			if (candidates + thoughts > 0) this.outputTokens = Math.max(this.outputTokens, candidates + thoughts);
		}
	}

	toTokenUsage(): TokenUsage & { cacheWrite?: number } {
		return {
			input: this.inputTokens,
			output: this.outputTokens,
			...(this.cacheReadTokens > 0 ? { cacheRead: this.cacheReadTokens } : {}),
			...(this.cacheWriteTokens > 0 ? { cacheWrite: this.cacheWriteTokens } : {}),
		};
	}
}

function protocolErrorBody(protocol: ProxyProtocol, message: string, code = "budget_exceeded"): string {
	if (protocol === "anthropic") {
		return JSON.stringify({ type: "error", error: { type: "rate_limit_error", message } });
	}
	if (protocol === "gemini") {
		return JSON.stringify({ error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } });
	}
	return JSON.stringify({ error: { message, type: "insufficient_quota", code } });
}

function extractClientToken(req: IncomingMessage, url: URL): string | undefined {
	const auth = req.headers.authorization;
	if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
	const anthropicKey = req.headers["x-api-key"];
	if (typeof anthropicKey === "string" && anthropicKey.trim()) return anthropicKey.trim();
	const googKey = req.headers["x-goog-api-key"];
	if (typeof googKey === "string" && googKey.trim()) return googKey.trim();
	const queryKey = url.searchParams.get("key");
	if (queryKey?.trim()) return queryKey.trim();
	return undefined;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_REQUEST_BYTES) throw new Error("代理请求体超过 16MB 限制");
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

interface ParsedProxyRoute {
	protocol: ProxyProtocol;
	subpath: string;
	poolId: string;
	memberKind?: AgentKind;
	memberApi?: ApiMemberConfig;
}

function parseProxyRoute(pathname: string, config: AppConfig): ParsedProxyRoute | undefined {
	const memberMatch = pathname.match(/^\/proxy\/member\/([a-z0-9_]+)(\/.*)?$/);
	if (memberMatch) {
		const kind = memberMatch[1]! as AgentKind;
		const agent = config.agents[kind];
		if (!agent?.api) return undefined;
		const protocol: ProxyProtocol = agent.api.type === "anthropic-compatible" ? "anthropic" : "openai";
		return {
			protocol,
			subpath: memberMatch[2] || "/",
			poolId: `member:${kind}`,
			memberKind: kind,
			memberApi: agent.api,
		};
	}
	const protoMatch = pathname.match(/^\/proxy\/(anthropic|openai|gemini)(\/.*)?$/);
	if (!protoMatch) return undefined;
	const protocol = protoMatch[1]! as ProxyProtocol;
	return {
		protocol,
		subpath: protoMatch[2] || "/",
		poolId: `proto:${protocol}`,
	};
}

export class LocalProxy {
	private readonly deps: LocalProxyDeps;
	private readonly tokens = new Map<string, IssuedProxyToken>();
	private readonly memberTokens = new Map<string, string>();
	private readonly keyPool: StickyKeyPool;
	private redactor: Redactor;
	private lastRedactConfigKey = "";
	private listenUrl?: string;
	private readonly onUrlChange = new Set<(url: string | undefined) => void>();
	private readonly activeUsage = new Map<string, { costUsd: number; events: number }>();
	private totalRequests = 0;
	private totalRetries = 0;
	private totalBlocked = 0;
	private totalRedacted = 0;
	private readonly recentRedactions: RedactionAuditEntry[] = [];
	private readonly recentRequests: ProxyRequestLogEntry[] = [];
	private readonly modelAcc = new Map<
		string,
		{
			requests: number;
			errors: number;
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			durationTotalMs: number;
			costUsd: number;
			ttfts: number[];
			tpsList: number[];
		}
	>();

	constructor(deps: LocalProxyDeps) {
		this.deps = deps;
		const now = deps.now ?? (() => Date.now());
		this.keyPool = new StickyKeyPool(now, deps.affinityFile);
		this.redactor = new Redactor();
	}

	baseUrl(): string | undefined {
		return this.listenUrl;
	}

	setListenUrl(url: string | undefined): void {
		const normalized = url ? url.replace(/\/+$/, "") : undefined;
		if (this.listenUrl === normalized) return;
		this.listenUrl = normalized;
		for (const listener of this.onUrlChange) {
			try { listener(normalized); } catch {}
		}
	}

	subscribeUrl(listener: (url: string | undefined) => void): () => void {
		this.onUrlChange.add(listener);
		return () => this.onUrlChange.delete(listener);
	}

	/** 判断给定本机 CLI 成员是否应被代理接管 */
	shouldCaptureCli(kind: AgentKind): boolean {
		const cfg = this.deps.getConfig().proxy;
		if (!cfg?.enabled) return false;
		if (kind === "claude" || kind === "codex" || kind === "gemini") {
			return cfg.captureCli[kind] !== false;
		}
		return true;
	}

	snapshot(): ProxyGatewaySnapshot {
		const cfg = this.deps.getConfig().proxy;
		const models: ProxyModelStat[] = [...this.modelAcc.entries()]
			.map(([model, s]) => ({
				model,
				requests: s.requests,
				errors: s.errors,
				inputTokens: s.inputTokens,
				outputTokens: s.outputTokens,
				cacheReadTokens: s.cacheReadTokens,
				cacheHitRate: s.inputTokens + s.cacheReadTokens > 0 ? Math.round((s.cacheReadTokens / (s.inputTokens + s.cacheReadTokens)) * 100) : null,
				medianTtftMs: medianOf(s.ttfts),
				medianTps: medianOf(s.tpsList),
				avgDurationMs: s.requests ? Math.round(s.durationTotalMs / s.requests) : 0,
				costUsd: Number(s.costUsd.toFixed(6)),
			}))
			.sort((a, b) => b.requests - a.requests);
		return {
			enabled: Boolean(cfg?.enabled),
			mode: cfg?.mode ?? "byok",
			listenUrl: this.listenUrl ?? null,
			bridgeEnabled: Boolean(cfg?.anthropicBridge?.enabled),
			totals: {
				requests: this.totalRequests,
				retries: this.totalRetries,
				blocked: this.totalBlocked,
				redacted: this.totalRedacted,
			},
			pool: this.keyPool.status(),
			models,
			recentRedactions: [...this.recentRedactions],
			recentRequests: [...this.recentRequests],
		};
	}

	private recordRedactionAudit(entry: RedactionAuditEntry): void {
		this.totalRedacted += entry.count;
		this.recentRedactions.unshift(entry);
		if (this.recentRedactions.length > 30) this.recentRedactions.length = 30;
	}

	private recordRequestLog(entry: ProxyRequestLogEntry): void {
		this.recentRequests.unshift(entry);
		if (this.recentRequests.length > 50) this.recentRequests.length = 50;
	}

	private recordModelMetric(args: {
		model: string;
		ok: boolean;
		durationMs: number;
		ttftMs: number | null;
		tps: number | null;
		usage: TokenUsage;
		costUsd?: number;
		retries: number;
	}): void {
		this.totalRetries += args.retries;
		let acc = this.modelAcc.get(args.model);
		if (!acc) {
			acc = { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, durationTotalMs: 0, costUsd: 0, ttfts: [], tpsList: [] };
			this.modelAcc.set(args.model, acc);
		}
		acc.requests++;
		if (!args.ok) acc.errors++;
		acc.inputTokens += args.usage.input;
		acc.outputTokens += args.usage.output;
		acc.cacheReadTokens += args.usage.cacheRead ?? 0;
		acc.durationTotalMs += args.durationMs;
		acc.costUsd += args.costUsd ?? 0;
		if (args.ttftMs !== null) {
			acc.ttfts.push(args.ttftMs);
			if (acc.ttfts.length > 100) acc.ttfts.shift();
		}
		if (args.tps !== null) {
			acc.tpsList.push(args.tps);
			if (acc.tpsList.length > 100) acc.tpsList.shift();
		}
	}

	/** 判断 API 成员是否应经过代理（全局启用代理 或 自身配置了多 Key 池） */
	shouldRouteApiMember(api: ApiMemberConfig): boolean {
		const cfg = this.deps.getConfig().proxy;
		if (cfg?.enabled) {
			if (cfg.mode === "relay") return cfg.relay.routeMembers !== false;
			return true;
		}
		return Boolean((api.apiKeys?.length ?? 0) > 1 || (api.credentials?.length ?? 0) > 1);
	}

	issueToken(meta: Omit<IssuedProxyToken, "token">): string {
		const token = `lemma-${randomUUID().replace(/-/g, "")}`;
		this.tokens.set(token, { ...meta, token });
		if (meta.callId && !this.activeUsage.has(meta.callId)) {
			this.activeUsage.set(meta.callId, { costUsd: 0, events: 0 });
		}
		return token;
	}

	/** 为 API 成员复用一个稳定的本地代理占位令牌，避免反复生成泄漏 */
	memberTokenFor(agent: AgentKind, protocol: ProxyProtocol): string {
		const key = `${agent}:${protocol}`;
		const existing = this.memberTokens.get(key);
		if (existing && this.tokens.has(existing)) return existing;
		const token = this.issueToken({ agent, protocol });
		this.memberTokens.set(key, token);
		return token;
	}

	revokeToken(token: string | undefined): void {
		if (!token) return;
		this.tokens.delete(token);
	}

	/** 供 dispatch 结算前查询本次 callId 是否已经由代理累加花费（避免与退出总结算重复扣减） */
	consumeCallReport(callId: string): { costUsd: number; events: number } | undefined {
		const rec = this.activeUsage.get(callId);
		if (rec) this.activeUsage.delete(callId);
		return rec;
	}

	/** 构建注入到 CLI 子进程环境变量中的代理覆写项 */
	cliEnvFor(kind: AgentKind, meta: { taskId?: string; sessionId?: string; callId?: string; model?: string }): { env: Record<string, string>; token: string } | undefined {
		const base = this.listenUrl;
		if (!base || !this.shouldCaptureCli(kind)) return undefined;
		const protocol: ProxyProtocol = kind === "codex" ? "openai" : kind === "gemini" ? "gemini" : "anthropic";
		const token = this.issueToken({ agent: kind, protocol, ...meta });
		if (kind === "claude") {
			return {
				token,
				env: {
					ANTHROPIC_BASE_URL: `${base}/proxy/anthropic`,
					ANTHROPIC_API_KEY: token,
					ANTHROPIC_AUTH_TOKEN: token,
				},
			};
		}
		if (kind === "codex") {
			return {
				token,
				env: {
					OPENAI_BASE_URL: `${base}/proxy/openai/v1`,
					OPENAI_API_KEY: token,
				},
			};
		}
		if (kind === "gemini") {
			return {
				token,
				env: {
					GOOGLE_GEMINI_BASE_URL: `${base}/proxy/gemini`,
					GEMINI_API_KEY: token,
				},
			};
		}
		return undefined;
	}

	private ensureRedactor(config: AppConfig): Redactor {
		const r = config.proxy?.redact;
		const key = JSON.stringify({ allowlist: r?.allowlist ?? [], customPatterns: r?.customPatterns ?? [] });
		if (key !== this.lastRedactConfigKey) {
			this.lastRedactConfigKey = key;
			this.redactor = new Redactor({
				allowlist: r?.allowlist,
				customPatterns: r?.customPatterns,
			});
		}
		return this.redactor;
	}

	private resolveRelayToken(config: AppConfig): string | undefined {
		const relay = config.proxy?.relay;
		if (!relay) return undefined;
		for (const envName of relay.tokenEnv) {
			const v = process.env[envName];
			if (v?.trim()) return v.trim();
		}
		return readCredential(relay.credential);
	}

	private resolveUpstream(route: ParsedProxyRoute, config: AppConfig): { baseUrl: string; keys: string[] } {
		if (route.memberApi) {
			return {
				baseUrl: route.memberApi.baseUrl,
				keys: resolveKeyPool(route.memberApi),
			};
		}
		const upstream: ProxyUpstreamConfig = config.proxy?.upstreams[route.protocol] ?? {};
		if (route.protocol === "anthropic") {
			const explicitKeys = resolveKeyPool(upstream);
			const claude = !upstream.baseUrl || !explicitKeys.length ? claudeSettingsEnv() : {};
			const baseUrl = upstream.baseUrl ?? claude.baseUrl ?? "https://api.anthropic.com";
			const keys = explicitKeys.length ? explicitKeys : resolveKeyPool({ ...upstream, extraKeys: [claude.token] });
			return { baseUrl, keys };
		}
		if (route.protocol === "openai") {
			return {
				baseUrl: upstream.baseUrl ?? "https://api.openai.com",
				keys: resolveKeyPool(upstream),
			};
		}
		return {
			baseUrl: upstream.baseUrl ?? "https://generativelanguage.googleapis.com",
			keys: resolveKeyPool(upstream),
		};
	}

	private priceFor(meta: IssuedProxyToken, modelId: string | undefined, config: AppConfig): Price | undefined {
		const agent = config.agents[meta.agent];
		if (!agent) return undefined;
		const target = modelId ?? meta.model ?? agent.defaultModel;
		if (target) {
			const matched = agent.models.find((m) => m.id === target)?.price;
			if (matched) return matched;
		}
		return agent.models[0]?.price;
	}

	/**
	 * 处理 `/proxy/*` 请求；若路径不是 `/proxy/*` 返回 `false` 交由外层路由继续处理。
	 */
	async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
		if (!url.pathname.startsWith("/proxy/")) return false;

		const config = this.deps.getConfig();
		const route = parseProxyRoute(url.pathname, config);
		if (!route) {
			res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: "未知代理路由" }));
			return true;
		}

		const clientToken = extractClientToken(req, url);
		const meta = clientToken ? this.tokens.get(clientToken) : undefined;
		if (!meta) {
			res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
			res.end(protocolErrorBody(route.protocol, "无效的本地代理令牌", "invalid_proxy_token"));
			return true;
		}

		if (this.deps.checkBudget) {
			const check = await this.deps.checkBudget(meta);
			if (!check.allowed) {
				res.writeHead(429, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
				res.end(protocolErrorBody(route.protocol, check.message ?? "当前运行已达到预算上限，代理已熔断。", "budget_exceeded"));
				return true;
			}
		}

		const proxyCfg = config.proxy;
		const now = this.deps.now ?? (() => Date.now());
		this.totalRequests++;
		const rawBody = await readRequestBody(req);
		let outboundBody: Buffer = rawBody;
		let parsedBody: Record<string, unknown> | undefined;
		let redactedCount = 0;
		let redactedKinds: string[] = [];
		const requestVault = new Map<string, string>();
		const reqContentType = String(req.headers["content-type"] ?? "");
		let requestedModel = meta.model;

		if (rawBody.length > 0 && reqContentType.toLowerCase().includes("application/json")) {
			try {
				parsedBody = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
				if (typeof parsedBody.model === "string" && parsedBody.model) requestedModel = parsedBody.model;
				if (proxyCfg?.redact.enabled) {
					const action = proxyCfg.redact.action ?? "mask";
					const redacted = this.ensureRedactor(config).redactJson(parsedBody, requestVault);
					redactedCount = redacted.count;
					redactedKinds = redacted.kinds;
					if (redactedCount > 0) {
						this.recordRedactionAudit({
							at: now(),
							agent: meta.agent,
							protocol: route.protocol,
							action,
							count: redactedCount,
							kinds: redactedKinds,
						});
						if (action === "block") {
							this.totalBlocked++;
							this.recordRequestLog({
								at: now(),
								agent: meta.agent,
								protocol: route.protocol,
								poolId: route.poolId,
								...(requestedModel ? { requestedModel } : {}),
								targetLabel: "privacy-guard",
								status: 403,
								ok: false,
								bridged: false,
								retries: 0,
								redactedCount,
								blocked: true,
								durationMs: 0,
								ttftMs: null,
								tps: null,
								inputTokens: 0,
								outputTokens: 0,
								cacheReadTokens: 0,
							});
							res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
							res.end(
								protocolErrorBody(
									route.protocol,
									`请求包含敏感凭据（${redactedKinds.join(", ")}），已按隐私策略拦截。`,
									"privacy_policy_blocked",
								),
							);
							return true;
						}
						if (action === "mask") {
							parsedBody = redacted.value as Record<string, unknown>;
							outboundBody = Buffer.from(JSON.stringify(parsedBody), "utf8");
						}
					}
				}
			} catch {
				/* 非法或非 JSON 原样透传 */
			}
		}

		// Gemini CLI 可能把 ?key=<localToken> 放在 query 上，转发上游前剥离本地占位 key
		const searchParams = new URLSearchParams(url.search);
		if (searchParams.get("key") === clientToken) searchParams.delete("key");
		const cleanSearch = searchParams.toString() ? `?${searchParams.toString()}` : "";

		const useRelay = proxyCfg?.mode === "relay" && Boolean(proxyCfg.relay.url) && (!route.memberApi || proxyCfg.relay.routeMembers !== false);
		const groupCfg = !useRelay && !route.memberApi ? proxyCfg?.groups?.[route.protocol] : undefined;
		const useAnthropicBridge =
			!useRelay &&
			!groupCfg?.targets.length &&
			route.protocol === "anthropic" &&
			route.subpath === "/v1/messages" &&
			Boolean(proxyCfg?.anthropicBridge?.enabled) &&
			parsedBody !== undefined;

		// 应用 compactModel 降级与 modelMap 别名重写
		let routedModel = requestedModel;
		if (parsedBody) {
			if (proxyCfg?.compactModel && isCompactPrompt(parsedBody)) {
				routedModel = proxyCfg.compactModel;
			}
			const bridgeMap = useAnthropicBridge ? proxyCfg?.anthropicBridge?.modelMap : undefined;
			const mapped = (routedModel ? bridgeMap?.[routedModel] : undefined) ?? (routedModel ? proxyCfg?.modelMap?.[routedModel] : undefined);
			if (mapped) routedModel = mapped;
		}

		const stickyCfg = proxyCfg?.sticky ?? { enabled: true, ttlSeconds: 300, cooldownSeconds: 60 };
		const sessionKey =
			meta.sessionId ||
			meta.taskId ||
			(typeof req.headers["x-lemma-session-id"] === "string" ? req.headers["x-lemma-session-id"] : undefined) ||
			(typeof req.headers["x-codex-window-id"] === "string" ? req.headers["x-codex-window-id"] : undefined) ||
			meta.callId ||
			meta.agent;

		const poolId = groupCfg?.targets.length ? `group:${route.protocol}` : useAnthropicBridge ? "bridge:anthropic-openai" : route.poolId;
		let candidates: UpstreamCandidate[];
		if (useRelay) {
			const relayUrl = proxyCfg!.relay.url!;
			const relayPath = route.memberKind ? `/member/${route.memberKind}${route.subpath}` : `/${route.protocol}${route.subpath}`;
			const relayToken = this.resolveRelayToken(config);
			if (!relayToken) {
				res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
				res.end(protocolErrorBody(route.protocol, "托管中转模式缺少 relay token，请检查环境变量或本机凭据。", "missing_relay_token"));
				return true;
			}
			candidates = [
				{
					cooldownId: "relay",
					key: relayToken,
					baseUrl: joinUpstreamUrl(relayUrl, relayPath, cleanSearch),
					protocol: route.protocol,
					label: "relay",
				},
			];
		} else if (groupCfg?.targets.length) {
			const expanded: UpstreamCandidate[] = [];
			for (const t of groupCfg.targets) {
				const proto = t.protocol ?? route.protocol;
				const keys = resolveKeyPool(t);
				for (const k of keys) {
					expanded.push({
						cooldownId: keyHashOf(`${proto}\0${t.baseUrl}\0${k}\0${t.model ?? ""}`),
						key: k,
						baseUrl: t.baseUrl,
						protocol: proto,
						model: t.model,
						label: t.name ?? t.baseUrl,
					});
				}
			}
			candidates = this.keyPool.pickFromCandidates(poolId, expanded, sessionKey, stickyCfg.enabled, groupCfg.strategy);
			if (!candidates.length) {
				res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
				res.end(protocolErrorBody(route.protocol, `路由组 ${poolId} 未配置可用 API Key。`, "missing_api_key"));
				return true;
			}
		} else if (useAnthropicBridge) {
			const bridge = proxyCfg!.anthropicBridge!;
			const bridgeBase = bridge.baseUrl ?? proxyCfg?.upstreams.openai.baseUrl ?? "https://api.openai.com";
			const bridgeKeys = resolveKeyPool(bridge);
			const keys = bridgeKeys.length ? bridgeKeys : resolveKeyPool(proxyCfg?.upstreams.openai ?? {});
			const expanded: UpstreamCandidate[] = keys.map((k) => ({
				cooldownId: keyHashOf(`openai\0${bridgeBase}\0${k}`),
				key: k,
				baseUrl: bridgeBase,
				protocol: "openai",
				label: "anthropic-bridge",
			}));
			candidates = this.keyPool.pickFromCandidates(poolId, expanded, sessionKey, stickyCfg.enabled, "rotate");
			if (!candidates.length) {
				res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
				res.end(protocolErrorBody(route.protocol, "Anthropic 协议桥接未配置可用 OpenAI 兼容密钥。", "missing_api_key"));
				return true;
			}
		} else {
			const upstream = this.resolveUpstream(route, config);
			const expanded: UpstreamCandidate[] = upstream.keys.map((k) => ({
				cooldownId: keyHashOf(k),
				key: k,
				baseUrl: upstream.baseUrl,
				protocol: route.protocol,
				label: route.poolId,
			}));
			candidates = this.keyPool.pickFromCandidates(poolId, expanded, sessionKey, stickyCfg.enabled, "rotate");
			if (!candidates.length) {
				res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
				res.end(protocolErrorBody(route.protocol, `上游 ${poolId} 未配置可用 API Key。`, "missing_api_key"));
				return true;
			}
		}

		const fetchFn = this.deps.fetchImpl ?? fetch;
		const controller = new AbortController();
		const onClientAbort = () => controller.abort();
		req.once("aborted", onClientAbort);
		res.once("close", onClientAbort);

		const maxAttempts = useRelay ? 1 : Math.min(candidates.length, 6);
		let finalResponse: Response | undefined;
		let winningCandidate: UpstreamCandidate | undefined;
		let usedBridge = false;
		let retries = 0;
		let strippedSignatures = false;
		const reqStartedAt = Date.now();

		const buildUpstreamHeaders = (cand: UpstreamCandidate, isBridged: boolean): Headers => {
			const headers = new Headers();
			for (const [k, v] of Object.entries(req.headers)) {
				const lower = k.toLowerCase();
				if (HOP_BY_HOP_HEADERS.has(lower)) continue;
				if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") continue;
				if (isBridged && (lower === "anthropic-version" || lower === "anthropic-beta")) continue;
				if (Array.isArray(v)) headers.set(k, v.join(", "));
				else if (typeof v === "string") headers.set(k, v);
			}
			if (useRelay) {
				headers.set("authorization", `Bearer ${cand.key}`);
				if (meta.taskId) headers.set("x-lemma-task-id", meta.taskId);
				if (meta.sessionId) headers.set("x-lemma-session-id", meta.sessionId);
				headers.set("x-lemma-member", meta.agent);
			} else if (cand.protocol === "anthropic") {
				headers.set("x-api-key", cand.key);
			} else if (cand.protocol === "gemini") {
				headers.set("x-goog-api-key", cand.key);
			} else {
				headers.set("authorization", `Bearer ${cand.key}`);
			}
			return headers;
		};

		const prepareCandidateRequest = (cand: UpstreamCandidate): { url: string; body: Buffer; isBridged: boolean } => {
			if (useRelay) return { url: cand.baseUrl, body: outboundBody, isBridged: false };
			const isBridged = route.protocol === "anthropic" && route.subpath === "/v1/messages" && cand.protocol === "openai" && parsedBody !== undefined;
			const effectiveModel = cand.model ?? routedModel;
			if (isBridged) {
				const translated = anthropicToOpenAiRequest(parsedBody!, effectiveModel ?? "gpt-4.1");
				return {
					url: joinUpstreamUrl(cand.baseUrl, "/v1/chat/completions", cleanSearch),
					body: Buffer.from(JSON.stringify(translated), "utf8"),
					isBridged: true,
				};
			}
			let bodyBuf = outboundBody;
			if (parsedBody && effectiveModel && effectiveModel !== parsedBody.model) {
				bodyBuf = Buffer.from(JSON.stringify({ ...parsedBody, model: effectiveModel }), "utf8");
			}
			return {
				url: joinUpstreamUrl(cand.baseUrl, route.subpath, cleanSearch),
				body: bodyBuf,
				isBridged: false,
			};
		};

		try {
			for (let attempt = 0; attempt < maxAttempts; attempt++) {
				const cand = candidates[attempt]!;
				for (;;) {
					const prep = prepareCandidateRequest(cand);
					const upstreamRes = await fetchFn(prep.url, {
						method: req.method ?? "POST",
						headers: buildUpstreamHeaders(cand, prep.isBridged),
						body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(prep.body),
						signal: controller.signal,
					});

					if (upstreamRes.ok) {
						if (!useRelay) {
							this.keyPool.markSuccessById(poolId, sessionKey, cand.cooldownId, stickyCfg.ttlSeconds, stickyCfg.enabled, {
								label: cand.label,
								protocol: cand.protocol,
								failover: attempt > 0,
							});
						}
						finalResponse = upstreamRes;
						winningCandidate = cand;
						usedBridge = prep.isBridged;
						break;
					}

					const errText = await upstreamRes.text();
					// 若因跨账号/跨中转思考块签名失效返回 400：剥离兼容签名后用同一个健康 Key 重发一次，不误拉黑 Key
					if (!prep.isBridged && !strippedSignatures && isSignatureRefused(upstreamRes.status, errText)) {
						const stripped = stripIncompatibleSignatures(route.protocol, prep.body);
						if (stripped.stripped) {
							outboundBody = stripped.body;
							try { parsedBody = JSON.parse(stripped.body.toString("utf8")); } catch {}
							strippedSignatures = true;
							retries++;
							continue;
						}
					}

					if (!useRelay && attempt + 1 < maxAttempts && shouldFailoverStatus(upstreamRes.status, errText)) {
						const cooldownMs = parseRetryAfterMs(upstreamRes.headers, errText, stickyCfg.cooldownSeconds, now());
						this.keyPool.markFailedById(poolId, sessionKey, cand.cooldownId, cooldownMs, {
							label: cand.label,
							protocol: cand.protocol,
						});
						retries++;
						break;
					}

					if (!useRelay && shouldFailoverStatus(upstreamRes.status, errText)) {
						const cooldownMs = parseRetryAfterMs(upstreamRes.headers, errText, stickyCfg.cooldownSeconds, now());
						this.keyPool.markFailedById(poolId, sessionKey, cand.cooldownId, cooldownMs, {
							label: cand.label,
							protocol: cand.protocol,
						});
					}
					finalResponse = new Response(errText, { status: upstreamRes.status, headers: upstreamRes.headers });
					winningCandidate = cand;
					usedBridge = prep.isBridged;
					break;
				}
				if (finalResponse) break;
			}
		} catch (error) {
			if (!controller.signal.aborted && !res.headersSent) {
				res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
				res.end(protocolErrorBody(route.protocol, `上游请求失败：${error instanceof Error ? error.message : String(error)}`, "upstream_error"));
			}
			return true;
		} finally {
			req.off("aborted", onClientAbort);
			res.off("close", onClientAbort);
		}

		if (!finalResponse) {
			if (!res.headersSent) {
				res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
				res.end(protocolErrorBody(route.protocol, "未收到上游响应。", "upstream_error"));
			}
			return true;
		}

		const outHeaders: Record<string, string> = {};
		finalResponse.headers.forEach((v, k) => {
			const lower = k.toLowerCase();
			if (lower === "content-length" || lower === "content-encoding" || lower === "transfer-encoding" || lower === "connection") return;
			outHeaders[k] = v;
		});

		const resContentType = finalResponse.headers.get("content-type");
		const isSse = (resContentType ?? "").toLowerCase().includes("text/event-stream");
		const translateBridgeOk = usedBridge && finalResponse.ok;
		if (translateBridgeOk) {
			outHeaders["content-type"] = isSse ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8";
		}
		res.writeHead(finalResponse.status, outHeaders);

		const sniffer = new UsageSniffer(route.protocol, translateBridgeOk && !isSse ? "application/json" : resContentType);
		const restore = Boolean(proxyCfg?.redact.restoreInResponse && redactedCount > 0 && proxyCfg?.redact.action === "mask");
		const redactor = this.ensureRedactor(config);
		const unredactor = restore ? new StreamUnredactor((t) => redactor.restoreText(t, requestVault)) : undefined;
		const effectiveTargetModel = winningCandidate?.model ?? routedModel;
		let firstChunkAt: number | undefined;

		if (translateBridgeOk && !isSse) {
			try {
				const rawText = await finalResponse.text();
				firstChunkAt = Date.now();
				const parsedOai = JSON.parse(rawText);
				const anthropicJson = openAiToAnthropicJsonResponse(parsedOai, requestedModel ?? effectiveTargetModel ?? "unknown");
				const encoded = JSON.stringify(anthropicJson);
				sniffer.push(encoded);
				const emitted = restore ? redactor.restoreText(encoded, requestVault) : encoded;
				if (!res.destroyed) res.write(emitted);
			} catch {
				/* 上游返回非法 JSON 时跳过桥接写空响应 */
			}
		} else {
			const sseTranslator = translateBridgeOk && isSse ? new OpenAiToAnthropicSseTranslator(requestedModel ?? effectiveTargetModel ?? "unknown") : undefined;
			if (finalResponse.body) {
				const decoder = new TextDecoder();
				const reader = finalResponse.body.getReader();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						const text = decoder.decode(value, { stream: true });
						if (text) {
							if (firstChunkAt === undefined) firstChunkAt = Date.now();
							const normalized = sseTranslator ? sseTranslator.push(text) : text;
							if (normalized) {
								sniffer.push(normalized);
								const emit = unredactor ? unredactor.push(normalized) : normalized;
								if (emit && !res.destroyed) res.write(emit);
							}
						}
					}
					const tail = decoder.decode();
					const flushedBridge = (sseTranslator ? sseTranslator.push(tail) + sseTranslator.finish() : tail);
					if (flushedBridge) {
						if (firstChunkAt === undefined) firstChunkAt = Date.now();
						sniffer.push(flushedBridge);
						const emit = unredactor ? unredactor.push(flushedBridge) : flushedBridge;
						if (emit && !res.destroyed) res.write(emit);
					}
					if (unredactor) {
						const rem = unredactor.flush();
						if (rem && !res.destroyed) res.write(rem);
					}
				} catch {
					/* 流中断时仍尽量提交已嗅探到的部分用量 */
				}
			} else if (sseTranslator) {
				const emptyDone = sseTranslator.finish();
				if (emptyDone) {
					sniffer.push(emptyDone);
					if (!res.destroyed) res.write(emptyDone);
				}
			}
		}
		sniffer.finish();
		if (!res.writableEnded) res.end();

		const endedAt = Date.now();
		const durationMs = Math.max(1, endedAt - reqStartedAt);
		const ttftMs = firstChunkAt !== undefined ? Math.max(0, firstChunkAt - reqStartedAt) : null;
		const usage = sniffer.toTokenUsage();
		const tps = usage.output >= 20 ? Number((usage.output / (Math.max(1, endedAt - (firstChunkAt ?? reqStartedAt)) / 1000)).toFixed(1)) : null;
		const usedModel = usedBridge ? effectiveTargetModel : (sniffer.model ?? effectiveTargetModel ?? requestedModel);
		const hasTokens = usage.input > 0 || usage.output > 0 || (usage.cacheRead ?? 0) > 0;
		const costUsd = hasTokens ? calculateUsageCost(this.priceFor(meta, usedModel, config), usage) : undefined;
		this.recordModelMetric({
			model: usedModel ?? route.poolId,
			ok: finalResponse.ok,
			durationMs,
			ttftMs,
			tps,
			usage,
			costUsd,
			retries,
		});
		this.recordRequestLog({
			at: endedAt,
			agent: meta.agent,
			protocol: route.protocol,
			poolId,
			...(requestedModel ? { requestedModel } : {}),
			...(usedModel ? { targetModel: usedModel } : {}),
			targetLabel: winningCandidate?.label ?? poolId,
			status: finalResponse.status,
			ok: finalResponse.ok,
			bridged: usedBridge,
			retries,
			redactedCount,
			durationMs,
			ttftMs,
			tps,
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheReadTokens: usage.cacheRead ?? 0,
			...(costUsd !== undefined ? { costUsd } : {}),
		});
		if (meta.callId && costUsd !== undefined && costUsd > 0) {
			const prev = this.activeUsage.get(meta.callId) ?? { costUsd: 0, events: 0 };
			prev.costUsd += costUsd;
			prev.events++;
			this.activeUsage.set(meta.callId, prev);
		}
		if (this.deps.onUsage && (hasTokens || costUsd !== undefined)) {
			await Promise.resolve(
				this.deps.onUsage({
					agent: meta.agent,
					protocol: route.protocol,
					taskId: meta.taskId,
					sessionId: meta.sessionId,
					callId: meta.callId,
					model: usedModel,
					usage,
					costUsd,
					status: finalResponse.status,
					redactedCount,
					retries,
				}),
			).catch(() => {});
		}
		return true;
	}
}

export interface ProxyServerHandle {
	url: string;
	close(): Promise<void>;
}

/** 仅启动代理路由的轻量本地 HTTP 服务（用于 `--no-web`、单轮或离线测试场景） */
export async function startProxyServer(proxy: LocalProxy, preferredPort = 8787): Promise<ProxyServerHandle> {
	let port = preferredPort;
	const server: Server = createServer((req, res) => {
		const host = String(req.headers.host ?? "");
		if (host && !host.startsWith(`127.0.0.1:${port}`) && !host.startsWith(`localhost:${port}`)) {
			res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: "bad host" }));
			return;
		}
		void proxy.handle(req, res).then((handled) => {
			if (!handled && !res.headersSent) {
				res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "not found" }));
			}
		}).catch((err) => {
			if (!res.headersSent && !res.destroyed) {
				res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
			}
		});
	});
	for (let attempt = 0; ; attempt++) {
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
			});
			port = (server.address() as { port: number }).port;
			break;
		} catch (error: any) {
			if (error?.code !== "EADDRINUSE" || attempt >= 9 || port === 0) throw error;
			port++;
		}
	}
	const url = `http://127.0.0.1:${port}`;
	proxy.setListenUrl(url);
	return {
		url,
		async close() {
			proxy.setListenUrl(undefined);
			const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
			server.closeAllConnections();
			await stopped;
		},
	};
}
