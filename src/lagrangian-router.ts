// 可学习的拉格朗日预算约束多 Agent 路由器（CPU 零 GPU 毫秒级训练）：
// 在历史运行轨迹上，针对每个协作动作 a 分别拟合成功概率预测器 p_hat(a|x)（L2 正则逻辑回归）
// 与期望成本预测器 c_hat(a|x)（对数成本域 L2 正则岭回归）；
// 推理时求解拉格朗日标量化目标：
//   a*(x; lambda) = argmax_a ( p_hat(a|x) - lambda * c_hat(a|x) )
// 通过连续调节单一乘子 lambda >= 0，即可无偏扫出 Accuracy–Cost 帕累托前沿，并支持严格 LOOCV / Leave-One-Repo-Out 交叉验证。
import { extractGraphComplexity, type GraphComplexityFeatures } from "./complexity-router.ts";
import type { RepoMapResult } from "./repo-map.ts";

export interface ActionObservation {
	passed: boolean;
	costUsd: number;
	tokens?: number;
}

export interface RouterSample {
	id: string;
	/** 可选仓库/分组键：提供时按 Leave-One-Group-Out（如 Leave-One-Repo-Out）划分训练与测试折 */
	groupKey?: string;
	features: number[];
	outcomes: Record<string, ActionObservation>;
}

export interface StandardScaler {
	mean: number[];
	std: number[];
}

export interface LogisticModel {
	bias: number;
	weights: number[];
	constantProb?: number;
}

export interface RidgeModel {
	bias: number;
	weights: number[];
}

export interface LagrangianRouterModel {
	actions: string[];
	scaler: StandardScaler;
	probModels: Record<string, LogisticModel>;
	costModels: Record<string, RidgeModel>;
}

export interface SweepPoint {
	lambda: number;
	passed: number;
	total: number;
	accuracyPct: number;
	avgCostUsd: number;
	totalCostUsd: number;
	avgTokens: number;
	actionCounts: Record<string, number>;
}

export interface FitOptions {
	l2Prob?: number;
	l2Cost?: number;
	costScale?: number;
	/** 可选无监督先验偏置（仅依赖输入特征 x，不依赖标签），在稀疏负样本/冷启动折提供结构先验 */
	priorLogitAdjust?: (rawFeatures: number[], action: string) => number;
}

const FILE_REF_RE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:[tj]sx?|mjs|cjs|py|go|rs|json|md))(?![A-Za-z0-9_.-])/g;
const TEST_REF_RE = /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i;

/** RouteLLM 风格：仅从自然语言 Prompt 抽取文本特征，完全禁用静态代码仓库依赖图信息 */
export function extractPromptOnlyFeatures(prompt: string): number[] {
	const raw = String(prompt ?? "");
	const fileRefs = [...new Set([...raw.matchAll(FILE_REF_RE)].map((m) => m[1]!).filter(Boolean))];
	const mentionsTest = fileRefs.some((p) => TEST_REF_RE.test(p)) || /(?:独立测试|单元测试|integration\s*test|test\s*suite|test\/)/i.test(raw) ? 1 : 0;
	const localizedCue = /(?:修复|fix|patch|bug).*(?:仅修改|only\s+modify|single\s+file)|(?:仅修改|only\s+modify)[^\n]{0,40}$/i.test(raw) ? 1 : 0;
	const guardCue = /(?:禁止修改|严禁修改|不得修改|do not modify|must not touch|不得破坏|兼容性|rollback|回滚)/i.test(raw) ? 1 : 0;
	const invariantHits = [
		/(?:幂等|idempoten|并发|concurrent|mutex|lock|transaction|事务|回滚)/i,
		/(?:通配符|wildcard|拓扑|依赖图|环检测|cycle|topo|exponential|退避|jitter|滑动窗口|sliding\s*window|semver|rfc)/i,
		/(?:多模块|集成|integration|跨文件|联合测试|separate\s+test)/i,
		/(?:抛错|throw|error|reject|invalid|非法|负数|溢出)/i,
		/(?:独立|单独文件|另外在|create\s+.*\btest)/i,
	].filter((re) => re.test(raw)).length;

	return [
		Math.log1p(raw.length),
		fileRefs.length,
		mentionsTest,
		localizedCue,
		guardCue,
		invariantHits,
	];
}

/** 纯静态代码依赖图拓扑特征（来自 0-Token Repo Map，不含 Prompt 语义关键词） */
export function extractGraphOnlyFeatures(features: GraphComplexityFeatures): number[] {
	return [
		Math.log1p(features.totalFiles),
		Math.log1p(features.totalEdges),
		Math.log1p(features.subgraphEdges),
		Math.log1p(features.maxInDegree),
		features.distinctModules,
		features.hasExistingTests ? 1 : 0,
		Math.log1p(features.totalSourceLines),
		Math.log1p(features.symbolCount),
	];
}

