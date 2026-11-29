import { randomUUID } from "node:crypto";

function textOfAnthropicContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((b: any) => (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? b.text : ""))
		.filter(Boolean)
		.join("\n");
}

function mapStopReasonFromOpenAi(reason: unknown): string {
	if (reason === "tool_calls") return "tool_use";
	if (reason === "length") return "max_tokens";
	if (reason === "stop") return "end_turn";
	return "end_turn";
}

/** 将 Anthropic `/v1/messages` 请求体转换为 OpenAI `/v1/chat/completions` 请求体（含工具定义与 tool_result 转换） */
export function anthropicToOpenAiRequest(body: Record<string, unknown>, targetModel: string): Record<string, unknown> {
	const messages: Record<string, unknown>[] = [];
	const sys = textOfAnthropicContent(body.system);
	if (sys) messages.push({ role: "system", content: sys });

	if (Array.isArray(body.messages)) {
		for (const msg of body.messages as any[]) {
			if (!msg || typeof msg !== "object") continue;
			const role = msg.role === "assistant" ? "assistant" : "user";
			if (typeof msg.content === "string") {
				messages.push({ role, content: msg.content });
				continue;
			}
			if (!Array.isArray(msg.content)) continue;

			if (role === "user") {
				const textParts: string[] = [];
				for (const block of msg.content) {
					if (!block || typeof block !== "object") continue;
					if (block.type === "tool_result") {
						const toolText = typeof block.content === "string" ? block.content : textOfAnthropicContent(block.content) || JSON.stringify(block.content ?? "");
						messages.push({ role: "tool", tool_call_id: block.tool_use_id ?? "", content: toolText });
					} else if (block.type === "text" && typeof block.text === "string") {
						textParts.push(block.text);
					}
				}
				if (textParts.length) messages.push({ role: "user", content: textParts.join("\n") });
			} else {
				const textParts: string[] = [];
				const toolCalls: Record<string, unknown>[] = [];
				for (const block of msg.content) {
					if (!block || typeof block !== "object") continue;
					if (block.type === "thinking" || block.type === "redacted_thinking") continue;
					if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
					if (block.type === "tool_use") {
						toolCalls.push({
							id: block.id ?? `call_${randomUUID().slice(0, 12)}`,
							type: "function",
							function: {
								name: block.name ?? "tool",
								arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
							},
						});
					}
				}
				const outMsg: Record<string, unknown> = {
					role: "assistant",
					content: textParts.length ? textParts.join("\n") : null,
				};
				if (toolCalls.length) outMsg.tool_calls = toolCalls;
				if (outMsg.content !== null || toolCalls.length) messages.push(outMsg);
			}
		}
	}

	const out: Record<string, unknown> = {
		model: targetModel,
		messages,
		stream: Boolean(body.stream),
	};
	if (typeof body.max_tokens === "number") out.max_tokens = body.max_tokens;
	if (typeof body.temperature === "number") out.temperature = body.temperature;
	if (typeof body.top_p === "number") out.top_p = body.top_p;
	if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
	if (body.stream) out.stream_options = { include_usage: true };

	if (Array.isArray(body.tools) && body.tools.length) {
		out.tools = body.tools.map((t: any) => ({
			type: "function",
			function: {
				name: t.name,
				...(t.description ? { description: t.description } : {}),
				parameters: t.input_schema ?? { type: "object", properties: {} },
			},
		}));
	}
	if (body.tool_choice && typeof body.tool_choice === "object") {
		const tc = body.tool_choice as any;
		if (tc.type === "any") out.tool_choice = "required";
		else if (tc.type === "auto" || tc.type === "none") out.tool_choice = tc.type;
		else if (tc.type === "tool" && tc.name) out.tool_choice = { type: "function", function: { name: tc.name } };
	}
	return out;
}

