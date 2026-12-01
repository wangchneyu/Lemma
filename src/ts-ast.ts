// 零依赖 TS/JS 词法/结构感知器：
// 精确剥离注释与字符串字面量（保留行号与模板插值 `${expr}` 代码区），支持跨行泛型/参数签名拼接、
// `export * from` 重导出依赖追踪，以及精确标识符定义/引用分类（彻底消除注释与字符串误命中）。

export interface TsSymbolMatch {
	line: number;
	isDef: boolean;
	text: string;
}

export interface TsAstSummary {
	symbols: string[];
	imports: string[];
}

const REGEX_PRECEDING_CHARS = new Set(["", "(", "=", ",", ":", "[", "!", "&", "|", "?", ";", "{", "}", "\n"]);

/**
 * 保留精确换行与字符偏移量：
 * - `maskStrings = true`：同时将单引号/双引号/模板静态段与注释替换为空格（保留 `${expr}` 内真实代码）；
 * - `maskStrings = false`：仅屏蔽 `//` 与 `/* ... *\/` 注释（保留导入路径字符串）。
 */
function scanAndMask(content: string, maskStrings: boolean): string {
	const out: string[] = [];
	const len = content.length;
	let i = 0;
	let state: "code" | "line_comment" | "block_comment" | "single" | "double" | "template" | "regex" = "code";
	const templateBraceDepths: number[] = [];
	let prevSigChar = "";

	while (i < len) {
		const ch = content[i]!;
		const next = i + 1 < len ? content[i + 1]! : "";

		if (state === "line_comment") {
			if (ch === "\n") {
				out.push("\n");
				state = "code";
				prevSigChar = "\n";
			} else {
				out.push(ch === "\r" ? "\r" : " ");
			}
			i++;
			continue;
		}

		if (state === "block_comment") {
			if (ch === "*" && next === "/") {
				out.push("  ");
				i += 2;
				state = "code";
				continue;
			}
			out.push(ch === "\n" || ch === "\r" ? ch : " ");
			i++;
			continue;
		}

		if (state === "single" || state === "double") {
			if (ch === "\\") {
				if (maskStrings) {
					out.push(" ");
					if (i + 1 < len) out.push(next === "\n" || next === "\r" ? next : " ");
				} else {
					out.push(ch);
					if (i + 1 < len) out.push(next);
				}
				i += 2;
				continue;
			}
			const quote = state === "single" ? "'" : '"';
			if (ch === quote) {
				out.push(maskStrings ? " " : ch);
				state = "code";
				prevSigChar = quote;
				i++;
				continue;
			}
			out.push(maskStrings ? (ch === "\n" || ch === "\r" ? ch : " ") : ch);
			i++;
			continue;
		}

		if (state === "regex") {
			if (ch === "\\") {
				out.push(ch);
				if (i + 1 < len) out.push(next);
				i += 2;
				continue;
			}
			out.push(ch);
			if (ch === "/") {
				state = "code";
				prevSigChar = "/";
			} else if (ch === "\n") {
				state = "code";
				prevSigChar = "\n";
			}
			i++;
			continue;
		}

		if (state === "template") {
			if (ch === "\\") {
				if (maskStrings) {
					out.push(" ");
					if (i + 1 < len) out.push(next === "\n" || next === "\r" ? next : " ");
				} else {
					out.push(ch);
					if (i + 1 < len) out.push(next);
				}
				i += 2;
				continue;
			}
			if (ch === "`") {
				out.push(maskStrings ? " " : "`");
				state = "code";
				prevSigChar = "`";
				i++;
				continue;
			}
			if (ch === "$" && next === "{") {
				out.push(maskStrings ? "  " : "${");
				templateBraceDepths.push(0);
				state = "code";
				prevSigChar = "{";
				i += 2;
				continue;
			}
			out.push(maskStrings ? (ch === "\n" || ch === "\r" ? ch : " ") : ch);
			i++;
			continue;
		}

		// state === "code"
		if (ch === "/" && next === "/") {
			out.push("  ");
			state = "line_comment";
			i += 2;
			continue;
		}
		if (ch === "/" && next === "*") {
			out.push("  ");
			state = "block_comment";
			i += 2;
			continue;
		}
		if (ch === "/" && REGEX_PRECEDING_CHARS.has(prevSigChar)) {
			out.push("/");
			state = "regex";
			i++;
			continue;
		}
		if (ch === "'") {
			out.push(maskStrings ? " " : "'");
			state = "single";
			i++;
			continue;
		}
		if (ch === '"') {
			out.push(maskStrings ? " " : '"');
			state = "double";
			i++;
			continue;
		}
		if (ch === "`") {
			out.push(maskStrings ? " " : "`");
			state = "template";
			i++;
			continue;
		}
		if (templateBraceDepths.length > 0) {
			if (ch === "{") {
				templateBraceDepths[templateBraceDepths.length - 1]!++;
			} else if (ch === "}") {
				const cur = templateBraceDepths[templateBraceDepths.length - 1]!;
				if (cur === 0) {
					templateBraceDepths.pop();
					out.push(maskStrings ? " " : "}");
					state = "template";
					i++;
					continue;
				}
				templateBraceDepths[templateBraceDepths.length - 1] = cur - 1;
			}
		}

		out.push(ch);
		if (!/[\t ]/.test(ch)) prevSigChar = ch;
		i++;
	}
	return out.join("");
}

