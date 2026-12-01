// 阶段 C 测试：TS/JS 精准词法与结构感知（防注释/字符串误命中、export * 重导出边、跨行签名、模板插值）
// + Monorepo 工作区（pnpm/npm/Cargo/go.work）与子包定向诊断检查。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { detectDiagnosticChecks, detectMonorepoInfo, detectRepoToolingHint } from "../src/code-tools.ts";
import { buildRepoMap } from "../src/repo-map.ts";
import { extractTsAstSummary, findTsSymbolMatches } from "../src/ts-ast.ts";
import { check, fauxOrchestrator, testConfig, toolResults } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;
const workRoot = mkdtempSync(join(tmpdir(), "lemma-stage-c-"));

try {
	// ---- 1. ts-ast：注释/字符串过滤 + 模板插值识别 + 跨行泛型签名 + export * 重导出边 ----
	const sampleTs = [
		"// dispatchTask should NOT match inside single-line comment",
		'/* multi-line comment with dispatchTask and import("./fake.ts") */',
		'import { realDep } from "./real-dep.ts";',
		'export * from "./reexported.ts";',
		'export { helperA } from "./helper-a.ts";',
		"",
		"export async function dispatchTask<T extends Record<string, unknown>>(",
		"  taskId: string,",
		"  payload: T,",
		"): Promise<string> {",
		'  const msg = "dispatchTask literal should be ignored";',
		"  const tpl = `prefix ${realDep(payload)} suffix`;",
		"  return msg + tpl + taskId;",
		"}",
	].join("\n");

	const ast = extractTsAstSummary("src/sample.ts", sampleTs);
	assert.deepEqual(ast.imports, ["./real-dep.ts", "./reexported.ts", "./helper-a.ts"], "准确追踪 import 与 export */{} 重导出并忽略注释内伪 import");
	assert(ast.symbols.some((s) => s.includes("export async function dispatchTask<T") && s.includes("Promise<string>")), "跨行泛型函数签名应完整拼接提取");

	const dispatchHits = findTsSymbolMatches("src/sample.ts", sampleTs, "dispatchTask");
	assert.equal(dispatchHits.length, 1, "dispatchTask 只应命中真实函数定义行，注释与双引号字符串均零误报");
	assert.equal(dispatchHits[0]?.isDef, true);
	assert.equal(dispatchHits[0]?.line, 7);

	const tplHits = findTsSymbolMatches("src/sample.ts", sampleTs, "realDep");
	assert.equal(tplHits.length, 2, "realDep 应命中 import 行与 `${realDep(payload)}` 模板插值行");
	check(true, "ts-ast 词法屏蔽注释/字符串、保留模板插值、跨行签名与重导出边解析通过");

	// ---- 2. Monorepo 工作区与子包定向诊断 ----
	const monoDir = join(workRoot, "pnpm-mono");
	mkdirSync(join(monoDir, "packages", "core", "src"), { recursive: true });
	mkdirSync(join(monoDir, "packages", "web", "src"), { recursive: true });
	writeFileSync(join(monoDir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n", "utf8");
	writeFileSync(join(monoDir, "package.json"), JSON.stringify({ name: "root", private: true, type: "module" }), "utf8");
	writeFileSync(join(monoDir, "packages", "core", "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }), "utf8");
	writeFileSync(join(monoDir, "packages", "core", "src", "index.ts"), 'export * from "./math.ts";\n', "utf8");
	writeFileSync(join(monoDir, "packages", "core", "src", "math.ts"), "export function sumAll(nums: number[]): number { return nums.reduce((a, b) => a + b, 0); }\n", "utf8");
	writeFileSync(join(monoDir, "packages", "web", "src", "app.ts"), 'import { sumAll } from "../../core/src/index.ts";\nexport const total = sumAll([1, 2]);\n', "utf8");
	// 如果没有本地 typescript 二进制，建占位使 detectDiagnosticChecks 识别 tsconfig
	mkdirSync(join(monoDir, "node_modules", "typescript", "bin"), { recursive: true });
	writeFileSync(join(monoDir, "node_modules", "typescript", "bin", "tsc"), "// stub tsc\n", "utf8");

	const monoInfo = detectMonorepoInfo(monoDir);
	assert.equal(monoInfo?.kind, "pnpm");
	assert.deepEqual(monoInfo?.packages, ["packages/core", "packages/web"]);

	const hint = detectRepoToolingHint(monoDir);
	assert(hint?.includes("monorepo[pnpm]") && hint.includes("2 pkgs") && hint.includes("packages/core"), `Tooling hint 应含 Monorepo 子包列表，实际：${hint}`);

	const subChecks = detectDiagnosticChecks(monoDir, "packages/core");
	assert.equal(subChecks.length, 1);
	assert(subChecks[0]!.label.includes("packages/core") && subChecks[0]!.args.includes("-p"));

	// 验证 repo_map 通过 export * from 边将 packages/core/src/math.ts 的入度与桶权重识别到位
	const monoMap = buildRepoMap(monoDir);
	const mathNode = monoMap.files.find((f) => f.path === "packages/core/src/math.ts");
	assert(mathNode && mathNode.inDegree >= 1, `export * from 重导出目标应获得真实 inDegree >= 1，实际=${mathNode?.inDegree}`);

	// npm workspaces / Cargo / go.work 识别
	const npmMono = join(workRoot, "npm-mono");
	mkdirSync(join(npmMono, "apps", "cli"), { recursive: true });
	writeFileSync(join(npmMono, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }), "utf8");
	assert.deepEqual(detectMonorepoInfo(npmMono), { kind: "npm", packages: ["apps/cli"] });

	const cargoMono = join(workRoot, "cargo-mono");
	mkdirSync(join(cargoMono, "crates", "engine"), { recursive: true });
	writeFileSync(join(cargoMono, "Cargo.toml"), '[workspace]\nmembers = ["crates/*"]\n', "utf8");
	assert.deepEqual(detectMonorepoInfo(cargoMono), { kind: "cargo", packages: ["crates/engine"] });

	check(true, "Monorepo 工作区（pnpm / npm / Cargo）识别、Tooling Hint 与子包定向诊断检测通过");

	// ---- 3. 在线 find_symbol 集成验证：总控调用时不被注释和字符串误导 ----
	const cfg = testConfig(join(workRoot, "live-repo"));
	const repo = cfg.workdir;
	mkdirSync(repo, { recursive: true });
	writeFileSync(join(repo, ".gitignore"), "*.sqlite*\nworktrees/\n.pi-agent/\n");
	writeFileSync(
		join(repo, "target.ts"),
		[
			"// targetFn only mentioned in comment",
			'export const DOC = "targetFn inside string";',
			"export function targetFn(x: number): number {",
			"  return x * 2;",
			"}",
			"export const doubled = targetFn(21);",
		].join("\n"),
	);
	execFileSync("git", ["-C", repo, "init", "-q"], { windowsHide: true });
	execFileSync("git", ["-C", repo, "add", "-A"], { windowsHide: true });
	execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { windowsHide: true });

	const orch = fauxOrchestrator();
	const app = await openApp(cfg, orch, context);
	let findOut = "";
	orch.faux.setResponses([
		() => fauxAssistantMessage([fauxToolCall("find_symbol", { symbol: "targetFn" }, { id: "fs-ast-1" })], { stopReason: "toolUse" }),
		(ctxArg: any) => {
			findOut = toolResults(ctxArg)[0]?.text ?? "";
			return fauxAssistantMessage(fauxText("AST_FIND_DONE"));
		},
	]);
	await (await app.root.submit({ type: "input", content: "查找 targetFn" }, context)).wait(context);
	check(
		findOut.includes("target.ts:3:") &&
			findOut.includes("target.ts:6:") &&
			!findOut.includes("only mentioned in comment") &&
			!findOut.includes("inside string"),
		"在线 find_symbol 精准返回定义与引用行并过滤注释/字符串误命中",
	);
} finally {
	try {
		rmSync(workRoot, { recursive: true, force: true });
	} catch {
		// ignore Windows SQLite WAL handle lock until exit
	}
}

console.log("\n阶段 C（TS 精准词法感知与 Monorepo 支持）测试全部通过 ✅");
