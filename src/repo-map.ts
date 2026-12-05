// 结构化仓库代码地图（Repo Map）：跨语言提取顶层/导出符号签名与模块依赖拓扑，
// 按入度中心度（被引次数）与 focus 目录加权排序，在严格 Token 预算内输出高信噪比全景结构。
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import { extractTsAstSummary } from "./ts-ast.ts";

const DEFAULT_IGNORED_DIRS = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	".pi-agent",
	"worktrees",
	"dist",
	"build",
	"target",
	"__pycache__",
	".next",
	".nuxt",
	".turbo",
	"coverage",
]);

const MAX_SCAN_FILES = 1500;
const MAX_SOURCE_BYTES = 256 * 1024;
const CHARS_PER_TOKEN = 4;

type Lang = "ts" | "js" | "python" | "go" | "rust";

const EXT_TO_LANG: Record<string, Lang> = {
	".ts": "ts",
	".tsx": "ts",
	".mts": "ts",
	".cts": "ts",
	".js": "js",
	".jsx": "js",
	".mjs": "js",
	".cjs": "js",
	".py": "python",
	".pyi": "python",
	".go": "go",
	".rs": "rust",
};

export interface RepoMapFileSummary {
	path: string;
	lang: Lang;
	lines: number;
	inDegree: number;
	imports: string[];
	symbols: string[];
	score: number;
}

export interface RepoMapResult {
	root: string;
	focus?: string;
	totalFiles: number;
	shownFiles: number;
	edgeCount: number;
	estimatedTokens: number;
	files: RepoMapFileSummary[];
	text: string;
}

export interface RepoMapOptions {
	focus?: string;
	maxTokens?: number;
	checkPath?: (path: unknown, cwd: string) => string | undefined;
	/** 禁用基于 Git HEAD + 脏文件状态的内存缓存，强制重新扫描 */
	noCache?: boolean;
}

const MAX_REPO_MAP_CACHE = 16;
const repoMapCache = new Map<string, { sig: string; result: RepoMapResult }>();

export function clearRepoMapCache(): void {
	repoMapCache.clear();
}

function computeRepoSignature(root: string): string | null {
	if (!existsSync(join(root, ".git"))) return null;
	const headRes = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
		encoding: "utf8",
		timeout: 2000,
		windowsHide: true,
	});
	if (headRes.status !== 0) return null;
	const head = (headRes.stdout ?? "").trim();
	if (!head) return null;

	const statusRes = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=normal"], {
		encoding: "utf8",
		timeout: 2000,
		windowsHide: true,
	});
	if (statusRes.status !== 0) return null;
	const rawLines = (statusRes.stdout ?? "")
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter(Boolean);
	if (rawLines.length > 32) return null;

	const dirtyStamps: string[] = [];
	for (const line of rawLines) {
		const rawPath = line.slice(3).trim();
		const target = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()!.trim() : rawPath;
		const rel = target.replace(/^"|"$/g, "");
		if (!rel || rel.endsWith("/")) return null;
		try {
			const st = statSync(join(root, rel));
			dirtyStamps.push(`${line.slice(0, 2)}:${rel}:${st.mtimeMs}:${st.size}`);
		} catch {
			dirtyStamps.push(`${line.slice(0, 2)}:${rel}:missing`);
		}
	}
	return `${head}|${dirtyStamps.join(";")}`;
}

function toPosix(p: string): string {
	return p.split(sep).join(posix.sep);
}

function normalizeRel(cwd: string, target: string): string {
	const rel = relative(cwd, target);
	return rel ? toPosix(rel) : ".";
}

interface GitignoreRule {
	negate: boolean;
	dirOnly: boolean;
	hasPath: boolean;
	regex: RegExp;
}

function globToRegex(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/^\*\*\/?/g, "__LEAD_DBL_STAR__")
		.replace(/\*\*/g, "__DBL_STAR__")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/__LEAD_DBL_STAR__/g, "(?:.*/)?")
		.replace(/__DBL_STAR__/g, ".*");
	return new RegExp(`^${escaped}$`);
}

