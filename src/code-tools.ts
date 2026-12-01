// 工作区只读代码感知工具：目录浏览（list_files）、代码检索（search_code）、改动差异（git_diff）。
// 仅对编码工作区（workspace !== "none"）且具备 read 权限的 API 成员开放；严格限制在子对话 cwd 内，不修改任何文件或 Git 状态。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { extname, join, posix, relative, resolve, sep } from "node:path";
import vm from "node:vm";
import { AgentDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ChangeStore } from "./changes.ts";
import { git } from "./git.ts";
import { buildRepoMap } from "./repo-map.ts";
import { findTsSymbolMatches } from "./ts-ast.ts";

const TS_JS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "venv", ".pi-agent", "worktrees"]);
const MAX_FILE_BYTES = 1_048_576; // 1 MB

function normalizeRel(cwd: string, target: string): string {
	const rel = relative(cwd, target);
	return rel ? rel.split(sep).join(posix.sep) : ".";
}

function resolveInside(cwd: string, rawPath: string | undefined, checkPath: (path: unknown, cwd: string) => string | undefined): { target?: string; rel?: string; refusal?: string } {
	const requested = rawPath?.trim() ? rawPath.trim() : ".";
	const refusal = checkPath(requested, cwd);
	if (refusal) return { refusal };
	const target = resolve(cwd, requested);
	return { target, rel: normalizeRel(cwd, target) };
}

function walkFiles(root: string, start: string, maxDepth: number, maxEntries: number, includeDirs: boolean): { items: string[]; truncated: boolean } {
	const items: string[] = [];
	let truncated = false;
	function visit(dir: string, depth: number) {
		if (truncated || depth > maxDepth) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
			const full = join(dir, entry.name);
			const rel = normalizeRel(root, full);
			if (entry.isDirectory()) {
				if (includeDirs) {
					if (items.length >= maxEntries) { truncated = true; return; }
					items.push(`${rel}/`);
				}
				if (depth < maxDepth) visit(full, depth + 1);
			} else if (entry.isFile()) {
				if (items.length >= maxEntries) { truncated = true; return; }
				items.push(rel);
			}
		}
	}
	let st;
	try {
		st = statSync(start);
	} catch {
		return { items: [], truncated: false };
	}
	if (st.isFile()) return { items: [normalizeRel(root, start)], truncated: false };
	if (st.isDirectory()) visit(start, 1);
	return { items, truncated };
}

