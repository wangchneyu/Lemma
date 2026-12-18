// Lemma Workspace：入口（只做主题初始化、能力装配与启动）。
import { THEME_KEY, REVIEW_W_KEY, applyTheme } from "./workspace-state.js";
import { bindWorkspace } from "./workspace-bindings.js";

applyTheme(localStorage.getItem(THEME_KEY) || "dark");

try {
	const savedW = Number(localStorage.getItem(REVIEW_W_KEY));
	if (Number.isFinite(savedW) && savedW >= 340 && savedW <= 1100) {
		document.documentElement.style.setProperty("--review-w", `${savedW}px`);
	}
} catch {}

bindWorkspace();