/** 联合特征向量：静态代码依赖图拓扑特征 + Prompt 结构特征（V1） */
export function extractCombinedFeatures(features: GraphComplexityFeatures, prompt: string): number[] {
	return [...extractGraphOnlyFeatures(features), ...extractPromptOnlyFeatures(prompt)];
}

/** 仓库尺度不变的 1-hop 局部依赖图归一化特征（V2，所有维度有界且脱敏于仓库绝对文件数） */
export function extractScaleInvariantGraphFeatures(features: GraphComplexityFeatures): number[] {
	const totalFiles = Math.max(1, features.totalFiles);
	const egoSizeRatio = features.egoSizeRatio ?? Math.min(1, Math.max(0, features.subgraphEdges > 0 ? 1 : 0));
	const egoEdgeDensity = features.egoEdgeDensity ?? 0;
	const egoMaxInDegreeRatio =
		features.egoMaxInDegreeRatio ?? Math.min(1, features.maxInDegree / Math.max(1, totalFiles - 1));
	const egoModuleSpread =
		features.egoModuleSpread ?? Math.min(1, features.distinctModules / totalFiles);
	const egoTestCoupling = features.egoTestCoupling ?? (features.hasExistingTests ? 1 : 0);
	const repoAvgDegree = features.repoAvgDegree ?? features.totalEdges / totalFiles;
	const localized = (features.localizedSeedCount ?? features.mentionedFiles.length) > 0 ? 1 : 0;

	return [
		egoSizeRatio,
		egoEdgeDensity,
		egoMaxInDegreeRatio,
		egoModuleSpread,
		egoTestCoupling,
		Math.min(1, repoAvgDegree / 5),
		localized,
	];
}

/** 尺度不变联合特征向量：7 维归一化 Ego-Graph 特征 + 6 维 Prompt 结构特征（V2，13 维） */
export function extractScaleInvariantCombinedFeatures(features: GraphComplexityFeatures, prompt: string): number[] {
	return [...extractScaleInvariantGraphFeatures(features), ...extractPromptOnlyFeatures(prompt)];
}

/** 零 Token 首轮只读探针 & AST 控制流特征（V3，6 维，全部有界于 [0, 1]） */
export function extractAstProbeFeatures(features: GraphComplexityFeatures): number[] {
	const clamp = (v: number | undefined, fallback = 0) => Math.min(1, Math.max(0, Number.isFinite(v) ? (v as number) : fallback));
	return [
		clamp(features.probeCyclomaticDensity, 0),
		clamp(features.probeMaxNestingNorm, 0),
		clamp(features.probeSymbolMatchPrecision, 0),
		clamp(features.probeTracebackSignal, 0),
		clamp(features.probeAvgFuncLenNorm, 0),
		clamp(features.probeSeedLocAmbiguity, 1),
	];
}

/** V3 纯代码结构与只读 AST 特征：7 维尺度不变 Ego-Graph + 6 维只读探针 AST（13 维，不含 Prompt 关键词） */
export function extractV3EgoAstFeatures(features: GraphComplexityFeatures): number[] {
	return [...extractScaleInvariantGraphFeatures(features), ...extractAstProbeFeatures(features)];
}

/** V3 联合特征向量：7 维 Ego-Graph + 6 维只读探针 AST + 6 维 Prompt 结构特征（19 维） */
export function extractV3CombinedFeatures(features: GraphComplexityFeatures, prompt: string): number[] {
	return [...extractScaleInvariantGraphFeatures(features), ...extractAstProbeFeatures(features), ...extractPromptOnlyFeatures(prompt)];
}

function fitStandardScaler(matrix: number[][]): StandardScaler {
	const n = matrix.length;
	const d = n > 0 ? matrix[0]!.length : 0;
	const mean = new Array<number>(d).fill(0);
	const std = new Array<number>(d).fill(1);
	if (n === 0 || d === 0) return { mean, std };

	for (const row of matrix) {
		for (let j = 0; j < d; j++) mean[j]! += row[j] ?? 0;
	}
	for (let j = 0; j < d; j++) mean[j]! /= n;

	const varAcc = new Array<number>(d).fill(0);
	for (const row of matrix) {
		for (let j = 0; j < d; j++) {
			const diff = (row[j] ?? 0) - mean[j]!;
			varAcc[j]! += diff * diff;
		}
	}
	for (let j = 0; j < d; j++) {
		const s = Math.sqrt(varAcc[j]! / n);
		std[j] = s > 1e-8 ? s : 1;
	}
	return { mean, std };
}

