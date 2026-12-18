// @ts-nocheck
// Workspace 组件级 DOM 测试（happy-dom）：验证拆分后的模块在真实 DOM 中的行为。
// 运行：node --no-warnings test/workspace-dom.ts
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost/workspace.html" });
const document = window.document;
Object.assign(globalThis, {
	window,
	document,
	location: window.location,
	history: window.history,
	localStorage: window.localStorage,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	Node: window.Node,
	Event: window.Event,
	KeyboardEvent: window.KeyboardEvent,
	MouseEvent: window.MouseEvent,
});
globalThis.requestAnimationFrame = (callback: (time: number) => void) => setTimeout(() => callback(0), 0) as unknown as number;
globalThis.CSS = (window as unknown as { CSS?: { escape: (value: string) => string } }).CSS ?? { escape: (value: string) => value };

const mount = (id: string, tag = "div") => {
	const node = document.createElement(tag);
	node.id = id;
	document.body.append(node);
	return node;
};
mount("wsEmpty");
mount("wsFeed");
mount("wsFileJump");
mount("wsDiffContainer");
mount("wsReadProgress", "span");
mount("wsShell");

const { state, applyTheme, syncHash } = await import("../web/js/workspace-state.js");
const { highlightCode, languageForPath, renderToolCallCard, renderCardHtml, renderMarkdownLite } = await import("../web/js/workspace-render.js");
const { reconcileFeed } = await import("../web/js/workspace-studio.js");
const { navigateReview, renderSplitDiff, renderStructuredDiff, startReviewComment, syncReadProgress } = await import("../web/js/workspace-review.js");
const { renderTaskDetail } = await import("../web/js/workspace-studio.js");

// 1. 主题与深链
applyTheme("light");
assert.equal(document.documentElement.dataset.theme, "light");
assert.equal(window.localStorage.getItem("pi-agent-theme"), "light");
state.centerTab = "tasks";
state.selectedChangeId = "C9";
syncHash();
assert.equal(window.location.hash, "#/tasks/change/C9");
console.log("✓ 主题与深链写入 DOM/localStorage/URL");

// 2. reconcileFeed：相同内容保留节点，变化内容替换节点
const feed = document.getElementById("wsFeed")!;
reconcileFeed(feed, [{ key: "a", html: "<div>A</div>" }, { key: "b", html: "<div>B</div>" }]);
const [nodeA, nodeB] = [...feed.children];
reconcileFeed(feed, [{ key: "a", html: "<div>A</div>" }, { key: "b", html: "<div>B</div>" }]);
assert.equal(feed.children[0], nodeA, "未变化条目复用同一节点");
assert.equal(feed.children[1], nodeB);
reconcileFeed(feed, [{ key: "a", html: "<div>A</div>" }, { key: "b", html: "<div>B2</div>" }]);
assert.equal(feed.children[0], nodeA, "只有变化的条目被替换");
assert.notEqual(feed.children[1], nodeB);
assert(feed.children[1].textContent!.includes("B2"));
console.log("✓ reconcileFeed 只重建变化条目并保留未变节点");

// 3. 展开态在重建后保留
reconcileFeed(feed, [{ key: "x", html: `<details data-tool-key="k1" open><summary>工具</summary><pre>out</pre></details>` }]);
reconcileFeed(feed, [{ key: "x", html: `<details data-tool-key="k1"><summary>工具</summary><pre>out2</pre></details>` }]);
assert.equal(feed.querySelector("details")!.open, true, "工具卡展开态要保留");
assert(feed.querySelector("pre")!.textContent!.includes("out2"));
console.log("✓ 条目重建后保留 details 展开态");

// 4. 工具卡转义
const card = renderToolCallCard({ name: "ask_codex", args: { task: "<img src=x>" }, resultText: "<script>alert(1)</script>" });
assert(!card.includes("<script>"));
assert(card.includes("&lt;script&gt;"));
assert(card.includes("ws-tool-call"));
console.log("✓ 工具卡对参数与输出转义");