function loadGitignoreRules(cwd: string): GitignoreRule[] {
	const gitignorePath = join(cwd, ".gitignore");
	if (!existsSync(gitignorePath)) return [];
	let raw = "";
	try {
		raw = readFileSync(gitignorePath, "utf8");
	} catch {
		return [];
	}
	const rules: GitignoreRule[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const negate = trimmed.startsWith("!");
		const body = negate ? trimmed.slice(1).trim() : trimmed;
		if (!body) continue;
		const dirOnly = body.endsWith("/");
		let pat = dirOnly ? body.slice(0, -1) : body;
		if (!pat) continue;
		const anchored = pat.startsWith("/");
		if (anchored) pat = pat.slice(1);
		if (!pat) continue;
		const hasPath = anchored || pat.includes("/");
		try {
			rules.push({ negate, dirOnly, hasPath, regex: globToRegex(pat) });
		} catch {
			// skip malformed line
		}
	}
	return rules;
}

function isIgnoredByRules(relPosix: string, name: string, isDir: boolean, rules: GitignoreRule[]): boolean {
	let ignored = false;
	for (const rule of rules) {
		if (rule.dirOnly && !isDir) continue;
		const matched = rule.hasPath ? rule.regex.test(relPosix) : rule.regex.test(name);
		if (matched) ignored = !rule.negate;
	}
	return ignored;
}

function walkSourceFiles(cwd: string, startDir: string, rules: GitignoreRule[]): { rel: string; full: string; lang: Lang }[] {
	const collected: { rel: string; full: string; lang: Lang }[] = [];
	const resolvedRoot = resolve(cwd);
	let realRoot = resolvedRoot;
	try {
		realRoot = realpathSync(resolvedRoot);
	} catch {
		// ignore
	}

	function visit(dir: string) {
		if (collected.length >= MAX_SCAN_FILES) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (collected.length >= MAX_SCAN_FILES) return;
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
			const full = join(dir, entry.name);
			try {
				if (lstatSync(full).isSymbolicLink()) continue;
				const real = realpathSync(full);
				const relToRealRoot = relative(realRoot, real);
				if (relToRealRoot.startsWith("..") || relToRealRoot.includes(`..${sep}`)) continue;
			} catch {
				continue;
			}
			const rel = normalizeRel(resolvedRoot, full);
			if (isIgnoredByRules(rel, entry.name, entry.isDirectory(), rules)) continue;
			if (entry.isDirectory()) {
				visit(full);
			} else if (entry.isFile()) {
				const lang = EXT_TO_LANG[extname(entry.name).toLowerCase()];
				if (lang) collected.push({ rel, full, lang });
			}
		}
	}

	let st;
	try {
		st = statSync(startDir);
	} catch {
		return collected;
	}
	if (st.isFile()) {
		const lang = EXT_TO_LANG[extname(startDir).toLowerCase()];
		if (lang) collected.push({ rel: normalizeRel(resolvedRoot, startDir), full: startDir, lang });
		return collected;
	}
	if (st.isDirectory()) visit(startDir);
	return collected;
}