export function createCodeReadTools(
	checkPath: (path: unknown, cwd: string) => string | undefined,
	changes?: ChangeStore,
): ToolRegistration[] {
	const listFiles = defineTool({
		name: "list_files",
		description: "只读列出当前工作目录（或指定子目录）下的文件与目录结构，自动跳过 .git 和 node_modules。",
		parameters: obj({
			path: opt(str({ description: "相对工作目录的子路径，默认 ." })),
			max_depth: opt(int({ minimum: 1, maximum: 6, description: "最大目录深度（1–6，默认 3）" })),
			limit: opt(int({ minimum: 1, maximum: 500, description: "最多返回条数（默认 200）" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能列出文件。" }], isError: true };
			const resolved = resolveInside(agent.cwd, args.path, checkPath);
			if (resolved.refusal) return { output: [{ type: "text" as const, text: resolved.refusal }], isError: true };
			try {
				statSync(resolved.target!);
			} catch {
				return { output: [{ type: "text" as const, text: `路径不存在：${args.path ?? "."}` }], isError: true };
			}
			const { items, truncated } = walkFiles(agent.cwd, resolved.target!, args.max_depth ?? 3, args.limit ?? 200, true);
			const body = items.length ? items.join("\n") : "（空目录或无可显示文件）";
			const note = truncated ? `\n…（已达 ${args.limit ?? 200} 条上限，请指定子目录 path 继续查看）` : "";
			return { output: [{ type: "text" as const, text: `${body}${note}` }] };
		},
	});

	const searchCode = defineTool({
		name: "search_code",
		description: "只读在当前工作目录的代码文件中搜索关键字或正则表达式，返回匹配的文件路径、行号与内容。",
		parameters: obj({
			query: str({ description: "要搜索的关键字或正则表达式" }),
			path: opt(str({ description: "限定搜索的相对子目录或文件路径，默认 ." })),
			regex: opt(bool({ description: "是否按正则表达式匹配，默认 false（字面量匹配）" })),
			case_sensitive: opt(bool({ description: "是否区分大小写，默认 true" })),
			limit: opt(int({ minimum: 1, maximum: 200, description: "最多返回匹配行数（默认 80）" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能搜索代码。" }], isError: true };
			if (!args.query.trim()) return { output: [{ type: "text" as const, text: "query 不能为空。" }], isError: true };
			if (args.query.length > 240) return { output: [{ type: "text" as const, text: "query 长度不能超过 240 个字符。" }], isError: true };
			const resolved = resolveInside(agent.cwd, args.path, checkPath);
			if (resolved.refusal) return { output: [{ type: "text" as const, text: resolved.refusal }], isError: true };
			let matcher: (line: string) => boolean;
			const sensitive = args.case_sensitive !== false;
			if (args.regex) {
				try {
					const re = new RegExp(args.query, sensitive ? "" : "i");
					matcher = (line) => re.test(line);
				} catch (error) {
					return { output: [{ type: "text" as const, text: `无效的正则表达式：${error instanceof Error ? error.message : String(error)}` }], isError: true };
				}
			} else {
				const needle = sensitive ? args.query : args.query.toLowerCase();
				matcher = (line) => (sensitive ? line : line.toLowerCase()).includes(needle);
			}
			const { items: files } = walkFiles(agent.cwd, resolved.target!, 8, 2000, false);
			const maxMatches = args.limit ?? 80;
			const matches: string[] = [];
			let hitLimit = false;
			for (const rel of files) {
				if (hitLimit) break;
				const full = join(agent.cwd, rel);
				let stat;
				try {
					stat = statSync(full);
				} catch {
					continue;
				}
				if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
				let buf: Buffer;
				try {
					buf = readFileSync(full);
				} catch {
					continue;
				}
				if (buf.includes(0)) continue; // 跳过二进制文件
				const lines = buf.toString("utf8").split(/\r?\n/);
				for (let index = 0; index < lines.length; index++) {
					const line = lines[index]!;
					if (!matcher(line)) continue;
					const snippet = line.length > 240 ? `${line.slice(0, 240)}…` : line;
					matches.push(`${rel}:${index + 1}: ${snippet}`);
					if (matches.length >= maxMatches) { hitLimit = true; break; }
				}
			}
			if (!matches.length) return { output: [{ type: "text" as const, text: `未找到匹配项：${args.query}` }] };
			const suffix = hitLimit ? `\n…（已达 ${maxMatches} 条上限，请缩小 path 或细化 query）` : "";
			return { output: [{ type: "text" as const, text: `${matches.join("\n")}${suffix}` }] };
		},
	});

	const gitDiff = defineTool({
		name: "git_diff",
		description: "只读查看当前工作副本相对于起始基线（base）的代码改动统计或补丁差异，不会修改任何 Git 状态。",
		parameters: obj({
			path: opt(str({ description: "可选相对文件或目录路径，仅查看该路径下的改动" })),
			stat_only: opt(bool({ description: "为 true 时仅输出变更文件与增删行数统计" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能读取差异。" }], isError: true };
			const resolved = resolveInside(agent.cwd, args.path, checkPath);
			if (resolved.refusal) return { output: [{ type: "text" as const, text: resolved.refusal }], isError: true };
			const change = changes?.byPath(agent.cwd);
			let baseRef = change ? changes!.range(change)[0] : "HEAD";
			let upstreamNote = "";
			const pathArgs = args.path?.trim() && resolved.rel && resolved.rel !== "." ? [resolved.rel] : [];
			let out = await git(agent.cwd, ["diff", "--no-color", ...(args.stat_only ? ["--stat"] : ["--unified=3"]), baseRef, "--", ...pathArgs]);
			if (out.code === 0 && !out.stdout.trim() && change?.basedOn && change.head === change.base) {
				const upstream = changes?.get(change.basedOn);
				if (upstream) {
					baseRef = changes!.range(upstream)[0];
					upstreamNote = `[上游改动 #${upstream.id}（${baseRef.slice(0, 12)}..${upstream.head.slice(0, 12)}）]\n`;
					out = await git(agent.cwd, ["diff", "--no-color", ...(args.stat_only ? ["--stat"] : ["--unified=3"]), baseRef, "--", ...pathArgs]);
				}
			}
			if (out.code !== 0) return { output: [{ type: "text" as const, text: `无法读取 Git 差异：${(out.stderr || out.stdout).trim()}` }], isError: true };
			const text = out.stdout.trim();
			if (!text) return { output: [{ type: "text" as const, text: `相对于基线 ${baseRef.slice(0, 12)} 暂无已跟踪文件差异。` }] };
			const full = `${upstreamNote}${text}`;
			const limit = 16000;
			const clipped = full.length > limit ? `${full.slice(0, limit)}\n…（差异共 ${full.length} 字符，可传 path 查看单个文件或 stat_only:true 查看概览）` : full;
			return { output: [{ type: "text" as const, text: clipped }] };
		},
	});

	const OUTLINE_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+[A-Za-z0-9_$]+|class\s+[A-Za-z0-9_$]+|interface\s+[A-Za-z0-9_$]+|type\s+[A-Za-z0-9_$]+|enum\s+[A-Za-z0-9_$]+|(?:const|let|var)\s+[A-Za-z0-9_$]+|def\s+[A-Za-z0-9_]+|func\s+(?:\([^)]+\)\s*)?[A-Za-z0-9_]+|struct\s+[A-Za-z0-9_]+|#{1,6}\s+.+)/;
	const METHOD_RE = /^(?:\t| {2,8})(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b)[A-Za-z_$][A-Za-z0-9_$]*\s*\([^;]*\)\s*(?::\s*[^{=]+)?\{/;

	const outlineFile = defineTool({
		name: "outline_file",
		description: "只读提取代码或文档文件的结构大纲（导出的函数、类、接口、类型、常量及行号），便于先定位行号区间再用 read 分段读取。",
		parameters: obj({
			path: str({ description: "相对当前工作目录的文件路径" }),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能读取文件大纲。" }], isError: true };
			const resolved = resolveInside(agent.cwd, args.path, checkPath);
			if (resolved.refusal) return { output: [{ type: "text" as const, text: resolved.refusal }], isError: true };
			let st;
			try {
				st = statSync(resolved.target!);
			} catch {
				return { output: [{ type: "text" as const, text: `文件不存在：${args.path}` }], isError: true };
			}
			if (!st.isFile()) return { output: [{ type: "text" as const, text: `路径不是文件：${args.path}` }], isError: true };
			if (st.size > MAX_FILE_BYTES) return { output: [{ type: "text" as const, text: `文件过大（>${MAX_FILE_BYTES} 字节），请使用 search_code 搜索。` }], isError: true };
			const buf = readFileSync(resolved.target!);
			if (buf.includes(0)) return { output: [{ type: "text" as const, text: `二进制文件无法提取代码大纲：${args.path}` }], isError: true };
			const lines = buf.toString("utf8").split(/\r?\n/);
			const items: string[] = [];
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i]!;
				if (OUTLINE_RE.test(line) || METHOD_RE.test(line)) {
					const cleaned = line.replace(/\s+$/, "").slice(0, 160);
					items.push(`L${i + 1}: ${cleaned}`);
					if (items.length >= 200) break;
				}
			}
			const header = `${resolved.rel}（共 ${lines.length} 行）`;
			if (!items.length) return { output: [{ type: "text" as const, text: `${header}\n（未识别到顶层符号声明，可直接用 read 读取）` }] };
			return { output: [{ type: "text" as const, text: `${header}\n${items.join("\n")}` }] };
		},
	});

	const findSymbol = defineTool({
		name: "find_symbol",
		description: "只读在工作区中按符号名称定位其【定义处 (Definitions)】与【引用处 (References)】（精确匹配标识符边界）。",
		parameters: obj({
			symbol: str({ description: "要定位的函数、类、接口、类型或变量标识符名称" }),
			path: opt(str({ description: "可选限定的相对子目录或文件路径，默认 ." })),
			kind: opt(oneOf(["all", "definition", "reference"], { description: "筛选范围：all（默认，定义+引用）、definition（仅定义）、reference（仅引用）" })),
			limit: opt(int({ minimum: 1, maximum: 200, description: "最多返回条数（默认 80）" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能定位符号。" }], isError: true };
			const sym = args.symbol.trim();
			if (!sym || sym.length > 120) return { output: [{ type: "text" as const, text: "symbol 需要 1–120 个字符的有效名称。" }], isError: true };
			const resolved = resolveInside(agent.cwd, args.path, checkPath);
			if (resolved.refusal) return { output: [{ type: "text" as const, text: resolved.refusal }], isError: true };
			const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const tokenRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
			const defRe = new RegExp(`(?:\\b(?:export|function\\*?|class|interface|type|enum|const|let|var|def|func|struct)\\s+(?:async\\s+)?${escaped}(?![A-Za-z0-9_$])|^\\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\\s+)*${escaped}\\s*\\([^;]*\\)\\s*(?::\\s*[^{=]+)?\\{)`);
			const mode = args.kind ?? "all";
			const maxItems = args.limit ?? 80;
			const { items: files } = walkFiles(agent.cwd, resolved.target!, 8, 2000, false);
			const defs: string[] = [];
			const refs: string[] = [];
			for (const rel of files) {
				if (defs.length + refs.length >= maxItems) break;
				const full = join(agent.cwd, rel);
				let st;
				try {
					st = statSync(full);
				} catch {
					continue;
				}
				if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
				let buf: Buffer;
				try {
					buf = readFileSync(full);
				} catch {
					continue;
				}
				if (buf.includes(0)) continue;
				const content = buf.toString("utf8");
				if (TS_JS_EXTS.has(extname(full).toLowerCase())) {
					const astHits = findTsSymbolMatches(full, content, sym);
					for (const hit of astHits) {
						if (hit.isDef && mode === "reference") continue;
						if (!hit.isDef && mode === "definition") continue;
						const entry = `${rel}:${hit.line}: ${hit.text}`;
						if (hit.isDef) defs.push(entry);
						else refs.push(entry);
						if (defs.length + refs.length >= maxItems) break;
					}
					continue;
				}
				const lines = content.split(/\r?\n/);
				for (let i = 0; i < lines.length; i++) {
					const line = lines[i]!;
					if (!tokenRe.test(line)) continue;
					const isDef = defRe.test(line);
					if (isDef && mode === "reference") continue;
					if (!isDef && mode === "definition") continue;
					const entry = `${rel}:${i + 1}: ${line.trim().slice(0, 220)}`;
					if (isDef) defs.push(entry);
					else refs.push(entry);
					if (defs.length + refs.length >= maxItems) break;
				}
			}
			if (!defs.length && !refs.length) return { output: [{ type: "text" as const, text: `未找到符号：${sym}` }] };
			const sections: string[] = [];
			if (defs.length) sections.push(`【定义处 (${defs.length})】\n${defs.join("\n")}`);
			if (refs.length) sections.push(`【引用处 (${refs.length})】\n${refs.join("\n")}`);
			return { output: [{ type: "text" as const, text: sections.join("\n\n") }] };
		},
	});

	const checkDiagnostics = defineTool({
		name: "check_diagnostics",
		description: "只读运行项目或 Monorepo 子包的类型检查/编译诊断（TS tsc --noEmit、Go go vet、Rust cargo check、Python pyright；传文件路径时做即时语法/JSON 校验，传子包目录时仅诊断该子包），绝不修改工作区文件。",
		parameters: obj({
			path: opt(str({ description: "可选：工作目录内单个文件路径或 Monorepo 子包相对目录（如 packages/core）" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能执行诊断。" }], isError: true };
			let subPkgRel: string | undefined;
			if (args.path?.trim()) {
				const resolved = resolveInside(agent.cwd, args.path, checkPath);
				if (resolved.refusal) return { output: [{ type: "text" as const, text: resolved.refusal }], isError: true };
				let isDir = false;
				try {
					isDir = statSync(resolved.target!).isDirectory();
				} catch {
					isDir = false;
				}
				if (isDir) {
					subPkgRel = resolved.rel === "." ? undefined : resolved.rel;
				} else {
					const syntaxErr = checkFileSyntax(agent.cwd, resolved.rel!);
					return { output: [{ type: "text" as const, text: syntaxErr ? `${resolved.rel}：${syntaxErr}` : `${resolved.rel}：语法检查通过。` }] };
				}
			}
			const checks = detectDiagnosticChecks(agent.cwd, subPkgRel);
			if (!checks.length) return { output: [{ type: "text" as const, text: `未检测到已配置的语言诊断工具${subPkgRel ? `（${subPkgRel}）` : ""}（tsconfig.json / go.mod / Cargo.toml / pyproject.toml）。` }] };
			const reports: string[] = [];
			for (const chk of checks) {
				try {
					execFileSync(chk.command, chk.args, { cwd: chk.cwd ?? agent.cwd, encoding: "utf8", maxBuffer: 256 * 1024, timeout: 15_000, windowsHide: true });
					reports.push(`[PASS] ${chk.label}`);
				} catch (err: any) {
					if (err?.code === "ENOENT") {
						reports.push(`[SKIP] ${chk.label}（本机未安装 ${chk.command}）`);
						continue;
					}
					const out = `${String(err?.stdout ?? "")}\n${String(err?.stderr ?? err?.message ?? "")}`.trim();
					reports.push(`[FAIL] ${chk.label}\n${out.slice(-2400)}`);
				}
			}
			return { output: [{ type: "text" as const, text: reports.join("\n\n") }] };
		},
	});

	const repoMap = defineTool({
		name: "repo_map",
		description: "只读生成当前工作区跨语言结构化代码地图（按依赖入度与 focus 目录排序的 TS/JS/Python/Go/Rust 文件与导出符号签名），在预算内快速看清全仓骨架与模块关联。",
		parameters: obj({
			focus: opt(str({ description: "可选：聚焦的子目录或相对路径（如 src/web）" })),
			max_tokens: opt(int({ description: "输出 Token 预算上限（默认 1800，范围 200-8000）" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const agent = (await api.snapshot(AgentDoc, api.conversationId, context)) as { cwd?: string } | undefined;
			if (!agent?.cwd) return { output: [{ type: "text" as const, text: "没有确定的工作目录，不能生成代码地图。" }], isError: true };
			try {
				const res = buildRepoMap(agent.cwd, {
					focus: args.focus,
					maxTokens: args.max_tokens,
					checkPath,
				});
				return { output: [{ type: "text" as const, text: res.text }] };
			} catch (err: any) {
				return { output: [{ type: "text" as const, text: err?.message ?? String(err) }], isError: true };
			}
		},
	});

	return [listFiles, searchCode, gitDiff, outlineFile, findSymbol, checkDiagnostics, repoMap];
}

export type DiagnosticCheckSpec = { lang: "ts" | "go" | "rust" | "python"; label: string; command: string; args: string[]; cwd?: string };

export interface MonorepoInfo {
	kind: "pnpm" | "npm" | "cargo" | "go";
	packages: string[];
}

function expandWorkspacePattern(root: string, rawPattern: string): string[] {
	const pat = rawPattern.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/").replace(/\/+$/, "");
	if (!pat || pat.startsWith("!") || pat.includes("..")) return [];
	if (!pat.includes("*")) {
		const target = join(root, pat);
		try {
			if (existsSync(target) && statSync(target).isDirectory()) return [normalizeRel(root, target)];
		} catch {}
		return [];
	}
	if (pat.endsWith("/*")) {
		const baseDir = pat.slice(0, -2);
		const absBase = join(root, baseDir);
		try {
			if (!existsSync(absBase) || !statSync(absBase).isDirectory()) return [];
			return readdirSync(absBase, { withFileTypes: true })
				.filter((e) => e.isDirectory() && !e.isSymbolicLink() && !IGNORED_DIRS.has(e.name))
				.map((e) => (baseDir ? `${baseDir}/${e.name}` : e.name))
				.sort();
		} catch {
			return [];
		}
	}
	return [];
}

/** 识别 pnpm-workspace / package.json workspaces / Cargo [workspace] / go.work 子包结构（最多 20 个子包） */
export function detectMonorepoInfo(cwd: string): MonorepoInfo | undefined {
	const resolvedRoot = resolve(cwd);
	const collect = (kind: MonorepoInfo["kind"], patterns: string[]): MonorepoInfo => {
		const set = new Set<string>();
		for (const pat of patterns) {
			for (const p of expandWorkspacePattern(resolvedRoot, pat)) {
				set.add(p);
				if (set.size >= 20) break;
			}
			if (set.size >= 20) break;
		}
		return { kind, packages: [...set] };
	};

	const pnpmWs = join(resolvedRoot, "pnpm-workspace.yaml");
	if (existsSync(pnpmWs)) {
		try {
			const yaml = readFileSync(pnpmWs, "utf8");
			const patterns = [...yaml.matchAll(/^\s*-\s*["']?([^"'\r\n#]+)["']?\s*$/gm)].map((m) => m[1]!);
			return collect("pnpm", patterns);
		} catch {
			return { kind: "pnpm", packages: [] };
		}
	}

	const pkgPath = join(resolvedRoot, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { workspaces?: string[] | { packages?: string[] } };
			const wsList = Array.isArray(pkg.workspaces) ? pkg.workspaces : Array.isArray(pkg.workspaces?.packages) ? pkg.workspaces.packages : undefined;
			if (wsList?.length) return collect("npm", wsList);
		} catch {}
	}

	const cargoPath = join(resolvedRoot, "Cargo.toml");
	if (existsSync(cargoPath)) {
		try {
			const toml = readFileSync(cargoPath, "utf8");
			if (/\[workspace\]/.test(toml)) {
				const mem = toml.match(/members\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? "";
				const patterns = [...mem.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!);
				return collect("cargo", patterns);
			}
		} catch {}
	}

	const goWork = join(resolvedRoot, "go.work");
	if (existsSync(goWork)) {
		try {
			const gw = readFileSync(goWork, "utf8");
			const dirs = [...gw.matchAll(/^\s*(?:use\s+)?(\.\.?\/[^\s)]+|\.\/[^\s)]+|packages\/[^\s)]+|apps\/[^\s)]+)/gm)].map((m) => m[1]!.replace(/^\.\//, ""));
			return collect("go", dirs);
		} catch {
			return { kind: "go", packages: [] };
		}
	}
	return undefined;
}

/** 检测工作区（或指定 Monorepo 子包目录）可用的只读编译器/类型检查命令（不含任何写入或构建产物生成） */
export function detectDiagnosticChecks(cwd: string, subPath?: string): DiagnosticCheckSpec[] {
	const out: DiagnosticCheckSpec[] = [];
	const targetDir = subPath ? resolve(cwd, subPath) : cwd;
	const prefix = subPath ? `${subPath} · ` : "";
	const localTsc = existsSync(join(targetDir, "node_modules", "typescript", "bin", "tsc"))
		? join(targetDir, "node_modules", "typescript", "bin", "tsc")
		: join(cwd, "node_modules", "typescript", "bin", "tsc");
	if (existsSync(join(targetDir, "tsconfig.json")) && existsSync(localTsc)) {
		out.push({
			lang: "ts",
			label: `${prefix}tsc --noEmit`,
			command: process.execPath,
			args: [localTsc, "-p", join(targetDir, "tsconfig.json"), "--noEmit", "--pretty", "false"],
			cwd,
		});
	}
	if (existsSync(join(targetDir, "go.mod"))) {
		out.push({ lang: "go", label: `${prefix}go vet ./...`, command: "go", args: ["vet", "./..."], cwd: targetDir });
	}
	if (existsSync(join(targetDir, "Cargo.toml"))) {
		out.push({ lang: "rust", label: `${prefix}cargo check`, command: "cargo", args: ["check", "--message-format=short"], cwd: targetDir });
	}
	if (existsSync(join(targetDir, "pyproject.toml")) || existsSync(join(targetDir, "pyrightconfig.json"))) {
		out.push({ lang: "python", label: `${prefix}pyright`, command: "pyright", args: [], cwd: targetDir });
	}
	return out;
}

/**
 * 编辑后即时零成本语法/JSON 诊断：在 write/edit 刚落盘时立即捕获语法错误，
 * 避免 API 成员直到派工结束跑 autonomy.checks 才发现低级语法问题而浪费整轮返工。
 */
export function checkFileSyntax(cwd: string, rawPath: string): string | undefined {
	const full = resolve(cwd, rawPath.trim());
	const ext = extname(full).toLowerCase();
	if (![".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".json"].includes(ext)) return undefined;
	let content: string;
	try {
		const st = statSync(full);
		if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
		content = readFileSync(full, "utf8");
	} catch {
		return undefined;
	}
	if (ext === ".json") {
		try {
			JSON.parse(content);
			return undefined;
		} catch (error) {
			return `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`;
		}
	}
	try {
		if (ext === ".tsx") {
			// stripTypeScriptTypes 支持 ts/mts/cts；tsx 跳过 JSX 误报仅做基础校验
			return undefined;
		}
		const js = [".ts", ".mts", ".cts"].includes(ext) ? stripTypeScriptTypes(content, { mode: "strip" }) : content;
		// 用 vm.Script 校验普通 JS 语法；若含 import/export（ESM）则跳过 vm.Script（stripTypeScriptTypes 已校验 TS 语法）
		if (!/^\s*(?:import|export)\b/m.test(js)) {
			new vm.Script(js, { filename: rawPath });
		}
		return undefined;
	} catch (error) {
		return `语法检查未通过：${error instanceof Error ? error.message : String(error)}`;
	}
}

/** Read-only repository toolchain summary so members avoid probing package.json or forgetting build steps. */
export function detectRepoToolingHint(cwd: string): string | undefined {
	try {
		const tags: string[] = [];
		const pkgPath = join(cwd, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { type?: string; scripts?: Record<string, string> };
				tags.push(`Node ${pkg.type === "module" ? "ESM (type=module)" : "CommonJS/JS"}`);
				if (pkg.scripts?.build) tags.push(`build: \`npm run build\`（改源码后先构建再测）`);
				if (pkg.scripts?.test) tags.push(`test: \`${pkg.scripts.test.slice(0, 60)}\``);
			} catch {
				tags.push("Node/npm 仓库");
			}
		}
		const mono = detectMonorepoInfo(cwd);
		if (mono) {
			const wsTag = mono.kind === "pnpm" ? "pnpm workspace" : `${mono.kind} workspace`;
			tags.push(
				mono.packages.length
					? `${wsTag} · monorepo[${mono.kind}] (${mono.packages.length} pkgs: ${mono.packages.slice(0, 4).join(", ")}${mono.packages.length > 4 ? "…" : ""}；可传 check_diagnostics(path) 局部检查)`
					: `${wsTag} · monorepo[${mono.kind}]`,
			);
		}
		if (existsSync(join(cwd, "tsconfig.json"))) tags.push("TypeScript");
		if (existsSync(join(cwd, "pyproject.toml"))) tags.push("Python (pyproject)");
		if (existsSync(join(cwd, "go.mod"))) tags.push("Go");
		if (existsSync(join(cwd, "Cargo.toml"))) tags.push("Rust/Cargo");
		if (!tags.length) return undefined;
		return tags.join(" · ").slice(0, 280);
	} catch {
		return undefined;
	}
}