function applyScaler(x: number[], scaler: StandardScaler): number[] {
	return scaler.mean.map((m, j) => ((x[j] ?? 0) - m) / scaler.std[j]!);
}

function sigmoid(z: number): number {
	if (z >= 35) return 1;
	if (z <= -35) return 0;
	return 1 / (1 + Math.exp(-z));
}

function solveLinearSystem(aIn: number[][], bIn: number[]): number[] {
	const m = aIn.length;
	const a = aIn.map((row) => [...row]);
	const b = [...bIn];
	for (let col = 0; col < m; col++) {
		let pivot = col;
		let bestAbs = Math.abs(a[col]![col]!);
		for (let row = col + 1; row < m; row++) {
			const v = Math.abs(a[row]![col]!);
			if (v > bestAbs) {
				bestAbs = v;
				pivot = row;
			}
		}
		if (pivot !== col) {
			[a[col], a[pivot]] = [a[pivot]!, a[col]!];
			[b[col], b[pivot]] = [b[pivot]!, b[col]!];
		}
		const diag = a[col]![col]!;
		if (Math.abs(diag) < 1e-12) continue;
		for (let row = col + 1; row < m; row++) {
			const factor = a[row]![col]! / diag;
			if (factor === 0) continue;
			for (let k = col; k < m; k++) a[row]![k]! -= factor * a[col]![k]!;
			b[row]! -= factor * b[col]!;
		}
	}
	const x = new Array<number>(m).fill(0);
	for (let i = m - 1; i >= 0; i--) {
		let rhs = b[i]!;
		for (let k = i + 1; k < m; k++) rhs -= a[i]![k]! * x[k]!;
		const diag = a[i]![i]!;
		x[i] = Math.abs(diag) < 1e-12 ? 0 : rhs / diag;
	}
	return x;
}

function fitRidge(xs: number[][], ys: number[], l2: number): RidgeModel {
	const n = xs.length;
	const d = n > 0 ? xs[0]!.length : 0;
	if (n === 0) return { bias: 0, weights: new Array<number>(d).fill(0) };
	const m = d + 1;
	const ata = Array.from({ length: m }, () => new Array<number>(m).fill(0));
	const aty = new Array<number>(m).fill(0);
	for (let i = 0; i < n; i++) {
		const row = [1, ...xs[i]!];
		const y = ys[i]!;
		for (let r = 0; r < m; r++) {
			aty[r]! += row[r]! * y;
			for (let c = 0; c < m; c++) ata[r]![c]! += row[r]! * row[c]!;
		}
	}
	for (let j = 1; j < m; j++) ata[j]![j]! += l2;
	const sol = solveLinearSystem(ata, aty);
	return { bias: sol[0]!, weights: sol.slice(1) };
}

function predictRidge(model: RidgeModel, x: number[]): number {
	let sum = model.bias;
	for (let j = 0; j < model.weights.length; j++) sum += model.weights[j]! * (x[j] ?? 0);
	return sum;
}

function fitLogistic(xs: number[][], ys: number[], l2: number): LogisticModel {
	const n = xs.length;
	const d = n > 0 ? xs[0]!.length : 0;
	if (n === 0) return { bias: 0, weights: new Array<number>(d).fill(0), constantProb: 0.5 };
	const pos = ys.reduce((s, y) => s + (y >= 0.5 ? 1 : 0), 0);
	// 当训练折内标签全为 1 或全为 0 时使用拉普拉斯平滑先验，避免权重漂移
	if (pos === 0 || pos === n) {
		return { bias: 0, weights: new Array<number>(d).fill(0), constantProb: (pos + 1) / (n + 2) };
	}
	let bias = Math.log((pos + 1) / (n - pos + 1));
	const weights = new Array<number>(d).fill(0);
	const lr = 0.25;
	for (let iter = 0; iter < 400; iter++) {
		let gb = 0;
		const gw = new Array<number>(d).fill(0);
		for (let i = 0; i < n; i++) {
			const row = xs[i]!;
			let z = bias;
			for (let j = 0; j < d; j++) z += weights[j]! * row[j]!;
			const err = sigmoid(z) - ys[i]!;
			gb += err;
			for (let j = 0; j < d; j++) gw[j]! += err * row[j]!;
		}
		bias -= (lr * gb) / n;
		for (let j = 0; j < d; j++) {
			const grad = gw[j]! / n + (l2 / n) * weights[j]!;
			weights[j]! -= lr * grad;
		}
	}
	return { bias, weights };
}

