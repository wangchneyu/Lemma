// 静态依赖图复杂度路由器（零 LLM Token）：
// 利用 Repo Map（文件数、跨文件依赖边、入度中心度、模块/目录分散度、现有测试套件）
// 叠加轻量级结构约束信号，在派工前将任务路由到最性价比的协作档位：
//   fast-path（单跳极速） / single（单 Agent 闭环） / multi-agent（异构盲审/范围守卫/联合集成）。
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { buildRepoMap, type RepoMapFileSummary, type RepoMapResult } from "./repo-map.ts";

export type RoutingTier = "fast-path" | "single" | "multi-agent";

export interface GraphComplexityFeatures {
	totalFiles: number;
	totalEdges: number;
	mentionedFiles: string[];
	subgraphEdges: number;
	maxInDegree: number;
	distinctModules: number;
	hasExistingTests: boolean;
	totalSourceLines: number;
	symbolCount: number;
	riskSignals: string[];
	complexityScore: number;
	// 零 Token 局部 1-hop 自我中心图（Ego-Graph）与仓库尺度不变归一化特征（V2）
	localizedSeedCount?: number;
	egoNodeCount?: number;
	egoEdgeCount?: number;
	egoSizeRatio?: number;
	egoEdgeDensity?: number;
	egoMaxInDegreeRatio?: number;
	egoModuleSpread?: number;
	egoTestCoupling?: number;
	repoAvgDegree?: number;
	// 零 Token 首轮只读探针 & 跨语言 AST 结构语义特征（V3，全部有界于 [0, 1]）
	probeCyclomaticDensity?: number;
	probeMaxNestingNorm?: number;
	probeSymbolMatchPrecision?: number;
	probeTracebackSignal?: number;
	probeAvgFuncLenNorm?: number;
	probeSeedLocAmbiguity?: number;
}

export interface RoutingThresholds {
	tauLow?: number;
	tauHigh?: number;
}

export interface RoutingDecision {
	tier: RoutingTier;
	score: number;
	thresholds: { tauLow: number; tauHigh: number };
	reason: string;
	features: GraphComplexityFeatures;
}

const URL_RE = /https?:\/\/[^\s)\]>'"]+/gi;
const FILE_REF_RE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:[tj]sx?|mjs|cjs|py|go|rs|json|md))(?![A-Za-z0-9_.-])/g;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i;

const IDENT_STOP_WORDS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "when", "where", "which", "while",
	"should", "would", "could", "have", "has", "had", "not", "but", "are", "was", "were",
	"can", "will", "into", "about", "after", "before", "between", "does", "doesn", "didn",
	"issue", "expected", "actual", "behavior", "behaviour", "error", "warning", "bugs",
	"const", "let", "var", "function", "class", "interface", "type", "import", "export",
	"return", "async", "await", "true", "false", "null", "undefined", "void", "new",
	"string", "number", "boolean", "object", "array", "promise", "default", "value",
	"values", "options", "config", "result", "data", "item", "items", "index", "props",
	"state", "name", "type", "code", "file", "files", "line", "lines", "test", "tests",
	"spec", "node", "version", "using", "used", "make", "need", "like", "same", "only",
]);

function clamp01(value: number): number {
	return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000));
}

function splitIdentifierParts(raw: string): string[] {
	const out = new Set<string>();
	const clean = raw.replace(/[^A-Za-z0-9_.-]+/g, " ").trim();
	for (const chunk of clean.split(/\s+/)) {
		if (!chunk) continue;
		for (const piece of chunk.split(/[._-]+/)) {
			if (piece.length >= 3) {
				const lower = piece.toLowerCase();
				if (!IDENT_STOP_WORDS.has(lower)) out.add(lower);
			}
			const camelParts = piece.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/\s+/);
			for (const cp of camelParts) {
				if (cp.length >= 3) {
					const lower = cp.toLowerCase();
					if (!IDENT_STOP_WORDS.has(lower)) out.add(lower);
				}
			}
		}
	}
	return [...out];
}

