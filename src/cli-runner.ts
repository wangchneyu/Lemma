// 启动本机 AI CLI 子进程：提示词走 stdin（避免 Windows 命令行转义问题），
// 支持超时、中止（杀整个进程树）和逐行输出回调。
import { spawn } from "node:child_process";

const WIN_CMD_METACHARS = /[\s"&|<>^()%!]/;

function quoteWinCmdArg(arg: string): string {
	if (arg.length === 0) return '""';
	if (!WIN_CMD_METACHARS.test(arg)) return arg;
	return `"${arg.replace(/"/g, '\\"')}"`;
}

/** Windows 下 npm/npx/pnpm/yarn/.cmd/.bat 不能直接无 shell spawn，自动经 cmd.exe /d /s /c 包装，避免 ENOENT */
export function resolveSpawnSpec(
	command: string,
	args: string[],
	platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments: boolean } {
	const trimmed = command.trim();
	const needsCmdShim =
		platform === "win32" && (/\.(cmd|bat)$/i.test(trimmed) || /^(npm|npx|pnpm|yarn|corepack)$/i.test(trimmed));
	if (!needsCmdShim) {
		return { command, args, windowsVerbatimArguments: false };
	}
	const cmdLine = [quoteWinCmdArg(trimmed), ...args.map(quoteWinCmdArg)].join(" ");
	return {
		command: process.env.ComSpec || "cmd.exe",
		args: ["/d", "/s", "/c", `"${cmdLine}"`],
		windowsVerbatimArguments: true,
	};
}

export interface RunOptions {
	command: string;
	args: string[];
	cwd: string;
	stdin?: string;
	keepStdinOpen?: boolean;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** 仅 keepStdinOpen=true 时触发：提供向子进程安全写入确认/输入的函数 */
	onReady?: (controls: { writeStdin: (text: string) => boolean; closeStdin: () => void }) => void;
	/** 每收到一行 stdout / stderr 调用一次 */
	onLine?: (line: string, stream: "stdout" | "stderr") => void;
}

export interface RunResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
}

export type CliRuntimeState = "working" | "waiting_input" | "auth_expired" | "rate_limited";

const OSC_TITLE_RE = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function cleanCliLine(raw: string): { text: string; titles: string[] } {
	const titles: string[] = [];
	for (const m of raw.matchAll(OSC_TITLE_RE)) {
		const t = m[1]?.trim();
		if (t) titles.push(t);
	}
	const text = raw.replace(ANSI_ESCAPE_RE, "").replace(/\s+/g, " ").trim();
	return { text, titles };
}

/** 根据 CLI 子进程 stdout/stderr/OSC 标题识别细粒度实时状态 */
export function detectCliRuntimeState(
	line: string,
	stream: "stdout" | "stderr",
): { state: CliRuntimeState; detail: string } | undefined {
	const { text, titles } = cleanCliLine(line);
	const probe = [text, ...titles].filter(Boolean).join(" | ");
	if (!probe) return undefined;

	if (/\b(?:not logged in|login required|authentication failed|invalid api key|token expired|unauthorized)\b|please run\b.*\blogin\b|登录已过期|未登录|需要登录/i.test(probe)) {
		return { state: "auth_expired", detail: (text || titles[0] || "登录态失效").slice(0, 140) };
	}
	if (/\b(?:rate[- ]?limit|too many requests|quota exceeded|overloaded|retry-after)\b|\b429\b/i.test(probe)) {
		return { state: "rate_limited", detail: (text || titles[0] || "触发限流").slice(0, 140) };
	}
	if (/\((?:y\/n|Y\/n|y\/N)\)|\[(?:Y\/n|y\/N|y\/n)\]|waiting for input|press enter to|do you want to|allow .*?\?|confirm to proceed|approve\?/i.test(probe)) {
		return { state: "waiting_input", detail: (text || titles[0] || "等待确认/输入").slice(0, 140) };
	}
	if (
		stream === "stdout" &&
		(/\b(?:reading|writing|editing|running|searching|thinking|tool_use|content_block)\b/i.test(text) ||
			(text.startsWith("{") && text.includes('"type"')))
	) {
		return { state: "working", detail: text.slice(0, 120) };
	}
	return undefined;
}

/** Windows 上 kill() 只杀外层进程，需要 taskkill /T 杀掉整棵进程树 */
function killTree(pid: number | undefined): void {
	if (pid === undefined) return;
	if (process.platform === "win32") {
		spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	} else {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* 已退出 */
			}
		}
	}
}

export function runCli(options: RunOptions): Promise<RunResult> {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: true, durationMs: 0 });
			return;
		}
		const spec = resolveSpawnSpec(options.command, options.args);
		const child = spawn(spec.command, spec.args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			detached: process.platform !== "win32", // 非 Windows 下建进程组，方便整组杀掉
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;
		const partial = { stdout: "", stderr: "" };

		const feed = (stream: "stdout" | "stderr", chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (stream === "stdout") stdout += text;
			else stderr += text;
			if (!options.onLine) return;
			const lines = (partial[stream] + text).split(/\r?\n/);
			partial[stream] = lines.pop() ?? "";
			for (const line of lines) if (line.length > 0) options.onLine(line, stream);
		};
		child.stdout.on("data", (c: Buffer) => feed("stdout", c));
		child.stderr.on("data", (c: Buffer) => feed("stderr", c));

		const timer =
			options.timeoutMs !== undefined && options.timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						killTree(child.pid);
					}, options.timeoutMs)
				: undefined;
		const onAbort = () => {
			aborted = true;
			killTree(child.pid);
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		let childClosed = false;
		child.on("error", (error) => {
			childClosed = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			reject(error);
		});
		child.on("close", (code) => {
			childClosed = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			for (const stream of ["stdout", "stderr"] as const) {
				if (partial[stream].length > 0) options.onLine?.(partial[stream], stream);
			}
			resolve({ exitCode: code, stdout, stderr, timedOut, aborted, durationMs: Date.now() - started });
		});

		child.stdin.on("error", () => {
			/* 子进程可能不读 stdin 就退出了 */
		});
		if (options.keepStdinOpen) {
			if (options.stdin) child.stdin.write(options.stdin);
			options.onReady?.({
				writeStdin: (text: string) => {
					if (childClosed || child.stdin.destroyed || !child.stdin.writable) return false;
					try {
						child.stdin.write(text);
						return true;
					} catch {
						return false;
					}
				},
				closeStdin: () => {
					if (!childClosed && !child.stdin.destroyed) {
						try { child.stdin.end(); } catch {}
					}
				},
			});
		} else {
			child.stdin.end(options.stdin ?? "");
		}
	});
}

/**
 * 给子 CLI 用的环境变量：去掉当前宿主（例如 Claude 桌面会话）注入的变量，
 * 让 claude / codex / gemini 使用它们自己的登录和配置。
 */
export function cleanEnv(stripPatterns: string[], extra?: Record<string, string>): NodeJS.ProcessEnv {
	const regexes = stripPatterns.map((p) => new RegExp(p));
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (regexes.some((r) => r.test(key))) continue;
		env[key] = value;
	}
	return { ...env, ...extra };
}