export function maskCommentsAndStrings(content: string): string {
	return scanAndMask(content, true);
}

export function maskCommentsOnly(content: string): string {
	return scanAndMask(content, false);
}

function compactSig(raw: string): string {
	let s = raw
		.trim()
		.replace(/\s+/g, " ")
		.replace(/\(\s+/g, "(")
		.replace(/,\s+\)/g, ")");
	const braceIdx = s.indexOf(" {");
	if (braceIdx > 12) s = s.slice(0, braceIdx);
	else if (s.endsWith("{")) s = s.slice(0, -1).trim();
	const eqArrow = s.indexOf("=> {");
	if (eqArrow > 12) s = `${s.slice(0, eqArrow + 2)} …`;
	if (s.length > 120) s = `${s.slice(0, 117)}…`;
	return s;
}

function joinMultilineHeader(origLines: string[], maskedLines: string[], startIdx: number): string {
	const firstMasked = maskedLines[startIdx] ?? "";
	if (/[{;]/.test(firstMasked) || /=>/.test(firstMasked)) {
		return origLines[startIdx] ?? "";
	}
	const parts: string[] = [origLines[startIdx]?.trim() ?? ""];
	for (let k = startIdx + 1; k < Math.min(origLines.length, startIdx + 8); k++) {
		const mLine = maskedLines[k] ?? "";
		const oLine = origLines[k]?.trim() ?? "";
		if (!oLine) break;
		parts.push(oLine);
		if (/[{;=]/.test(mLine) || /=>/.test(mLine)) break;
	}
	return parts.join(" ");
}

const TS_TOP_START_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+[A-Za-z0-9_$]+|class\s+[A-Za-z0-9_$]+|interface\s+[A-Za-z0-9_$]+|type\s+[A-Za-z0-9_$]+|enum\s+[A-Za-z0-9_$]+|(?:const|let)\s+[A-Za-z0-9_$]+)/;
const TS_REEXPORT_RE = /^export\s+(?:\*|\{[^}]+\})\s+from\s+["']([^"']+)["']/;
const TS_CLASS_IFACE_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?)?(?:abstract\s+)?(?:class|interface)\s+[A-Za-z0-9_$]+/;
const TS_MEMBER_RE = /^(?:\t| {2,4})(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b|else\b|try\b)[A-Za-z_$][A-Za-z0-9_$]*\s*(?:<[^>]*>)?\s*\([^;]*\)/;

/**
 * 提取 TS/JS 文件结构摘要：
 * - 精准识别 `export * from`、`import ... from`、动态 `import()` / `require()` 依赖边（跳过注释内导入）；
 * - 拼接跨行泛型与参数签名、按导出优先输出顶层符号及类/接口方法（无内部闭包噪声）。
 */
