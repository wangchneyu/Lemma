// 前端静态自检：语法、CSS 结构、id 引用、版本一致性、英文状态词泄漏。
// 用法：npm run check:web
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const webDir = join(root, "web");
const jsDir = join(webDir, "js");
const errors = [];
const warnings = [];

const jsFiles = readdirSync(jsDir).filter((file) => file.endsWith(".js"));
const cssFiles = readdirSync(webDir).filter((file) => file.endsWith(".css"));
const htmlFiles = readdirSync(webDir).filter((file) => file.endsWith(".html"));

// 1. JS 语法
for (const file of jsFiles) {
	try {
		execFileSync(process.execPath, ["--check", join(jsDir, file)], { stdio: "pipe" });
	} catch (error) {
		const detail = String(error.stderr ?? error.message).split("\n").slice(0, 3).join(" ");
		errors.push(`${file}: 语法错误 — ${detail}`);
	}
}

// 2. CSS 括号平衡与孤立闭合括号
for (const file of cssFiles) {
	const text = readFileSync(join(webDir, file), "utf8");
	let depth = 0;
	let orphan = 0;
	for (const line of text.split("\n")) {
		const open = (line.match(/{/g) ?? []).length;
		const close = (line.match(/}/g) ?? []).length;
		if (depth === 0 && close > 0 && open === 0) orphan++;
		depth += open - close;
	}
	if (depth !== 0) errors.push(`${file}: 括号不平衡（结尾 depth=${depth}）`);
	if (orphan) errors.push(`${file}: ${orphan} 处孤立闭合括号`);
}

// 3. JS 引用的静态 id 必须存在于 HTML（动态注入的 id 走白名单）
const html = htmlFiles.map((file) => readFileSync(join(webDir, file), "utf8")).join("\n");
const jsSource = jsFiles.map((file) => readFileSync(join(jsDir, file), "utf8")).join("\n");
const dynamicIds = new Set(["wsFlowSummary", "wsSankeyHost", "wsLineCommentInput", "wsFlowDetails"]);
const referenced = new Set([...jsSource.matchAll(/\$\("#([A-Za-z0-9_-]+)"\)/g)].map((match) => match[1]));
const missingIds = [...referenced].filter((id) => !html.includes(`id="${id}"`) && !dynamicIds.has(id));
if (missingIds.length) errors.push(`JS 引用了 HTML 中不存在的 id：${missingIds.join("、")}`);

// 4. 资源版本一致性（?v=...）
const versions = [...readFileSync(join(webDir, "workspace.html"), "utf8").matchAll(/\?v=([A-Za-z0-9.-]+)/g)].map((match) => match[1]);
const uniqueVersions = [...new Set(versions)];
if (uniqueVersions.length > 1) errors.push(`workspace.html 资源版本不一致：${uniqueVersions.join("、")}`);
if (!uniqueVersions.length) warnings.push("workspace.html 未使用 ?v= 版本号");

// 5. 界面英文状态词泄漏（只提示，不阻断）
const englishStatus = />(pending|WINNER|DROPPED|PASS|FAIL|LIVE)</g;
for (const file of [...htmlFiles.map((name) => join(webDir, name)), ...jsFiles.map((name) => join(jsDir, name))]) {
	const text = readFileSync(file, "utf8");
	const hits = [...text.matchAll(englishStatus)].map((match) => match[1]);
	if (hits.length) warnings.push(`${file.replace(root + "\\", "").replace(root + "/", "")}: 英文状态词 ${[...new Set(hits)].join("、")}`);
}

// 6. 未使用 CSS 类（信息提示）
const workspaceCssFiles = cssFiles.filter((file) => ["workspace.css", "studio.css", "collaboration.css", "sankey.css"].includes(file));
const cssText = workspaceCssFiles.map((file) => readFileSync(join(webDir, file), "utf8")).join("\n");
const classes = [...new Set([...cssText.matchAll(/\.([a-z][a-z0-9-]{2,})/g)].map((match) => match[1]))];
const sources = html + jsSource;
const unused = classes.filter((name) => !sources.includes(name));
if (unused.length > 12) warnings.push(`未使用 CSS 类 ${unused.length} 个（如 ${unused.slice(0, 6).join("、")}）`);

// 输出
for (const message of errors) console.error(`✗ ${message}`);
for (const message of warnings) console.warn(`! ${message}`);
if (errors.length) {
	console.error(`\ncheck:web 失败：${errors.length} 个错误，${warnings.length} 个提示`);
	process.exit(1);
}
console.log(`check:web 通过：${jsFiles.length} 个脚本、${cssFiles.length} 个样式、${htmlFiles.length} 个页面，${warnings.length} 个提示`);
