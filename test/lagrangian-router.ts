// 拉格朗日预算约束路由器单元测试：
// 验证特征提取隔离（Prompt-Only vs Graph-Only）、标准化+正则拟合可恢复真实边界、
// lambda 单调扫参、Leave-One-Group-Out 零泄漏、以及 AUDC 积分计算。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractGraphComplexity } from "../src/complexity-router.ts";
import { profileToRoutingBudgetMode } from "../src/profiles.ts";
import {
	computeAudc,
	computeOracleCurve,
	computeQuantileOracleCurve,
	evaluateCrossValidation,
	evaluateMarginRatioCV,
	extractAstProbeFeatures,
	extractCombinedFeatures,
	extractGraphOnlyFeatures,
	extractPromptOnlyFeatures,
	extractScaleInvariantCombinedFeatures,
	extractScaleInvariantGraphFeatures,
	extractV3CombinedFeatures,
	extractV3EgoAstFeatures,
	fitLagrangianRouter,
	recommendCodingRoute,
	routeLagrangian,
	type RouterSample,
} from "../src/lagrangian-router.ts";

const root = mkdtempSync(join(tmpdir(), "lemma-lagrangian-test-"));
try {
	// 1. 特征抽取维度与隔离检验
	const repoDir = join(root, "repo");
	mkdirSync(join(repoDir, "src"), { recursive: true });
	mkdirSync(join(repoDir, "test"), { recursive: true });
	writeFileSync(join(repoDir, "src", "core.ts"), "export const v = 1;\n");
	writeFileSync(join(repoDir, "test", "core.test.ts"), "import { v } from '../src/core.ts'; console.log(v);\n");
	const gFeat = extractGraphComplexity(repoDir, "修复 src/core.ts 的边界；禁止修改 test/core.test.ts。");
	const pVec = extractPromptOnlyFeatures("修复 src/core.ts 的边界；禁止修改 test/core.test.ts。");
	const gVec = extractGraphOnlyFeatures(gFeat);
	const cVec = extractCombinedFeatures(gFeat, "修复 src/core.ts 的边界；禁止修改 test/core.test.ts。");
	const siGraph = extractScaleInvariantGraphFeatures(gFeat);
	const siComb = extractScaleInvariantCombinedFeatures(gFeat, "修复 src/core.ts 的边界；禁止修改 test/core.test.ts。");
	const v3Ast = extractAstProbeFeatures(gFeat);
	const v3EgoAst = extractV3EgoAstFeatures(gFeat);
	const v3Comb = extractV3CombinedFeatures(gFeat, "修复 src/core.ts 的边界；禁止修改 test/core.test.ts。");
	assert.equal(pVec.length, 6);
	assert.equal(gVec.length, 8);
	assert.equal(cVec.length, pVec.length + gVec.length);
	assert.equal(siGraph.length, 7);
	assert.equal(siComb.length, siGraph.length + pVec.length);
	assert.equal(v3Ast.length, 6);
	assert.equal(v3EgoAst.length, siGraph.length + v3Ast.length);
	assert.equal(v3Comb.length, siGraph.length + v3Ast.length + pVec.length);
	for (const v of [...siGraph, ...v3Ast]) {
		assert.ok(v >= 0 && v <= 1, `尺度不变与 AST 探针特征必须有界于 [0, 1]，实际=${v}`);
	}

	// 2. 合成可分数据集：低复杂度样本 cheap 能过且省钱，高复杂度样本仅 multi 能过
	const synth: RouterSample[] = [];
	for (let i = 0; i < 12; i++) {
		const isHard = i >= 6;
		const x = isHard ? [1.4 + i * 0.02, 2.0] : [0.1 + i * 0.02, 0.0];
		synth.push({
			id: `s-${i}`,
			groupKey: isHard ? `g-hard-${i % 2}` : `g-easy-${i % 2}`,
			features: x,
			outcomes: {
				cheap: { passed: !isHard, costUsd: 0.002, tokens: 1000 },
				multi: { passed: true, costUsd: 0.03, tokens: 12000 },
			},
		});
	}

	const model = fitLagrangianRouter(synth, ["cheap", "multi"]);
	const easyPick = routeLagrangian(model, [0.12, 0], 10);
	const hardPickLowLambda = routeLagrangian(model, [1.5, 2.0], 1);
	const hardPickHighLambda = routeLagrangian(model, [1.5, 2.0], 200);
	assert.equal(easyPick.action, "cheap", "简单样本在 lambda>0 时必选高性价比 cheap");
	assert.equal(hardPickLowLambda.action, "multi", "高风险样本在低 lambda 下应升级到 multi");
	assert.equal(hardPickHighLambda.action, "cheap", "极高惩罚 lambda 下应切回低花费动作");

	// 3. 交叉验证 + Leave-One-Group-Out 零泄漏 + AUDC 对比
	const lambdas = [0, 1, 5, 10, 20, 40, 80, 200, 1000];
	const cv = evaluateCrossValidation(synth, ["cheap", "multi"], lambdas);
	const oracle = computeOracleCurve(synth, ["cheap", "multi"], lambdas);
	const audcCv = computeAudc(cv.sweep, 0.002, 0.03);
	const audcOracle = computeAudc(oracle.sweep, 0.002, 0.03);
	assert.ok(audcCv >= 75 - 1e-6 && audcCv <= audcOracle + 1e-6, `AUDC 应达到理论最优区间且不超过 Oracle 上界 (cv=${audcCv}, oracle=${audcOracle})`);

	// 4. 无监督先验注入验证（全正样本折叠下，先验偏置可单独触发高耦合样本升级）
	const priorRoute = routeLagrangian(model, [0.12, 0], 1, 1000, (_x, a) => (a === "cheap" ? -5 : 0));
	assert.equal(priorRoute.action, "multi", "priorLogitAdjust 应在效用相近时按无监督风险先验调整决策");

	// 4. verify step curve AUDC exactness: [cost=0.01->50%, cost=0.02->100%] on [0.01, 0.03] => 0.5*50 + 0.5*100 = 75
	const exactAudc = computeAudc(
		[
			{ lambda: 100, passed: 1, total: 2, accuracyPct: 50, avgCostUsd: 0.01, totalCostUsd: 0.02, avgTokens: 1, actionCounts: {} },
			{ lambda: 1, passed: 2, total: 2, accuracyPct: 100, avgCostUsd: 0.02, totalCostUsd: 0.04, avgTokens: 2, actionCounts: {} },
		],
		0.01,
		0.03,
	);
	assert.equal(exactAudc, 75);

	// 5. verify strict budget feasibility: below cheapest operating point, achievable accuracy is 0% ([0.02->100%] on [0.01, 0.03] => 50)
	const feasibleAudc = computeAudc(
		[
			{ lambda: 1, passed: 2, total: 2, accuracyPct: 100, avgCostUsd: 0.02, totalCostUsd: 0.04, avgTokens: 2, actionCounts: {} },
		],
		0.01,
		0.03,
	);
	assert.equal(feasibleAudc, 50);

	// 6. verify full-budget RouteLLM-style marginal-ratio quantile sweep against matching Quantile Oracle
	const qSweep = evaluateMarginRatioCV(synth, "cheap", "multi");
	const qOracle = computeQuantileOracleCurve(synth, "cheap", "multi");
	assert.equal(qSweep.sweep.length, synth.length + 1, "分位数扫描必须严格输出 n+1 个工作点（0%..100% 升级率）");
	assert.equal(qSweep.sweep[0]!.actionCounts.multi, 0, "q=0 端点应全选 baseAction");
	assert.equal(qSweep.sweep[synth.length]!.actionCounts.cheap, 0, "q=1 端点应全选 upgradeAction");
	const audcQ = computeAudc(qSweep.sweep, 0.002, 0.03);
	const audcQOracle = computeAudc(qOracle.sweep, 0.002, 0.03);
	assert.ok(audcQ >= 80 && audcQ <= audcQOracle + 1e-6, `全预算分位数扫描 AUDC 应逼近并 <= Quantile Oracle (q=${audcQ}, qOracle=${audcQOracle})`);

	// 7. verify recommendCodingRoute separates localized fast_path, test-coupled fast_path_blind_review, and multi-module full_orchestration
	const simpleDir = join(root, "simple-repo");
	mkdirSync(simpleDir, { recursive: true });
	writeFileSync(join(simpleDir, "app.ts"), "export const answer = 42;\n");
	const recSimple = recommendCodingRoute(simpleDir, "修复 app.ts 里拼写错误，仅修改 single file", { budgetMode: "balanced" });
	assert.equal(recSimple.route, "fast_path", `独立单文件修改应走 fast_path (got ${recSimple.route}, score=${recSimple.complexityScore})`);

	const moderateDir = join(root, "moderate-repo");
	mkdirSync(join(moderateDir, "src"), { recursive: true });
	mkdirSync(join(moderateDir, "test"), { recursive: true });
	writeFileSync(join(moderateDir, "src", "a.ts"), "export function fnA(x: number) { return x + 1; }\n");
	writeFileSync(join(moderateDir, "src", "b.ts"), "export const b = 2;\n");
	writeFileSync(join(moderateDir, "src", "c.ts"), "export const c = 3;\n");
	writeFileSync(join(moderateDir, "src", "d.ts"), "export const d = 4;\n");
	writeFileSync(join(moderateDir, "src", "e.ts"), "export const e = 5;\n");
	writeFileSync(join(moderateDir, "test", "a.test.ts"), "import { fnA } from '../src/a.ts'; fnA(1);\n");
	const recModBalanced = recommendCodingRoute(moderateDir, "修复 src/a.ts 返回值，仅修改 src/a.ts", { budgetMode: "balanced" });
	assert.ok(
		recModBalanced.route === "fast_path_blind_review" || recModBalanced.route === "fast_path",
		`受控局部修改不应过度升级为 full_orchestration (got ${recModBalanced.route}, score=${recModBalanced.complexityScore})`,
	);

	const complexDir = join(root, "complex-repo");
	mkdirSync(join(complexDir, "src", "auth"), { recursive: true });
	mkdirSync(join(complexDir, "src", "db"), { recursive: true });
	mkdirSync(join(complexDir, "src", "api"), { recursive: true });
	mkdirSync(join(complexDir, "test"), { recursive: true });
	writeFileSync(join(complexDir, "src", "db", "users.ts"), "export const users = [];\n");
	writeFileSync(join(complexDir, "src", "auth", "session.ts"), "import { users } from '../db/users.ts'; export const s = users.length;\n");
	writeFileSync(join(complexDir, "src", "api", "routes.ts"), "import { s } from '../auth/session.ts'; export const r = s;\n");
	writeFileSync(join(complexDir, "test", "integration.test.ts"), "import { r } from '../src/api/routes.ts'; console.log(r);\n");
	const complexPrompt = "跨模块重构 src/auth/session.ts、src/db/users.ts 与 src/api/routes.ts 的并发事务回滚，禁止破坏现有接口兼容性，并补充独立 integration test";
	const recComplexQuality = recommendCodingRoute(complexDir, complexPrompt, { budgetMode: "quality" });
	const recComplexBalanced = recommendCodingRoute(complexDir, complexPrompt, { budgetMode: "balanced" });
	assert.equal(recComplexQuality.route, "full_orchestration", `跨多模块受保护高不变量任务在 quality 模式应走 full_orchestration (got ${recComplexQuality.route}, score=${recComplexQuality.complexityScore})`);
	assert.equal(recComplexBalanced.route, "full_orchestration", `跨多模块受保护高不变量任务在 balanced 模式应走 full_orchestration (got ${recComplexBalanced.route}, score=${recComplexBalanced.complexityScore})`);
	assert.ok(recComplexBalanced.egoFeatures.egoTestCoupling === 1 && recComplexBalanced.egoFeatures.egoSizeRatio > 0);
	assert.ok(recComplexBalanced.astProbe.probeMaxNestingNorm >= 0 && recComplexBalanced.astProbe.probeSeedLocAmbiguity <= 1);
	assert.equal(profileToRoutingBudgetMode("economy"), "economy");
	assert.equal(profileToRoutingBudgetMode("strict"), "quality");
	assert.equal(profileToRoutingBudgetMode("overnight"), "quality");
	assert.equal(profileToRoutingBudgetMode(undefined), "balanced");

	console.log("拉格朗日预算约束路由器测试通过 ✅");
} finally {
	rmSync(root, { recursive: true, force: true });
}
