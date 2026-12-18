// Workspace 纯渲染助手：时间、Markdown Lite、工具卡片、竞速/路由卡片、Diff 解析。
import { AGENT_LABEL, esc, short } from "./util.js";

export function routeTakeaway(route) {
	if (route === "full_orchestration") return "跨模块高风险：已自动升级总调度 DAG 拆解与联合集成测试。";
	if (route === "fast_path_blind_review") return "中等复杂度：单跳快路降延迟，同时自动挂载独立黑盒盲审兜底。";
	return "低耦合局部改动：零 Token 确认无跨模块风险，直通单跳快路。";
}

export function raceTakeaway(card, winner) {
	const cands = card.candidates ?? [];
	if (!winner) return "未产生通过全部自动验收的候选，分支已保留供手动排查。";
	const winLines = Number(winner.add ?? 0) + Number(winner.del ?? 0);
	const otherPass = cands.find((c) => c.changeId !== winner.changeId && (!c.checksConfigured || c.verificationPassed) && !c.isError && c.filesCount > 0);
	if (otherPass) {
		const otherLines = Number(otherPass.add ?? 0) + Number(otherPass.del ?? 0);
		return `#${winner.changeId} 通过验收且 Diff 更精简（${winLines} 行 vs ${otherLines} 行），已清理 ${card.droppedIds?.length ?? 0} 路落选分支。`;
	}
	return `#${winner.changeId} 为唯一通过自动验收的有效候选，已自动清理 ${card.droppedIds?.length ?? 0} 路落选分支。`;
}

