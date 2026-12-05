// 静态代码依赖图复杂度路由器（Direction B）单元测试：验证单调性、决定性与阈值档位切换。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractGraphComplexity, routeByRepoGraph } from "../src/complexity-router.ts";

const root = mkdtempSync(join(tmpdir(), "lemma-complexity-router-"));
try {
	// 1. 孤立单文件修复仓：图拓扑无耦合、无测试目录、局部修改
	const simpleRepo = join(root, "simple");
	mkdirSync(join(simpleRepo, "src"), { recursive: true });
	writeFileSync(join(simpleRepo, "src", "slug.ts"), "export function slugify(s: string) { return s.trim(); }\n");
	const simpleFeatures = extractGraphComplexity(
		simpleRepo,
		"修复 src/slug.ts 中的 slugify 函数边界：转小写并去掉多余连字符。仅修改 src/slug.ts。",
	);
	const simpleRoute = routeByRepoGraph(simpleFeatures);
	assert.equal(simpleFeatures.totalFiles, 1);
	assert.equal(simpleFeatures.totalEdges, 0);
	assert.equal(simpleRoute.tier, "fast-path", `孤立单文件应命中 fast-path，实际为 ${simpleRoute.tier} (score=${simpleFeatures.complexityScore})`);

	// 2. 跨模块耦合 + 已有测试 + 保护约束仓：图复杂度显著升高并路由到 multi-agent
	const coupledRepo = join(root, "coupled");
	mkdirSync(join(coupledRepo, "src", "core"), { recursive: true });
	mkdirSync(join(coupledRepo, "test"), { recursive: true });
	writeFileSync(join(coupledRepo, "src", "core", "ledger.ts"), "export function applyEntry(x: number) { return x; }\n");
	writeFileSync(join(coupledRepo, "src", "service.ts"), "import { applyEntry } from './core/ledger.ts';\nexport const run = () => applyEntry(1);\n");
	writeFileSync(join(coupledRepo, "test", "ledger.test.ts"), "import { applyEntry } from '../src/core/ledger.ts';\nconsole.log(applyEntry(2));\n");
	const coupledFeatures = extractGraphComplexity(
		coupledRepo,
		"升级 src/core/ledger.ts 支持幂等与并发事务回滚；在 test/integration.test.ts 新增集成测试；禁止修改已有 test/ledger.test.ts。",
	);
	const coupledRoute = routeByRepoGraph(coupledFeatures);
	assert.ok(coupledFeatures.totalEdges >= 2, `应检测到至少 2 条依赖边（实际=${coupledFeatures.totalEdges}）`);
	assert.ok(coupledFeatures.maxInDegree >= 2, `被多模块引用的核心文件入度 >= 2（实际=${coupledFeatures.maxInDegree}）`);
	assert.ok(coupledFeatures.complexityScore > simpleFeatures.complexityScore, "耦合多模块仓复杂度分数必须严格高于孤立单文件仓");
	assert.equal(coupledRoute.tier, "multi-agent", `高耦合高风险仓应路由到 multi-agent（实际=${coupledRoute.tier}, score=${coupledFeatures.complexityScore}）`);

	// 3. 相同输入确定性 & 阈值区间单调切换
	const repeatFeatures = extractGraphComplexity(
		coupledRepo,
		"升级 src/core/ledger.ts 支持幂等与并发事务回滚；在 test/integration.test.ts 新增集成测试；禁止修改已有 test/ledger.test.ts。",
	);
	assert.deepEqual(repeatFeatures, coupledFeatures, "图特征提取必须完全确定且零随机性");
	assert.equal(routeByRepoGraph(simpleFeatures, { tauLow: 0, tauHigh: 0.9 }).tier, "single");
	assert.throws(() => routeByRepoGraph(simpleFeatures, { tauLow: 0.7, tauHigh: 0.3 }));

	// 4. URL 伪路径屏蔽 + 无路径纯符号 Prompt 局部 Ego-Graph 检索验证
	const symOnly = extractGraphComplexity(
		coupledRepo,
		"See https://stackoverflow.com/questions/tagged/immutable.js — applyEntry fails on concurrent rollback.",
	);
	assert.deepEqual(symOnly.mentionedFiles, [], "外部 URL 不得污染 mentionedFiles");
	assert.ok((symOnly.localizedSeedCount ?? 0) >= 1, "纯符号描述应通过 IDF 定位到 ledger.ts 种子文件");
	assert.ok((symOnly.egoNodeCount ?? 0) >= 2, "1-hop Ego-Graph 应自动扩展到直接引用它的 service/test");
	assert.ok((symOnly.egoSizeRatio ?? 0) > 0 && (symOnly.egoSizeRatio ?? 0) <= 1);
	assert.ok((symOnly.egoEdgeDensity ?? 0) >= 0 && (symOnly.egoEdgeDensity ?? 0) <= 1);
	assert.ok((symOnly.egoMaxInDegreeRatio ?? 0) >= 0 && (symOnly.egoMaxInDegreeRatio ?? 0) <= 1);
	assert.ok((symOnly.egoModuleSpread ?? 0) > 0 && (symOnly.egoModuleSpread ?? 0) <= 1);

	// 5. V3 首轮只读 AST 与控制流/Python 缩进/Traceback 探针验证
	const complexTsRepo = join(root, "complex-ts");
	mkdirSync(join(complexTsRepo, "src"), { recursive: true });
	writeFileSync(
		join(complexTsRepo, "src", "engine.ts"),
		[
			"export function dispatchState(mode: string, retries: number, items: number[]): number {",
			"  let acc = 0;",
			"  for (const x of items) {",
			"    if (mode === 'strict' && x > 0) {",
			"      if (retries > 0 || x > 10) {",
			"        try {",
			"          acc += x > 5 ? x : 1;",
			"        } catch (err) {",
			"          if (err) acc -= 1;",
			"        }",
			"      }",
			"    } else if (mode === 'fast') {",
			"      acc += x;",
			"    }",
			"  }",
			"  return acc;",
			"}",
		].join("\n"),
	);
	const tsProbe = extractGraphComplexity(
		complexTsRepo,
		"TypeError in src/engine.ts when calling `dispatchState` with retries > 0:\n```ts\ndispatchState('strict', 1, [2, 8]);\n```",
	);
	assert.ok((tsProbe.probeCyclomaticDensity ?? 0) > 0.3, `复杂分支 TS 函数应识别较高圈复杂度密度（实际=${tsProbe.probeCyclomaticDensity}）`);
	assert.ok((tsProbe.probeMaxNestingNorm ?? 0) >= 0.5, `深层嵌套 TS 应识别高嵌套深度（实际=${tsProbe.probeMaxNestingNorm}）`);
	assert.ok((tsProbe.probeSymbolMatchPrecision ?? 0) > 0, `Prompt 里的 dispatchState 应精确命中种子文件中的函数定义（实际=${tsProbe.probeSymbolMatchPrecision}）`);
	assert.equal(tsProbe.probeTracebackSignal, 1, "命中源码文件路径的报错/复现代码块应标记 probeTracebackSignal=1");
	assert.ok((tsProbe.probeSeedLocAmbiguity ?? 1) === 0, "唯一确定种子文件的定位歧义度应为 0");

	const pyRepo = join(root, "py-repo");
	mkdirSync(join(pyRepo, "pkg"), { recursive: true });
	writeFileSync(
		join(pyRepo, "pkg", "solver.py"),
		[
			"def solve_expr(tokens, strict=False):",
			"    total = 0",
			"    for tok in tokens:",
			"        if tok is not None:",
			"            if strict and tok > 0:",
			"                while tok > 1:",
			"                    tok -= 1",
			"                    total += 1",
			"            elif tok < 0:",
			"                total -= 1",
			"    return total",
		].join("\n"),
	);
	const pyProbe = extractGraphComplexity(
		pyRepo,
		"Traceback (most recent call last):\n  File \"pkg/solver.py\", line 5, in solve_expr\nValueError: bad token in `solve_expr`",
	);
	assert.ok((pyProbe.probeCyclomaticDensity ?? 0) > 0.3, `Python 控制流分支密度应 > 0.3（实际=${pyProbe.probeCyclomaticDensity}）`);
	assert.ok((pyProbe.probeMaxNestingNorm ?? 0) >= 0.5, `Python 深层缩进应映射到嵌套深度 >= 0.5（实际=${pyProbe.probeMaxNestingNorm}）`);
	assert.equal(pyProbe.probeTracebackSignal, 1, "Python Traceback 命中 pkg/solver.py 应返回 1");
	for (const val of [
		pyProbe.probeCyclomaticDensity,
		pyProbe.probeMaxNestingNorm,
		pyProbe.probeSymbolMatchPrecision,
		pyProbe.probeTracebackSignal,
		pyProbe.probeAvgFuncLenNorm,
		pyProbe.probeSeedLocAmbiguity,
	]) {
		assert.ok(val !== undefined && val >= 0 && val <= 1, `全部 V3 AST 探针特征必须有界于 [0, 1]，实际=${val}`);
	}

	console.log("静态依赖图复杂度路由器测试通过 ✅");
} finally {
	rmSync(root, { recursive: true, force: true });
}
