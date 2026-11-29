// 跨会话仓库级长期记忆测试：验证存储隔离、自动修坑晋升、相关性检索裁剪与 HTTP /api/memory 控制接口。
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startAdmin } from "../src/admin.ts";
import { openApp } from "../src/app.ts";
import { createOrchestratorModel } from "../src/models.ts";
import {
	addRepoMemory,
	clearRepoMemory,
	loadRepoMemory,
	promoteLessonToRepoMemory,
	removeRepoMemory,
	repoMemoryPath,
	retrieveRepoMemory,
} from "../src/repo-memory.ts";
import { check, testConfig } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "lemma-repo-mem-"));
const fakeHome = join(root, "lemma-home");
const workdir = join(root, "sample-repo");
mkdirSync(fakeHome, { recursive: true });
mkdirSync(workdir, { recursive: true });

const prevLemmaHome = process.env.LEMMA_HOME;
process.env.LEMMA_HOME = fakeHome;

try {
	// 1) 存储路径零污染落在 LEMMA_HOME/projects/<id>/memory.json
	const memPath = repoMemoryPath(workdir);
	check(memPath.startsWith(fakeHome) && memPath.endsWith("memory.json"), "仓库记忆存放在 LEMMA_HOME 集中目录，不污染目标仓库");

	// 2) 去重、晋升与按相关性检索
	const e1 = addRepoMemory(workdir, { kind: "command", summary: "Windows PowerShell 运行 typecheck: npm run typecheck", source: "manual" });
	const e1Dup = addRepoMemory(workdir, { kind: "command", summary: "Windows PowerShell 运行 typecheck: npm run typecheck", source: "manual" });
	check(e1.id === e1Dup.id && loadRepoMemory(workdir).entries.length === 1, "同类型同内容记忆自动幂等去重，不重复堆积");

	addRepoMemory(workdir, { kind: "convention", summary: "禁止直接自动 git commit，必须由人工确认 /apply", source: "manual" });
	promoteLessonToRepoMemory(workdir, {
		key: "fix-proxy-test",
		kind: "repair",
		task: "修复 src/proxy.ts 中的 429 重试冷却逻辑",
		files: ["src/proxy.ts"],
		checks: ["npm run test:proxy"],
		repairs: 1,
		at: Date.now(),
		resolution: "改用 parseRetryAfterMs 并记录 pool 冷却时间戳",
	});

	const hit = retrieveRepoMemory(workdir, "检查 src/proxy.ts 的 test 与构建逻辑", ["src/proxy.ts"], 1000);
	check(
		hit.includes("[修坑]") && hit.includes("src/proxy.ts") && hit.includes("[约定]") && hit.includes("[命令]"),
		"retrieveRepoMemory 按文件路径、约定与检查命令相关性检索",
	);

	const clipped = retrieveRepoMemory(workdir, "检查 src/proxy.ts 的 test 与构建逻辑", ["src/proxy.ts"], 60);
	check(clipped.length <= 60, "retrieveRepoMemory 严格遵守 maxChars 预算上限");

	// 3) 按序号与 ID 删除 / 清空
	const okDel = removeRepoMemory(workdir, "1");
	check(okDel && loadRepoMemory(workdir).entries.length === 2, "支持按 1-based 序号遗忘指定记忆");
	const cleared = clearRepoMemory(workdir);
	check(cleared === 2 && loadRepoMemory(workdir).entries.length === 0, "clearRepoMemory 清空当前仓库记忆");

	// 4) HTTP /api/memory GET / POST / DELETE 与 /api/state repoMemoryCount
	const cfg = testConfig(workdir);
	cfg.autonomy = { enabled: false, maxRepairAttempts: 0, resultMaxChars: 4000, checks: [] };
	const orch = createOrchestratorModel({ type: "anthropic-compatible", modelId: "claude-sonnet-5-5", apiKeyFromClaudeSettings: false });
	const app = await openApp(cfg, orch, BACKGROUND_CONTEXT, { memory: true });
	const admin = await startAdmin({ app, config: cfg, configPath: join(root, "cfg.json"), orchestrator: orch, port: 0, context: BACKGROUND_CONTEXT });
	try {
		const badPost = await fetch(`${admin.url}/api/memory`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "invalid", summary: "x" }),
		});
		check(badPost.status === 400, "POST /api/memory 校验非法 kind 返回 400");

		const postRes = await fetch(`${admin.url}/api/memory`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "convention", summary: "API 接口保持 UTF-8 中文报错提示", files: ["src/admin.ts"] }),
		});
		const postJson = (await postRes.json()) as any;
		check(postRes.status === 200 && postJson.ok && postJson.entry?.id, "POST /api/memory 写入长期记忆成功");

		const stateRes = (await (await fetch(`${admin.url}/api/state`)).json()) as any;
		check(stateRes.repoMemoryCount === 1, "/api/state 返回 repoMemoryCount 供界面展示");

		const listJson = (await (await fetch(`${admin.url}/api/memory`)).json()) as any;
		check(Array.isArray(listJson.entries) && listJson.entries.length === 1, "GET /api/memory 返回已持久化记忆列表");

		const unguardedDel = await fetch(`${admin.url}/api/memory/${encodeURIComponent(postJson.entry.id)}`, { method: "DELETE" });
		check(unguardedDel.status === 403, "DELETE /api/memory/:id 缺少 JSON Content-Type 时被 CSRF 拦截");

		const delRes = await fetch(`${admin.url}/api/memory/${encodeURIComponent(postJson.entry.id)}`, {
			method: "DELETE",
			headers: { "content-type": "application/json" },
		});
		check(delRes.status === 200 && loadRepoMemory(workdir).entries.length === 0, "DELETE /api/memory/:id 删除记忆成功");
	} finally {
		await admin.close();
		await app.harness.close(BACKGROUND_CONTEXT);
	}

	console.log("repo-memory: all tests passed");
} finally {
	if (prevLemmaHome === undefined) delete process.env.LEMMA_HOME;
	else process.env.LEMMA_HOME = prevLemmaHome;
	rmSync(root, { recursive: true, force: true });
}