const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs|fixtures|mocks|scripts)\/|\.(?:test|spec)\.[a-z]+$/i;
const TS_CLASS_OR_IFACE_OPEN_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:abstract\s+)?(?:class|interface)\s+[A-Za-z0-9_$]+.*\{/;
const TS_TOP_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z0-9_$]+|class\s+[A-Za-z0-9_$]+|interface\s+[A-Za-z0-9_$]+|type\s+[A-Za-z0-9_$]+\s*(?:<[^>]*>)?\s*=|enum\s+[A-Za-z0-9_$]+|(?:const|let)\s+[A-Za-z0-9_$]+\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)\s*=>|\{|defineTool))/;
const TS_EXPORT_SIMPLE_RE = /^export\s+(?:const|let|var)\s+[A-Za-z0-9_$]+/;
const TS_METHOD_RE = /^(?:\t| {2,4})(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b|else\b|try\b)[A-Za-z_$][A-Za-z0-9_$]*\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^{=;]+)?(?:\{|;)/;
const PY_DEF_RE = /^(?:async\s+)?(?:def|class)\s+[A-Za-z0-9_]+/;
const PY_METHOD_RE = /^(?: {2,4}|\t)(?:async\s+)?def\s+[A-Za-z0-9_]+\s*\(/;
const GO_DECL_RE = /^(?:func\s+(?:\([^)]+\)\s*)?[A-Za-z0-9_]+|type\s+[A-Za-z0-9_]+\s+(?:struct|interface|func|\w+))/;
const RS_DECL_RE = /^(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+[A-Za-z0-9_]+|^impl(?:<[^>]+>)?\s+[A-Za-z0-9_:<>,\s]+/;

function compactSignature(raw: string): string {
	let s = raw.trim().replace(/\s+/g, " ");
	// Strip body open braces or trailing arrow bodies for compactness
	const braceIdx = s.indexOf(" {");
	if (braceIdx > 12) s = s.slice(0, braceIdx);
	else if (s.endsWith("{")) s = s.slice(0, -1).trim();
	const eqArrow = s.indexOf("=> {");
	if (eqArrow > 12) s = `${s.slice(0, eqArrow + 2)} …`;
	if (s.length > 80) s = `${s.slice(0, 77)}…`;
	return s;
}

function extractSymbols(lines: string[], lang: Lang): string[] {
	const exported: string[] = [];
	const local: string[] = [];
	const seen = new Set<string>();
	const pushSym = (raw: string, indent: boolean, isExport: boolean) => {
		const sig = `${indent ? "  " : ""}${compactSignature(raw)}`;
		if (!sig || seen.has(sig)) return;
		seen.add(sig);
		(isExport ? exported : local).push(sig);
	};

	let inClassOrInterface = false;
	for (const line of lines) {
		if (exported.length + local.length >= 40) break;
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
		if (lang === "ts" || lang === "js") {
			if (/^\}/.test(line)) {
				inClassOrInterface = false;
				continue;
			}
			const isExport = line.startsWith("export ");
			if (TS_TOP_RE.test(line) || TS_EXPORT_SIMPLE_RE.test(line)) {
				pushSym(line, false, isExport);
				inClassOrInterface = TS_CLASS_OR_IFACE_OPEN_RE.test(line) && !trimmed.endsWith("}");
			} else if (inClassOrInterface && TS_METHOD_RE.test(line)) {
				pushSym(line, true, true);
			}
		} else if (lang === "python") {
			if (PY_DEF_RE.test(line)) pushSym(line.replace(/:\s*$/, ""), false, true);
			else if (PY_METHOD_RE.test(line)) pushSym(line.replace(/:\s*$/, ""), true, true);
		} else if (lang === "go") {
			if (GO_DECL_RE.test(line)) pushSym(line, false, /^(?:func|type)\s+[A-Z]/.test(line));
		} else if (lang === "rust") {
			if (RS_DECL_RE.test(line)) pushSym(line, false, line.startsWith("pub"));
		}
	}
	return [...exported, ...local].slice(0, 28);
}

function extractRawImports(content: string, lang: Lang): string[] {
	const refs: string[] = [];
	if (lang === "ts" || lang === "js") {
		const re = /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']|(?:require|import)\(\s*["']([^"']+)["']\s*\)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(content)) !== null) {
			const spec = m[1] || m[2];
			if (spec && spec.startsWith(".")) refs.push(spec);
		}
	} else if (lang === "python") {
		const re = /^(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/gm;
		let m: RegExpExecArray | null;
		while ((m = re.exec(content)) !== null) {
			const spec = m[1] || m[2];
			if (spec) refs.push(spec);
		}
	} else if (lang === "go") {
		const blockMatch = content.match(/import\s*\(([\s\S]*?)\)/);
		const block = blockMatch ? blockMatch[1]! : content;
		const singleRe = /["']([^"'\s]+\/[^"'\s]+)["']/g;
		let m: RegExpExecArray | null;
		while ((m = singleRe.exec(block)) !== null) {
			if (m[1]) refs.push(m[1]);
		}
	} else if (lang === "rust") {
		const modRe = /^(?:pub\s+)?mod\s+([A-Za-z0-9_]+)\s*;/gm;
		const useRe = /^(?:pub\s+)?use\s+crate::([A-Za-z0-9_:]+)/gm;
		let m: RegExpExecArray | null;
		while ((m = modRe.exec(content)) !== null) {
			if (m[1]) refs.push(`mod:${m[1]}`);
		}
		while ((m = useRe.exec(content)) !== null) {
			if (m[1]) refs.push(`crate:${m[1]}`);
		}
	}
	return refs;
}

function resolveImportTarget(fromRel: string, spec: string, lang: Lang, fileSet: Set<string>, dirIndex: Map<string, string[]>): string | undefined {
	if (lang === "ts" || lang === "js") {
		const baseDir = posix.dirname(fromRel);
		const raw = posix.normalize(posix.join(baseDir === "." ? "" : baseDir, spec));
		const candidates = [
			raw,
			raw.replace(/\.(js|jsx|mjs|cjs)$/, ".ts"),
			raw.replace(/\.(js|jsx|mjs|cjs)$/, ".tsx"),
			`${raw}.ts`,
			`${raw}.tsx`,
			`${raw}.mts`,
			`${raw}.js`,
			`${raw}.mjs`,
			posix.join(raw, "index.ts"),
			posix.join(raw, "index.tsx"),
			posix.join(raw, "index.js"),
		];
		for (const c of candidates) {
			if (fileSet.has(c)) return c;
		}
		return undefined;
	}
	if (lang === "python") {
		if (spec.startsWith(".")) {
			const dots = spec.match(/^\.+/)?.[0].length ?? 1;
			let baseDir = posix.dirname(fromRel);
			for (let i = 1; i < dots; i++) baseDir = posix.dirname(baseDir);
			const mod = spec.slice(dots).replace(/\./g, "/");
			const relPath = baseDir === "." ? mod : posix.join(baseDir, mod);
			for (const c of [`${relPath}.py`, posix.join(relPath, "__init__.py")]) {
				if (fileSet.has(c)) return c;
			}
			return undefined;
		}
		const modPath = spec.replace(/\./g, "/");
		for (const c of [`${modPath}.py`, posix.join(modPath, "__init__.py")]) {
			if (fileSet.has(c)) return c;
		}
		return undefined;
	}
	if (lang === "go") {
		const segs = spec.split("/").filter(Boolean);
		for (let i = Math.max(0, segs.length - 3); i < segs.length; i++) {
			const suffix = segs.slice(i).join("/");
			const list = dirIndex.get(suffix);
			if (list?.length) return list[0];
		}
		return undefined;
	}
	if (lang === "rust") {
		const baseDir = posix.dirname(fromRel);
		if (spec.startsWith("mod:")) {
			const name = spec.slice(4);
			for (const c of [posix.join(baseDir === "." ? "" : baseDir, `${name}.rs`), posix.join(baseDir === "." ? "" : baseDir, name, "mod.rs")]) {
				if (fileSet.has(c)) return c;
			}
		} else if (spec.startsWith("crate:")) {
			const first = spec.slice(6).split("::")[0];
			if (first) {
				for (const c of [`src/${first}.rs`, `src/${first}/mod.rs`, `${first}.rs`]) {
					if (fileSet.has(c)) return c;
				}
			}
		}
	}
	return undefined;
}

/**
 * 为指定代码工作区构建跨语言结构化 Repo Map：
 * 1. 自动尊重 .gitignore 并跳过 node_modules / dist / .git / worktrees 等噪声目录与符号链接；
 * 2. 提取 TS/JS/Python/Go/Rust 导出/顶层符号签名与模块依赖边；
 * 3. 按依赖入度中心度（inDegree）+ focus 目录匹配度排序，在 maxTokens 预算内裁剪输出。
 */
export function buildRepoMap(cwd: string, options?: RepoMapOptions): RepoMapResult {
	const resolvedRoot = resolve(cwd);
	const rawFocus = options?.focus?.trim();
	if (rawFocus && options?.checkPath) {
		const refusal = options.checkPath(rawFocus, resolvedRoot);
		if (refusal) {
			throw new Error(refusal);
		}
	}
	const startDir = rawFocus ? resolve(resolvedRoot, rawFocus) : resolvedRoot;
	const focusRel = rawFocus ? normalizeRel(resolvedRoot, startDir) : undefined;
	if (focusRel && (focusRel.startsWith("..") || focusRel.includes("../"))) {
		throw new Error(`路径越界：${rawFocus} 超出当前工作目录。`);
	}
	const maxTokens = Math.max(200, Math.min(8000, Math.round(options?.maxTokens ?? 1800)));
	const maxChars = maxTokens * CHARS_PER_TOKEN;

	const useCache = !options?.noCache && !options?.checkPath;
	const cacheKey = useCache ? `${resolvedRoot}|${focusRel ?? ""}|${maxTokens}` : "";
	const repoSig = useCache ? computeRepoSignature(resolvedRoot) : null;
	if (useCache && repoSig) {
		const hit = repoMapCache.get(cacheKey);
		if (hit && hit.sig === repoSig) {
			return hit.result;
		}
	}

	const rules = loadGitignoreRules(resolvedRoot);
	// Always scan full root to compute cross-directory dependency graph when reasonable,
	// unless repo is huge (> MAX_SCAN_FILES) or focus points to a file/subtree we should guarantee including.
	const allScanned = walkSourceFiles(resolvedRoot, resolvedRoot, rules);
	const scannedSet = new Set(allScanned.map((f) => f.rel));
	if (focusRel && focusRel !== "." && existsSync(startDir)) {
		for (const item of walkSourceFiles(resolvedRoot, startDir, rules)) {
			if (!scannedSet.has(item.rel)) {
				allScanned.push(item);
				scannedSet.add(item.rel);
			}
		}
	}

	const dirIndex = new Map<string, string[]>();
	for (const f of allScanned) {
		const dir = posix.dirname(f.rel);
		if (dir && dir !== ".") {
			const bucket = dirIndex.get(dir) ?? [];
			bucket.push(f.rel);
			dirIndex.set(dir, bucket);
		}
	}

	interface ParsedEntry {
		rel: string;
		lang: Lang;
		lines: number;
		symbols: string[];
		rawImports: string[];
		resolvedImports: string[];
	}

	const parsed: ParsedEntry[] = [];
	const inDegree = new Map<string, number>();

	for (const item of allScanned) {
		let st;
		try {
			st = statSync(item.full);
		} catch {
			continue;
		}
		if (!st.isFile() || st.size > MAX_SOURCE_BYTES) continue;
		let content = "";
		try {
			const buf = readFileSync(item.full);
			if (buf.includes(0)) continue;
			content = buf.toString("utf8");
		} catch {
			continue;
		}
		const lines = content.split(/\r?\n/);
		let symbols: string[];
		let rawImports: string[];
		if (item.lang === "ts" || item.lang === "js") {
			const ast = extractTsAstSummary(item.full, content);
			symbols = ast.symbols;
			rawImports = ast.imports;
		} else {
			symbols = extractSymbols(lines, item.lang);
			rawImports = extractRawImports(content, item.lang);
		}
		parsed.push({
			rel: item.rel,
			lang: item.lang,
			lines: lines.length,
			symbols,
			rawImports,
			resolvedImports: [],
		});
	}

	let edgeCount = 0;
	for (const entry of parsed) {
		const dedup = new Set<string>();
		for (const raw of entry.rawImports) {
			const target = resolveImportTarget(entry.rel, raw, entry.lang, scannedSet, dirIndex);
			if (target && target !== entry.rel && !dedup.has(target)) {
				dedup.add(target);
				inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
				edgeCount++;
			}
		}
		entry.resolvedImports = [...dedup];
	}

	const focusTargetsTest = Boolean(focusRel && TEST_PATH_RE.test(focusRel));
	const summaries: RepoMapFileSummary[] = parsed
		.filter((entry) => {
			if (!focusRel || focusRel === ".") return true;
			return entry.rel === focusRel || entry.rel.startsWith(`${focusRel}/`);
		})
		.map((entry) => {
			const deg = inDegree.get(entry.rel) ?? 0;
			const isFocusMatch = focusRel && focusRel !== "." && (entry.rel === focusRel || entry.rel.startsWith(`${focusRel}/`)) ? 1 : 0;
			const base = basename(entry.rel);
			const isEntryFile = /^(index|main|app|server|mod|lib|__init__)\./i.test(base) ? 1.5 : 0;
			const symScore = Math.min(entry.symbols.length, 10) * 0.35;
			const rawScore = isFocusMatch * 20 + deg * 3 + isEntryFile + symScore;
			const score = !focusTargetsTest && TEST_PATH_RE.test(entry.rel) ? rawScore * 0.25 : rawScore;
			return {
				path: entry.rel,
				lang: entry.lang,
				lines: entry.lines,
				inDegree: deg,
				imports: entry.resolvedImports,
				symbols: entry.symbols,
				score,
			};
		})
		.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

	const header = [
		`【Repo Map${focusRel && focusRel !== "." ? ` · focus=${focusRel}` : ""}】源文件 ${summaries.length} 个，内部依赖边 ${edgeCount} 条（预算 ≈ ${maxTokens} tokens）`,
		"",
	].join("\n");

	const blocks: string[] = [];
	let usedChars = header.length;
	let shownFiles = 0;
	const footerReserve = 140;

	for (let i = 0; i < summaries.length; i++) {
		const f = summaries[i]!;
		const meta: string[] = [];
		if (f.inDegree > 0) meta.push(`被引用:${f.inDegree}`);
		if (f.imports.length > 0) meta.push(`依赖:${f.imports.slice(0, 3).map((p) => basename(p)).join(",")}${f.imports.length > 3 ? "…" : ""}`);
		const metaStr = meta.length ? ` [${meta.join(" | ")}]` : "";
		const titleLine = `${f.path} (${f.lines}行)${metaStr}`;
		const maxSymsForTier = i < 6 ? 10 : i < 18 ? 6 : 3;
		const syms = f.symbols.slice(0, maxSymsForTier);
		let block = titleLine;
		if (syms.length > 0) {
			block += `\n${syms.map((s) => `  - ${s}`).join("\n")}`;
			if (f.symbols.length > syms.length) block += `\n  - …(+${f.symbols.length - syms.length} 个符号)`;
		}
		const needed = block.length + 2;
		if (usedChars + needed > maxChars - footerReserve) {
			// Try header-only compact line if we still have room
			if (usedChars + titleLine.length + 2 <= maxChars - footerReserve) {
				blocks.push(titleLine);
				usedChars += titleLine.length + 2;
				shownFiles++;
				continue;
			}
			break;
		}
		blocks.push(block);
		usedChars += needed;
		shownFiles++;
	}

	let body = blocks.length ? blocks.join("\n\n") : "（未找到匹配的源码文件，可用 list_files 查看目录结构）";
	if (shownFiles < summaries.length) {
		body += `\n\n…（受预算限制，仅展示高优先级前 ${shownFiles}/${summaries.length} 个文件；可传 focus 收窄目录，或使用 outline_file / find_symbol 查看细节）`;
	}

	const text = `${header}${body}`;
	const result: RepoMapResult = {
		root: resolvedRoot,
		...(focusRel && focusRel !== "." ? { focus: focusRel } : {}),
		totalFiles: summaries.length,
		shownFiles,
		edgeCount,
		estimatedTokens: Math.ceil(text.length / CHARS_PER_TOKEN),
		files: summaries,
		text,
	};
	if (useCache && repoSig) {
		if (repoMapCache.size >= MAX_REPO_MAP_CACHE) {
			const oldest = repoMapCache.keys().next().value;
			if (oldest !== undefined) repoMapCache.delete(oldest);
		}
		repoMapCache.set(cacheKey, { sig: repoSig, result });
	}
	return result;
}
