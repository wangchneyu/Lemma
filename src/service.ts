// 应用模式服务入口：Electron 壳 / 浏览器降级模式 / 测试共用。
// 启动 Lemma 服务与本地网页（不含 TUI/REPL），resolve 时服务已停止。

import { startMain, type MainWebInfo } from "./main.ts";

export type { MainWebInfo as ServiceReadyInfo };

export interface ServiceStartOptions {
	/** Lemma 参数（默认取 process.argv.slice(2)） */
	argv?: string[];
	/** 服务就绪回调（拿 url 打开窗口/浏览器） */
	onReady?: (info: MainWebInfo) => void;
	/** 为 false 时 stop() 不强制 process.exit，由宿主控制退出（Electron 用 false） */
	autoExit?: boolean;
}

export async function startService(options: ServiceStartOptions = {}): Promise<void> {
	await startMain({
		argv: options.argv,
		webOnly: true,
		autoExit: options.autoExit ?? false,
		onWebReady: (info) => options.onReady?.(info),
	});
}