export function renderCardHtml(card) {
	if (card.kind === "race") {
		const cands = card.candidates ?? [];
		const winner = cands.find((c) => card.winnerChangeId && c.changeId === card.winnerChangeId);
		const maxDiff = Math.max(1, ...cands.map((c) => Number(c.add ?? 0) + Number(c.del ?? 0)));
		const rows = cands.map((cand, idx) => {
			const isWin = winner && cand.changeId === winner.changeId && cand.index === winner.index;
			const st = isWin ? "胜出" : cand.dropped ? "已清理" : cand.isError ? "失败" : "落选";
			const tone = isWin ? "ok" : cand.isError ? "bad" : "muted";
			const checkStr = cand.checksConfigured ? (cand.verificationPassed ? "通过" : "未过") : "未启用";
			const checkTone = cand.checksConfigured ? (cand.verificationPassed ? "ok" : "bad") : "muted";
			const cidHtml = cand.changeId ? `<button type="button" class="ws-change-btn" data-open-change="${esc(cand.changeId)}">#${esc(cand.changeId)}</button>` : "-";
			const diffTotal = Number(cand.add ?? 0) + Number(cand.del ?? 0);
			const barPct = diffTotal > 0 ? Math.max(10, Math.round((diffTotal / maxDiff) * 100)) : 0;
			const cost = cand.costUsd !== undefined ? `$${Number(cand.costUsd).toFixed(4)}` : "-";
			return `<tr class="${isWin ? "is-winner" : ""}">
				<td>#${idx + 1}</td>
				<td><span class="ws-pill" data-tone="${tone}">${st}</span></td>
				<td>${cidHtml}</td>
				<td class="mono">${esc(cand.member)}${cand.model ? `<span class="ws-muted">/${esc(cand.model)}</span>` : ""}</td>
				<td><span class="ws-pill" data-tone="${checkTone}">${checkStr}</span></td>
				<td class="mono"><span class="ws-diff-cell"><span>${cand.filesCount}f +${cand.add}/-${cand.del}</span><span class="ws-diff-bar"><i style="width:${barPct}%"></i></span></span></td>
				<td class="mono">${esc(cost)}</td>
			</tr>`;
		}).join("");
		return `<article class="ws-card ws-card-race">
			<header class="ws-card-head">
				<span class="ws-card-title">🏁 并行 Best-of-N 竞速</span>
				<div class="ws-badges">
					<span class="ws-pill" data-tone="${winner ? "ok" : "warn"}">${winner ? `胜出 #${esc(winner.changeId)}` : "待裁决"}</span>
					${winner?.changeId ? `<button type="button" class="ws-mini-btn" data-open-change="${esc(winner.changeId)}">对比 Diff →</button>` : ""}
				</div>
			</header>
			${card.task ? `<div class="ws-muted">${esc(short(card.task, 140))}</div>` : ""}
			<div class="ws-takeaway">${esc(raceTakeaway(card, winner))}</div>
			<table class="ws-race-table"><thead><tr><th>排名</th><th>状态</th><th>改动</th><th>成员</th><th>验收</th><th>Diff</th><th>花费</th></tr></thead><tbody>${rows}</tbody></table>
		</article>`;
	}
	if (card.kind === "blind_review") {
		const sameFam = Boolean(card.sameModelFamily || /同源/.test(card.evidence ?? ""));
		const probe = Boolean(card.probeTriggered || /反例/.test(card.evidence ?? ""));
		const tone = card.verdict === "accept" ? "ok" : card.verdict === "block" ? "bad" : card.verdict === "skipped" ? "muted" : "warn";
		return `<article class="ws-card ws-card-review" data-verdict="${esc(card.verdict)}">
			<header class="ws-card-head">
				<span class="ws-card-title">🛡 黑盒盲审</span>
				<div class="ws-badges">
					<span class="ws-pill" data-tone="${tone}">${esc({ accept: "通过", rework: "打回", block: "阻断", skipped: "跳过" }[card.verdict] ?? card.verdict)}</span>
					<span class="ws-pill" data-tone="${sameFam ? "warn" : "info"}">${sameFam ? "同源对抗" : "异构独立"}</span>
					${probe ? `<span class="ws-pill" data-tone="info">反例探针</span>` : ""}
					<span class="ws-pill mono">返工 ${Number(card.reworks ?? 0)}</span>
					${card.changeId ? `<button type="button" class="ws-mini-btn" data-open-change="${esc(card.changeId)}">审阅 #${esc(card.changeId)} →</button>` : ""}
				</div>
			</header>
			<div class="ws-muted mono">审校成员：${esc(card.member)}</div>
			<div class="ws-evidence-box">${esc(short(card.evidence ?? "（无补充说明）", 280))}</div>
		</article>`;
	}
	const routeTone = card.route === "full_orchestration" ? "warn" : card.route === "fast_path_blind_review" ? "info" : "ok";
	const scorePct = Math.min(100, Math.max(4, Math.round(Number(card.complexityScore ?? 0) * 100)));
	const astChips = card.astProbe
		? `<span class="ws-pill">branch=${Number(card.astProbe.cyclomaticDensity ?? 0).toFixed(2)}</span><span class="ws-pill">nesting=${Number(card.astProbe.maxNestingNorm ?? 0).toFixed(2)}</span>`
		: "";
	return `<article class="ws-card ws-card-route">
		<header class="ws-card-head">
			<span class="ws-card-title">🧭 V3 零 Token 路由</span>
			<div class="ws-badges">
				<span class="ws-pill" data-tone="${routeTone}">${esc(card.route)}</span>
				<span class="ws-pill">${esc(card.budgetMode ?? "balanced")}</span>
			</div>
		</header>
		<div class="ws-takeaway">${esc(routeTakeaway(card.route))}</div>
		<div class="ws-score-row mono">
			<span>风险分 ${Number(card.complexityScore ?? 0).toFixed(3)}</span>
			<span class="ws-score-bar"><i style="width:${scorePct}%"></i></span>
			${astChips}
		</div>
		${card.reasons?.length ? `<div class="ws-muted">${esc(short(card.reasons.join("；"), 200))}</div>` : ""}
	</article>`;
}

export const timeCache = new Map();

export function formatTime(ts) {
	if (!ts) return "";
	const cached = timeCache.get(ts);
	if (cached !== undefined) return cached;
	let out = "";
	try { out = new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }); } catch {}
	timeCache.set(ts, out);
	if (timeCache.size > 4000) timeCache.clear();
	return out;
}

export function renderMarkdownLite(text) {
	const raw = String(text ?? "");
	if (!raw.trim()) return "";
	const blocks = [];
	const escaped = raw.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
		const idx = blocks.length;
		blocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`);
		return `\u0000CODEBLOCK_${idx}\u0000`;
	});
	const html = esc(escaped)
		.replace(/`([^`\n]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
		.split(/\n{2,}/)
		.map((para) => {
			if (/^\u0000CODEBLOCK_\d+\u0000$/.test(para.trim())) return para.trim();
			return `<p>${para.replace(/\n/g, "<br/>")}</p>`;
		})
		.join("");
	return html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => blocks[Number(idx)] ?? "");
}

export function summarizeToolArgs(args) {
	if (!args || typeof args !== "object") return "";
	const preferred = ["path", "file", "task", "query", "topic", "group", "id", "changes", "command"];
	for (const key of preferred) {
		if (args[key] !== undefined && args[key] !== "") {
			const val = typeof args[key] === "string" ? args[key] : JSON.stringify(args[key]);
			return `${key}=${short(val, 68)}`;
		}
	}
	const keys = Object.keys(args);
	if (!keys.length) return "";
	return short(JSON.stringify(args), 72);
}

