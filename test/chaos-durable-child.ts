// chaos-durable.ts 启动的子进程：启动 integrate_changes(..., wait: true) 并在联合检查挂起期间等待强杀。
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openApp } from "../src/app.ts";
import { check, fauxOrchestrator, testConfig } from "./helpers.ts";

const workdir = process.argv[2]!;
const ctx = BACKGROUND_CONTEXT;
const cfg = testConfig(workdir);
process.env.FAKE_AGENT_WRITE = "1";
const repo = cfg.workdir;
const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", windowsHide: true }).trim();

writeFileSync(join(repo, ".gitignore"), "*.sqlite*\nworktrees/\ncalls.jsonl\n");
writeFileSync(join(repo, "base.txt"), "base\n");
git("init", "-q");
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

const checkScript = join(repo, "slow-check.mjs");
const sentinelPath = join(repo, "integration-started.txt");
function readScript() {
	return `import { writeFileSync } from "node:fs";
if (process.cwd().replace(/\\\\/g, "/").includes("/worktrees/integrations/")) {
	writeFileSync(${JSON.stringify(sentinelPath)}, String(process.pid));
	setTimeout(() => process.exit(0), 30000);
} else {
	process.exit(0);
}
`;
}
writeFileSync(checkScript, readScript());

git("add", "slow-check.mjs");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "check");
cfg.autonomy = { enabled: true, maxRepairAttempts: 0, resultMaxChars: 4000, checks: [{ name: "slow-joint", command: process.execPath, args: [checkScript], timeoutSeconds: 60 }] };

const orch = fauxOrchestrator();
const app = await openApp(cfg, orch, ctx);
orch.faux.setResponses([
	fauxAssistantMessage([
		fauxToolCall("ask_claude", { task: "feature-a" }, { id: "c1" }),
		fauxToolCall("ask_codex", { task: "feature-b" }, { id: "c2" }),
	], { stopReason: "toolUse" }),
	(c) => {
		const outs = (c.messages ?? []).filter((m: any) => m.role === "toolResult").map((m: any) => (m.content ?? []).map((b: any) => b.text ?? "").join(""));
		const ids = outs.map((t: string) => t.match(/改动 #([a-f0-9]+)/)?.[1]).filter((x): x is string => Boolean(x));
		check(ids.length === 2, "two branches produced before wait integration");
		return fauxAssistantMessage([fauxToolCall("integrate_changes", { changes: ids, wait: true }, { id: "int_wait" })], { stopReason: "toolUse" });
	},
]);
const sub = await app.root.submit({ type: "input", content: "parallel + integrate wait" }, ctx);
writeFileSync(join(repo, "submission.txt"), String(sub.id));
await sub.wait(ctx);
