// Repo Map（结构化仓库代码地图）单元测试与工具集成测试：
// 验证多语言符号提取、.gitignore/noise 跳过、导入入度排序、focus 收窄、Token 预算截断、越界/符号链接隔离与在线工具调用。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { buildRepoMap, clearRepoMapCache } from "../src/repo-map.ts";
import { check, fauxOrchestrator, testConfig, toolResults } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;

// ---- 1. 纯函数构建：跨语言符号提取 + 依赖中心度排序 + .gitignore 过滤 ----
const tmpRoot = mkdtempSync(join(tmpdir(), "pi-repomap-"));
const outsideSecret = mkdtempSync(join(tmpdir(), "pi-repomap-secret-"));
try {
	writeFileSync(join(outsideSecret, "leak.ts"), "export const TOP_SECRET_KEY = 'do-not-read';\n");

	mkdirSync(join(tmpRoot, "src", "core"), { recursive: true });
	mkdirSync(join(tmpRoot, "src", "features"), { recursive: true });
	mkdirSync(join(tmpRoot, "py"), { recursive: true });
	mkdirSync(join(tmpRoot, "go"), { recursive: true });
	mkdirSync(join(tmpRoot, "rs"), { recursive: true });
	mkdirSync(join(tmpRoot, "node_modules", "pkg"), { recursive: true });
	mkdirSync(join(tmpRoot, "dist"), { recursive: true });
	mkdirSync(join(tmpRoot, "ignored_cache"), { recursive: true });

	writeFileSync(join(tmpRoot, ".gitignore"), "ignored_cache/\n*.generated.ts\n");
	// 单独测试 @npmcli/template-oss 风格的 "/* + !/allow/" 白名单 .gitignore
	const negRoot = join(tmpRoot, "neg_gitignore_repo");
	mkdirSync(join(negRoot, "ranges"), { recursive: true });
	mkdirSync(join(negRoot, "secret"), { recursive: true });
	writeFileSync(join(negRoot, ".gitignore"), "/*\n!/ranges/\n!/index.js\n");
	writeFileSync(join(negRoot, "index.js"), "export * from './ranges/sub.js';\n");
	writeFileSync(join(negRoot, "ranges", "sub.js"), "export function negAllowed() { return 1; }\n");
	writeFileSync(join(negRoot, "secret", "hidden.js"), "export function shouldStayIgnored() { return 0; }\n");
	const negMap = buildRepoMap(negRoot);
	check(
		negMap.files.some((f) => f.path === "index.js") &&
			negMap.files.some((f) => f.path === "ranges/sub.js") &&
			!negMap.files.some((f) => f.path.includes("secret")),
		"RepoMap 正确支持 /* + !/allow/ 反向放行规则，不再将 template-oss 仓误判为 0 文件",
	);
	rmSync(negRoot, { recursive: true, force: true });
	writeFileSync(join(tmpRoot, "node_modules", "pkg", "index.ts"), "export const vendor = 1;\n");
	writeFileSync(join(tmpRoot, "dist", "bundle.js"), "export function compiled() {}\n");
	writeFileSync(join(tmpRoot, "ignored_cache", "cache.ts"), "export const cached = 1;\n");
	writeFileSync(join(tmpRoot, "src", "auto.generated.ts"), "export const gen = 1;\n");

	// 核心被引用文件（inDegree = 2）
	writeFileSync(
		join(tmpRoot, "src", "core", "engine.ts"),
		[
			"export interface EngineConfig { retries: number; }",
			"export class CoreEngine {",
			"  runTask(id: string): boolean {",
			"    return Boolean(id);",
			"  }",
			"}",
			"export function createEngine(cfg: EngineConfig): CoreEngine {",
			"  const innerClosure = () => cfg.retries;",
			"  if (innerClosure() < 0) return new CoreEngine();",
			"  return new CoreEngine();",
			"}",
		].join("\n"),
	);

	// 创建被多个测试引用但属于 test/ 的辅助文件，验证未指定 focus 时不抢占核心 src/ 文件排位
	mkdirSync(join(tmpRoot, "test"), { recursive: true });
	writeFileSync(join(tmpRoot, "test", "helper.ts"), "export function testFixture() { return 1; }\n");
	for (let i = 0; i < 4; i++) {
		writeFileSync(
			join(tmpRoot, "test", `case_${i}.test.ts`),
			`import { testFixture } from "./helper.ts";\nimport { createEngine } from "../src/core/engine.ts";\nexport function runCase${i}() { return testFixture() + (createEngine({ retries: 1 }) ? 1 : 0); }\n`,
		);
	}

	// 两个业务文件导入 src/core/engine.ts
	writeFileSync(
		join(tmpRoot, "src", "features", "alpha.js"),
		[
			'import { createEngine } from "../core/engine.ts";',
			"export function runAlpha() { return createEngine({ retries: 1 }); }",
		].join("\n"),
	);
	writeFileSync(
		join(tmpRoot, "src", "features", "beta.ts"),
		[
			'import { CoreEngine } from "../core/engine.js";',
			"export const betaRunner = (e: CoreEngine) => e.runTask('beta');",
		].join("\n"),
	);

	// 多语言样本：Python / Go / Rust
	writeFileSync(
		join(tmpRoot, "py", "worker.py"),
		["class WorkerPool:", "    def dispatch(self, job_id: str) -> bool:", "        return True", "", "def build_pool(size: int):", "    return WorkerPool()"].join("\n"),
	);
	writeFileSync(
		join(tmpRoot, "go", "server.go"),
		["package main", "type Router struct { Port int }", "func StartServer(r *Router) error { return nil }"].join("\n"),
	);
	writeFileSync(
		join(tmpRoot, "rs", "lib.rs"),
		["pub struct Planner { pub limit: usize }", "pub fn plan_steps(limit: usize) -> Planner { Planner { limit } }"].join("\n"),
	);

	// 尝试创建符号链接目录（Windows 无管理员权限可能返回 EPERM，兼容跳过符号链接创建）
	try {
		symlinkSync(outsideSecret, join(tmpRoot, "src", "symlink_escape"), "junction");
	} catch {
		// ignore EPERM on unprivileged Windows hosts
	}

	const fullMap = buildRepoMap(tmpRoot);
	const mappedPaths = fullMap.files.map((f) => f.path);

	check(
		!mappedPaths.some((p) => p.includes("node_modules") || p.includes("dist") || p.includes("ignored_cache") || p.includes("auto.generated.ts") || p.includes("symlink_escape") || p.includes("leak.ts")),
		"RepoMap 自动跳过 node_modules / dist / .gitignore 与符号链接目录",
	);
	check(fullMap.files[0]?.path === "src/core/engine.ts" && fullMap.files[0]!.inDegree >= 2, `被多模块引用的核心文件排在首位（实际首位=${fullMap.files[0]?.path}, inDegree=${fullMap.files[0]?.inDegree}）`);
	check(
		fullMap.text.includes("export interface EngineConfig") && fullMap.text.includes("export class CoreEngine") && fullMap.text.includes("runTask(id: string): boolean"),
		"TS 类/接口/方法/导出函数签名均被正确提取",
	);
	check(!fullMap.text.includes("innerClosure"), "RepoMap 不提取函数内部局部闭包声明，保持符号高信噪比");
	check(fullMap.files[0]?.path === "src/core/engine.ts", "未指定 focus 时 test/ 辅助文件降权，不抢占 src/ 核心骨架首页排位");
	const srcOnly = buildRepoMap(tmpRoot, { focus: "src" });
	check(!srcOnly.files.some((f) => f.path.startsWith("test/")), "focus=src 严格排除引用了 src 的 test/ 测试文件");
	check(fullMap.text.includes("export function runAlpha"), "JS 导出函数被提取");
	check(fullMap.text.includes("class WorkerPool") && fullMap.text.includes("def build_pool(size: int)"), "Python 类与函数签名被提取");
	check(fullMap.text.includes("type Router struct") && fullMap.text.includes("func StartServer(r *Router) error"), "Go struct 与 func 签名被提取");
	check(fullMap.text.includes("pub struct Planner") && fullMap.text.includes("pub fn plan_steps(limit: usize) -> Planner"), "Rust pub struct 与 pub fn 签名被提取");

	// ---- 2. focus 目录过滤 & 紧缩 Token 预算截断 ----
	const pyOnly = buildRepoMap(tmpRoot, { focus: "py" });
	check(pyOnly.files.length === 1 && pyOnly.files[0]?.path === "py/worker.py" && pyOnly.text.includes("focus=py"), "focus=py 仅保留目标子目录文件并标注 focus");

	// 生成大量文件测试紧缩预算截断
	mkdirSync(join(tmpRoot, "bulk"), { recursive: true });
	for (let i = 0; i < 35; i++) {
		writeFileSync(join(tmpRoot, "bulk", `mod_${i}.ts`), `export function bulkHandler${i}(input: string): number { return input.length + ${i}; }\n`);
	}
	const tight = buildRepoMap(tmpRoot, { maxTokens: 200 });
	check(tight.estimatedTokens <= 240 && tight.shownFiles < tight.totalFiles && tight.text.includes("受预算限制，仅展示高优先级前"), `maxTokens=200 严格控制输出体积并附截断提示（tokens=${tight.estimatedTokens}, shown=${tight.shownFiles}/${tight.totalFiles}）`);

	// ---- 3. 越界路径拒绝 ----
	let escapeThrown = false;
	try {
		buildRepoMap(tmpRoot, { focus: "../" });
	} catch {
		escapeThrown = true;
	}
	check(escapeThrown, "buildRepoMap 严格拒绝 ../ 越界 focus 路径");
} finally {
	rmSync(tmpRoot, { recursive: true, force: true });
	rmSync(outsideSecret, { recursive: true, force: true });
}