function predictProb(model: LogisticModel, x: number[], priorAdj = 0): number {
	const baseProb = (() => {
		if (model.constantProb !== undefined) return model.constantProb;
		let z = model.bias;
		for (let j = 0; j < model.weights.length; j++) z += model.weights[j]! * (x[j] ?? 0);
		return sigmoid(z);
	})();
	if (priorAdj === 0) return baseProb;
	const clamped = Math.max(1e-6, Math.min(1 - 1e-6, baseProb));
	return sigmoid(Math.log(clamped / (1 - clamped)) + priorAdj);
}

/** 仅用训练集拟合各动作的概率与期望花费模型 */
export function fitLagrangianRouter(
	trainSamples: RouterSample[],
	actions: string[],
	opts: FitOptions = {},
): LagrangianRouterModel {
	const l2Prob = opts.l2Prob ?? 1.5;
	const l2Cost = opts.l2Cost ?? 2.0;
	const costScale = opts.costScale ?? 1000;

	const scaler = fitStandardScaler(trainSamples.map((s) => s.features));
	const probModels: Record<string, LogisticModel> = {};
	const costModels: Record<string, RidgeModel> = {};

	for (const action of actions) {
		const sub = trainSamples.filter((s) => s.outcomes[action] !== undefined);
		const xs = sub.map((s) => applyScaler(s.features, scaler));
		const ysProb = sub.map((s) => (s.outcomes[action]!.passed ? 1 : 0));
		const ysLogCost = sub.map((s) => Math.log1p(Math.max(0, s.outcomes[action]!.costUsd) * costScale));
		probModels[action] = fitLogistic(xs, ysProb, l2Prob);
		costModels[action] = fitRidge(xs, ysLogCost, l2Cost);
	}
	return { actions: [...actions], scaler, probModels, costModels };
}

/** 预测模型在单样本上对所有候选动作的概率与花费估计 */
export function predictActionStats(
	model: LagrangianRouterModel,
	rawFeatures: number[],
	costScale = 1000,
	priorLogitAdjust?: (rawFeatures: number[], action: string) => number,
): Record<string, { predProb: number; predCostUsd: number }> {
	const z = applyScaler(rawFeatures, model.scaler);
	const stats: Record<string, { predProb: number; predCostUsd: number }> = {};
	for (const action of model.actions) {
		const predProb = predictProb(model.probModels[action]!, z, priorLogitAdjust?.(rawFeatures, action) ?? 0);
		const logCostHat = predictRidge(model.costModels[action]!, z);
		const predCostUsd = Math.max(0, Math.expm1(Math.max(0, logCostHat)) / costScale);
		stats[action] = { predProb, predCostUsd };
	}
	return stats;
}

/** 基于训练好的模型与乘子 lambda >= 0 选择拉格朗日效用最大的动作 */
export function routeLagrangian(
	model: LagrangianRouterModel,
	rawFeatures: number[],
	lambda: number,
	costScale = 1000,
	priorLogitAdjust?: (rawFeatures: number[], action: string) => number,
): { action: string; score: number; predProb: number; predCostUsd: number } {
	const stats = predictActionStats(model, rawFeatures, costScale, priorLogitAdjust);
	let bestAction = model.actions[0]!;
	let bestScore = -Infinity;
	let bestProb = 0;
	let bestCost = 0;
	for (const action of model.actions) {
		const { predProb, predCostUsd } = stats[action]!;
		const utility = predProb - lambda * predCostUsd;
		if (utility > bestScore + 1e-12) {
			bestScore = utility;
			bestAction = action;
			bestProb = predProb;
			bestCost = predCostUsd;
		}
	}
	return { action: bestAction, score: bestScore, predProb: bestProb, predCostUsd: bestCost };
}

function fitFoldModels(
	samples: RouterSample[],
	actions: string[],
	opts: FitOptions,
): Map<string, LagrangianRouterModel> {
	const groups = new Map<string, RouterSample[]>();
	for (const s of samples) {
		const key = s.groupKey ?? s.id;
		const bucket = groups.get(key) ?? [];
		bucket.push(s);
		groups.set(key, bucket);
	}
	const testModels = new Map<string, LagrangianRouterModel>();
	for (const [key, testGroup] of groups.entries()) {
		const testIds = new Set(testGroup.map((x) => x.id));
		const trainSet = samples.filter((s) => !testIds.has(s.id));
		testModels.set(key, fitLagrangianRouter(trainSet, actions, opts));
	}
	return testModels;
}

