#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
	const name = typeof args[0] === "string" ? args[0] : (warning && typeof warning === "object" ? warning.name : undefined);
	if (name === "ExperimentalWarning") return;
	return origEmitWarning(warning, ...args);
};

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
	const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
	console.log(`${pkg.name} v${pkg.version}`);
	process.exit(0);
}

if (argv.includes("--help") || argv.includes("-h")) {
	console.log([
		"Lemma (lemma-agent) — 面向 coding 场景的持久化多 Agent 协同终端与后台工作台",
		"",
		"用法：",
		"  lemma                    启动交互终端 (TUI) 与本地后台网页 (默认 http://127.0.0.1:8787)",
		"  lemma \"你的任务\"         单次运行任务，完成后自动退出",
		"  lemma --plain            使用纯文本 REPL 模式代替 TUI",
		"  lemma --no-web           仅运行终端，不启动本地后台网页",
		"  lemma --session=<id>     指定/恢复会话 ID",
		"  lemma --version / -v     查看版本号",
		"",
		"首次使用在终端运行 /setup 配置总调度模型与 API 凭据，或用 /agent add 管理成员。",
	].join("\n"));
	process.exit(0);
}

const hasPositional = argv.some((a) => !a.startsWith("--"));
if (!hasPositional && !argv.includes("--tui") && !argv.includes("--plain")) {
	process.argv.push("--tui");
}

const { startMain } = await import("../dist/main.js");
await startMain();