// 5. 竞速卡状态本地化
const race = renderCardHtml({
	kind: "race",
	at: 1,
	winnerChangeId: "C4",
	candidates: [
		{ index: 0, member: "codex", changeId: "C4", filesCount: 2, add: 10, del: 2, checksConfigured: true, verificationPassed: true },
		{ index: 1, member: "claude", changeId: "C5", filesCount: 3, add: 20, del: 8, checksConfigured: false, dropped: true },
	],
});
assert(race.includes("胜出"));
assert(!race.includes("WINNER"));
assert(race.includes("落选") || race.includes("已清理"));
assert(!race.includes("DROPPED"));
console.log("✓ 竞速卡使用中文状态（胜出/落选），不暴露英文枚举");

// 6. Markdown Lite 转义与代码块
const markdown = renderMarkdownLite("**重点** <img src=x>\n\n```ts\nconst a = 1;\n```");
assert(markdown.includes("<strong>重点</strong>"));
assert(!markdown.includes("<img src=x>"));
assert(markdown.includes("<pre><code>"));
console.log("✓ Markdown Lite 转义 HTML 并渲染代码块");

// 7. Diff 渲染 + 已读进度
state.selectedChangeId = "C1";
state.reviewTab = "diff";
state.draftingComment = null;
state.lineComments = new Map();
const diff = [
	"diff --git a/src/a.ts b/src/a.ts",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -1,2 +1,3 @@",
	" const a = 1;",
	"-const b = 2;",
	"+const b = normalize(2);",
	"+const c = 3;",
].join("\n");
const html = renderStructuredDiff(diff, "C1", true);
const container = document.getElementById("wsDiffContainer")!;
container.innerHTML = html;
assert.equal(container.querySelectorAll(".ws-diff-file").length, 1);
assert.equal(container.querySelectorAll(".ws-diff-row.add").length, 2);
assert.equal(container.querySelectorAll(".ws-diff-row.del").length, 1);
assert(container.querySelector("[data-toggle-read]"), "文件头要有已读开关");
assert.equal(document.getElementById("wsFileJump")!.children.length, 1, "文件跳转条同步渲染");

syncReadProgress();
assert(document.getElementById("wsReadProgress")!.textContent!.includes("已读 0/1"));
container.querySelector(".ws-diff-file")!.classList.add("read");
syncReadProgress();
assert.equal(document.getElementById("wsReadProgress")!.dataset.done, "true");
assert(document.getElementById("wsReadProgress")!.textContent!.includes("已读 1/1"));
console.log("✓ Diff 渲染行级增删、文件跳转与已读进度");

// 8. 纯函数边界
assert.equal(renderMarkdownLite(""), "");
assert(renderStructuredDiff("", "C2", false).includes("没有文件文本差异"));
console.log("✓ 空输入与无差异边界行为稳定");

// 9. 语法高亮：类别、转义与语言识别
assert.equal(languageForPath("src/a.ts"), "ts");
assert.equal(languageForPath("style.css"), "css");
assert.equal(languageForPath("README.md"), "md");
assert.equal(languageForPath("unknown.xyz"), "plain");
const highlighted = highlightCode("const a = \"<x>\"; // note", "ts");
assert(highlighted.includes('class="tok-key"'));
assert(highlighted.includes('class="tok-str"'));
assert(highlighted.includes('class="tok-com"'));
assert(!highlighted.includes("<x>"));
assert(highlighted.includes("&lt;x&gt;"));
assert(highlightCode("plain <tag>", "plain") === "plain &lt;tag&gt;");
assert(highlightCode("hi", "md") === "hi", "Markdown 不做高亮");
console.log("✓ 语法高亮按语言着色、字符串/注释转义，未知语言退回纯文本");