// ---- 4. 在线工具集成验证：总控真实调用 repo_map 读取工作区并拦截越界 ----
const cfg = testConfig();
const repo = cfg.workdir;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true }).trim();
mkdirSync(join(repo, "lib"), { recursive: true });
writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.sqlite*\ncalls.jsonl\nworktrees/\n");
writeFileSync(join(repo, "lib", "math.ts"), "export function addNumbers(a: number, b: number): number { return a + b; }\n");
writeFileSync(join(repo, "index.ts"), 'import { addNumbers } from "./lib/math.ts";\nexport function runMain() { return addNumbers(1, 2); }\n');
git("init", "-q");
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");

const orch = fauxOrchestrator();
const app = await openApp(cfg, orch, context);
let repoMapOut = "";
let repoMapEscapeErr = false;
let repoMapDone = false;
orch.faux.setResponses([
	() =>
		fauxAssistantMessage(
			[
				fauxToolCall("repo_map", { max_tokens: 1200 }, { id: "rm-1" }),
				fauxToolCall("repo_map", { focus: "../outside" }, { id: "rm-2" }),
			],
			{ stopReason: "toolUse" },
		),
	(ctx: any) => {
		const res = toolResults(ctx);
		repoMapOut = res[0]?.text ?? "";
		repoMapEscapeErr = !!res[1]?.isError && (res[1]?.text ?? "").includes("工作目录之外");
		repoMapDone = true;
		return fauxAssistantMessage(fauxText("REPO_MAP_DONE"));
	},
]);
const handle = await app.root.submit({ type: "input", content: "生成代码地图" }, context);
const out = await handle.wait(context);
check(repoMapOut.includes("lib/math.ts") && repoMapOut.includes("export function addNumbers") && repoMapOut.includes("被引用:1"), "总控调用 repo_map 工具真实返回跨文件符号与入度");
check(repoMapEscapeErr, "repo_map 工具通过 pathRefusal 严格拦截 ../outside 越界查询");
check(out.status === "done" && repoMapDone && app.changes.list().length === 0, "repo_map 工具全程只读，0 派工、0 worktree 创建");

