// 离线代理网关测试：使用本机 Mock HTTP 上游验证协议透传、SSE 用量提取、粘性多 Key 轮转与 429 熔断、
// Hosted Relay、出站脱敏与跨 chunk 流式还原、预算熔断、CLI 环境变量注入、admin/standalone 监听集成。
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { discoverLocalAccounts } from "../src/account-discovery.ts";
import { openApp } from "../src/app.ts";
import { readCredential } from "../src/credentials.ts";
import { applyOnboardingPlan } from "../src/onboarding.ts";
import { editSettings } from "../src/settings.ts";
import { createOrchestratorModel, resolveOrchestratorKey } from "../src/models.ts";
import { startAdmin } from "../src/admin.ts";
import { buildChangeDeliveryDraft, formatChangeRevisionPrompt } from "../src/change-ops.ts";
import { cleanEnv, detectCliRuntimeState } from "../src/cli-runner.ts";
import { normalizeConfig, type AppConfig } from "../src/config.ts";
import { LocalProxy, StickyKeyPool, startProxyServer, type ProxyUsageEvent } from "../src/proxy.ts";
import { Redactor, StreamUnredactor } from "../src/redact.ts";
import { check } from "./helpers.ts";

interface RecordedReq {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}

async function startMockUpstream(
	handler: (req: IncomingMessage, body: string, res: ServerResponse, recorded: RecordedReq) => Promise<void> | void,
) {
	const requests: RecordedReq[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
		const body = Buffer.concat(chunks).toString("utf8");
		const rec: RecordedReq = {
			method: req.method ?? "GET",
			url: req.url ?? "/",
			headers: { ...req.headers },
			body,
		};
		requests.push(rec);
		await handler(req, body, res, rec);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as { port: number }).port;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		async close() {
			const done = new Promise<void>((resolve) => server.close(() => resolve()));
			server.closeAllConnections();
			await done;
		},
	};
}

function makeConfig(workdir: string, overrides: Record<string, unknown> = {}): AppConfig {
	return normalizeConfig(
		{
			workdir,
			storage: join(workdir, "session.sqlite"),
			...overrides,
		} as any,
		join(workdir, "pi-agent.config.json"),
	);
}

const workdir = mkdtempSync(join(tmpdir(), "lemma-proxy-test-"));