/** 严格交叉验证（按 groupKey 划分折；无 groupKey 时退化为留一法 LOOCV）并扫出整条 lambda 轨迹 */
export function evaluateCrossValidation(
	samples: RouterSample[],
	actions: string[],
	lambdas: number[],
	opts: FitOptions = {},
): { sweep: SweepPoint[]; paretoFrontier: SweepPoint[] } {
	const testModels = fitFoldModels(samples, actions, opts);

	const sweep: SweepPoint[] = lambdas.map((lambda) => {
		let passed = 0;
		let totalCostUsd = 0;
		let totalTokens = 0;
		const actionCounts: Record<string, number> = Object.fromEntries(actions.map((a) => [a, 0]));
		for (const s of samples) {
			const model = testModels.get(s.groupKey ?? s.id)!;
			const { action } = routeLagrangian(model, s.features, lambda, opts.costScale ?? 1000, opts.priorLogitAdjust);
			const obs = s.outcomes[action];
			if (!obs) throw new Error(`Missing outcome for action=${action} sample=${s.id}`);
			actionCounts[action] = (actionCounts[action] ?? 0) + 1;
			if (obs.passed) passed++;
			totalCostUsd += obs.costUsd;
			totalTokens += obs.tokens ?? 0;
		}
		const total = samples.length;
		return {
			lambda,
			passed,
			total,
			accuracyPct: Number(((passed / total) * 100).toFixed(4)),
			avgCostUsd: Number((totalCostUsd / total).toFixed(6)),
			totalCostUsd: Number(totalCostUsd.toFixed(6)),
			avgTokens: Math.round(totalTokens / total),
			actionCounts,
		};
	});

	return {
		sweep,
		paretoFrontier: extractParetoStepPoints(sweep),
	};
}

/**
 * RouteLLM 风格全预算边际性价比分位数扫描（Leave-One-Group-Out / LOOCV 零泄漏）：
 * 对每个测试样本计算折外预测的边际收益性价比 priority = Δp / max(eps, Δc)，
 * 按降序排列后从 k=0（全走 baseAction）到 k=n（全走 upgradeAction）扫满完整预算区间。
 */
export function evaluateMarginRatioCV(
	samples: RouterSample[],
	baseAction: string,
	upgradeAction: string,
	opts: FitOptions = {},
): {
	sweep: SweepPoint[];
	paretoFrontier: SweepPoint[];
	rankedOrder: Array<{ id: string; priority: number; deltaProb: number; deltaCostUsd: number }>;
} {
	const actions = [baseAction, upgradeAction];
	const testModels = fitFoldModels(samples, actions, opts);
	const costScale = opts.costScale ?? 1000;

	const scored = samples.map((s) => {
		const model = testModels.get(s.groupKey ?? s.id)!;
		const stats = predictActionStats(model, s.features, costScale, opts.priorLogitAdjust);
		const b = stats[baseAction]!;
		const u = stats[upgradeAction]!;
		const deltaProb = u.predProb - b.predProb;
		const deltaCostUsd = u.predCostUsd - b.predCostUsd;
		const priority =
			deltaCostUsd <= 1e-4 && deltaProb >= 0
				? 1e6 + deltaProb
				: deltaProb / Math.max(1e-4, deltaCostUsd);
		return { sample: s, priority, deltaProb, deltaCostUsd };
	});

	scored.sort((a, b) => b.priority - a.priority || a.sample.id.localeCompare(b.sample.id));
	const n = scored.length;
	const sweep: SweepPoint[] = [];

	for (let k = 0; k <= n; k++) {
		let passed = 0;
		let totalCostUsd = 0;
		let totalTokens = 0;
		const actionCounts: Record<string, number> = { [baseAction]: 0, [upgradeAction]: 0 };
		for (let i = 0; i < n; i++) {
			const action = i < k ? upgradeAction : baseAction;
			const s = scored[i]!.sample;
			const obs = s.outcomes[action];
			if (!obs) throw new Error(`Missing outcome for action=${action} sample=${s.id}`);
			actionCounts[action] = (actionCounts[action] ?? 0) + 1;
			if (obs.passed) passed++;
			totalCostUsd += obs.costUsd;
			totalTokens += obs.tokens ?? 0;
		}
		sweep.push({
			lambda: n > 0 ? Number((k / n).toFixed(4)) : 0,
			passed,
			total: n,
			accuracyPct: n > 0 ? Number(((passed / n) * 100).toFixed(4)) : 0,
			avgCostUsd: n > 0 ? Number((totalCostUsd / n).toFixed(6)) : 0,
			totalCostUsd: Number(totalCostUsd.toFixed(6)),
			avgTokens: n > 0 ? Math.round(totalTokens / n) : 0,
			actionCounts,
		});
	}

	return {
		sweep,
		paretoFrontier: extractParetoStepPoints(sweep),
		rankedOrder: scored.map((x) => ({
			id: x.sample.id,
			priority: Number(x.priority.toFixed(6)),
			deltaProb: Number(x.deltaProb.toFixed(4)),
			deltaCostUsd: Number(x.deltaCostUsd.toFixed(6)),
		})),
	};
}