export function extractTsAstSummary(_filePath: string, content: string): TsAstSummary {
	const commentFree = maskCommentsOnly(content);
	const codeOnly = maskCommentsAndStrings(content);

	// 1. 提取导入与重导出边（基于 commentFree，确保注释里写的 import 不会被误算入依赖）
	const imports: string[] = [];
	const seenImports = new Set<string>();
	const impRe = /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']|(?:require|import)\(\s*["']([^"']+)["']\s*\)/g;
	let match: RegExpExecArray | null;
	while ((match = impRe.exec(commentFree)) !== null) {
		const spec = match[1] || match[2];
		if (spec && spec.startsWith(".") && !seenImports.has(spec)) {
			seenImports.add(spec);
			imports.push(spec);
		}
	}

	// 2. 提取结构符号（基于 codeOnly 追踪 braceDepth 与声明位置）
	const origLines = content.split(/\r?\n/);
	const commentFreeLines = commentFree.split(/\r?\n/);
	const maskedLines = codeOnly.split(/\r?\n/);

	const exported: string[] = [];
	const local: string[] = [];
	const seenSyms = new Set<string>();
	const pushSym = (raw: string, indent: boolean, isExport: boolean) => {
		const sig = `${indent ? "  " : ""}${compactSig(raw)}`;
		if (!sig || seenSyms.has(sig)) return;
		seenSyms.add(sig);
		(isExport ? exported : local).push(sig);
	};

	let braceDepth = 0;
	let containerDepth = -1;

	for (let i = 0; i < maskedLines.length; i++) {
		if (exported.length + local.length >= 44) break;
		const mLine = maskedLines[i]!;
		const cfLine = commentFreeLines[i]!;
		const depthAtLineStart = braceDepth;

		// 检查重导出声明
		if (depthAtLineStart === 0 && TS_REEXPORT_RE.test(cfLine.trim())) {
			pushSym(origLines[i]!, false, true);
		} else if (depthAtLineStart === 0 && TS_TOP_START_RE.test(mLine)) {
			const isExport = mLine.startsWith("export ");
			const joined = joinMultilineHeader(origLines, maskedLines, i);
			// 对未导出变量只保留函数/对象定义（排除普通零碎脚本语句），export 全保留
			const isFuncOrTypeOrExport =
				isExport ||
				/^(?:async\s+)?function|^(?:abstract\s+)?class|^(?:interface|type|enum)\b|=>/.test(mLine.trim());
			if (isFuncOrTypeOrExport) {
				pushSym(joined, false, isExport);
			}
			if (TS_CLASS_IFACE_RE.test(mLine)) {
				containerDepth = depthAtLineStart;
			}
		} else if (containerDepth === 0 && depthAtLineStart === 1 && TS_MEMBER_RE.test(mLine)) {
			pushSym(origLines[i]!, true, true);
		}

		for (let j = 0; j < mLine.length; j++) {
			const c = mLine[j]!;
			if (c === "{") braceDepth++;
			else if (c === "}") braceDepth = Math.max(0, braceDepth - 1);
		}
		if (containerDepth >= 0 && braceDepth <= containerDepth) {
			containerDepth = -1;
		}
	}

	return {
		symbols: [...exported, ...local].slice(0, 28),
		imports,
	};
}

/**
 * 在 TS/JS 源码中按真实代码 token 查找符号定义与引用，完全过滤注释、字符串与模板纯文本误命中。
 */
export function findTsSymbolMatches(_filePath: string, content: string, symbol: string): TsSymbolMatch[] {
	const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const tokenRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
	const defRe = new RegExp(
		`(?:\\b(?:export(?:\\s+default)?|function\\*?|class|interface|type|enum|const|let|var)\\s+(?:async\\s+)?${escaped}(?![A-Za-z0-9_$])|^\\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\\s+)*${escaped}\\s*(?:<[^>]*>)?\\s*\\([^;]*\\)\\s*(?::\\s*[^{=;]+)?(?:\\{|;))`,
	);

	const origLines = content.split(/\r?\n/);
	const maskedLines = maskCommentsAndStrings(content).split(/\r?\n/);
	const matches: TsSymbolMatch[] = [];

	for (let i = 0; i < maskedLines.length; i++) {
		const mLine = maskedLines[i]!;
		if (!tokenRe.test(mLine)) continue;
		matches.push({
			line: i + 1,
			isDef: defRe.test(mLine),
			text: (origLines[i] ?? "").trim().slice(0, 220),
		});
	}
	return matches;
}