try {
	// ---- 1. Outbound Redactor + StreamUnredactor chunk-boundary 单元测试 ----
	{
		const redactor = new Redactor({ hmacSecret: "test-seed", allowlist: ["sk-allowlisted-example-123456789012"] });
		const vault = new Map<string, string>();
		const secretA = ["sk", "ant", "api03", "secret-token-abcdef1234567890"].join("-");
		const secretO = ["sk", "proj", "openaiSecretValue1234567890abcdef"].join("-");
		const secretG = ["AI", "za", "SyD123456789012345678901234567890123"].join("");
		const ghTok = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz1234"].join("_");
		const envLine = "DATABASE_URL=postgres://user:superpass99@db.local/app\nMY_API_KEY=prod_secret_987654321";
		const sample = `a=${secretA}\nb=${secretO}\nc=${secretG}\nd=${ghTok}\nok=sk-allowlisted-example-123456789012\n${envLine}`;

		const r1 = redactor.redactText(sample, vault);
		const r2 = redactor.redactText(sample);
		check(r1.count >= 6, "脱敏规则命中所有内置密钥模式");
		check(r1.text === r2.text, "同一会话密钥多轮脱敏生成完全一致的占位符（不破坏 Prompt Cache）");
		check(!r1.text.includes(secretA) && !r1.text.includes(secretO) && !r1.text.includes(secretG) && !r1.text.includes(ghTok), "密文已从正文移除");
		check(!r1.text.includes("superpass99") && !r1.text.includes("prod_secret_987654321"), "连接串密码与 .env Secret 已脱敏");
		check(r1.text.includes("sk-allowlisted-example-123456789012"), "白名单示例 Key 保持豁免");

		// 跨 chunk 边界还原测试
		const placeholder = [...vault.keys()].find((k) => vault.get(k) === secretA)!;
		const unredactor = new StreamUnredactor((t) => redactor.restoreText(t, vault));
		const splitA = placeholder.slice(0, 7); // "{{LEMMA"
		const splitB = placeholder.slice(7, 19); // "_SECRET_ANTH"
		const splitC = placeholder.slice(19);
		const p1 = unredactor.push(`prefix ${splitA}`);
		const p2 = unredactor.push(splitB);
		const p3 = unredactor.push(`${splitC} suffix`) + unredactor.flush();
		check(p1 + p2 + p3 === `prefix ${secretA} suffix`, "StreamUnredactor 在任意 SSE chunk 截断点都能精确还原占位符");
	}

	// ---- 2. 多协议 SSE/JSON 转发 + 精确 Token 提取 + 出站脱敏 + 粘性多 Key 429 自动故障转移 ----
	{
		const antFailKey = ["sk", "ant", "key1-fail429"].join("-");
		const antHealthyKey = ["sk", "ant", "key2-healthy"].join("-");
		const geminiTestKey = ["AI", "za", "GeminiTestKey1234567890123456789012"].join("");
		let reqCounter = 0;
		const upstream = await startMockUpstream((req, _body, res) => {
			reqCounter++;
			// 第 2 轮测试 429 故障转移：key-1 限流，期望自动切到 key-2 并返回 200
			if (req.url === "/v1/messages") {
				const apiKey = req.headers["x-api-key"];
				if (apiKey === antFailKey && reqCounter >= 3) {
					res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
					res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "rate limited" } }));
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
				res.write(
					'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-sonnet-5-5","usage":{"input_tokens":120,"cache_read_input_tokens":40,"cache_creation_input_tokens":15,"output_tokens":0}}}\n\n',
				);
				res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n');
				res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":28}}\n\n');
				res.end();
				return;
			}
			if (req.url === "/v1/responses") {
				res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
				res.write('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
				res.write(
					'data: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.3-codex","usage":{"input_tokens":200,"output_tokens":45,"input_tokens_details":{"cached_tokens":50}}}}\n\n',
				);
				res.end();
				return;
			}
			if (req.url === "/v1/chat/completions") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "c1",
						model: "gpt-4.1",
						choices: [{ message: { role: "assistant", content: "pong" } }],
						usage: { prompt_tokens: 60, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 10 } },
					}),
				);
				return;
			}
			if (req.url?.startsWith("/v1beta/models/")) {
				res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
				res.write(
					'data: {"modelVersion":"gemini-2.5-pro","candidates":[{"content":{"parts":[{"text":"gem"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":25,"candidatesTokenCount":15,"thoughtsTokenCount":5}}\n\n',
				);
				res.end();
				return;
			}
			res.writeHead(404);
			res.end("not found");
		});

		const usageEvents: ProxyUsageEvent[] = [];
		let budgetBlocked = false;
		const cfg = makeConfig(workdir, {
			proxy: {
				enabled: true,
				mode: "byok",
				sticky: { enabled: true, ttlSeconds: 300, cooldownSeconds: 60 },
				redact: { enabled: true, restoreInResponse: false },
				upstreams: {
					anthropic: { baseUrl: upstream.url, apiKeyEnv: [], apiKeys: [antFailKey, antHealthyKey] },
					openai: { baseUrl: `${upstream.url}/v1`, apiKeyEnv: [], apiKeys: ["sk-openai-key1"] },
					gemini: { baseUrl: upstream.url, apiKeyEnv: [], apiKeys: [geminiTestKey] },
				},
			},
			agents: {
				claude: { models: [{ id: "claude-sonnet-5-5", tier: "standard", price: { input: 3, output: 15, cacheRead: 0.3 } }] },
			},
		});
		const proxy = new LocalProxy({
			getConfig: () => cfg,
			checkBudget: () => (budgetBlocked ? { allowed: false, message: "budget limit hit" } : { allowed: true }),
			onUsage: (ev) => { usageEvents.push(ev); },
		});
		const server = await startProxyServer(proxy, 0);

		try {
			// CLI Env 注入测试（含 ^ANTHROPIC_ 剔除后保留检验）
			const claudeEnv = proxy.cliEnvFor("claude", { taskId: "task-1", sessionId: "sess-sticky", callId: "call-1" })!;
			const codexEnv = proxy.cliEnvFor("codex", { taskId: "task-2", sessionId: "sess-codex", callId: "call-2" })!;
			const geminiEnv = proxy.cliEnvFor("gemini", { taskId: "task-3", sessionId: "sess-gemini", callId: "call-3" })!;

			const spawnedClaudeEnv = cleanEnv(cfg.stripEnv, claudeEnv.env);
			check(spawnedClaudeEnv.ANTHROPIC_BASE_URL === `${server.url}/proxy/anthropic`, "claude 子进程注入 ANTHROPIC_BASE_URL 且不被 stripEnv 删除");
			check(spawnedClaudeEnv.ANTHROPIC_API_KEY === claudeEnv.token, "claude 子进程注入本地占位 Token");
			check(codexEnv.env.OPENAI_BASE_URL === `${server.url}/proxy/openai/v1`, "codex 注入 OPENAI_BASE_URL");
			check(geminiEnv.env.GOOGLE_GEMINI_BASE_URL === `${server.url}/proxy/gemini`, "gemini 注入 GOOGLE_GEMINI_BASE_URL");

			// Anthropic 第 1 次（命中 key-1）+ 出站脱敏校验
			const leakedSecret = ["sk", "ant", "api03", "client-secret-998877665544332211"].join("-");
			const r1 = await fetch(`${spawnedClaudeEnv.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": claudeEnv.token },
				body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: `key=${leakedSecret}` }] }),
			});
			check(r1.status === 200, "Anthropic 代理请求返回 200");
			await r1.text();
			check(!upstream.requests[0]!.body.includes(leakedSecret), "发往上游的 Anthropic 请求体已脱敏");
			check(upstream.requests[0]!.headers["x-api-key"] === antFailKey, "首轮请求使用池内第一个 Key");

			// Anthropic 第 2 次同会话 -> Sticky 仍优先打到 key-1
			const r2 = await fetch(`${spawnedClaudeEnv.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": claudeEnv.token },
				body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "turn 2" }] }),
			});
			check(r2.status === 200, "粘性第 2 轮返回 200");
			await r2.text();
			check(upstream.requests[1]!.headers["x-api-key"] === antFailKey, "同会话粘性复用同一个 Key");

			// Anthropic 第 3 次：上游 key-1 返回 429，代理无感自动重试 key-2 并成功！
			const r3 = await fetch(`${spawnedClaudeEnv.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": claudeEnv.token },
				body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "turn 3" }] }),
			});
			check(r3.status === 200, "429 自动切换备用 Key 后下游无感知返回 200");
			await r3.text();
			check(upstream.requests.at(-1)!.headers["x-api-key"] === antHealthyKey, "遇到 429 自动故障切换到备用健康 Key");

			// 验证 Anthropic Usage 提取与成本计算
			check(usageEvents[0]!.usage.input === 120 && usageEvents[0]!.usage.output === 28 && usageEvents[0]!.usage.cacheRead === 40 && usageEvents[0]!.usage.cacheWrite === 15, "精确提取 Anthropic SSE input/output/cacheRead/cacheWrite");
			check((usageEvents[0]!.costUsd ?? 0) > 0, "结合模型单价精确估算每次请求花费");

			// OpenAI Responses SSE + Chat Completions JSON（注意 /v1 去重）
			const rOai = await fetch(`${codexEnv.env.OPENAI_BASE_URL}/responses`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${codexEnv.token}` },
				body: JSON.stringify({ model: "gpt-5.3-codex", input: "hi" }),
			});
			check(rOai.status === 200, "Codex /responses SSE 转发成功");
			await rOai.text();
			const oaiEv = usageEvents.find((e) => e.protocol === "openai")!;
			check(oaiEv.usage.input === 200 && oaiEv.usage.output === 45 && oaiEv.usage.cacheRead === 50, "精确提取 OpenAI Responses SSE usage");

			const rChat = await fetch(`${server.url}/proxy/openai/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${codexEnv.token}` },
				body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "ping" }] }),
			});
			check(rChat.status === 200, "OpenAI Chat Completions JSON 转发成功");
			await rChat.text();

			// Gemini SSE + ?key=<localToken> 剥离
			const rGem = await fetch(`${geminiEnv.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${geminiEnv.token}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ contents: [{ parts: [{ text: "hello" }] }] }),
			});
			check(rGem.status === 200, "Gemini SSE 转发成功（支持 ?key= 本地令牌校验）");
			await rGem.text();
			const gemReq = upstream.requests.find((r) => r.url.startsWith("/v1beta/models/"))!;
			check(!gemReq.url.includes(geminiEnv.token) && gemReq.headers["x-goog-api-key"] === geminiTestKey, "Gemini query 中占位 key 已剥离并换填真实 x-goog-api-key");
			const gemEv = usageEvents.find((e) => e.protocol === "gemini")!;
			check(gemEv.usage.input === 75 && gemEv.usage.cacheRead === 25 && gemEv.usage.output === 20, "精确提取 Gemini usageMetadata（含 cached 与 thoughts）");

			// 预算熔断测试
			const reqCountBeforeBudget = upstream.requests.length;
			budgetBlocked = true;
			const rBlocked = await fetch(`${spawnedClaudeEnv.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": claudeEnv.token },
				body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
			});
			check(rBlocked.status === 429 && upstream.requests.length === reqCountBeforeBudget, "预算熔断在本地代理直接返回 429，不请求上游");

			// 未授权 Token 返回 401
			const rUnauth = await fetch(`${server.url}/proxy/openai/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer bad-token" },
				body: "{}",
			});
			check(rUnauth.status === 401, "未签发的非法令牌被代理拒绝");
		} finally {
			await server.close();
			await upstream.close();
		}
	}

	// ---- 3. Hosted Relay 模式请求头注入 + startAdmin 路由与 Host 安全校验集成 ----
	{
		const relayUpstream = await startMockUpstream((_req, _body, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id: "msg_relay", model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 5 } }));
		});

		const cfg = makeConfig(workdir, {
			proxy: {
				enabled: true,
				mode: "relay",
				relay: { url: relayUpstream.url, tokenEnv: ["LEMMA_TEST_RELAY_TOKEN"] },
				captureCli: { claude: true, codex: false, gemini: true },
			},
			agents: {
				deepseek: { enabled: false },
			},
		});
		process.env.LEMMA_TEST_RELAY_TOKEN = "lemma-relay-user-secret-999";

		const orchestrator = createOrchestratorModel(cfg.orchestrator);
		const app = await openApp(cfg, orchestrator, BACKGROUND_CONTEXT, { memory: true });
		const admin = await startAdmin({
			app,
			config: cfg,
			configPath: join(workdir, "pi-agent.config.json"),
			orchestrator,
			port: 0,
			context: BACKGROUND_CONTEXT,
		});

		try {
			check(app.proxy.baseUrl() === admin.url, "startAdmin 启动后自动绑定 app.proxy 监听地址");
			check(app.proxy.cliEnvFor("codex", { callId: "c-off" }) === undefined, "captureCli.codex=false 时保留原生 CLI 环境不注入");

			const claudeEnv = app.proxy.cliEnvFor("claude", { taskId: "T-42", sessionId: "S-99", callId: "C-77" })!;
			const relayRes = await fetch(`${claudeEnv.env.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": claudeEnv.token },
				body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "relay check" }] }),
			});
			check(relayRes.status === 200, "通过 startAdmin 挂载的 /proxy/anthropic 转发 Relay 成功");
			const forwarded = relayUpstream.requests[0]!;
			check(
				forwarded.url === "/anthropic/v1/messages" &&
					forwarded.headers.authorization === "Bearer lemma-relay-user-secret-999" &&
					forwarded.headers["x-lemma-task-id"] === "T-42" &&
					forwarded.headers["x-lemma-session-id"] === "S-99" &&
					forwarded.headers["x-lemma-member"] === "claude",
				"Relay 模式正确转发目标路径并附加 lemmaToken / task_id / session_id / member 头",
			);

			// 校验 Host 防 DNS 重绑定仍然拦截伪造 Host（fetch 会忽略 forbidden Host header，改用 node:http 发送真实 Host 头）
			const evilStatus = await new Promise<number>((resolve, reject) => {
				const r = httpRequest(`${admin.url}/proxy/anthropic/v1/messages`, {
					method: "POST",
					headers: { host: "evil.example:8787", "content-type": "application/json", "x-api-key": claudeEnv.token },
				}, (res) => {
					res.resume();
					res.on("end", () => resolve(res.statusCode ?? 0));
				});
				r.on("error", reject);
				r.end("{}");
			});
			check(evilStatus === 403, "admin /proxy/* 路由保留 Host 防 DNS 重绑定拦截");
		} finally {
			delete process.env.LEMMA_TEST_RELAY_TOKEN;
			await admin.close();
			await app.harness.close(BACKGROUND_CONTEXT);
			await relayUpstream.close();
		}
	}

	// ---- 4. 跨渠道思考块签名 400 自动剥离重发 + StickyKeyPool 跨重启哈希持久化 ----
	{
		const affinityFile = join(workdir, "sticky-affinity.json");
		const key1 = ["sk", "ant", "secret-key-one-111111"].join("-");
		const key2 = ["sk", "ant", "secret-key-two-222222"].join("-");
		const pool1 = new StickyKeyPool(() => 1_700_000_000_000, affinityFile);
		pool1.markSuccess("proto:anthropic", "sess-persist", key2, 300, true);
		const diskText = readFileSync(affinityFile, "utf8");
		check(!diskText.includes(key2) && diskText.includes("keyHash"), "affinity 持久化文件仅存 SHA-256 哈希，不保存明文密钥");

		const pool2 = new StickyKeyPool(() => 1_700_000_010_000, affinityFile);
		const pickedAfterRestart = pool2.pickCandidates("proto:anthropic", [key1, key2], "sess-persist", true);
		check(pickedAfterRestart[0] === key2, "进程重启重新构造 StickyKeyPool 后仍优先命中持久化的原粘性 Key");

		const sigUpstream = await startMockUpstream((req, body, res) => {
			if (req.url === "/v1/messages") {
				const parsed = JSON.parse(body);
				const hasThinking = parsed.messages?.some((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "thinking" || b.type === "redacted_thinking"));
				if (hasThinking) {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Invalid `signature` in `thinking` block" } }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ id: "msg_sig_ok", model: "claude-sonnet-5-5", usage: { input_tokens: 12, output_tokens: 4 } }));
				return;
			}
			if (req.url?.startsWith("/v1beta/models/")) {
				const parsed = JSON.parse(body);
				const hasThoughtSig = parsed.contents?.some((c: any) => c.parts?.some((p: any) => "thoughtSignature" in p || "thought_signature" in p));
				if (hasThoughtSig) {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 400, message: "Corrupted thoughtSignature in history", status: "INVALID_ARGUMENT" } }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ modelVersion: "gemini-2.5-pro", usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 } }));
				return;
			}
			res.writeHead(404);
			res.end();
		});

		const sigCfg = makeConfig(workdir, {
			proxy: {
				enabled: true,
				mode: "byok",
				sticky: { enabled: true, ttlSeconds: 300, cooldownSeconds: 60 },
				redact: { enabled: false },
				upstreams: {
					anthropic: { baseUrl: sigUpstream.url, apiKeyEnv: [], apiKeys: [["sk", "ant", "single-healthy-key"].join("-")] },
					gemini: { baseUrl: sigUpstream.url, apiKeyEnv: [], apiKeys: [["AI", "za", "SySingleHealthyGeminiKey1234567890123"].join("")] },
				},
			},
		});
		const sigProxy = new LocalProxy({ getConfig: () => sigCfg, affinityFile });
		const sigSrv = await startProxyServer(sigProxy, 0);

		try {
			const cEnv = sigProxy.cliEnvFor("claude", { taskId: "sig-t1", sessionId: "sig-s1", callId: "sig-c1" })!;
			const antRes = await fetch(`${cEnv.env.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": cEnv.token },
				body: JSON.stringify({
					model: "claude-sonnet-5-5",
					messages: [
						{ role: "user", content: "hi" },
						{
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "secret chain", signature: "foreign-sig-xyz" },
								{ type: "redacted_thinking", data: "opaque" },
								{ type: "text", text: "retained answer" },
							],
						},
					],
				}),
			});
			check(antRes.status === 200, "Anthropic 跨账号 thinking signature 400 自动剥离并同 Key 重试返回 200");
			const retriedAnt = JSON.parse(sigUpstream.requests.at(-1)!.body);
			check(
				sigUpstream.requests.length === 2 &&
					retriedAnt.messages[1].content.length === 1 &&
					retriedAnt.messages[1].content[0].text === "retained answer",
				"剥离 thinking/redacted_thinking 后完整保留纯文本与工具调用内容",
			);

			const gEnv = sigProxy.cliEnvFor("gemini", { taskId: "sig-t2", sessionId: "sig-s2", callId: "sig-c2" })!;
			const gemRes = await fetch(`${gEnv.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/gemini-2.5-pro:generateContent`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-goog-api-key": gEnv.token },
				body: JSON.stringify({
					contents: [{ role: "model", parts: [{ text: "step 1", thoughtSignature: "vertex-sig-abc" }] }],
				}),
			});
			check(gemRes.status === 200, "Gemini 跨渠道 thoughtSignature 400 自动剥离并重试返回 200");
			const retriedGem = JSON.parse(sigUpstream.requests.at(-1)!.body);
			check(
				retriedGem.contents[0].parts[0].text === "step 1" && !("thoughtSignature" in retriedGem.contents[0].parts[0]),
				"Gemini 剥离 thoughtSignature 后保留正文并成功重发",
			);
		} finally {
			await sigSrv.close();
			await sigUpstream.close();
		}
	}

	// ---- 5. 本机账号发现 + Anthropic↔OpenAI 协议桥接（含 tool_use & SSE）+ modelMap + compactModel ----
	{
		const fakeHome = join(workdir, "fake-home");
		mkdirSync(join(fakeHome, ".codex"), { recursive: true });
		mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
		writeFileSync(join(fakeHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "oauth-codex-secret-do-not-expose" } }));
		writeFileSync(join(fakeHome, ".gemini", ".env"), `GEMINI_API_KEY=${["AI", "za", "FakeEnvFileSecret12345678901234567890123"].join("")}\n`);

		const oaiBridgeUpstream = await startMockUpstream((req, body, res) => {
			if (req.url === "/v1/chat/completions") {
				const parsed = JSON.parse(body);
				if (parsed.stream) {
					res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
					res.write('data: {"id":"ch_1","choices":[{"index":0,"delta":{"content":"Working..."}}]}\n\n');
					res.write('data: {"id":"ch_1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_read_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n');
					res.write('data: {"id":"ch_1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":80,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":20}}}\n\n');
					res.write("data: [DONE]\n\n");
					res.end();
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "chatcmpl_bridge",
						model: parsed.model,
						choices: [{ message: { role: "assistant", content: `bridged:${parsed.model}` }, finish_reason: "stop" }],
						usage: { prompt_tokens: 40, completion_tokens: 22, prompt_tokens_details: { cached_tokens: 10 } },
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});

		const bridgeCfg = makeConfig(workdir, {
			proxy: {
				enabled: true,
				mode: "byok",
				compactModel: "deepseek-chat",
				modelMap: { "claude-sonnet-5-5": "deepseek-reasoner" },
				anthropicBridge: {
					enabled: true,
					baseUrl: oaiBridgeUpstream.url,
					apiKeys: ["sk-bridge-openai-key-123"],
				},
				redact: { enabled: true, action: "warn", restoreInResponse: false },
			},
			agents: {
				deepseek: {
					enabled: true,
					models: [{ id: "deepseek-chat", tier: "economy", price: { input: 0.27, output: 1.1 } }],
					api: { type: "openai-compatible", baseUrl: oaiBridgeUpstream.url, apiKeyEnv: [], apiKeys: ["sk-ds-1", "sk-ds-2"], bash: "off", bashAllow: [] },
				},
			},
		});

		const accounts = discoverLocalAccounts(bridgeCfg, fakeHome);
		const rawAccountsJson = JSON.stringify(accounts);
		check(!rawAccountsJson.includes("oauth-codex-secret-do-not-expose") && !rawAccountsJson.includes("AIzaFakeEnvFileSecret"), "discoverLocalAccounts 不泄漏任何 OAuth 或 .env 明文密钥");
		check(
			accounts.some((a) => a.provider === "codex" && a.authMode === "oauth") &&
				accounts.some((a) => a.provider === "deepseek" && a.authMode === "key-pool" && a.keyCount === 2),
			"准确识别本机 OAuth 订阅与 DeepSeek 多 Key 池",
		);
		process.env.LEMMA_NO_ACCOUNTS = "1";
		check(discoverLocalAccounts(bridgeCfg, fakeHome).length === 0, "LEMMA_NO_ACCOUNTS=1 时关闭本机账号扫描");
		delete process.env.LEMMA_NO_ACCOUNTS;

		const bridgeProxy = new LocalProxy({ getConfig: () => bridgeCfg });
		const bridgeSrv = await startProxyServer(bridgeProxy, 0);

		try {
			const cEnv = bridgeProxy.cliEnvFor("claude", { taskId: "b1", sessionId: "bs1", callId: "bc1" })!;

			// 非流式 Anthropic -> OpenAI 桥接 + modelMap 重写 + redact.action=warn 不篡改原文
			const warnSecret = ["sk", "ant", "api03", "warn-only-secret-1122334455667788"].join("-");
			const bridgeJsonRes = await fetch(`${cEnv.env.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": cEnv.token },
				body: JSON.stringify({
					model: "claude-sonnet-5-5",
					system: "You are a coder.",
					messages: [{ role: "user", content: `check ${warnSecret}` }],
					stream: false,
				}),
			});
			check(bridgeJsonRes.status === 200, "Anthropic→OpenAI 非流式协议桥接返回 200");
			const bridgeJson = (await bridgeJsonRes.json()) as any;
			const sentBridgeReq = JSON.parse(oaiBridgeUpstream.requests[0]!.body);
			check(
				sentBridgeReq.model === "deepseek-reasoner" &&
					bridgeJson.type === "message" &&
					bridgeJson.content[0].text === "bridged:deepseek-reasoner" &&
					sentBridgeReq.messages.some((m: any) => typeof m.content === "string" && m.content.includes(warnSecret)),
				"modelMap 映射模型且 redact.action=warn 仅记审计不修改正文，响应转回 Anthropic message",
			);

			// /compact 自动降级路由 + SSE tool_calls 桥接转换
			const compactSseRes = await fetch(`${cEnv.env.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": cEnv.token },
				body: JSON.stringify({
					model: "claude-sonnet-5-5",
					messages: [{ role: "user", content: "/compact summarize the conversation" }],
					tools: [{ name: "read_file", description: "read", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
					stream: true,
				}),
			});
			check(compactSseRes.status === 200, "Anthropic→OpenAI 流式 SSE + compactModel 桥接返回 200");
			const sseText = await compactSseRes.text();
			const sentCompactReq = JSON.parse(oaiBridgeUpstream.requests[1]!.body);
			check(
				sentCompactReq.model === "deepseek-chat" &&
					sseText.includes("event: message_start") &&
					sseText.includes("input_json_delta") &&
					sseText.includes('"stop_reason":"tool_use"'),
				"compactModel 生效且 OpenAI tool_calls SSE 流完整转为 Anthropic tool_use SSE 事件",
			);

			// 验证观测快照（TTFT、TPS、缓存命中率、脱敏审计与实时路由流水）
			const snap = bridgeProxy.snapshot();
			check(
				snap.totals.requests === 2 &&
					snap.totals.redacted >= 1 &&
					snap.recentRedactions[0]?.action === "warn" &&
					snap.models.some((m) => m.medianTtftMs !== null && m.medianTps !== null && m.cacheHitRate !== null) &&
					snap.recentRequests.length === 2 &&
					snap.recentRequests.every((r) => r.bridged === true && r.ok === true && r.status === 200) &&
					snap.recentRequests.some((r) => r.requestedModel === "claude-sonnet-5-5" && r.targetModel === "deepseek-reasoner") &&
					!JSON.stringify(snap.recentRequests).includes(warnSecret),
				"Proxy snapshot 记录 TTFT 中位、TPS 中位、缓存命中率、仅元数据脱敏审计与桥接路由流水（零明文）",
			);
		} finally {
			await bridgeSrv.close();
			await oaiBridgeUpstream.close();
		}
	}

	// ---- 6. redact.action=block 隐私拦截 + Relay 成员路由 (/proxy/member/deepseek) + /api/state proxyStatus ----
	{
		const relayMemberUpstream = await startMockUpstream((_req, _body, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chatcmpl_relay_ds",
					model: "deepseek-chat",
					choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 100, completion_tokens: 25, prompt_tokens_details: { cached_tokens: 40 } },
				}),
			);
		});

		const cfg = makeConfig(workdir, {
			proxy: {
				enabled: true,
				mode: "relay",
				relay: { url: relayMemberUpstream.url, tokenEnv: ["LEMMA_RELAY_MEMBER_TOK"], routeMembers: true },
				redact: { enabled: true, action: "block" },
			},
			agents: {
				deepseek: {
					enabled: true,
					models: [{ id: "deepseek-chat", tier: "economy" }],
					api: { type: "openai-compatible", baseUrl: "https://api.deepseek.com", apiKeyEnv: ["LEMMA_RELAY_MEMBER_TOK"], bash: "off", bashAllow: [] },
				},
			},
		});
		process.env.LEMMA_RELAY_MEMBER_TOK = "relay-member-secret-777";
		const orchestrator = createOrchestratorModel(cfg.orchestrator);
		const app = await openApp(cfg, orchestrator, BACKGROUND_CONTEXT, { memory: true });
		const admin = await startAdmin({
			app,
			config: cfg,
			configPath: join(workdir, "pi-agent.config.json"),
			orchestrator,
			port: 0,
			context: BACKGROUND_CONTEXT,
		});

		try {
			const dsTok = app.proxy.memberTokenFor("deepseek", "openai");
			const blockedRes = await fetch(`${admin.url}/proxy/member/deepseek/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${dsTok}` },
				body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: `leak ${["sk", "ant", "api03", "secret-block-me-1234567890"].join("-")}` }] }),
			});
			check(blockedRes.status === 403 && relayMemberUpstream.requests.length === 0, "redact.action=block 命中密钥直接拦截返回 403，不触达上游");

			const memberRelayRes = await fetch(`${admin.url}/proxy/member/deepseek/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${dsTok}` },
				body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "clean prompt" }] }),
			});
			check(
				memberRelayRes.status === 200 &&
					relayMemberUpstream.requests[0]?.url === "/member/deepseek/v1/chat/completions" &&
					relayMemberUpstream.requests[0]?.headers["x-lemma-member"] === "deepseek",
				"Relay 模式下 /proxy/member/<kind> 统一走云端中转并携带成员请求头",
			);

			const stateRes = await fetch(`${admin.url}/api/state`);
			const stateJson = (await stateRes.json()) as any;
			const stateText = JSON.stringify(stateJson.proxyStatus);
			const recentReqs = (stateJson.proxyStatus?.recentRequests ?? []) as any[];
			check(
				stateJson.proxyStatus?.totals?.blocked === 1 &&
					stateJson.proxyStatus?.discoveredAccounts?.length > 0 &&
					recentReqs.length === 2 &&
					recentReqs.some((r) => r.status === 403 && r.blocked === true && r.ok === false && r.targetLabel === "privacy-guard") &&
					recentReqs.some((r) => r.status === 200 && r.ok === true && r.agent === "deepseek") &&
					!stateText.includes("relay-member-secret-777") &&
					!stateText.includes("secret-block-me"),
				"/api/state 透出 proxyStatus（含统计/脱敏审计/发现账号/拦截与放行路由流水）且零明文凭据泄漏",
			);
		} finally {
			delete process.env.LEMMA_RELAY_MEMBER_TOK;
			await admin.close();
			await app.harness.close(BACKGROUND_CONTEXT);
			await relayMemberUpstream.close();
		}
	}

	// ---- 7. proxy.groups 多上游主备(order)/轮转(rotate) + 跨协议故障降级 + Onboarding 首次引导与 /api/onboarding ----
	{
		const antPrimary429Key = ["sk", "ant", "primary-429"].join("-");
		const groupUpstream = await startMockUpstream((req, body, res) => {
			if (req.url === "/v1/messages") {
				const k = req.headers["x-api-key"];
				if (k === antPrimary429Key) {
					res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
					res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "primary exhausted" } }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ id: "m_native", model: JSON.parse(body).model, content: [{ type: "text", text: `native:${k}` }], usage: { input_tokens: 5, output_tokens: 2 } }));
				return;
			}
			if (req.url === "/v1/chat/completions") {
				const parsed = JSON.parse(body);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					id: "chat_fallback",
					model: parsed.model,
					choices: [{ message: { role: "assistant", content: `fallback:${parsed.model}` }, finish_reason: "stop" }],
					usage: { prompt_tokens: 15, completion_tokens: 8 },
				}));
				return;
			}
			res.writeHead(404);
			res.end();
		});

		const gCfg = makeConfig(workdir, {
			proxy: {
				enabled: true,
				mode: "byok",
				sticky: { enabled: true, ttlSeconds: 300, cooldownSeconds: 60 },
				redact: { enabled: false },
				groups: {
					anthropic: {
						strategy: "order",
						targets: [
							{ name: "primary-ant", protocol: "anthropic", baseUrl: groupUpstream.url, apiKeys: [antPrimary429Key] },
							{ name: "backup-deepseek", protocol: "openai", baseUrl: groupUpstream.url, model: "deepseek-chat", apiKeys: ["sk-backup-ds-key"] },
						],
					},
					openai: {
						strategy: "rotate",
						targets: [
							{ name: "oai-a", protocol: "openai", baseUrl: groupUpstream.url, model: "gpt-a", apiKeys: ["sk-oai-a"] },
							{ name: "oai-b", protocol: "openai", baseUrl: groupUpstream.url, model: "gpt-b", apiKeys: ["sk-oai-b"] },
						],
					},
				},
			},
		});
		const gProxy = new LocalProxy({ getConfig: () => gCfg });
		const gSrv = await startProxyServer(gProxy, 0);

		try {
			const cEnv = gProxy.cliEnvFor("claude", { taskId: "grp-1", sessionId: "grp-s1", callId: "grp-c1" })!;
			// 1) order 主备：primary Anthropic 返回 429 -> 自动降级到 backup OpenAI/DeepSeek 桥接返回 200
			const orderRes = await fetch(`${cEnv.env.ANTHROPIC_BASE_URL}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": cEnv.token },
				body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "hello" }] }),
			});
			check(orderRes.status === 200, "proxy.groups order 主上游 429 自动降级至跨协议备用 OpenAI 渠道成功");
			const orderBody = (await orderRes.json()) as any;
			check(
				orderBody.type === "message" &&
					orderBody.content?.[0]?.text === "fallback:deepseek-chat" &&
					orderBody.model === "claude-sonnet-5-5",
				"跨协议故障切换保留调用方原模型名并返回标准 Anthropic JSON 响应",
			);

			// 2) rotate 策略：不同会话均匀轮转，同一会话保持粘性
			const s1 = gProxy.cliEnvFor("codex", { taskId: "r1", sessionId: "rot-sess-1", callId: "rc1" })!;
			const s2 = gProxy.cliEnvFor("codex", { taskId: "r2", sessionId: "rot-sess-2", callId: "rc2" })!;
			await fetch(`${s1.env.OPENAI_BASE_URL}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${s1.token}` }, body: JSON.stringify({ model: "auto", messages: [] }) });
			await fetch(`${s2.env.OPENAI_BASE_URL}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${s2.token}` }, body: JSON.stringify({ model: "auto", messages: [] }) });
			await fetch(`${s1.env.OPENAI_BASE_URL}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${s1.token}` }, body: JSON.stringify({ model: "auto", messages: [] }) });
			const oaiHits = groupUpstream.requests.filter((r) => r.url === "/v1/chat/completions" && r.headers.authorization !== "Bearer sk-backup-ds-key");
			const poolSnap = gProxy.snapshot();
			check(
				oaiHits.length === 3 &&
					oaiHits[0]!.headers.authorization !== oaiHits[1]!.headers.authorization &&
					oaiHits[2]!.headers.authorization === oaiHits[0]!.headers.authorization &&
					(poolSnap.pool.channels?.length ?? 0) >= 3 &&
					poolSnap.pool.channels.some((c) => c.failovers > 0) &&
					poolSnap.recentRequests.some((r) => r.retries >= 1 && r.bridged === true && r.ok === true && r.targetModel === "deepseek-chat") &&
					!JSON.stringify(poolSnap.pool.channels).includes("sk-backup-ds-key"),
				"proxy.groups rotate 在不同会话间轮转、同会话保持粘性，且 channels 与 recentRequests 记录切流/桥接计数（零明文密钥）",
			);
		} finally {
			await gSrv.close();
			await groupUpstream.close();
		}

		// 3) Onboarding 测试（含 credentials 加密隔离 + /api/onboarding 网页接口）
		const credPath = join(workdir, "onboard-credentials.json");
		const prevCredEnv = process.env.LEMMA_CREDENTIALS_FILE;
		process.env.LEMMA_CREDENTIALS_FILE = credPath;
		const cfgPath = join(workdir, "onboard-config.json");
		const initCfg = makeConfig(workdir, { orchestrator: { type: "anthropic-compatible", modelId: "claude-sonnet-5-5", apiKeyFromClaudeSettings: false } });
		writeFileSync(cfgPath, JSON.stringify({ workdir, storage: join(workdir, "onboard.sqlite"), orchestrator: { type: "anthropic-compatible", modelId: "claude-sonnet-5-5", apiKeyFromClaudeSettings: false } }));

		try {
			check(
				resolveOrchestratorKey({
					type: "openai-compatible",
					modelId: "deepseek-chat",
					baseUrl: "https://api.deepseek.com",
					apiKeyEnv: [],
					apiKeyFromClaudeSettings: true,
				}) === undefined,
				"openai-compatible 总控不回退读取 ~/.claude/settings.json 的 Claude 令牌",
			);

			const draft = editSettings(cfgPath);
			const initWithClaudeFallback = {
				...initCfg,
				orchestrator: {
					...initCfg.orchestrator,
					apiKeyFromClaudeSettings: true,
					credential: "stale-anthropic-cred",
				},
			};
			const emptySecretNext = applyOnboardingPlan(editSettings(cfgPath), initWithClaudeFallback, {
				mode: "byok",
				preset: "deepseek",
				secret: "",
			}).next;
			check(
				emptySecretNext.orchestrator.apiKeyFromClaudeSettings === false &&
					emptySecretNext.orchestrator.credential === undefined &&
					(emptySecretNext.orchestrator.apiKeyEnv ?? []).includes("DEEPSEEK_API_KEY"),
				"applyOnboardingPlan 从 Anthropic 切到 DeepSeek 且留空密钥时清除旧凭据、关闭 Claude 回退并填入 DEEPSEEK_API_KEY",
			);

			const { next, summary } = applyOnboardingPlan(draft, initCfg, {
				mode: "byok",
				preset: "deepseek",
				secret: "sk-onboard-key-1, sk-onboard-key-2",
				strategy: "order",
				enableBridge: true,
				redactAction: "mask",
				perRunUsd: 5,
			});
			draft.save();
			const rawSaved = readFileSync(cfgPath, "utf8");
			check(
				!rawSaved.includes("sk-onboard-key-1") &&
					!rawSaved.includes("sk-onboard-key-2") &&
					summary.includes("DeepSeek") &&
					next.orchestrator.apiKeyFromClaudeSettings === false &&
					(next.orchestrator.apiKeyEnv?.length ?? 0) === 0 &&
					next.proxy?.enabled === true &&
					next.proxy?.anthropicBridge?.enabled === true &&
					next.proxy?.groups?.openai?.strategy === "order" &&
					(next.proxy?.upstreams.openai.credentials?.length ?? 0) === 2 &&
					readCredential(next.orchestrator.credential) === "sk-onboard-key-1",
				"applyOnboardingPlan 写入多 Key 池/桥接/主备组且配置文件零明文密钥",
			);

			const orch = createOrchestratorModel(next.orchestrator);
			let liveCfg = next;
			const app = await openApp(liveCfg, orch, BACKGROUND_CONTEXT, { memory: true });
			const admin = await startAdmin({
				app,
				config: liveCfg,
				configPath: cfgPath,
				orchestrator: orch,
				port: 0,
				context: BACKGROUND_CONTEXT,
				settings: {
					path: cfgPath,
					config: () => liveCfg,
					assertIdle: async () => {},
					commit: async (d, updated) => { d.save(); liveCfg = updated; app.prepareMembers(updated)(); },
				},
			});
			try {
				const st = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
				check(Array.isArray(st.onboardingPresets) && st.onboardingPresets.length >= 5, "/api/state 下发 onboardingPresets 供前端首次引导渲染");

				const apiOnboardRes = await fetch(`${admin.url}/api/onboarding`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ mode: "relay", relayUrl: "https://relay.lemma.test", secret: "tok-web-relay-secret", redactAction: "block" }),
				});
				check(apiOnboardRes.status === 200, "POST /api/onboarding 接口保存托管中转模式成功");
				const savedAfterApi = readFileSync(cfgPath, "utf8");
				check(
					!savedAfterApi.includes("tok-web-relay-secret") &&
						liveCfg.proxy?.mode === "relay" &&
						liveCfg.proxy?.redact.action === "block",
					"/api/onboarding 原子落盘配置并更新运行时，凭据零明文混入",
				);
			} finally {
				await admin.close();
				await app.harness.close(BACKGROUND_CONTEXT);
			}
		} finally {
			if (prevCredEnv === undefined) delete process.env.LEMMA_CREDENTIALS_FILE;
			else process.env.LEMMA_CREDENTIALS_FILE = prevCredEnv;
		}
	}

	// ---- 8. Diff 批注打回、Commit/PR 草稿生成、CLI 细粒度状态感知 ----
	{
		check(detectCliRuntimeState("\x1b]0;Claude Code - Waiting for input\x07", "stdout")?.state === "waiting_input", "识别 OSC 标题中的 waiting_input 状态");
		check(detectCliRuntimeState("Allow bash tool execution? [Y/n]", "stderr")?.state === "waiting_input", "识别标准交互确认提示为 waiting_input");
		check(detectCliRuntimeState("Error: Not logged in. Please run `claude login`.", "stderr")?.state === "auth_expired", "识别登录失效错误为 auth_expired");
		check(detectCliRuntimeState("HTTP 429 Too Many Requests: rate limit exceeded", "stderr")?.state === "rate_limited", "识别 429 报错为 rate_limited");
		check(detectCliRuntimeState("Editing src/proxy.ts...", "stdout")?.state === "working", "识别正常工具活动为 working");

		const sampleChange = {
			id: "c-42",
			callId: "call-c42",
			task: "修复 auth/login.ts 中的空指针崩溃",
			agent: "claude" as const,
			model: "claude-sonnet-5-5",
			branch: "lemma/c-42",
			base: "abc",
			head: "def",
			root: workdir,
			path: workdir,
			subdir: ".",
			files: [{ path: "src/auth/login.ts", add: 12, del: 3 }],
			add: 12,
			del: 3,
			status: "pending" as const,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			integration: {
				id: "c-42",
				controllerId: "1",
				taskId: "t-42",
				sources: [],
				baselineTree: "tree-0",
				checks: [{ name: "unit", command: "npm", args: ["test"] }],
				reports: [{ name: "unit", passed: true, exitCode: 0, output: "ok", at: Date.now() }],
				status: "passed" as const,
				repairAttempts: 0,
			},
		};
		const revPrompt = formatChangeRevisionPrompt(sampleChange, [{ file: "src/auth/login.ts", line: 27, note: "这里需要判空 return null" }], "注意保持幂等");
		check(revPrompt.includes("#c-42") && revPrompt.includes("`src/auth/login.ts:27`") && revPrompt.includes("注意保持幂等"), "formatChangeRevisionPrompt 生成带文件行号的打回指令");

		const draft = buildChangeDeliveryDraft(sampleChange);
		check(
			draft.commitTitle.startsWith("fix(claude):") &&
				draft.commitMessage.includes("src/auth/login.ts") &&
				draft.prBody.includes("[PASS] unit") &&
				draft.ghCommand.includes("gh pr create"),
			"buildChangeDeliveryDraft 生成规范 Commit Message、PR 说明与 gh 命令",
		);

		const orch = createOrchestratorModel({ type: "anthropic-compatible", modelId: "claude-sonnet-5-5", apiKeyFromClaudeSettings: false });
		const cfgRev = makeConfig(workdir, { orchestrator: { type: "anthropic-compatible", modelId: "claude-sonnet-5-5", apiKeyFromClaudeSettings: false } });
		const appRev = await openApp(cfgRev, orch, BACKGROUND_CONTEXT, { memory: true });
		appRev.changes.upsert(sampleChange);
		const adminRev = await startAdmin({ app: appRev, config: cfgRev, configPath: join(workdir, "rev-cfg.json"), orchestrator: orch, port: 0, context: BACKGROUND_CONTEXT });
		try {
			const draftRes = await fetch(`${adminRev.url}/api/changes/c-42/draft`);
			const draftJson = (await draftRes.json()) as any;
			check(draftRes.status === 200 && draftJson.commitTitle.startsWith("fix(claude):"), "GET /api/changes/:id/draft 返回交付草稿");

			const badRevRes = await fetch(`${adminRev.url}/api/changes/c-42/revise`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ comments: [], note: "" }),
			});
			check(badRevRes.status === 400, "POST /api/changes/:id/revise 空意见返回 400");

			const okRevRes = await fetch(`${adminRev.url}/api/changes/c-42/revise`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ comments: [{ file: "src/auth/login.ts", line: 27, note: "加空值检查" }] }),
			});
			const okRevJson = (await okRevRes.json()) as any;
			check(okRevRes.status === 200 && okRevJson.ok === true && okRevJson.commentCount === 1, "POST /api/changes/:id/revise 成功将行级批注打回给总控");
		} finally {
			await adminRev.close();
			await appRev.harness.close(BACKGROUND_CONTEXT);
		}
	}

	console.log("proxy: all offline gateway tests passed");
} finally {
	rmSync(workdir, { recursive: true, force: true });
}