/** 事后全预算分位数 Oracle 上界（按真实边际性价比从高到低逐题从 baseAction 升级至 upgradeAction，保证与分位数路由器严格可比且无不可达空洞） */
export function computeQuantileOracleCurve(
	samples: RouterSample[],
	baseAction: string,
	upgradeAction: string,
): { sweep: SweepPoint[]; paretoFrontier: SweepPoint[] } {
	const scored = samples.map((s) => {
		const b = s.outcomes[baseAction]!;
		const u = s.outcomes[upgradeAction]!;
		const dp = (u.passed ? 1 : 0) - (b.passed ? 1 : 0);
		const dc = u.costUsd - b.costUsd;
		const priority = dc <= 1e-4 && dp >= 0 ? 1e6 + dp : dp / Math.max(1e-4, dc);
		return { sample: s, priority };
	});
	scored.sort((a, b) => b.priority - a.priority || a.sample.id.localeCompare(b.sample.id));
	const n = scored.length;
	const sweep: SweepPoint[] = [];
	for (let k = 0; k <= n; k++) {
		let passed = 0;
		let totalCostUsd = 0;
		let totalTokens = 0;
		const actionCounts: Record<string, number> = { [baseAction]: 0, [upgradeAction]: 0 };
		for (let i = 0; i < n; i++) {
			const action = i < k ? upgradeAction : baseAction;
			const obs = scored[i]!.sample.outcomes[action]!;
			actionCounts[action] = (actionCounts[action] ?? 0) + 1;
			if (obs.passed) passed++;
			totalCostUsd += obs.costUsd;
			totalTokens += obs.tokens ?? 0;
		}
		sweep.push({
			lambda: n > 0 ? Number((k / n).toFixed(4)) : 0,
			passed,
			total: n,
			accuracyPct: n > 0 ? Number(((passed / n) * 100).toFixed(4)) : 0,
			avgCostUsd: n > 0 ? Number((totalCostUsd / n).toFixed(6)) : 0,
			totalCostUsd: Number(totalCostUsd.toFixed(6)),
			avgTokens: n > 0 ? Math.round(totalTokens / n) : 0,
			actionCounts,
		});
	}
	return { sweep, paretoFrontier: extractParetoStepPoints(sweep) };
}

/** 事后 Oracle 上界：每个样本在真实观测到的 (passed, cost) 上最大化 passed - lambda * cost */
export function computeOracleCurve(
	samples: RouterSample[],
	actions: string[],
	lambdas: number[],
): { sweep: SweepPoint[]; paretoFrontier: SweepPoint[] } {
	const sweep: SweepPoint[] = lambdas.map((lambda) => {
		let passed = 0;
		let totalCostUsd = 0;
		let totalTokens = 0;
		const actionCounts: Record<string, number> = Object.fromEntries(actions.map((a) => [a, 0]));
		for (const s of samples) {
			let bestAction = actions[0]!;
			let bestU = -Infinity;
			for (const a of actions) {
				const obs = s.outcomes[a];
				if (!obs) continue;
				const u = (obs.passed ? 1 : 0) - lambda * obs.costUsd;
				if (u > bestU + 1e-12) {
					bestU = u;
					bestAction = a;
				}
			}
			const obs = s.outcomes[bestAction]!;
			actionCounts[bestAction] = (actionCounts[bestAction] ?? 0) + 1;
			if (obs.passed) passed++;
			totalCostUsd += obs.costUsd;
			totalTokens += obs.tokens ?? 0;
		}
		const total = samples.length;
		return {
			lambda,
			passed,
			total,
			accuracyPct: Number(((passed / total) * 100).toFixed(4)),
			avgCostUsd: Number((totalCostUsd / total).toFixed(6)),
			totalCostUsd: Number(totalCostUsd.toFixed(6)),
			avgTokens: Math.round(totalTokens / total),
			actionCounts,
		};
	});
	return { sweep, paretoFrontier: extractParetoStepPoints(sweep) };
}

