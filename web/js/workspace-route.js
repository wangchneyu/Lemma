// 工作区 URL 深链：#/feed、#/collaboration、#/tasks；可叠加 change/task/log/evidence 片段。
// 纯函数，便于离线测试；不读写 DOM。
export const WORKSPACE_TABS = ["feed", "collaboration", "tasks", "worktrees", "resources"];

const isTab = (value) => WORKSPACE_TABS.includes(value);
const decode = (value) => {
	const raw = String(value ?? "").trim();
	if (!raw) return "";
	try { return decodeURIComponent(raw); } catch { return raw; }
};

/** 解析 location.hash；无法识别时回落到对话流，不抛错。 */
export function parseWorkspaceRoute(hash) {
	const raw = String(hash ?? "").replace(/^#\/?/, "").trim();
	const route = { tab: "feed", changeId: null };
	if (!raw) return route;
	const parts = raw.split("/").filter(Boolean);
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index];
		if (part === "change" || part === "changes") {
			const id = decode(parts.slice(index + 1).join("/"));
			if (id) route.changeId = id;
			break;
		}
		if (part === "task") {
			const id = decode(parts.slice(index + 1).join("/"));
			if (id) route.taskId = id;
			break;
		}
		if (part === "log") {
			const id = decode(parts.slice(index + 1).join("/"));
			if (id) route.logJobId = id;
			break;
		}
		if (part === "evidence") {
			route.evidence = true;
			if (parts[index + 1] === "task" && parts[index + 2]) route.taskId = decode(parts.slice(index + 2).join("/"));
			break;
		}
		if (isTab(part) && index === 0) { route.tab = part; continue; }
		// 未知片段不影响已识别的视图，避免外部粘贴链接把界面打空。
	}
	return route;
}

/** 生成可分享的 hash；空改动编号时只带视图。 */
export function workspaceHash(tab, changeId) {
	const base = `#/${isTab(tab) ? tab : "feed"}`;
	const id = String(changeId ?? "").trim();
	return id ? `${base}/change/${encodeURIComponent(id)}` : base;
}
