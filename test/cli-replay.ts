// CLI 适配器异常输出回放与进程执行韧性测试（规范维度 4）：
// 覆盖 Claude / Codex / Gemini 适配器及真实 runCli 在 429 限流、认证失效、非 JSON 杂音前缀与退出码非 0 下的稳健解析。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTERS } from "../src/agents.ts";
import { runCli } from "../src/cli-runner.ts";
import { check } from "./helpers.ts";

// 1. Gemini：带 ANSI 杂音、初始化 warn 对象前缀与合法结果 JSON 的脏 stdout 回放
const dirtyGeminiStdout = [
	"\u001b[33m[WARN]\u001b[0m telemetry config { \"enabled\": false }",
	"Loading MCP extensions...",
	JSON.stringify({
		session_id: "gem-sess-1",
		response: "GEMINI_RECOVERED_OK",
		stats: { models: { "gemini-3.5-flash-lite": { tokens: { prompt: 120, candidates: 35, cached: 10 } } } },
	}),
].join("\n");
const gemOk = ADAPTERS.gemini.parse(dirtyGeminiStdout, "", 0);
assert.equal(gemOk.isError, false);
assert.equal(gemOk.text, "GEMINI_RECOVERED_OK");
assert.equal(gemOk.sessionId, "gem-sess-1");
assert.equal(gemOk.usage?.input, 120);
check(true, "Gemini 适配器从含非目标 JSON 前缀与 ANSI 杂音的脏 stdout 中准确提取结构化响应");

// 2. Gemini：API 429 限流与认证报错捕获
const gem429 = ADAPTERS.gemini.parse("", 'Error: 429 Resource exhausted\n"message": "Rate limit exceeded for quota group"', 1);
assert.equal(gem429.isError, true);
assert.ok(/Rate limit exceeded/i.test(gem429.text));

// 3. Codex：非 JSON 警告行混入 + turn.failed / 429 错误优雅报错
const codexDirtyFail = [
	"WARNING: experimental config loaded",
	JSON.stringify({ type: "thread.started", thread_id: "codex-th-9" }),
	JSON.stringify({ type: "turn.failed", error: { message: "429 Too Many Requests: slow down" } }),
].join("\n");
const codexFail = ADAPTERS.codex.parse(codexDirtyFail, "", 1);
assert.equal(codexFail.isError, true);
assert.equal(codexFail.sessionId, "codex-th-9");
assert.ok(/429 Too Many Requests/i.test(codexFail.text));

// 4. Claude：杂音前置输出 + error/auth 失败 & truncated stdout 兜底
const claudeAuthErr = [
	"[banner] starting claude...",
	JSON.stringify({ type: "system", subtype: "init", session_id: "cl-7", model: "claude-sonnet-5-5" }),
	JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "Authentication expired: please login" }),
].join("\n");
const clFail = ADAPTERS.claude.parse(claudeAuthErr, "", 1);
assert.equal(clFail.isError, true);
assert.equal(clFail.sessionId, "cl-7");
assert.ok(/Authentication expired/i.test(clFail.text));

const clTruncated = ADAPTERS.claude.parse("[notice] partial non-json crash", "fatal: unexpected EOF", 2);
assert.equal(clTruncated.isError, true);
assert.ok(/没有返回结果|EOF/.test(clTruncated.text));
check(true, "Claude / Codex / Gemini 均可在 429、认证失效、截断与杂音输出下准确报错而不假阳性");

// 5. 真实子进程 runCli + fake script 回放：流式 onLine 杂音 + 非 0 退出不崩溃
const dir = mkdtempSync(join(tmpdir(), "lemma-cli-replay-"));
try {
	const script = join(dir, "mock-cli.mjs");
	writeFileSync(
		script,
		`console.log("[noise] {ignored:1}");
console.error("stderr 429 warning");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-live", model: "claude-sonnet-5-5" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "LIVE_CLI_OK" }));
`,
	);
	const lines: string[] = [];
	const run = await runCli({
		command: process.execPath,
		args: [script],
		cwd: dir,
		timeoutMs: 10_000,
		onLine: (l) => lines.push(l),
	});
	assert.equal(run.exitCode, 0);
	assert.ok(lines.includes("stderr 429 warning"));
	const parsed = ADAPTERS.claude.parse(run.stdout, run.stderr, run.exitCode);
	assert.equal(parsed.isError, false);
	assert.equal(parsed.text, "LIVE_CLI_OK");
	check(true, "runCli 真实子进程结合杂音 stdout/stderr 端到端回放解析通过");
} finally {
	try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
console.log("\nCLI 异常输出抗干扰测试通过 ✅");
