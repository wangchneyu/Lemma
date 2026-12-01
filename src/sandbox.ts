// 可选 Docker 沙盒执行层：当 isolation.sandbox.enabled 为 true 时，
// 将 API 成员的测试/构建命令放入无特权（--cap-drop=ALL、--security-opt=no-new-privileges、默认 --network=none）的容器内运行，
// 且宿主机侧绝不通过 shell 拼接命令字符串。
import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import type { DockerSandboxConfig } from "./config.ts";

export const DEFAULT_SANDBOX_IMAGE = "node:22-alpine";
const IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;
const RESOURCE_LIMIT_RE = /^[0-9]+(?:\.[0-9]+)?(?:[kmgKMG]b?)?$/;

export function isValidDockerImage(image: string): boolean {
	const trimmed = image.trim();
	return Boolean(trimmed) && !trimmed.startsWith("-") && IMAGE_RE.test(trimmed);
}

/** 纯函数构造 `docker run` 参数数组（零宿主机 shell 插值，强制工作区挂载与最小权限隔离） */
export function buildDockerRunArgs(input: {
	cwd: string;
	command: string;
	image?: string;
	network?: "none" | "bridge";
	memory?: string;
	cpus?: string;
}): string[] {
	if (!input.cwd || !isAbsolute(input.cwd)) {
		throw new Error(`Docker 沙盒工作目录必须是绝对路径：${input.cwd}`);
	}
	const cmd = input.command.trim();
	if (!cmd) throw new Error("Docker 沙盒命令不能为空。");
	if (/[\r\n\0]/.test(cmd)) throw new Error("Docker 沙盒命令包含非法换行或空字符。");

	const image = (input.image?.trim() || DEFAULT_SANDBOX_IMAGE);
	if (!isValidDockerImage(image)) {
		throw new Error(`Docker 沙盒镜像名称无效或存在注入风险：${image}`);
	}
	const network = input.network ?? "none";
	if (network !== "none" && network !== "bridge") {
		throw new Error(`Docker 沙盒仅支持 network=none 或 bridge：${network}`);
	}

	const args = [
		"run",
		"--rm",
		"--init",
		"--network",
		network,
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
	];
	if (input.memory?.trim() && RESOURCE_LIMIT_RE.test(input.memory.trim())) {
		args.push("--memory", input.memory.trim());
	}
	if (input.cpus?.trim() && /^[0-9]+(?:\.[0-9]+)?$/.test(input.cpus.trim())) {
		args.push("--cpus", input.cpus.trim());
	}
	args.push(
		"--workdir",
		"/workspace",
		"--volume",
		`${resolve(input.cwd)}:/workspace`,
		image,
		"sh",
		"-lc",
		cmd,
	);
	return args;
}

export interface DockerSandboxRunResult {
	ok: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
	args: string[];
	missingRuntime?: boolean;
}

/** 在 Docker 沙盒中执行经过白名单校验的命令（支持测试替身 .mjs dockerBin） */
export function runInDockerSandbox(input: {
	cwd: string;
	command: string;
	sandbox?: DockerSandboxConfig;
	dockerBin?: string;
	timeoutMs?: number;
}): DockerSandboxRunResult {
	const args = buildDockerRunArgs({
		cwd: input.cwd,
		command: input.command,
		image: input.sandbox?.image,
		network: input.sandbox?.network,
		memory: input.sandbox?.memory,
		cpus: input.sandbox?.cpus,
	});
	const bin = input.dockerBin?.trim() || "docker";
	const useNode = /\.(mjs|js)$/i.test(bin);
	const cmd = useNode ? process.execPath : bin;
	const cmdArgs = useNode ? [bin, ...args] : args;
	const timeoutMs = input.timeoutMs ?? ((input.sandbox?.timeoutSec ?? 60) * 1000);

	const res = spawnSync(cmd, cmdArgs, {
		encoding: "utf8",
		timeout: timeoutMs,
		maxBuffer: 512 * 1024,
		windowsHide: true,
	});
	if (res.error) {
		const code = (res.error as NodeJS.ErrnoException).code;
		return {
			ok: false,
			exitCode: 1,
			stdout: (res.stdout ?? "").trim(),
			stderr: code === "ENOENT" ? `未检测到 Docker 运行时（${bin}）；请先安装/启动 Docker 或关闭 isolation.sandbox.enabled。` : res.error.message,
			args,
			missingRuntime: code === "ENOENT",
		};
	}
	return {
		ok: res.status === 0,
		exitCode: res.status ?? 1,
		stdout: (res.stdout ?? "").trim(),
		stderr: (res.stderr ?? "").trim(),
		args,
	};
}
