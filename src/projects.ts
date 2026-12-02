// 全局项目管理与零污染工作区解析（~/.lemma/projects.json & ~/.lemma/config.json）：
// 1. 当在任意项目目录启动 lemma 且未显式指定局部 storage 时，将 session.sqlite、worktrees 与 ASSIGN.md
//    集中存放到 ~/.lemma/projects/<slug>-<hash>/，避免污染目标 Git 仓库工作区；
// 2. 全局配置 ~/.lemma/config.json 与凭据 ~/.lemma/credentials.json 在全部项目间共享；
// 3. 记录最近打开的项目清单，支持 /projects、/project use|init|remove 及 lemma --project / lemma projects。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadConfig, normalizeConfig, sameConfigRepoRoot, type AppConfig } from "./config.ts";

export interface ProjectEntry {
	id: string;
	name: string;
	path: string;
	storage: string;
	stateDir: string;
	createdAt: number;
	lastOpenedAt: number;
}

export function lemmaHomeDir(): string {
	return process.env.LEMMA_HOME?.trim() ? resolve(process.env.LEMMA_HOME.trim()) : join(homedir(), ".lemma");
}

export function globalConfigPath(): string {
	return join(lemmaHomeDir(), "config.json");
}

export function projectsCatalogPath(): string {
	return join(lemmaHomeDir(), "projects.json");
}

/** 向上查找 Git 仓库根目录；若当前不在 Git 仓库中则返回解析后的原目录。 */
export function findRepoRoot(cwd: string): string {
	let cur = resolve(cwd);
	while (true) {
		if (existsSync(join(cur, ".git"))) return cur;
		const parent = dirname(cur);
		if (parent === cur) return resolve(cwd);
		cur = parent;
	}
}

function normalizedKeyPath(dir: string): string {
	const r = resolve(dir);
	return process.platform === "win32" ? r.toLowerCase() : r;
}

export function projectIdForPath(projectRoot: string): string {
	const resolved = resolve(projectRoot);
	const rawName = basename(resolved) || "workspace";
	const slug = rawName
		.replace(/[^\p{L}\p{N}_-]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32) || "workspace";
	const hash = createHash("sha256").update(normalizedKeyPath(resolved)).digest("hex").slice(0, 8);
	return `${slug}-${hash}`;
}

export function projectStateDirFor(projectRoot: string): string {
	return join(lemmaHomeDir(), "projects", projectIdForPath(projectRoot));
}

export class ProjectCatalog {
	readonly filePath: string;

	constructor(filePath = projectsCatalogPath()) {
		this.filePath = resolve(filePath);
	}

	private readRaw(): ProjectEntry[] {
		if (!existsSync(this.filePath)) return [];
		try {
			const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
			if (!Array.isArray(parsed)) return [];
			return parsed.filter(
				(x): x is ProjectEntry => Boolean(x && typeof x === "object" && typeof (x as ProjectEntry).id === "string" && typeof (x as ProjectEntry).path === "string"),
			);
		} catch {
			return [];
		}
	}