/** 将非流式 OpenAI Chat Completions JSON 转换为 Anthropic Messages JSON */
export function openAiToAnthropicJsonResponse(oai: any, requestedModel: string): Record<string, unknown> {
	const choice = oai?.choices?.[0];
	const msg = choice?.message ?? {};
	const content: Record<string, unknown>[] = [];
	if (typeof msg.content === "string" && msg.content) {
		content.push({ type: "text", text: msg.content });
	}
	if (Array.isArray(msg.tool_calls)) {
		for (const tc of msg.tool_calls) {
			let input: unknown = {};
			try { input = typeof tc.function?.arguments === "string" && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { input = {}; }
			content.push({
				type: "tool_use",
				id: tc.id ?? `toolu_${randomUUID().slice(0, 12)}`,
				name: tc.function?.name ?? "tool",
				input,
			});
		}
	}
	if (!content.length) content.push({ type: "text", text: "" });
	const u = oai?.usage ?? {};
	const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
	const prompt = typeof u.prompt_tokens === "number" ? Math.max(0, u.prompt_tokens - cached) : 0;
	return {
		id: oai?.id ?? `msg_${randomUUID().slice(0, 16)}`,
		type: "message",
		role: "assistant",
		model: requestedModel,
		content,
		stop_reason: mapStopReasonFromOpenAi(choice?.finish_reason),
		stop_sequence: null,
		usage: {
			input_tokens: prompt,
			output_tokens: typeof u.completion_tokens === "number" ? u.completion_tokens : 0,
			...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		},
	};
}

/** 流式将 OpenAI Chat Completions SSE 实时翻译为 Anthropic Messages SSE 事件序列 */
export class OpenAiToAnthropicSseTranslator {
	private readonly requestedModel: string;
	private readonly messageId = `msg_${randomUUID().slice(0, 16)}`;
	private lineBuf = "";
	private dataLines: string[] = [];
	private started = false;
	private textBlockOpen = false;
	private nextBlockIndex = 0;
	private textBlockIndex = -1;
	private readonly toolBlocks = new Map<number, { blockIndex: number; id: string; name: string }>();
	private finishReason = "end_turn";
	private inputTokens = 0;
	private outputTokens = 0;
	private cacheReadTokens = 0;
	private finished = false;

	constructor(requestedModel: string) {
		this.requestedModel = requestedModel;
	}

	private sse(event: string, data: unknown): string {
		return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
	}

	private ensureStarted(): string {
		if (this.started) return "";
		this.started = true;
		return this.sse("message_start", {
			type: "message_start",
			message: {
				id: this.messageId,
				type: "message",
				role: "assistant",
				model: this.requestedModel,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 0, output_tokens: 0 },
			},
		});
	}

	push(chunkText: string): string {
		this.lineBuf += chunkText;
		let out = "";
		for (;;) {
			const nl = this.lineBuf.indexOf("\n");
			if (nl < 0) break;
			const rawLine = this.lineBuf.slice(0, nl).replace(/\r$/, "");
			this.lineBuf = this.lineBuf.slice(nl + 1);
			if (rawLine === "") {
				out += this.flushEvent();
			} else if (rawLine.startsWith("data:")) {
				this.dataLines.push(rawLine.slice(5).trimStart());
			}
		}
		return out;
	}

	finish(): string {
		let out = "";
		if (this.lineBuf.trim()) {
			const tail = this.lineBuf.replace(/\r$/, "");
			this.lineBuf = "";
			if (tail.startsWith("data:")) this.dataLines.push(tail.slice(5).trimStart());
		}
		out += this.flushEvent();
		out += this.emitEnd();
		return out;
	}

	private flushEvent(): string {
		if (!this.dataLines.length) return "";
		const payload = this.dataLines.join("\n").trim();
		this.dataLines = [];
		if (!payload) return "";
		if (payload === "[DONE]") return this.emitEnd();
		let obj: any;
		try { obj = JSON.parse(payload); } catch { return ""; }

		let out = this.ensureStarted();
		if (obj.usage && typeof obj.usage === "object") {
			const cached = obj.usage.prompt_tokens_details?.cached_tokens ?? 0;
			const prompt = typeof obj.usage.prompt_tokens === "number" ? Math.max(0, obj.usage.prompt_tokens - cached) : 0;
			this.inputTokens = Math.max(this.inputTokens, prompt);
			if (cached > 0) this.cacheReadTokens = Math.max(this.cacheReadTokens, cached);
			if (typeof obj.usage.completion_tokens === "number") this.outputTokens = Math.max(this.outputTokens, obj.usage.completion_tokens);
		}

		const choice = obj.choices?.[0];
		if (!choice) return out;
		if (choice.finish_reason) this.finishReason = mapStopReasonFromOpenAi(choice.finish_reason);
		const delta = choice.delta ?? {};

		if (typeof delta.content === "string" && delta.content.length > 0) {
			if (!this.textBlockOpen) {
				this.textBlockOpen = true;
				this.textBlockIndex = this.nextBlockIndex++;
				out += this.sse("content_block_start", {
					type: "content_block_start",
					index: this.textBlockIndex,
					content_block: { type: "text", text: "" },
				});
			}
			out += this.sse("content_block_delta", {
				type: "content_block_delta",
				index: this.textBlockIndex,
				delta: { type: "text_delta", text: delta.content },
			});
		}

		if (Array.isArray(delta.tool_calls)) {
			if (this.textBlockOpen) {
				out += this.sse("content_block_stop", { type: "content_block_stop", index: this.textBlockIndex });
				this.textBlockOpen = false;
			}
			for (const tc of delta.tool_calls) {
				const idx = typeof tc.index === "number" ? tc.index : 0;
				let tb = this.toolBlocks.get(idx);
				if (!tb) {
					tb = {
						blockIndex: this.nextBlockIndex++,
						id: tc.id ?? `toolu_${randomUUID().slice(0, 12)}`,
						name: tc.function?.name ?? "tool",
					};
					this.toolBlocks.set(idx, tb);
					out += this.sse("content_block_start", {
						type: "content_block_start",
						index: tb.blockIndex,
						content_block: { type: "tool_use", id: tb.id, name: tb.name, input: {} },
					});
				}
				if (typeof tc.function?.arguments === "string" && tc.function.arguments.length > 0) {
					out += this.sse("content_block_delta", {
						type: "content_block_delta",
						index: tb.blockIndex,
						delta: { type: "input_json_delta", partial_json: tc.function.arguments },
					});
				}
			}
		}
		return out;
	}

	private emitEnd(): string {
		if (this.finished) return "";
		this.finished = true;
		let out = this.ensureStarted();
		if (this.textBlockOpen) {
			out += this.sse("content_block_stop", { type: "content_block_stop", index: this.textBlockIndex });
			this.textBlockOpen = false;
		}
		for (const tb of this.toolBlocks.values()) {
			out += this.sse("content_block_stop", { type: "content_block_stop", index: tb.blockIndex });
		}
		out += this.sse("message_delta", {
			type: "message_delta",
			delta: { stop_reason: this.finishReason, stop_sequence: null },
			usage: {
				input_tokens: this.inputTokens,
				output_tokens: this.outputTokens,
				...(this.cacheReadTokens > 0 ? { cache_read_input_tokens: this.cacheReadTokens } : {}),
			},
		});
		out += this.sse("message_stop", { type: "message_stop" });
		return out;
	}
}