function extractQueryIdentifiers(promptNoUrls: string): Set<string> {
	const tokens = new Set<string>();
	for (const m of promptNoUrls.matchAll(/`([^`\n]{2,100})`/g)) {
		for (const t of splitIdentifierParts(m[1] ?? "")) tokens.add(t);
	}
	for (const m of promptNoUrls.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\b/g)) {
		const ident = m[1]!;
		const hasCodeShape = /[a-z][A-Z]|_/.test(ident) || ident.length >= 5;
		if (!hasCodeShape) continue;
		for (const t of splitIdentifierParts(ident)) tokens.add(t);
	}
	return tokens;
}

interface LocalizedEgoGraph {
	explicitMatchedPaths: string[];
	seedFiles: RepoMapFileSummary[];
	rankedScores: number[];
	egoFiles: RepoMapFileSummary[];
	egoEdgeCount: number;
	egoMaxInDegree: number;
	egoModuleCount: number;
	totalModuleCount: number;
	egoTestCoupling: number;
}

/** 零 Token 静态仓库局部化：先过滤 URL 伪路径，再用 IDF 符号/文件名检索种子节点并展开 1-hop 依赖子图 */
function localizeEgoGraph(map: RepoMapResult, rawPrompt: string): LocalizedEgoGraph {
	const promptNoUrls = rawPrompt.replace(URL_RE, " ");
	const byPath = new Map<string, RepoMapFileSummary>();
	const totalModules = new Set<string>();
	for (const f of map.files) {
		byPath.set(f.path, f);
		totalModules.add(dirname(f.path));
	}

	// 1. 仅保留真实存在于当前仓库索引中的显式路径引用（杜绝 URL / CDN 路径投毒）
	const explicitMatched = new Set<string>();
	for (const match of promptNoUrls.matchAll(FILE_REF_RE)) {
		const cand = (match[1] ?? "").replace(/^\.\//, "");
		if (!cand) continue;
		if (byPath.has(cand)) {
			explicitMatched.add(cand);
		} else {
			const suffixMatches = map.files.filter((f) => f.path.endsWith(`/${cand}`));
			if (suffixMatches.length === 1) explicitMatched.add(suffixMatches[0]!.path);
		}
	}
	for (const f of map.files) {
		if (promptNoUrls.includes(f.path)) explicitMatched.add(f.path);
	}
	const explicitMatchedPaths = [...explicitMatched];

	// 2. 从 Issue 原文提取代码标识符，利用 IDF 加权匹配文件名 / 导出符号 / 模块路径（零 LLM Token）
	const queryTokens = extractQueryIdentifiers(promptNoUrls);
	const df = new Map<string, number>();
	const fileDocTokens = map.files.map((f) => {
		const stemRaw = basename(f.path).replace(/\.[^.]+$/, "");
		const stemToks = new Set(splitIdentifierParts(stemRaw));
		const symToks = new Set<string>();
		for (const s of f.symbols) {
			for (const t of splitIdentifierParts(s)) symToks.add(t);
		}
		const pathToks = new Set(splitIdentifierParts(dirname(f.path)));
		const union = new Set([...stemToks, ...symToks, ...pathToks]);
		for (const t of union) df.set(t, (df.get(t) ?? 0) + 1);
		return { file: f, stemToks, symToks, pathToks };
	});

	const nFiles = Math.max(1, map.files.length);
	const scored: Array<{ file: RepoMapFileSummary; score: number }> = [];
	if (queryTokens.size > 0) {
		for (const doc of fileDocTokens) {
			let score = explicitMatched.has(doc.file.path) ? 10 : 0;
			for (const qt of queryTokens) {
				const docFreq = df.get(qt) ?? 0;
				if (docFreq === 0) continue;
				const idf = Math.log((nFiles + 1) / (docFreq + 0.5));
				if (doc.stemToks.has(qt)) score += 3.0 * idf;
				if (doc.symToks.has(qt)) score += 2.0 * idf;
				if (doc.pathToks.has(qt)) score += 1.0 * idf;
			}
			// 过滤测试文件单独作为低分候补，避免测试名称压倒核心实现文件（但允许显式提及测试入局）
			if (TEST_PATH_RE.test(doc.file.path) && !explicitMatched.has(doc.file.path)) {
				score *= 0.6;
			}
			if (score >= 1.5) scored.push({ file: doc.file, score });
		}
		scored.sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));
	}

	const seedMap = new Map<string, RepoMapFileSummary>();
	for (const p of explicitMatchedPaths) {
		const f = byPath.get(p);
		if (f) seedMap.set(f.path, f);
	}
	const TOP_K_SEEDS = 8;
	for (const item of scored) {
		if (seedMap.size >= TOP_K_SEEDS) break;
		if (!seedMap.has(item.file.path)) seedMap.set(item.file.path, item.file);
	}
	const seedFiles = [...seedMap.values()];

	// 3. 在 1-hop 依赖邻域上展开 Ego-Graph（seeds ∪ 出边 imports ∪ 入边 importers）
	const importersMap = new Map<string, Set<string>>();
	for (const f of map.files) {
		for (const target of f.imports) {
			if (!importersMap.has(target)) importersMap.set(target, new Set());
			importersMap.get(target)!.add(f.path);
		}
	}

	const egoPathSet = new Set<string>(seedFiles.map((f) => f.path));
	for (const s of seedFiles) {
		for (const imp of s.imports) {
			if (byPath.has(imp)) egoPathSet.add(imp);
		}
		for (const rev of importersMap.get(s.path) ?? []) {
			if (byPath.has(rev)) egoPathSet.add(rev);
		}
	}

	const egoFiles = [...egoPathSet]
		.map((p) => byPath.get(p)!)
		.filter(Boolean);

	let egoEdgeCount = 0;
	let egoMaxInDegree = 0;
	const egoModules = new Set<string>();
	let egoHasTestFile = false;
	for (const f of egoFiles) {
		if (f.inDegree > egoMaxInDegree) egoMaxInDegree = f.inDegree;
		egoModules.add(dirname(f.path));
		if (TEST_PATH_RE.test(f.path)) egoHasTestFile = true;
		for (const imp of f.imports) {
			if (egoPathSet.has(imp)) egoEdgeCount += 1;
		}
	}

	const rankedScores = scored.slice(0, 5).map((item) => item.score);
	if (rankedScores.length === 0 && explicitMatchedPaths.length > 0) {
		for (let i = 0; i < Math.min(5, explicitMatchedPaths.length); i++) rankedScores.push(10);
	}

	return {
		explicitMatchedPaths,
		seedFiles,
		rankedScores,
		egoFiles,
		egoEdgeCount,
		egoMaxInDegree,
		egoModuleCount: egoModules.size,
		totalModuleCount: Math.max(1, totalModules.size),
		egoTestCoupling: egoHasTestFile ? 1 : 0,
	};
}

const MAX_PROBE_FILES = 6;
const MAX_PROBE_BYTES = 65_536;
const TRACEBACK_RE =
	/Traceback \(most recent call last\)|^\s*File "[^"]+", line \d+|^\s*at\s+[^\n]+:\d+:\d+|(?:TypeError|ValueError|AttributeError|AssertionError|ReferenceError|SyntaxError|KeyError|IndexError|RuntimeError|Error|Exception):|```[\s\S]{15,}```/im;

interface AstProbeResult {
	probeCyclomaticDensity: number;
	probeMaxNestingNorm: number;
	probeSymbolMatchPrecision: number;
	probeTracebackSignal: number;
	probeAvgFuncLenNorm: number;
	probeSeedLocAmbiguity: number;
}

/** 首轮只读探针与跨语言轻量 AST 结构解析（严格零 LLM 调用、单次 <30ms、全特征有界于 [0, 1]） */
function extractReadOnlyAstProbe(
	repoDir: string,
	seedFiles: RepoMapFileSummary[],
	rawPrompt: string,
	promptNoUrls: string,
	rankedScores: number[],
): AstProbeResult {
	let totalCodeLines = 0;
	let totalBranches = 0;
	let maxNestingDepth = 0;
	let totalFuncDefs = 0;
	const definedParts = new Set<string>();

	for (const sf of seedFiles) {
		for (const sym of sf.symbols) {
			for (const part of splitIdentifierParts(sym)) definedParts.add(part);
		}
		for (const part of splitIdentifierParts(basename(sf.path).replace(/\.[^.]+$/, ""))) {
			definedParts.add(part);
		}
	}

	for (const sf of seedFiles.slice(0, MAX_PROBE_FILES)) {
		const absPath = join(repoDir, sf.path);
		if (!existsSync(absPath)) continue;
		let content = "";
		try {
			content = readFileSync(absPath, "utf8").slice(0, MAX_PROBE_BYTES);
		} catch {
			continue;
		}
		if (!content) continue;

		const isPy = /\.py$/i.test(sf.path);
		const lines = content.split(/\r?\n/);
		let inBlockComment = false;
		let braceDepth = 0;

		for (const rawLine of lines) {
			let line = rawLine;
			if (!isPy) {
				if (inBlockComment) {
					const endIdx = line.indexOf("*/");
					if (endIdx === -1) continue;
					line = line.slice(endIdx + 2);
					inBlockComment = false;
				}
				while (true) {
					const startIdx = line.indexOf("/*");
					if (startIdx === -1) break;
					const endIdx = line.indexOf("*/", startIdx + 2);
					if (endIdx === -1) {
						line = line.slice(0, startIdx);
						inBlockComment = true;
						break;
					}
					line = `${line.slice(0, startIdx)} ${line.slice(endIdx + 2)}`;
				}
				line = line.replace(/\/\/.*$/, "");
			} else {
				line = line.replace(/#.*$/, "");
			}

			const trimmed = line.trim();
			if (!trimmed) continue;
			totalCodeLines += 1;

			if (isPy) {
				const indentCols = rawLine.match(/^([ \t]*)/)?.[1]?.replace(/\t/g, "    ").length ?? 0;
				const pyDepth = Math.floor(indentCols / 4);
				if (pyDepth > maxNestingDepth) maxNestingDepth = pyDepth;

				const defMatch = trimmed.match(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
				if (defMatch) {
					totalFuncDefs += 1;
					for (const part of splitIdentifierParts(defMatch[1]!)) definedParts.add(part);
				}
				const branches = trimmed.match(/\b(?:if|elif|for|while|except|with|match|case|and|or)\b/g);
				if (branches) totalBranches += branches.length;
			} else {
				const openBraces = (trimmed.match(/\{/g) ?? []).length;
				const closeBraces = (trimmed.match(/\}/g) ?? []).length;
				braceDepth = Math.max(0, braceDepth + openBraces - closeBraces);
				if (braceDepth > maxNestingDepth) maxNestingDepth = braceDepth;

				const fnMatches = [
					...trimmed.matchAll(/\b(?:function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g),
					...trimmed.matchAll(/\b(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g),
				];
				for (const m of fnMatches) {
					totalFuncDefs += 1;
					if (m[1]) for (const part of splitIdentifierParts(m[1])) definedParts.add(part);
				}
				const branches = trimmed.match(/\b(?:if|else\s+if|for|while|switch|case|catch)\b|&&|\|\||\?[^?:.\s]/g);
				if (branches) totalBranches += branches.length;
			}
		}
	}

	const queryTokens = extractQueryIdentifiers(promptNoUrls);
	let matchedQuery = 0;
	for (const qt of queryTokens) {
		if (definedParts.has(qt)) matchedQuery += 1;
	}

	const branchesPer25 = totalCodeLines > 0 ? (totalBranches / totalCodeLines) * 25 : 0;
	const avgFuncLen = totalCodeLines > 0 ? totalCodeLines / Math.max(1, totalFuncDefs) : 0;

	const hasTrace = TRACEBACK_RE.test(rawPrompt);
	const traceHitsSeed =
		hasTrace &&
		seedFiles.some((sf) => rawPrompt.includes(sf.path) || rawPrompt.includes(basename(sf.path)));

	const sumTop5 = rankedScores.slice(0, 5).reduce((a, b) => a + b, 0);
	const ambiguity = rankedScores.length > 0 && sumTop5 > 0 ? 1 - rankedScores[0]! / sumTop5 : 1;

	return {
		probeCyclomaticDensity: clamp01(branchesPer25 / 8),
		probeMaxNestingNorm: clamp01(maxNestingDepth / 8),
		probeSymbolMatchPrecision: queryTokens.size > 0 ? clamp01(matchedQuery / queryTokens.size) : 0,
		probeTracebackSignal: traceHitsSeed ? 1 : hasTrace ? 0.5 : 0,
		probeAvgFuncLenNorm: clamp01(avgFuncLen / 80),
		probeSeedLocAmbiguity: clamp01(ambiguity),
	};
}

/** 从需求文本与静态 Repo Map 中提取零成本图拓扑与结构风险特征（严禁依赖任何基准题 ID 或真值标签） */
export function extractGraphComplexity(repoDir: string, prompt: string, prebuiltMap?: RepoMapResult): GraphComplexityFeatures {
	const map = prebuiltMap ?? buildRepoMap(repoDir, { maxTokens: 4000 });
	const rawPrompt = String(prompt ?? "");
	const promptNoUrls = rawPrompt.replace(URL_RE, " ");
	const loc = localizeEgoGraph(map, rawPrompt);
	const mentionedFiles = loc.explicitMatchedPaths;

	const impactedEntries = loc.explicitMatchedPaths.length
		? loc.explicitMatchedPaths.map((p) => map.files.find((f) => f.path === p)!).filter(Boolean)
		: loc.seedFiles.length
			? loc.seedFiles
			: map.files;

	let subgraphEdges = 0;
	let maxInDegree = 0;
	let totalSourceLines = 0;
	let symbolCount = 0;
	const moduleDirs = new Set<string>();

	for (const file of impactedEntries) {
		subgraphEdges += file.inDegree + file.imports.length;
		if (file.inDegree > maxInDegree) maxInDegree = file.inDegree;
		totalSourceLines += file.lines;
		symbolCount += file.symbols.length;
		moduleDirs.add(dirname(file.path));
	}
	for (const rel of mentionedFiles) {
		moduleDirs.add(dirname(rel));
	}
	if (moduleDirs.size === 0) {
		for (const file of map.files) moduleDirs.add(dirname(file.path));
	}

	const hasRepoTests = map.files.some((f) => TEST_PATH_RE.test(f.path));
	const requestsTestFiles =
		mentionedFiles.some((p) => TEST_PATH_RE.test(p)) ||
		[...promptNoUrls.matchAll(FILE_REF_RE)].some((m) => TEST_PATH_RE.test(m[1] ?? "")) ||
		/(?:独立测试|单元测试|integration\s*test|test\s*suite|test\/)/i.test(promptNoUrls);
	const hasExistingTests = hasRepoTests || requestsTestFiles;

	const riskSignals: string[] = [];
	const edgeSignal = Math.min(1, (subgraphEdges * 0.28) + (map.edgeCount * 0.14) + (maxInDegree * 0.22));
	if (edgeSignal > 0) riskSignals.push("graph-coupled");

	const repoScaleSignal = Math.min(1, Math.max(0, (map.totalFiles - 1) * 0.25 + (moduleDirs.size - 1) * 0.35));
	if (map.totalFiles > 1 || moduleDirs.size > 1) riskSignals.push("multi-file-or-module");

	const testSignal = hasRepoTests ? 0.32 : requestsTestFiles ? 0.24 : 0;
	if (hasRepoTests) riskSignals.push("existing-test-suite");
	else if (requestsTestFiles) riskSignals.push("new-test-suite");

	const localizedFixCue = /(?:修复|fix|patch|bug).*(?:仅修改|only\s+modify|single\s+file)|(?:仅修改|only\s+modify)[^\n]{0,40}$/i.test(rawPrompt);
	if (localizedFixCue) riskSignals.push("localized-edit-constraint");

	const protectedGuardCue = /(?:禁止修改|严禁修改|不得修改|do not modify|must not touch|不得破坏|兼容性|rollback|回滚)/i.test(rawPrompt);
	if (protectedGuardCue) riskSignals.push("protected-scope-or-compat");

	const invariantCount = [
		/(?:幂等|idempoten|并发|concurrent|mutex|lock|transaction|事务|回滚)/i,
		/(?:通配符|wildcard|拓扑|依赖图|环检测|cycle|topo|exponential|退避|jitter|滑动窗口|sliding\s*window|semver|rfc)/i,
		/(?:多模块|集成|integration|跨文件|联合测试|separate\s+test)/i,
		/(?:抛错|throw|error|reject|invalid|非法|负数|溢出)/i,
		/(?:独立|单独文件|另外在|create\s+.*\btest)/i,
	].filter((re) => re.test(rawPrompt)).length;
	if (invariantCount >= 2) riskSignals.push("high-invariant-density");

	const rawScore =
		0.34 * edgeSignal +
		0.22 * repoScaleSignal +
		0.22 * Math.min(1, testSignal + (protectedGuardCue ? 0.25 : 0)) +
		0.22 * Math.min(1, invariantCount / 3) -
		(localizedFixCue && !hasRepoTests && map.edgeCount === 0 && !protectedGuardCue ? 0.14 : 0) +
		(map.totalFiles === 1 && map.edgeCount === 0 && !hasExistingTests && !localizedFixCue ? 0.18 : 0);

	const totalFilesSafe = Math.max(1, map.totalFiles);
	const egoNodeCount = loc.egoFiles.length;
	const egoDenom = egoNodeCount > 1 ? egoNodeCount * (egoNodeCount - 1) : 1;
	const probe = extractReadOnlyAstProbe(repoDir, loc.seedFiles, rawPrompt, promptNoUrls, loc.rankedScores);

	return {
		totalFiles: map.totalFiles,
		totalEdges: map.edgeCount,
		mentionedFiles,
		subgraphEdges,
		maxInDegree,
		distinctModules: moduleDirs.size,
		hasExistingTests,
		totalSourceLines,
		symbolCount,
		riskSignals,
		complexityScore: clamp01(rawScore),
		localizedSeedCount: loc.seedFiles.length,
		egoNodeCount,
		egoEdgeCount: loc.egoEdgeCount,
		egoSizeRatio: clamp01(egoNodeCount / totalFilesSafe),
		egoEdgeDensity: egoNodeCount > 1 ? clamp01(loc.egoEdgeCount / egoDenom) : 0,
		egoMaxInDegreeRatio: clamp01(loc.egoMaxInDegree / Math.max(1, totalFilesSafe - 1)),
		egoModuleSpread: clamp01(loc.egoModuleCount / loc.totalModuleCount),
		egoTestCoupling: loc.egoTestCoupling === 1 || requestsTestFiles ? 1 : 0,
		repoAvgDegree: Math.round((map.edgeCount / totalFilesSafe) * 1000) / 1000,
		...probe,
	};
}

/** 基于提取的依赖图复杂度分数与阈值区间 (tauLow, tauHigh) 决定静态路由档位 */
export function routeByRepoGraph(
	features: GraphComplexityFeatures,
	thresholds: RoutingThresholds = {},
): RoutingDecision {
	const tauLow = thresholds.tauLow ?? 0.30;
	const tauHigh = thresholds.tauHigh ?? 0.52;
	if (tauLow < 0 || tauHigh > 1 || tauLow > tauHigh) {
		throw new Error(`Invalid routing thresholds: tauLow=${tauLow}, tauHigh=${tauHigh}`);
	}

	let tier: RoutingTier;
	if (features.complexityScore < tauLow) tier = "fast-path";
	else if (features.complexityScore < tauHigh) tier = "single";
	else tier = "multi-agent";

	const reason = `score=${features.complexityScore.toFixed(3)} (files=${features.totalFiles}, edges=${features.totalEdges}, subgraph=${features.subgraphEdges}, modules=${features.distinctModules}, signals=[${features.riskSignals.join(",")}]) -> ${tier}`;
	return {
		tier,
		score: features.complexityScore,
		thresholds: { tauLow, tauHigh },
		reason,
		features,
	};
}
