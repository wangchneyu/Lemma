import { createHmac, randomBytes } from "node:crypto";
import type { RedactPatternConfig } from "./config.ts";

const PLACEHOLDER_PREFIX = "{{LEMMA_SECRET_";
const PLACEHOLDER_RE = /\{\{LEMMA_SECRET_[A-Z0-9_]+_[a-f0-9]{8}\}\}/g;
const MAX_PLACEHOLDER_TAIL = 80;
const DUMMY_VALUE_RE = /^(?:your[-_]|xxx+|example|changeme|placeholder|dummy|test[-_]key|<[^>]+>|\$\{[^}]+\})/i;

interface Rule {
	kind: string;
	regex: RegExp;
	/** Group index to redact when match captures prefix/suffix groups; 0 = whole match. */
	group?: number;
}

const BUILTIN_RULES: Rule[] = [
	{ kind: "PRIVATE_KEY", regex: /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g },
	{ kind: "ANTHROPIC_KEY", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
	{ kind: "OPENAI_KEY", regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g },
	{ kind: "GEMINI_KEY", regex: /\bAIza[0-9A-Za-z_-]{35,}\b/g },
	{ kind: "GITHUB_TOKEN", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
	{ kind: "AWS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/g },
	{ kind: "URI_SECRET", regex: /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@"']+:)(?!\{\{LEMMA_SECRET_)([^@\s/"']{4,})(@)/g, group: 2 },
	{
		kind: "ENV_SECRET",
		regex: /((?:^|[\r\n])[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_TOKEN|AUTH_TOKEN)[ \t]*[=:][ \t]*["']?)([A-Za-z0-9_./+=-]{8,})(["']?)/g,
		group: 2,
	},
];

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileCustomRule(pattern: RedactPatternConfig): Rule {
	if (pattern.prefix) {
		const len = pattern.minLength ?? 8;
		return {
			kind: pattern.kind,
			regex: new RegExp(`${escapeRegExp(pattern.prefix)}[A-Za-z0-9_-]{${len},}`, "g"),
		};
	}
	return {
		kind: pattern.kind,
		regex: new RegExp(pattern.regex!, pattern.regex!.includes("(?") ? "g" : "g"),
	};
}

export class Redactor {
	private readonly secret: Buffer;
	private readonly allowlist: Set<string>;
	private readonly exemptPrefixes: string[];
	private readonly rules: Rule[];
	private readonly vault = new Map<string, string>();

	constructor(options: { hmacSecret?: string | Buffer; allowlist?: string[]; customPatterns?: RedactPatternConfig[]; exemptPrefixes?: string[] } = {}) {
		this.secret = Buffer.isBuffer(options.hmacSecret)
			? options.hmacSecret
			: options.hmacSecret
				? Buffer.from(options.hmacSecret, "utf8")
				: randomBytes(32);
		this.allowlist = new Set(options.allowlist ?? []);
		this.exemptPrefixes = [PLACEHOLDER_PREFIX, "lemma-", ...(options.exemptPrefixes ?? [])];
		this.rules = [...BUILTIN_RULES, ...(options.customPatterns ?? []).map(compileCustomRule)];
	}

	private placeholderFor(kind: string, value: string): string {
		const digest = createHmac("sha256", this.secret).update(`${kind}:${value}`).digest("hex").slice(0, 8);
		const placeholder = `${PLACEHOLDER_PREFIX}${kind}_${digest}}}`;
		this.vault.set(placeholder, value);
		return placeholder;
	}

	private isExempt(value: string): boolean {
		if (!value || this.allowlist.has(value) || DUMMY_VALUE_RE.test(value)) return true;
		return this.exemptPrefixes.some((p) => value.startsWith(p));
	}

	redactText(input: string, outMap?: Map<string, string>): { text: string; count: number; kinds: string[] } {
		if (!input || input.length > 512_000) return { text: input, count: 0, kinds: [] };
		let text = input;
		let count = 0;
		const kinds = new Set<string>();
		for (const rule of this.rules) {
			const re = new RegExp(rule.regex.source, rule.regex.flags.includes("g") ? rule.regex.flags : `${rule.regex.flags}g`);
			text = text.replace(re, (...args) => {
				const full = args[0] as string;
				if (rule.group !== undefined) {
					const g1 = (args[1] as string | undefined) ?? "";
					const target = (args[rule.group] as string | undefined) ?? "";
					const g3 = (args[rule.group + 1] as string | undefined) ?? "";
					if (!target || this.isExempt(target)) return full;
					count++;
					kinds.add(rule.kind);
					const ph = this.placeholderFor(rule.kind, target);
					outMap?.set(ph, target);
					return `${g1}${ph}${g3}`;
				}
				if (this.isExempt(full)) return full;
				count++;
				kinds.add(rule.kind);
				const ph = this.placeholderFor(rule.kind, full);
				outMap?.set(ph, full);
				return ph;
			});
		}
		return { text, count, kinds: [...kinds] };
	}

	redactJson(value: unknown, outMap?: Map<string, string>): { value: unknown; count: number; kinds: string[] } {
		let total = 0;
		const kinds = new Set<string>();
		const walk = (node: unknown, parentKey?: string): unknown => {
			if (typeof node === "string") {
				// 跳过图片/文件 base64 大块，避免无谓正则扫描
				if (parentKey === "data" && node.length > 256 && /^[A-Za-z0-9+/=]+$/.test(node.slice(0, 128))) return node;
				const res = this.redactText(node, outMap);
				total += res.count;
				for (const k of res.kinds) kinds.add(k);
				return res.text;
			}
			if (Array.isArray(node)) {
				let changed = false;
				const next = node.map((item) => {
					const res = walk(item);
					if (res !== item) changed = true;
					return res;
				});
				return changed ? next : node;
			}
			if (node && typeof node === "object") {
				const obj = node as Record<string, unknown>;
				let changed = false;
				const next: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(obj)) {
					if (k === "mime_type" || k === "media_type") {
						next[k] = v;
						continue;
					}
					const res = walk(v, k);
					if (res !== v) changed = true;
					next[k] = res;
				}
				return changed ? next : node;
			}
			return node;
		};
		return { value: walk(value), count: total, kinds: [...kinds] };
	}

	restoreText(input: string, localMap?: Map<string, string>): string {
		if (!input || !input.includes(PLACEHOLDER_PREFIX)) return input;
		return input.replace(PLACEHOLDER_RE, (match) => localMap?.get(match) ?? this.vault.get(match) ?? match);
	}
}

/**
 * 跨 chunk 安全流式还原器：截留尾部可能未完整到达的 `{{LEMMA_SECRET_...` 片段，
 * 避免 SSE 分片把单个占位符拆成两段而漏还原或破坏 JSON 结构。
 */
export class StreamUnredactor {
	private carry = "";
	private readonly restore: (text: string) => string;

	constructor(restoreFn: (text: string) => string) {
		this.restore = restoreFn;
	}

	push(chunk: string): string {
		if (!chunk && !this.carry) return "";
		const combined = this.carry + chunk;
		this.carry = "";

		// 1. 先检查末尾是否有未闭合的 `{{LEMMA_SECRET_...`
		const openIdx = combined.lastIndexOf(PLACEHOLDER_PREFIX);
		if (openIdx >= 0 && combined.indexOf("}}", openIdx) < 0 && combined.length - openIdx <= MAX_PLACEHOLDER_TAIL && !/[\r\n]/.test(combined.slice(openIdx))) {
			this.carry = combined.slice(openIdx);
			return this.restore(combined.slice(0, openIdx));
		}

		// 2. 再检查末尾是否有被截断的前缀（如 `{` 或 `{{LEMMA_`）
		const maxPrefixCheck = Math.min(PLACEHOLDER_PREFIX.length - 1, combined.length);
		for (let len = maxPrefixCheck; len >= 1; len--) {
			const tail = combined.slice(-len);
			if (PLACEHOLDER_PREFIX.startsWith(tail)) {
				this.carry = tail;
				return this.restore(combined.slice(0, combined.length - len));
			}
		}

		return this.restore(combined);
	}

	flush(): string {
		if (!this.carry) return "";
		const out = this.restore(this.carry);
		this.carry = "";
		return out;
	}
}