export function renderToolCallCard({ name, args, resultText, isError, status = "done", open = false }) {
	const st = status === "running" ? "running" : isError ? "error" : "done";
	const argPreview = summarizeToolArgs(args);
	const argsJson = args && Object.keys(args).length ? JSON.stringify(args, null, 2) : "";
	const outText = resultText !== undefined ? String(resultText) : status === "running" ? "正在执行…" : "（无输出）";
	const title = name.startsWith("ask_") ? `派给 ${AGENT_LABEL[name.slice(4)] || name.slice(4)}` : ({ plan_tasks: "拆分开发任务", update_task: "更新任务进度", review_task: "验收成员交付", integrate_changes: "合流分支 · 联合测试", read_integration: "查看联合检查结果", repair_integration: "修复集成问题", route_coding_task: "评估任务，选择协作方式", race_coding_task: "并行探索 · 对比方案", wait_jobs: "等待并行成员交付", recover_task: "恢复任务执行", request_apply: "请求你确认合入", read_result: "读取成员交付", repo_map: "理解仓库结构", search_code: "定位相关代码", outline_file: "阅读代码结构", git_diff: "检查代码改动" }[name] || name);
	const toolKey = `${name}:${argsJson || ""}`;
	return `<details class="ws-tool-call" data-tool-key="${esc(toolKey)}" data-status="${st}" ${open ? "open" : ""}>
		<summary>
			<span class="ws-tool-dot"></span>
			<span class="ws-tool-name" title="${esc(name)}">${esc(title)}</span>
			${argPreview ? `<span class="ws-tool-arg">${esc(argPreview)}</span>` : ""}
			<span class="ws-pill" data-tone="${st === "running" ? "info" : st === "error" ? "bad" : "ok"}">${st === "running" ? "运行中" : st === "error" ? "失败" : "完成"}</span>
			<span class="ws-tool-chevron">▸</span>
		</summary>
		<div class="ws-tool-detail">
			${argsJson ? `<div class="ws-tool-label">调用参数</div><pre class="ws-tool-pre">${esc(argsJson)}</pre>` : ""}
			<div class="ws-tool-label">${st === "running" ? "实时输出" : "返回结果"}</div>
			<pre class="ws-tool-pre">${esc(outText.slice(0, 6000))}${outText.length > 6000 ? "\n…（输出较长已截断）" : ""}</pre>
		</div>
	</details>`;
}

export function parseDiffSections(diffText) {
	if (!diffText || !diffText.trim()) return [];
	const sections = [];
	let current = null;
	let newLine = 0;
	for (const line of diffText.split("\n")) {
		const hdr = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (hdr) {
			current = { path: hdr[2], add: 0, del: 0, rows: [] };
			sections.push(current);
			continue;
		}
		if (!current) {
			current = { path: "patch", add: 0, del: 0, rows: [] };
			sections.push(current);
		}
		if (/^(index |new file |deleted file |--- |\+\+\+ )/.test(line)) continue;
		const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			newLine = Number(hunk[1]);
			current.rows.push({ cls: "hunk", ln: "…", lineNum: null, text: line });
			continue;
		}
		if (line.startsWith("+")) {
			current.add++;
			const lnNum = newLine++;
			current.rows.push({ cls: "add", ln: String(lnNum), lineNum: lnNum, text: line });
		} else if (line.startsWith("-")) {
			current.del++;
			current.rows.push({ cls: "del", ln: "-", lineNum: null, text: line });
		} else if (line.length > 0) {
			const lnNum = newLine++;
			current.rows.push({ cls: "", ln: String(lnNum), lineNum: lnNum, text: line });
		}
	}
	return sections;
}

// 轻量语法高亮：单行 tokenizer，无第三方依赖；未知语言按纯文本处理。
const CODE_KEYWORDS = new Set([
	"const", "let", "var", "function", "return", "if", "else", "for", "while", "switch", "case", "break", "continue",
	"new", "class", "extends", "implements", "interface", "type", "enum", "import", "export", "from", "as", "async",
	"await", "try", "catch", "finally", "throw", "typeof", "instanceof", "in", "of", "this", "super", "null",
	"undefined", "true", "false", "void", "public", "private", "protected", "readonly", "static", "default", "yield", "delete",
]);
const CODE_TOKEN_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[\da-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)\b/g;
const LANGUAGE_BY_EXT = {
	ts: "ts", tsx: "ts", mts: "ts", cts: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts",
	json: "json", css: "css", scss: "css", less: "css", py: "py", go: "go", rs: "rust", sh: "sh", bash: "sh",
	html: "html", htm: "html", yml: "yaml", yaml: "yaml", md: "md", markdown: "md",
};

export function languageForPath(path) {
	const name = String(path ?? "").split("/").pop() ?? "";
	const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
	return LANGUAGE_BY_EXT[ext] ?? "plain";
}

export function highlightCode(text, lang = "plain") {
	const raw = String(text ?? "");
	if (lang === "plain" || lang === "md") return esc(raw);
	let out = "";
	let last = 0;
	for (const match of raw.matchAll(CODE_TOKEN_RE)) {
		const index = match.index ?? 0;
		out += esc(raw.slice(last, index));
		const [full, comment, string, number, word] = match;
		if (comment) out += `<span class="tok-com">${esc(comment)}</span>`;
		else if (string) out += `<span class="tok-str">${esc(string)}</span>`;
		else if (number) out += `<span class="tok-num">${esc(number)}</span>`;
		else if (word && CODE_KEYWORDS.has(word)) out += `<span class="tok-key">${esc(word)}</span>`;
		else out += esc(full);
		last = index + full.length;
	}
	return out + esc(raw.slice(last));
}
