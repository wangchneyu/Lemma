// 工作区隔离用到的 git 操作：快照、worktree、提交、差异、合并回主目录。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** 在 worktree 里提交时用的身份：不依赖用户的全局 git 配置 */
const AUTHOR = ["-c", "user.name=pi-agent", "-c", "user.email=pi-agent@localhost", "-c", "commit.gpgsign=false"];

export function git(cwd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<GitResult> {
	return new Promise((resolve) => {
		const child = execFile("git", ["-C", cwd, ...args], { maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8", ...(env ? { env } : {}) }, (error, stdout, stderr) => {
			const code = error ? (typeof (error as any).code === "number" ? (error as any).code : 1) : 0;
			resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
		});
		if (input !== undefined) child.stdin?.end(input);
	});
}

async function must(cwd: string, args: string[], input?: string): Promise<string> {
	const r = await git(cwd, args, input);
	if (r.code !== 0) throw new Error(`git ${args.join(" ")} 失败：${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
	return r.stdout.trim();
}

/** cwd 所在仓库的根目录；不在 git 仓库里（或仓库还没有任何提交）时返回 undefined */
export async function repoRoot(cwd: string): Promise<string | undefined> {
	const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (top.code !== 0) return undefined;
	const head = await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
	if (head.code !== 0) return undefined;
	return top.stdout.trim();
}

/** 提交或拍快照时一律排除 Lemma 本地运行目录与测试覆盖率临时目录 */
const INTERNAL_EXCLUDES = [".pi-agent", ".nyc_output", "coverage"];

function isInternalPorcelainLine(line: string): boolean {
	return /^.. "?(?:\.pi-agent|\.nyc_output|coverage)(?:\/|\\|"|$)/.test(line);
}

/** 在独立临时索引中拍工作区快照，包含未跟踪且未忽略的新文件，不改用户索引或分支。 */
export async function snapshot(root: string): Promise<string> {
	// 干净工作区直接复用 HEAD，跳过全仓临时索引扫描，大幅降低新派工启动耗时
	const status = await git(root, ["status", "--porcelain"]);
	const userDirty = status.code === 0
		? status.stdout
				.split(/\r?\n/)
				.filter((l) => l.length > 0 && !isInternalPorcelainLine(l))
		: ["dirty"];
	if (status.code === 0 && userDirty.length === 0) {
		return must(root, ["rev-parse", "HEAD"]);
	}
	const directory = mkdtempSync(join(tmpdir(), "pi-agent-index-"));
	const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
	const run = async (args: string[]) => {
		const result = await git(root, args, undefined, env);
		if (result.code !== 0) throw new Error(`创建隔离快照失败：${result.stderr.trim().slice(-500)}`);
		return result.stdout.trim();
	};
	try {
		const head = await run(["rev-parse", "HEAD"]);
		await run(["read-tree", head]);
		await run(["add", "-A", "--", "."]);
		await git(root, ["reset", "-q", "--", ...INTERNAL_EXCLUDES], undefined, env);
		const tree = await run(["write-tree"]);
		if (tree === await run(["rev-parse", `${head}^{tree}`])) return head;
		return await run([...AUTHOR, "commit-tree", tree, "-p", head, "-m", "pi-agent workspace snapshot"]);
	} finally { rmSync(directory, { recursive: true, force: true }); }
}

export async function addWorktree(root: string, path: string, branch: string, base: string): Promise<void> {
	mkdirSync(dirname(path), { recursive: true });
	await must(root, ["worktree", "add", "-f", "-b", branch, path, base]);
	await populateInitializedSubmodules(root, path);
}

/** Recursively unlink symlinks / Windows NTFS junctions inside a worktree without descending into targets. */
export function unlinkWorktreeJunctions(dir: string): void {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".git") continue;
		const full = join(dir, entry.name);
		if (entry.isSymbolicLink()) {
			try { unlinkSync(full); } catch { try { rmdirSync(full); } catch {} }
			continue;
		}
		if (entry.isDirectory()) unlinkWorktreeJunctions(full);
	}
}

async function listGitlinks(cwd: string): Promise<Array<{ sha: string; subpath: string }>> {
	const res = await git(cwd, ["ls-files", "--stage", "-z"]);
	if (res.code !== 0 || !res.stdout) return [];
	const items: Array<{ sha: string; subpath: string }> = [];
	for (const rec of res.stdout.split("\0")) {
		const m = rec.match(/^160000 ([0-9a-f]{40}) \d+\t(.+)$/);
		if (m) items.push({ sha: m[1]!, subpath: m[2]! });
	}
	return items;
}

/**
 * Populate already-initialized submodules into a new worktree by detaching a shared
 * git worktree at the recorded gitlink SHA (zero network I/O, clean git status).
 */
async function populateInitializedSubmodules(root: string, path: string): Promise<void> {
	if (!existsSync(join(root, ".gitmodules"))) return;
	for (const { sha, subpath } of await listGitlinks(path)) {
		const source = join(root, subpath);
		const target = join(path, subpath);
		if (!existsSync(join(source, ".git")) || !existsSync(target)) continue;
		let isEmpty = false;
		try { isEmpty = readdirSync(target).length === 0; } catch { continue; }
		if (!isEmpty) continue;
		try {
			rmdirSync(target);
			const r = await git(source, ["worktree", "add", "--force", "--detach", target, sha]);
			if (r.code !== 0 && !existsSync(target)) mkdirSync(target, { recursive: true });
		} catch {
			try { if (!existsSync(target)) mkdirSync(target, { recursive: true }); } catch {}
		}
	}
}

async function pruneSubmoduleWorktrees(root: string): Promise<void> {
	if (!existsSync(join(root, ".gitmodules"))) return;
	for (const { subpath } of await listGitlinks(root)) {
		const source = join(root, subpath);
		if (existsSync(join(source, ".git"))) await git(source, ["worktree", "prune"]);
	}
}

/**
 * 主目录里被 git 忽略、但干活需要的目录（依赖等）：用目录联接挂进 worktree，不复制。
 * 只挂被忽略的目录，避免把它们提交进分支。
 * 在 Windows + pnpm 仓库（pnpm-lock.yaml / pnpm-workspace.yaml）+ auto 模式下自动跳过 node_modules junction，
 * 避免 pnpm 12 抛出 ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH。
 */
export async function linkIgnoredDirs(
	root: string,
	path: string,
	subdir: string,
	names: string[],
	opts?: { linkMode?: "auto" | "junction" | "off"; platform?: NodeJS.Platform },
): Promise<string[]> {
	const linkMode = opts?.linkMode ?? "auto";
	if (linkMode === "off") return [];
	const platform = opts?.platform ?? process.platform;
	const isWinPnpm =
		platform === "win32" &&
		linkMode === "auto" &&
		(existsSync(join(root, "pnpm-lock.yaml")) || existsSync(join(root, "pnpm-workspace.yaml")));
	const linked: string[] = [];
	for (const name of names) {
		for (const rel of new Set([name, subdir ? join(subdir, name) : name])) {
			if (isWinPnpm && (rel === "node_modules" || /[\\/]node_modules$/.test(rel))) continue;
			const source = join(root, rel);
			const target = join(path, rel);
			if (!existsSync(source) || existsSync(target)) continue;
			const ignored = await git(root, ["check-ignore", "-q", rel]);
			if (ignored.code !== 0) continue;
			try {
				mkdirSync(dirname(target), { recursive: true });
				symlinkSync(source, target, "junction");
				linked.push(rel);
			} catch {
				/* 联接失败不影响干活，只是可能缺依赖 */
			}
		}
	}
	return linked;
}

/** 提交 worktree 里的全部改动；exclude 与 .pi-agent 里的文件不提交。没有改动返回 undefined */
export async function commitAll(path: string, message: string, exclude: string[] = []): Promise<string | undefined> {
	await must(path, ["add", "-A"]);
	const allExclude = [...new Set([...exclude, ...INTERNAL_EXCLUDES])];
	if (allExclude.length) await git(path, ["reset", "-q", "--", ...allExclude]);
	const staged = await git(path, ["diff", "--cached", "--quiet"]);
	if (staged.code === 0) return undefined;
	await must(path, [...AUTHOR, "commit", "-q", "--no-verify", "-m", message]);
	return must(path, ["rev-parse", "HEAD"]);
}

export type FileStat = {
	path: string;
	add: number;
	del: number;
	binary?: boolean;
}

export async function numstat(root: string, from: string, to: string): Promise<FileStat[]> {
	const out = await must(root, ["diff", "--numstat", "-z", "--no-renames", from, to]);
	const files: FileStat[] = [];
	for (const rec of out.split("\0").filter(Boolean)) {
		const m = rec.match(/^(-|\d+)\t(-|\d+)\t([\s\S]+)$/);
		if (!m) continue;
		files.push({ path: m[3]!, add: m[1] === "-" ? 0 : Number(m[1]), del: m[2] === "-" ? 0 : Number(m[2]), binary: m[1] === "-" || undefined });
	}
	return files;
}

export async function diffText(root: string, from: string, to: string, maxBytes = 400_000): Promise<{ text: string; truncated: boolean }> {
	const out = await must(root, ["diff", "--no-color", "--no-renames", from, to]);
	return out.length > maxBytes ? { text: out.slice(0, maxBytes), truncated: true } : { text: out, truncated: false };
}

/**
 * 把 from..to 的改动应用到主目录的工作区（不提交、不动分支）。
 * 先直接应用；冲突时退回三方合并，冲突标记留在文件里由用户处理。
 */
export async function applyRange(root: string, from: string, to: string): Promise<{ ok: boolean; conflicts: string[]; message: string }> {
	const patch = await git(root, ["diff", "--binary", "--no-color", "--no-renames", from, to]);
	if (patch.code !== 0) return { ok: false, conflicts: [], message: patch.stderr.trim() };
	if (!patch.stdout.trim()) return { ok: true, conflicts: [], message: "没有需要应用的改动" };
	const direct = await git(root, ["apply", "--whitespace=nowarn", "-"], patch.stdout);
	if (direct.code === 0) return { ok: true, conflicts: [], message: "已应用到工作区" };
	const merged = await git(root, ["apply", "--3way", "--whitespace=nowarn", "-"], patch.stdout);
	const text = `${merged.stdout}\n${merged.stderr}`;
	const conflicts = [...text.matchAll(/(?:with conflicts|conflict[s]? in|U )\s*:?\s*(\S+)/gi)].map((m) => m[1]!);
	if (merged.code === 0) return { ok: true, conflicts: [], message: "已通过三方合并应用到工作区" };
	return {
		ok: false,
		conflicts,
		message: (direct.stderr || merged.stderr).trim().split("\n").slice(-6).join("\n"),
	};
}

export async function removeWorktree(root: string, path: string, branch: string): Promise<void> {
	unlinkWorktreeJunctions(path);
	await git(root, ["worktree", "remove", "--force", path]);
	if (existsSync(path)) {
		unlinkWorktreeJunctions(path);
		rmSync(path, { recursive: true, force: true });
	}
	await git(root, ["worktree", "prune"]);
	await pruneSubmoduleWorktrees(root);
	await git(root, ["branch", "-D", branch]);
}
