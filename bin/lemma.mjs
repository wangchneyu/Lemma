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
const valueFlags = new Set(["--config", "--project", "--profile", "--resume", "--session", "--issue", "--issues", "--pr-sync"]);
const valueIndices = new Set();
const readFlagValue = (flag) => {
	const eq = argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
	if (eq) return eq;
	const idx = argv.indexOf(flag);
	if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("-")) {
		valueIndices.add(idx + 1);
		return argv[idx + 1];
	}
	return undefined;
};
for (const flag of valueFlags) readFlagValue(flag);
const configArg = readFlagValue("--config");
const projectArg = readFlagValue("--project");
const profileArg = readFlagValue("--profile");
const positionals = argv.filter((a, idx) => !a.startsWith("-") && !valueIndices.has(idx));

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
		"  lemma                         在当前项目目录启动 TUI 与本地后台网页 (http://127.0.0.1:8787)",
		"  lemma \"你的任务\"              单次运行任务，完成后自动退出",
		"  lemma doctor                  一键体检 Git / gh / Docker / 成员密钥 / 仓库工具链与混编建议",
		"  lemma --config=<路径>         显式指定配置文件路径（等价于 PI_AGENT_CONFIG 环境变量）",
		"  lemma --profile=<档位>        启用场景预设：economy（省钱）、strict（严审）、overnight（无人值守）",
		"  lemma --issues=12,15 --draft-pr 夜间无人值守批量执行多个 GitHub Issue 并汇总晨间简报",
		"  lemma projects                列出本机纳管的全部历史项目与路径",
		"  lemma --project=<编号|名|路径> 从任意目录直达已纳管项目并继续上次进度",
		"  lemma --plain                 使用纯文本 REPL 模式代替 TUI",
		"  lemma --no-web                仅运行终端，不启动本地后台网页",
		"  lemma --session=<id>          指定/恢复会话 ID",
		"  lemma --version / -v          查看版本号",
		"",
		"零污染默认：未在仓库指定 storage 时，会话库与 worktree 自动存放于 ~/.lemma/projects/。",
		"首次使用运行 /setup 配置总调度模型与 API 凭据，或用 /project init 为仓库生成检查模板。",
	].join("\n"));
	process.exit(0);
}

if (positionals[0] === "projects" || argv.includes("--projects")) {
	const { ProjectCatalog } = await import("../dist/projects.js");
	const catalog = new ProjectCatalog();
	const list = catalog.list();
	if (!list.length) {
		console.log("暂无历史项目记录；进入任意项目目录直接执行 lemma 即可自动纳管。");
	} else {
		console.log("已纳管项目（通过 lemma --project=<编号|名称> 启动）：");
		list.forEach((p, idx) => {
			console.log(`  [${idx + 1}] ${p.name}  (${p.path})`);
		});
	}
	process.exit(0);
}

if (positionals[0] === "doctor" || argv.includes("--doctor")) {
	const { ProjectCatalog, resolveStartupWorkspace } = await import("../dist/projects.js");
	const { applyWorkflowProfile, isWorkflowProfileId } = await import("../dist/profiles.js");
	const { formatDoctorReport, runDoctorCheck } = await import("../dist/doctor.js");
	const startup = resolveStartupWorkspace({
		envConfigPath: configArg || process.env.PI_AGENT_CONFIG,
		projectArg,
		catalog: new ProjectCatalog(),
	});
	if (profileArg && isWorkflowProfileId(profileArg)) {
		applyWorkflowProfile(startup.baseConfig, profileArg);
	}
	const report = runDoctorCheck(startup.baseConfig);
	console.log(formatDoctorReport(report));
	process.exit(0);
}

const hasPositional = positionals.length > 0;
if (!hasPositional && !argv.includes("--tui") && !argv.includes("--plain")) {
	process.argv.push("--tui");
}

const { startMain } = await import("../dist/main.js");
await startMain();