	private writeRaw(entries: ProjectEntry[]): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
		const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
		try {
			writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
			renameSync(tmp, this.filePath);
		} finally {
			rmSync(tmp, { force: true });
		}
	}

	list(): ProjectEntry[] {
		return this.readRaw().sort((a, b) => b.lastOpenedAt - a.lastOpenedAt || a.name.localeCompare(b.name));
	}

	touch(projectRoot: string, opts?: { storage?: string; stateDir?: string; now?: number }): ProjectEntry {
		const resolved = resolve(projectRoot);
		const id = projectIdForPath(resolved);
		const stateDir = opts?.stateDir ? resolve(opts.stateDir) : projectStateDirFor(resolved);
		const storage = opts?.storage ? resolve(opts.storage) : join(stateDir, "session.sqlite");
		const now = opts?.now ?? Date.now();
		const entries = this.readRaw();
		const key = normalizedKeyPath(resolved);
		const idx = entries.findIndex((e) => normalizedKeyPath(e.path) === key || e.id === id);
		const existing = idx >= 0 ? entries[idx] : undefined;
		const next: ProjectEntry = {
			id,
			name: basename(resolved) || id,
			path: resolved,
			storage,
			stateDir,
			createdAt: existing?.createdAt ?? now,
			lastOpenedAt: now,
		};
		if (idx >= 0) entries[idx] = next;
		else entries.push(next);
		this.writeRaw(entries);
		return next;
	}

	resolve(query: string): ProjectEntry | undefined {
		const trimmed = query.trim().replace(/^["']|["']$/g, "");
		if (!trimmed) return undefined;
		const all = this.list();
		if (/^\d+$/.test(trimmed)) {
			const idx = Number.parseInt(trimmed, 10) - 1;
			return idx >= 0 && idx < all.length ? all[idx] : undefined;
		}
		const lower = trimmed.toLowerCase();
		return (
			all.find((e) => e.id.toLowerCase() === lower) ??
			all.find((e) => e.name.toLowerCase() === lower) ??
			all.find((e) => normalizedKeyPath(e.path) === normalizedKeyPath(trimmed))
		);
	}

	remove(query: string): ProjectEntry | undefined {
		const found = this.resolve(query);
		if (!found) return undefined;
		const next = this.readRaw().filter((e) => e.id !== found.id);
		this.writeRaw(next);
		return found;
	}
}

export interface StartupWorkspace {
	configPath: string;
	baseConfig: AppConfig;
	projectRoot: string;
	isolatedExternally: boolean;
	project?: ProjectEntry;
}

/**
 * 解析启动工作区与配置：
 * - 若显式指定 PI_AGENT_CONFIG，则完全沿用原路径解析，不触碰全局注册表；
 * - 若当前仓库（或其 Git 根目录）无 pi-agent.config.json，则加载共享的 ~/.lemma/config.json，
 *   并将 session.sqlite / worktrees / ASSIGN.md 集中隔离到 ~/.lemma/projects/<slug>-<hash>/；
 * - 若仓库存在局部 pi-agent.config.json 但未显式指定 storage，同样使用 ~/.lemma/projects/ 集中存储。
 */
export function resolveStartupWorkspace(options: {
	cwd?: string;
	envConfigPath?: string;
	projectArg?: string;
	catalog?: ProjectCatalog;
}): StartupWorkspace {
	const catalog = options.catalog ?? new ProjectCatalog();
	const explicitConfigPath = options.envConfigPath?.trim()
		? resolve(options.cwd ?? process.cwd(), options.envConfigPath.trim())
		: undefined;
	if (explicitConfigPath && !options.projectArg?.trim()) {
		const baseConfig = loadConfig(explicitConfigPath);
		return {
			configPath: explicitConfigPath,
			baseConfig,
			projectRoot: resolve(baseConfig.workdir),
			isolatedExternally: false,
		};
	}

	let startDir = resolve(options.cwd ?? process.cwd());
	if (options.projectArg?.trim()) {
		const q = options.projectArg.trim().replace(/^["']|["']$/g, "");
		const hit = catalog.resolve(q);
		if (hit) {
			if (!existsSync(hit.path) || !statSync(hit.path).isDirectory()) {
				throw new Error(`项目目录不存在：${hit.path}`);
			}
			startDir = hit.path;
		} else {
			const candidate = resolve(startDir, q);
			if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
				throw new Error(`找不到项目“${q}”（可用 lemma projects 查看已记录项目或传入有效路径）。`);
			}
			startDir = candidate;
		}
	}

	const projectRoot = findRepoRoot(startDir);
	const cwdConfig = join(startDir, "pi-agent.config.json");
	const rootConfig = join(projectRoot, "pi-agent.config.json");
	const localConfigPath = existsSync(cwdConfig) ? cwdConfig : (existsSync(rootConfig) ? rootConfig : undefined);
	const stateDir = projectStateDirFor(projectRoot);
	const managedStorage = join(stateDir, "session.sqlite");
	const managedProjectDir = join(stateDir, "project");

	const sharedConfigPath = explicitConfigPath ?? globalConfigPath();
	const rawGlobal = existsSync(sharedConfigPath) ? (JSON.parse(readFileSync(sharedConfigPath, "utf8")) as Partial<AppConfig>) : {};
	const { workdir: _gw, storage: _gs, projectStateDir: _gp, ...rawSharedRest } = rawGlobal;
	let sharedLayer: Partial<AppConfig> = rawSharedRest;
	if (explicitConfigPath) {
		const templateConfig = loadConfig(explicitConfigPath);
		if (!sameConfigRepoRoot(projectRoot, templateConfig) && sharedLayer.autonomy) {
			sharedLayer = {
				...sharedLayer,
				autonomy: { ...sharedLayer.autonomy, enabled: false, checks: [] },
			};
		}
	}

	if (localConfigPath) {
		const rawLocal = JSON.parse(readFileSync(localConfigPath, "utf8")) as Partial<AppConfig>;
		const mergedRaw: Partial<AppConfig> = localConfigPath === sharedConfigPath
			? rawLocal
			: {
				...sharedLayer,
				...rawLocal,
				...(rawLocal.orchestrator || rawGlobal.orchestrator ? { orchestrator: { ...sharedLayer.orchestrator, ...rawLocal.orchestrator } as AppConfig["orchestrator"] } : {}),
				...(rawLocal.agents || rawGlobal.agents ? { agents: { ...sharedLayer.agents, ...rawLocal.agents } } : {}),
				...(rawLocal.isolation || rawGlobal.isolation ? { isolation: { ...sharedLayer.isolation, ...rawLocal.isolation } as AppConfig["isolation"] } : {}),
				...(rawLocal.budget || rawGlobal.budget ? { budget: { ...sharedLayer.budget, ...rawLocal.budget } as AppConfig["budget"] } : {}),
				...(rawLocal.autonomy || rawGlobal.autonomy ? { autonomy: { ...sharedLayer.autonomy, ...rawLocal.autonomy } as AppConfig["autonomy"] } : {}),
			};
		const config = normalizeConfig(mergedRaw, localConfigPath);
		const explicitStorage = typeof rawLocal.storage === "string" && rawLocal.storage.trim().length > 0;
		const baseConfig: AppConfig = explicitStorage
			? config
			: { ...config, storage: managedStorage, projectStateDir: managedProjectDir };
		const project = catalog.touch(resolve(baseConfig.workdir), {
			storage: baseConfig.storage,
			stateDir: explicitStorage ? dirname(baseConfig.storage) : stateDir,
		});
		return {
			configPath: localConfigPath,
			baseConfig,
			projectRoot: resolve(baseConfig.workdir),
			isolatedExternally: !explicitStorage,
			project,
		};
	}

	const normalizedGlobal = normalizeConfig(sharedLayer, existsSync(sharedConfigPath) ? sharedConfigPath : join(projectRoot, "pi-agent.config.json"));
	const baseConfig: AppConfig = {
		...normalizedGlobal,
		workdir: projectRoot,
		storage: managedStorage,
		projectStateDir: managedProjectDir,
	};
	const project = catalog.touch(projectRoot, { storage: managedStorage, stateDir });
	return {
		configPath: sharedConfigPath,
		baseConfig,
		projectRoot,
		isolatedExternally: true,
		project,
	};
}

function hasSlowBrowserTestDeps(pkg: {
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
}): boolean {
	const browserPkgs = ["playwright", "@playwright/test", "cypress", "puppeteer", "webdriverio"];
	for (const dep of browserPkgs) {
		if (pkg.dependencies?.[dep] || pkg.devDependencies?.[dep]) return true;
	}
	const testScript = pkg.scripts?.test ?? "";
	return /\b(playwright|cypress|puppeteer|browserstack|wdio)\b/i.test(testScript);
}

/** 基于当前仓库技术栈探测，生成极简不污染仓库存储的项目级 pi-agent.config.json（仅写 checks 与 linkDirs）。 */
export function initProjectConfig(projectRoot: string, opts?: { force?: boolean }): { path: string; checks: number; linkDirs: string[] } {
	const root = findRepoRoot(projectRoot);
	const targetPath = join(root, "pi-agent.config.json");
	if (existsSync(targetPath) && !opts?.force) {
		throw new Error(`${targetPath} 已存在；若需覆盖请传入 --force（注意：无 storage 字段时仍会将运行库存于 ~/.lemma/projects/）。`);
	}

	const checks: AppConfig["autonomy"]["checks"] = [];
	const linkDirs = new Set<string>();

	const hasRootPkg = existsSync(join(root, "package.json"));
	const hasFrontendPkg = existsSync(join(root, "frontend", "package.json"));
	const hasRootPom = existsSync(join(root, "pom.xml"));
	const hasBackendPom = existsSync(join(root, "backend", "pom.xml"));
	const hasPyproject = existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "requirements.txt"));
	const hasGoMod = existsSync(join(root, "go.mod"));

	if (hasRootPkg) {
		linkDirs.add("node_modules");
		try {
			const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
				scripts?: Record<string, string>;
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
			};
			if (pkg.scripts?.typecheck) checks.push({ name: "typecheck", command: "npm", args: ["run", "typecheck"], timeoutSeconds: 120 });
			else if (pkg.scripts?.["test:types"]) checks.push({ name: "test:types", command: "npm", args: ["run", "test:types"], timeoutSeconds: 120 });
			if (hasSlowBrowserTestDeps(pkg)) {
				if (pkg.scripts?.["test:unit"]) checks.push({ name: "test:unit", command: "npm", args: ["run", "test:unit"], timeoutSeconds: 180 });
				else if (pkg.scripts?.build) checks.push({ name: "build", command: "npm", args: ["run", "build"], timeoutSeconds: 180 });
			} else if (pkg.scripts?.test) {
				checks.push({ name: "npm-test", command: "npm", args: ["test"], timeoutSeconds: 180 });
			}
		} catch {}
	}
	if (hasFrontendPkg) {
		linkDirs.add("frontend/node_modules");
		checks.push({ name: "frontend-build", command: "npm", args: ["--prefix", "frontend", "run", "build"], timeoutSeconds: 180 });
	}
	if (hasRootPom) {
		checks.push({ name: "maven-compile", command: "mvn", args: ["test-compile"], timeoutSeconds: 240 });
	} else if (hasBackendPom) {
		checks.push({ name: "backend-compile", command: "mvn", args: ["-f", "backend/pom.xml", "test-compile"], timeoutSeconds: 240 });
	}
	if (hasPyproject) {
		linkDirs.add(".venv");
		linkDirs.add("venv");
		checks.push({ name: "pytest", command: "pytest", args: [], timeoutSeconds: 180 });
	}
	if (hasGoMod) {
		checks.push({ name: "go-test", command: "go", args: ["test", "./..."], timeoutSeconds: 180 });
	}

	const payload: Record<string, unknown> = {
		isolation: {
			enabled: true,
			linkDirs: linkDirs.size ? [...linkDirs] : ["node_modules", ".venv", "venv"],
		},
		autonomy: {
			enabled: checks.length > 0,
			maxRepairAttempts: 2,
			resultMaxChars: 4000,
			checks,
		},
	};
	normalizeConfig(payload as Partial<AppConfig>, targetPath);
	writeFileSync(targetPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	return { path: targetPath, checks: checks.length, linkDirs: (payload.isolation as { linkDirs: string[] }).linkDirs };
}