/** 从扫出的点集中提取按成本升序、准确率严格递增的非支配阶梯点 */
export function extractParetoStepPoints(points: SweepPoint[]): SweepPoint[] {
	const sorted = [...points].sort((a, b) => a.avgCostUsd - b.avgCostUsd || b.accuracyPct - a.accuracyPct);
	const out: SweepPoint[] = [];
	let bestAcc = -Infinity;
	for (const p of sorted) {
		const prev = out[out.length - 1];
		if (prev && Math.abs(prev.avgCostUsd - p.avgCostUsd) < 1e-9) {
			if (p.accuracyPct > prev.accuracyPct) {
				out[out.length - 1] = p;
				bestAcc = Math.max(bestAcc, p.accuracyPct);
			}
			continue;
		}
		if (p.accuracyPct > bestAcc + 1e-9) {
			out.push(p);
			bestAcc = p.accuracyPct;
		}
	}
	return out;
}

/** 计算公共花费区间 [cMin, cMax] 上帕累托阶梯包络线的归一化曲线下面积 AUDC ∈ [0, 100] */
export function computeAudc(points: SweepPoint[], cMin: number, cMax: number): number {
	if (cMax <= cMin) return 0;
	const frontier = extractParetoStepPoints(points);
	if (!frontier.length) return 0;

	let curX = cMin;
	let area = 0;
	let curAcc = 0;
	for (const p of frontier) {
		if (p.avgCostUsd <= cMin + 1e-12) curAcc = Math.max(curAcc, p.accuracyPct);
	}

	for (const p of frontier) {
		if (p.avgCostUsd <= cMin) continue;
		if (p.avgCostUsd >= cMax) break;
		area += curAcc * (p.avgCostUsd - curX);
		curX = p.avgCostUsd;
		curAcc = Math.max(curAcc, p.accuracyPct);
	}
	area += curAcc * (cMax - curX);
	return Number((area / (cMax - cMin)).toFixed(4));
}

export type CodingRouteTier = "fast_path" | "fast_path_blind_review" | "full_orchestration";
export type CodingRouteBudgetMode = "economy" | "balanced" | "quality";

export interface CodingRouteRecommendation {
	route: CodingRouteTier;
	complexityScore: number;
	egoFeatures: {
		egoSizeRatio: number;
		egoEdgeDensity: number;
		egoMaxInDegreeRatio: number;
		egoModuleSpread: number;
		egoTestCoupling: number;
		seedMatchRatio: number;
	};
	astProbe: {
		probeCyclomaticDensity: number;
		probeMaxNestingNorm: number;
		probeSymbolMatchPrecision: number;
		probeTracebackSignal: number;
		probeAvgFuncLenNorm: number;
		probeSeedLocAmbiguity: number;
	};
	riskSignals: string[];
	reasons: string[];
}

