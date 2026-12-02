// 全局项目管理、零污染外部运行库隔离与跨项目配置继承回归测试。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openApp } from "../src/app.ts";
import { Board } from "../src/board.ts";
import {
	findRepoRoot,
	globalConfigPath,
	initProjectConfig,
	ProjectCatalog,
	resolveStartupWorkspace,
} from "../src/projects.ts";
import { editSettings } from "../src/settings.ts";
import { check, fauxOrchestrator } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "lemma-projects-test-"));
const prevLemmaHome = process.env.LEMMA_HOME;
process.env.LEMMA_HOME = join(root, "lemma-home");

try {
	// 1. 准备两个干净项目仓库：repoA（普通 git 仓，含子目录）与 repoB（BoyaOS 式 Java+Vue 仓）
	const repoA = join(root, "alpha-app");
	mkdirSync(join(repoA, "packages", "core"), { recursive: true });
	spawnSync("git", ["init", "-b", "main"], { cwd: repoA, stdio: "ignore", windowsHide: true });

	const repoB = join(root, "boya-os");
	mkdirSync(join(repoB, "backend"), { recursive: true });
	mkdirSync(join(repoB, "frontend"), { recursive: true });
	spawnSync("git", ["init", "-b", "main"], { cwd: repoB, stdio: "ignore", windowsHide: true });
	writeFileSync(join(repoB, "backend", "pom.xml"), "<project/>", "utf8");
	writeFileSync(join(repoB, "frontend", "package.json"), JSON.stringify({ name: "boya-web", scripts: { build: "vite build" } }), "utf8");

	assert.equal(findRepoRoot(join(repoA, "packages", "core")), repoA, "Git 子目录自动解析回仓库根目录");
	const nonGit = join(root, "plain-folder");
	mkdirSync(nonGit, { recursive: true });
	assert.equal(findRepoRoot(nonGit), nonGit, "非 Git 目录保持原路径");

	// 2. 在空白仓库启动：零污染（不生成 repoA/data），集中存入 LEMMA_HOME/projects/
	const s1 = resolveStartupWorkspace({ cwd: join(repoA, "packages", "core") });
	assert.equal(s1.projectRoot, repoA);
	assert.equal(s1.isolatedExternally, true);
	assert.equal(s1.configPath, globalConfigPath());
	assert.ok(s1.baseConfig.storage.startsWith(join(process.env.LEMMA_HOME!, "projects")), "运行库位于 ~/.lemma/projects/");
	assert.ok(!existsSync(join(repoA, "data")), "目标仓库根目录未产生 ./data 污染");

	const orch = fauxOrchestrator();
	const appA = await openApp(s1.baseConfig, orch, BACKGROUND_CONTEXT);
	try {
		await appA.harness.commit(async (tx) => {
			const b = await tx.doc(Board);
			b.tasks["T1"] = {
				id: "T1",
				title: "验证零污染状态落盘",
				role: "编码",
				owner: "deepseek",
				status: "doing",
				deps: [],
				acceptance: "通过编译",
				notes: [],
				dispatches: [],
				changes: [],
				createdAt: 1,
				updatedAt: 1,
			};
			b.order.push("T1");
			b.updatedAt = 1;
		}, BACKGROUND_CONTEXT);
		const bSnap = await appA.harness.snapshot(Board, BACKGROUND_CONTEXT);
		appA.project.writeAssign(bSnap!);
		assert.ok(!existsSync(join(repoA, "ASSIGN.md")), "ASSIGN.md 不直接写进目标 Git 仓库污染状态");
		assert.ok(existsSync(appA.project.assignPath) && appA.project.assignPath.startsWith(process.env.LEMMA_HOME!), "ASSIGN.md 隔离存放在项目状态目录");
	} finally {
		await appA.harness.close(BACKGROUND_CONTEXT);
	}
	check(true, "零污染工作区运行库与 ASSIGN.md 隔离存储验证通过");

	// 3. 全局配置 ~/.lemma/config.json 保存后跨所有外部项目自动继承
	const draft = editSettings(globalConfigPath());
	draft.apply((raw) => {
		raw.orchestrator = { type: "openai-compatible", modelId: "global-shared-pro", baseUrl: "https://example.invalid" };
	});
	draft.save();

	const s2 = resolveStartupWorkspace({ cwd: repoB });
	assert.equal(s2.baseConfig.orchestrator.modelId, "global-shared-pro", "新项目自动继承全局 ~/.lemma/config.json 的总控配置");

	// 4. initProjectConfig 为 Java+Vue 双栈项目生成独立验收配置，同时保留全局总控继承与集中存储
	const initRes = initProjectConfig(repoB);
	assert.equal(initRes.checks, 2, "自动侦测 backend/pom.xml 与 frontend/package.json 两条验收命令");
	assert.ok(initRes.linkDirs.includes("frontend/node_modules"), "自动加入 frontend/node_modules 联接目录");
	assert.throws(() => initProjectConfig(repoB), /已存在/, "未传 --force 不覆盖既有局部配置");

	const s2WithLocal = resolveStartupWorkspace({ cwd: repoB });
	assert.equal(s2WithLocal.configPath, join(repoB, "pi-agent.config.json"));
	assert.equal(s2WithLocal.baseConfig.orchestrator.modelId, "global-shared-pro", "局部配置缺少 orchestrator 时仍合并继承全局配置");
	assert.equal(s2WithLocal.baseConfig.autonomy.enabled, true);
	assert.equal(s2WithLocal.baseConfig.autonomy.checks.length, 2);
	assert.ok(s2WithLocal.baseConfig.storage.startsWith(join(process.env.LEMMA_HOME!, "projects")), "局部配置未写 storage 时继续集中隔离存储");
	assert.ok(readFileSync(initRes.path, "utf8").includes("mvn"), "生成的配置文件包含 Maven 编译门禁");
	check(true, "全局配置继承与 /project init 混合栈侦测验证通过");

	// 5. ProjectCatalog 列表、按序号/名称/路径直达与移除
	const catalog = new ProjectCatalog();
	const list = catalog.list();
	assert.equal(list.length, 2);
	assert.equal(list[0]!.name, "boya-os", "最近打开的项目排在最前");
	assert.equal(catalog.resolve("2")?.path, repoA, "支持按序号索引解析项目");
	assert.equal(catalog.resolve("alpha-app")?.path, repoA, "支持按项目名解析项目");

	const viaArg = resolveStartupWorkspace({ cwd: nonGit, projectArg: "alpha-app", catalog });
	assert.equal(viaArg.projectRoot, repoA, "可从任意工作目录通过 --project=<名称> 切换目标项目");

	assert.ok(catalog.remove("boya-os"));
	assert.equal(catalog.list().length, 1);
	assert.ok(existsSync(repoB), "从项目目录列表移除不会删除源码目录");

	// 6. 显式 PI_AGENT_CONFIG 保持完全向后兼容，不触碰全局注册表
	const explicitCfgPath = join(nonGit, "custom.config.json");
	writeFileSync(explicitCfgPath, JSON.stringify({ workdir: ".", storage: "./local.sqlite" }), "utf8");
	const countBefore = catalog.list().length;
	const legacy = resolveStartupWorkspace({ cwd: nonGit, envConfigPath: explicitCfgPath, catalog });
	assert.equal(legacy.isolatedExternally, false);
	assert.equal(legacy.baseConfig.storage, join(nonGit, "local.sqlite"));
	assert.equal(catalog.list().length, countBefore, "显式 PI_AGENT_CONFIG 保持旧语义，不混入全局注册表");

	// 7. --config + --project 组合：复用模板配置接入外部仓库并隔离存储/剥离模板仓库 checks
	const templateCfgPath = join(repoA, "shared-template.config.json");
	writeFileSync(
		templateCfgPath,
		JSON.stringify({
			workdir: ".",
			storage: "./template.sqlite",
			autonomy: { enabled: true, maxRepairAttempts: 2, resultMaxChars: 4000, checks: [{ name: "repoA-only", command: "node", args: ["-v"] }] },
		}),
		"utf8",
	);
	const comboWs = resolveStartupWorkspace({ cwd: nonGit, envConfigPath: templateCfgPath, projectArg: repoB, catalog });
	assert.equal(comboWs.projectRoot, repoB, "--config + --project 应绑定目标仓库根目录");
	assert.equal(comboWs.baseConfig.workdir, repoB);
	assert.equal(comboWs.isolatedExternally, true, "组合启动外部仓时应自动零污染隔离到 ~/.lemma/projects/");
	assert.ok(comboWs.baseConfig.storage.startsWith(join(process.env.LEMMA_HOME!, "projects")));
	assert.ok(!comboWs.baseConfig.autonomy.checks.some((c) => c.name === "repoA-only"), "模板仓库自身的 checks 不得误带入另一个外部仓库（保留目标仓库自身 checks）");

	const repoClean = join(root, "gamma-clean");
	mkdirSync(join(repoClean, ".git"), { recursive: true });
	const comboClean = resolveStartupWorkspace({ cwd: nonGit, envConfigPath: templateCfgPath, projectArg: repoClean, catalog });
	assert.equal(comboClean.projectRoot, repoClean);
	assert.equal(comboClean.baseConfig.autonomy.checks.length, 0, "无局部配置的目标仓库也不得继承模板仓库 checks");

	// 8. /project init 对含 Playwright 浏览器测试的仓库自动避开全量 npm test
	const repoBrowser = join(root, "ky-browser-like");
	mkdirSync(join(repoBrowser, ".git"), { recursive: true });
	writeFileSync(
		join(repoBrowser, "package.json"),
		JSON.stringify({
			name: "ky-like",
			scripts: { test: "tsc && ava", "test:types": "tsc --noEmit", build: "tsc -p tsconfig.dist.json" },
			devDependencies: { playwright: "^1.50.0", ava: "^6.0.0" },
		}),
		"utf8",
	);
	const browserInit = initProjectConfig(repoBrowser);
	const browserCfgText = readFileSync(browserInit.path, "utf8");
	assert.ok(browserCfgText.includes("test:types") && browserCfgText.includes("build"), "应探测 test:types 与 build");
	assert.ok(!browserCfgText.includes('"npm-test"'), "含 Playwright 依赖时不自动写入全量 npm test 门禁");

	check(true, "全局 ProjectCatalog 管理、--config + --project 组合及浏览器测试避坑验证通过 ✅");
} finally {
	if (prevLemmaHome === undefined) delete process.env.LEMMA_HOME;
	else process.env.LEMMA_HOME = prevLemmaHome;
	rmSync(root, { recursive: true, force: true });
}