// 10. j/k 文件跳转
const navBox = document.getElementById("wsDiffContainer")!;
navBox.innerHTML = Array.from({ length: 3 }, (_, i) => `<div class="ws-diff-file" data-file-idx="${i}"><div class="ws-diff-file-head">f${i}</div></div>`).join("");
const scrolled: Element[] = [];
window.Element.prototype.scrollIntoView = function () { scrolled.push(this); };
navigateReview(1, "file");
assert.equal(scrolled.length, 1);
assert.equal(scrolled[0].textContent, "f1", "j 跳到下一个文件");
assert(navBox.querySelectorAll(".ws-diff-file")[1].classList.contains("flash"));
navigateReview(-1, "file");
assert.equal(scrolled[1].textContent, "f0", "k 回到上一个文件");
console.log("✓ j/k 在 Diff 文件间跳转并高亮目标文件");

// 11. c 快捷键打开首条增删行的批注
let commentClicks = 0;
navBox.innerHTML = '<div class="ws-diff-row add"><span class="ws-diff-ln"><button type="button" class="ws-line-add-btn">+</button></span><span class="ws-diff-code">+a</span></div>';
navBox.querySelector(".ws-line-add-btn")!.addEventListener("click", () => { commentClicks++; });
startReviewComment();
assert.equal(commentClicks, 1, "c 触发首条增删行的批注按钮");
console.log("✓ c 快捷键打开当前可见的首条行级批注");

// 12. 并排 Diff
const splitDiff = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,3 +1,4 @@", " keep", "-old", "+new", "+extra"].join("\n");
const splitHtml = renderSplitDiff((await import("../web/js/workspace-render.js")).parseDiffSections(splitDiff), "C1");
const splitBox = document.getElementById("wsDiffContainer")!;
splitBox.innerHTML = splitHtml;
assert(splitBox.querySelector(".ws-diff-split"), "并排容器存在");
assert.equal(splitBox.querySelectorAll(".ws-split-row.hunk").length, 1);
assert(splitBox.innerHTML.includes("old") && splitBox.innerHTML.includes("new"));
assert.equal(splitBox.querySelectorAll("[data-add-comment-file]").length, 0, "并排模式不提供行批注按钮");
assert(splitBox.querySelector("[data-toggle-read]"), "并排文件头保留已读开关");
console.log("✓ 并排 Diff 渲染 hunk/增删配对，行批注仅统一视图可用");

// 13. 任务详情
const detailTask = {
	id: "T3", title: "联调结算 <script>", status: "blocked", deps: ["T1"], owner: "codex",
	acceptance: "端到端通过", notes: ["等待复核"], changes: ["C4"], dispatches: ["d3"],
	lastAttempt: { callId: "d3", controllerId: "42", dispatchTaskId: "t3", member: "codex", model: "gpt-5-codex", at: 1 },
	reviewer: { member: "claude", blind: true },
	verification: { resultId: "dispatch:1", contract: "c", passed: false, at: 2, checks: [{ name: "单测", passed: false, evidence: "1 failing" }] },
	recoveries: [{ id: "R1", controllerId: "42", action: "resume", member: "codex", note: "补齐资料", fromResult: null, status: "prepared", at: 3, previousStatus: "blocked", originalTask: "t" }],
};
const detail = renderTaskDetail(detailTask, [{ kind: "claude", name: "Claude", available: true, workspace: "code", models: [] }], []);
assert(detail.includes("任务 T3") === false);
assert(detail.includes("#T3"));
assert(detail.includes("验收标准"));
assert(detail.includes("机器验收"));
assert(detail.includes("派工与交接"));
assert(detail.includes('data-recover-task="T3"') === false, "已有恢复计划时不再显示恢复表单");
assert(detail.includes('data-cancel-recovery="T3"'));
assert(detail.includes('data-open-evidence'));
assert(!detail.includes("<script>"));
console.log("✓ 任务详情聚合验收/复核/时间线，转义并复用恢复/重派入口");

console.log("\nworkspace DOM 测试全部通过 ✅");