/** 零 Token 尺度不变 1-hop Ego-Graph + AST 探针编码路由器：在不调用任何 LLM 的前提下判断单跳快路 / 轻量盲审 / 全量多 Agent 编排 */
export function recommendCodingRoute(
	repoDir: string,
	prompt: string,
	options?: { budgetMode?: CodingRouteBudgetMode; prebuiltMap?: RepoMapResult },
): CodingRouteRecommendation {
	const g = extractGraphComplexity(repoDir, prompt, options?.prebuiltMap);
	const mode: CodingRouteBudgetMode = options?.budgetMode ?? "balanced";
	const totalFilesSafe = Math.max(1, g.totalFiles);

	const egoSizeRatio = Math.min(1, Math.max(0, g.egoSizeRatio ?? 0));
	const egoEdgeDensity = Math.min(1, Math.max(0, g.egoEdgeDensity ?? 0));
	const egoMaxInDegreeRatio = Math.min(1, Math.max(0, g.egoMaxInDegreeRatio ?? 0));
	const egoModuleSpread = Math.min(1, Math.max(0, g.egoModuleSpread ?? 0));
	const egoTestCoupling = g.egoTestCoupling ?? (g.hasExistingTests ? 1 : 0);
	const seedMatchRatio = Math.min(1, Math.max(0, (g.localizedSeedCount ?? g.mentionedFiles.length) / totalFilesSafe));

	const probeCyclomaticDensity = Math.min(1, Math.max(0, g.probeCyclomaticDensity ?? 0));
	const probeMaxNestingNorm = Math.min(1, Math.max(0, g.probeMaxNestingNorm ?? 0));
	const probeSymbolMatchPrecision = Math.min(1, Math.max(0, g.probeSymbolMatchPrecision ?? 0));
	const probeTracebackSignal = Math.min(1, Math.max(0, g.probeTracebackSignal ?? 0));
	const probeAvgFuncLenNorm = Math.min(1, Math.max(0, g.probeAvgFuncLenNorm ?? 0));
	const probeSeedLocAmbiguity = Math.min(1, Math.max(0, g.probeSeedLocAmbiguity ?? 1));

	const multiModule = g.distinctModules > 1 || g.mentionedFiles.length >= 3;
	const hasProtected = g.riskSignals.includes("protected-scope-or-compat");
	const hasHighInvariant = g.riskSignals.includes("high-invariant-density");
	const hasLocalizedFix = g.riskSignals.includes("localized-edit-constraint");

	const probeRisk =
		0.45 * probeCyclomaticDensity +
		0.35 * probeMaxNestingNorm +
		0.20 * probeSeedLocAmbiguity;
	const structuralRisk =
		0.24 * egoEdgeDensity +
		0.20 * egoMaxInDegreeRatio +
		0.20 * (multiModule ? egoModuleSpread : 0) +
		0.20 * egoTestCoupling +
		0.16 * probeRisk;
	const rawCombined =
		0.55 * g.complexityScore +
		0.45 * structuralRisk +
		(hasProtected ? 0.14 : 0) +
		(hasHighInvariant ? 0.12 : 0) +
		(g.mentionedFiles.length >= 3 ? 0.10 : 0) -
		(hasLocalizedFix && !multiModule && egoTestCoupling === 0 && !hasProtected ? 0.10 : 0);
	const complexityScore = Number(Math.min(1, Math.max(0, rawCombined)).toFixed(4));

	const thresholds: Record<CodingRouteBudgetMode, { review: number; full: number }> = {
		economy: { review: 0.38, full: 0.66 },
		balanced: { review: 0.25, full: 0.50 },
		quality: { review: 0.16, full: 0.38 },
	};
	const t = thresholds[mode];

	let route: CodingRouteTier;
	const reasons: string[] = [];
	if (complexityScore >= t.full || (multiModule && hasProtected && hasHighInvariant && mode !== "economy")) {
		route = "full_orchestration";
		reasons.push(`综合结构风险 ${complexityScore.toFixed(2)} >= ${mode} 编排阈值 ${t.full.toFixed(2)}`);
	} else if (complexityScore >= t.review || (egoTestCoupling === 1 && (mode === "quality" || (!hasLocalizedFix && multiModule)))) {
		route = "fast_path_blind_review";
		reasons.push(
			egoTestCoupling === 1
				? `局部子图耦合既有测试且风险分 ${complexityScore.toFixed(2)} 达到轻量盲审门槛`
				: `综合结构风险 ${complexityScore.toFixed(2)} >= ${mode} 盲审阈值 ${t.review.toFixed(2)}`,
		);
	} else {
		route = "fast_path";
		reasons.push(`低耦合局部任务（风险分 ${complexityScore.toFixed(2)} < ${t.review.toFixed(2)}），可走免编排单跳快路`);
	}
	if (multiModule) reasons.push(`涉及 ${g.distinctModules} 个目录/模块（egoModuleSpread=${egoModuleSpread.toFixed(2)}）`);
	if (probeCyclomaticDensity >= 0.45 || probeMaxNestingNorm >= 0.45) {
		reasons.push(`AST 控制流密度较高（branch=${probeCyclomaticDensity.toFixed(2)}, nesting=${probeMaxNestingNorm.toFixed(2)}）`);
	}
	if (hasProtected) reasons.push("命中受保护范围或兼容性约束");
	if (hasHighInvariant) reasons.push("包含多不变量/并发/集成约束");

	return {
		route,
		complexityScore,
		egoFeatures: {
			egoSizeRatio: Number(egoSizeRatio.toFixed(4)),
			egoEdgeDensity: Number(egoEdgeDensity.toFixed(4)),
			egoMaxInDegreeRatio: Number(egoMaxInDegreeRatio.toFixed(4)),
			egoModuleSpread: Number(egoModuleSpread.toFixed(4)),
			egoTestCoupling,
			seedMatchRatio: Number(seedMatchRatio.toFixed(4)),
		},
		astProbe: {
			probeCyclomaticDensity: Number(probeCyclomaticDensity.toFixed(4)),
			probeMaxNestingNorm: Number(probeMaxNestingNorm.toFixed(4)),
			probeSymbolMatchPrecision: Number(probeSymbolMatchPrecision.toFixed(4)),
			probeTracebackSignal: Number(probeTracebackSignal.toFixed(4)),
			probeAvgFuncLenNorm: Number(probeAvgFuncLenNorm.toFixed(4)),
			probeSeedLocAmbiguity: Number(probeSeedLocAmbiguity.toFixed(4)),
		},
		riskSignals: g.riskSignals,
		reasons,
	};
}
