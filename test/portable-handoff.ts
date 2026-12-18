// Portable thread context builder tests (no model calls, no IO).
import assert from "node:assert/strict";
import { buildPortableThreadContext } from "../src/portable-handoff.ts";

const item = (id: number, extra: Record<string, unknown>) => ({ id, ...extra }) as any;

// 1. Keeps user/assistant/workbench only; skips tools/jobs/dividers; chronological order
const items = [
	item(1, { type: "divider", label: "新的上下文" }),
	item(2, { type: "user", text: "先读一下项目结构" }),
	item(3, { type: "assistant", text: "项目分为 A/B 两块。", toolCalls: [] }),
	item(4, { type: "tool", callId: "c1", name: "read_file", text: "VERY LONG FILE CONTENT", isError: false }),
	item(5, { type: "workbench", mode: "fast", member: "codex", task: "实现解析函数", answer: "已完成并补充测试" }),
	item(6, { type: "user", text: "再把边界校验补上" }),
	item(7, { type: "job", job: "J1", agent: "claude", status: "done", text: "后台输出" }),
];
const block = buildPortableThreadContext(items, { maxItems: 10, maxChars: 4000, maxItemChars: 500 });
assert(block.startsWith("【本线程近期上下文"));
assert(block.includes("用户：先读一下项目结构"));
assert(block.includes("助手：项目分为 A/B 两块。"));
assert(block.includes("工作台回合（fast · codex）：任务「实现解析函数」 → 已完成并补充测试"));
assert(block.includes("用户：再把边界校验补上"));
assert(!block.includes("VERY LONG FILE CONTENT"), "tool logs are not part of portable context");
assert(!block.includes("后台输出"), "job reports are not part of portable context");
assert(block.indexOf("先读一下项目结构") < block.indexOf("实现解析函数") && block.indexOf("实现解析函数") < block.indexOf("再把边界校验补上"), "chronological order");
console.log("✓ portable thread context keeps user/assistant/workbench turns in order and skips tool logs");

// 2. Empty when nothing meaningful
assert.equal(buildPortableThreadContext([]), "");
assert.equal(buildPortableThreadContext([item(1, { type: "tool", callId: "x", name: "bash", text: "x", isError: false }), item(2, { type: "divider", label: "x" })]), "");
assert.equal(buildPortableThreadContext(undefined), "");
console.log("✓ portable thread context is empty when there is nothing to hand off");

// 3. Limits: maxItems keeps most recent entries; maxChars clamps output; long entries truncated
const many = Array.from({ length: 12 }, (_, index) => item(index + 1, { type: "user", text: `消息#${index + 1}#` }));
const limited = buildPortableThreadContext(many, { maxItems: 3, maxChars: 2000, maxItemChars: 100 });
assert(limited.includes("消息#10#") && limited.includes("消息#11#") && limited.includes("消息#12#"));
assert(!limited.includes("消息#1#"), "oldest entries beyond maxItems are dropped");
const tight = buildPortableThreadContext(many, { maxItems: 8, maxChars: 180, maxItemChars: 200 });
assert(tight.length <= 180, `tight budget must be respected: ${tight.length}`);
assert(tight.includes("消息#12#"), "newest entry is preferred under tight budget");
const long = buildPortableThreadContext([item(1, { type: "user", text: "长".repeat(2000) })], { maxItemChars: 120, maxChars: 4000 });
assert(long.includes("…"));
assert(long.length < 500, "single entry is clipped to maxItemChars");
console.log("✓ portable thread context respects item/char budgets and keeps newest content");

// 4. Whitespace normalized, latest user turn present for follow-up
const messy = buildPortableThreadContext([
	item(1, { type: "assistant", text: "第一行\n\n第二行\t结尾", toolCalls: [] }),
	item(2, { type: "user", text: "  继续 按  刚才方案  " }),
]);
assert(messy.includes("助手：第一行 第二行 结尾"));
assert(messy.includes("用户：继续 按 刚才方案"));
console.log("✓ portable thread context normalizes whitespace for bounded prompts");

console.log("\nportable handoff tests passed ✅");
