import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { colors as c } from "./printer.ts";
import { cleanText } from "./native-terminal-components.ts";

export interface WelcomeMeta {
	version?: string;
	session?: string;
	model?: string;
	keySource?: string;
	workdir?: string;
	web?: string;
	agents?: string[];
	proxyEnabled?: boolean;
}

const SKY = (s: string) => `\x1b[38;2;56;189;248m${s}\x1b[0m`;
const INDIGO = (s: string) => `\x1b[38;2;124;140;255m${s}\x1b[0m`;
const BOLD = (s: string) => `\x1b[1m${s}\x1b[0m`;

function lemmaEmblem(): string[] {
	return [
		`  ${INDIGO("██")}     `,
		`  ${INDIGO("██")}${SKY("▄▄▄")}  `,
		`  ${INDIGO("██")}${SKY("▀▀▀")}  `,
		`  ${INDIGO("██")}     `,
	];
}

const STARTER_COMMANDS: Array<[string, string]> = [
	["/onboarding", "引导配置模型凭据、多 Key 轮转池与本地网关"],
	["/model", "切换当前总控模型（Ctrl+L）"],
	["/clear", "开启空上下文新会话（旧会话留在 /resume）"],
	["/resume", "搜索并恢复历史会话或子对话（Ctrl+K）"],
	["/agents", "查看和管理编码成员（/agent add 添加成员）"],
	["/changes", "查看待合并改动（/apply 合并 · /diff 审查）"],
	["/help", "查看全部命令与快捷键"],
];

/** Fit both ends without counting ANSI styling or splitting wide characters. */
export function terminalRow(left: string, right: string, width: number): string {
	const available = Math.max(1, width);
	if (!right || available < 54) return truncateToWidth(left, available);
	const tail = truncateToWidth(right, Math.min(Math.floor(available * 0.4), visibleWidth(right)));
	const head = truncateToWidth(left, Math.max(1, available - visibleWidth(tail) - 2));
	return head + " ".repeat(Math.max(1, available - visibleWidth(head) - visibleWidth(tail))) + tail;
}

export function conversationWelcome(width: number, readOnly: boolean, meta?: WelcomeMeta): string[] {
	const maxW = Math.max(1, width);
	if (readOnly) {
		const lines = [
			c.cyan("  成员对话 · 只读"),
			"  这里展示成员自己的消息与执行记录。",
			c.dim("  /main 返回总控 · /resume 或 Ctrl+K 切换会话"),
		];
		return ["", ...lines.map((line) => truncateToWidth(line, maxW)), ""];
	}

	const ver = meta?.version ? c.dim(` v${terminalLabel(meta.version, 24)}`) : "";
	const sess = meta?.session ? c.dim(` · ${terminalLabel(meta.session, 24)}`) : "";
	const line0 = `${BOLD("Lemma · 引理")}${ver}${sess}`;
	const line1 = meta?.model
		? `${terminalLabel(meta.model, 60)}${meta.keySource ? c.dim(` · ${terminalLabel(meta.keySource, 48)}`) : ""}`
		: c.dim("多 Agent 编码协同 · 本地统一网关");
	const workdirText = meta?.workdir ? terminalLabel(meta.workdir, 48) : ".";
	const proxyTag = meta?.proxyEnabled ? c.green(" · 网关已启") : "";
	const webTag = meta?.web ? c.dim(` · ${terminalLabel(meta.web, 36)}`) : "";
	const line2 = c.dim(workdirText) + proxyTag + (maxW >= 84 ? webTag : "");
	const line3 = meta?.agents?.length
		? c.dim(`成员就绪：${meta.agents.map((a) => terminalLabel(a, 16)).join(" · ")}`)
		: c.dim("从一个目标开始 · 直接输入任务即可协同编码");

	const infoLines = [line0, line1, line2, line3];
	const headerLines =
		maxW >= 54
			? lemmaEmblem().map((art, i) => `${art}  ${infoLines[i] ?? ""}`)
			: infoLines.map((l) => `  ${l}`);

	const intro = maxW >= 54 ? "  直接描述编码任务即可协同开干，或试试常用快捷指令：" : "  输入任务开始协作，常用快捷指令：";
	const cmdLines = STARTER_COMMANDS.map(([cmd, desc]) =>
		maxW >= 46
			? `  ${c.cyan(cmd.padEnd(13))}${c.dim("— ")}${desc}`
			: `  ${c.cyan(cmd)} ${c.dim(desc)}`,
	);

	const out = ["", ...headerLines, "", c.dim(intro), "", ...cmdLines, ""];
	return out.map((line) => truncateToWidth(line, maxW));
}

export const terminalLabel = (value: unknown, limit = 100) => cleanText(String(value ?? "")).replace(/\s+/g, " ").slice(0, limit);
