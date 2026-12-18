# Lemma 当前版本开发范围

- 当前版本以多 Agent 协同完成 coding 任务为主要目标：理解仓库、拆分开发任务、并行实现、代码交接、独立审查、测试构建、失败恢复与人工确认合并。
- 按 coding 场景决定优先级。多 worktree 改动集成、联合测试和代码版本一致性属于核心协作能力。
- CLI 和模型 API 都是编码成员的接入方式；使用 API 不代表非编码场景，不以 CLI 作为产品的主要亮点。
- 后续开源后面向其他开发者或其他领域的单独适配，不属于当前版本范围。未经用户明确要求，不为这些未来适配新增通用业务框架、领域模板或 SDK 抽象。
- 保留已有成员接入、会话隔离、持久化、预算、工具和终端/网页能力；范围澄清不等于授权删除现有功能。执行与会话状态继续由 Pi Durable 管理。
- Windows shell 默认使用 PowerShell 7，优先路径 C:/Users/wangc/AppData/Local/Programs/PowerShell/7/pwsh.exe。

## 启动形态（应用优先）

- 产品主入口是桌面应用形态：Electron 薄壳（`desktop/main.cjs`）内嵌 Lemma 服务（`src/service.ts` → `startMain({ webOnly: true })`），窗口指向 `/workspace`；托盘常驻，关窗不退出。
- `lemma` 默认拉起桌面应用；无 Electron 时降级为「本地服务 + 默认浏览器」。TUI/REPL 代码保留但不再入口化。
- `lemma --headless` / `--issue` / `--issues` / `--pr-sync` 保留为无头入口（CI / 批处理），优先通过 `POST /api/batch` 投递到运行中的实例，避免双进程写同一存储。
- 打包：`npm run dist:app`（electron-builder，NSIS 安装器 + `latest.yml` 自动更新源，发布走 GitHub Releases）。