// ---- 5. RepoMap Commit + 脏工作区 mtime 缓存命中与立即失效验证 ----
clearRepoMapCache();
const c1 = buildRepoMap(repo);
const c2 = buildRepoMap(repo);
check(c1 === c2, "未变更 Git 仓库连续调用 buildRepoMap() 直接命中内存缓存（返回同一对象）");

writeFileSync(join(repo, "lib", "math.ts"), "export function addNumbers(a: number, b: number): number { return a + b + 1; }\nexport function mulNumbers(a: number, b: number): number { return a * b; }\n");
const c3 = buildRepoMap(repo);
check(c3 !== c2 && c3.text.includes("mulNumbers"), "工作区首次改动后缓存立即失效并提取最新符号");

// 同一脏文件再次原地修改（保持相同的 porcelain 状态行 " M lib/math.ts"）也必须立即失效
writeFileSync(join(repo, "lib", "math.ts"), "export function addNumbers(a: number, b: number): number { return a + b + 200; }\nexport function subNumbersExact(a: number, b: number): number { return a - b; }\n");
const c4 = buildRepoMap(repo);
check(c4 !== c3 && c4.text.includes("subNumbersExact"), "同一已修改文件再次原地变更时通过 mtime+size 立即失效缓存");

const c5 = buildRepoMap(repo, { noCache: true });
check(c5 !== c4, "显式传 noCache:true 时强制绕过缓存重新扫描");

console.log("\n结构化 Repo Map 测试全部通过 ✅");
