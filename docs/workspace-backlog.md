# /workspace 待办清单（Backlog）

> 单一待办入口。方案文档只讲「为什么」，这里讲「还剩什么、做到什么算完」。
> 关联：[设计评审与方案](workspace-design-review.md) · [工程方案](workspace-optimization-plan.md)
> 更新约定：完成一项就把状态改为 ✅ 并补一行验收证据；新增项必须有「验收标准」。

---

## 0. 已完成（W1–W4）

| 批次 | 内容 | 证据 |
|---|---|---|
| W1 | 顶栏收敛、右栏互斥、移动端底部导航与左栏抽屉 | 1440/1024/390 截图 + CDP 断言；`workspace.js` 顶栏 712px 单行 |
| W2 | 协作详情首屏四块、桑基折叠、窄屏图表重做 | 首屏闸门可见、`#wsFlowDetails` 默认收起、390 标签不裁切 |
| W3 | 任务板固定四段 + 依赖迷你图、⋯ 操作菜单、Diff 吸顶/折行/已读/主按钮 | 单元测试 + CDP（折行 164→0、已读 2/2、sticky） |
| W4 | 字号收敛 ≥11px、对比度修正、断线/加载/错误/空态、`check:web` | 无 <11px 文本；`npm run check:web` 0 错误 |
| W5 | Feed 条目级 memo（含时间格式化缓存）、SSE 100ms 合批、150 条渲染窗口 + 展开更早 | 1000 条会话：DOM 1142 节点、单次更新约 10ms、50 事件突发 8 次渲染 / p95 7.3ms、窗口展开保持滚动位置 |
| W6 | 拆分 `workspace.js`：state/render/feed/review/dialogs 五个模块 + 入口（2487→1339 行）；happy-dom 组件测试 | 7 个模块最大 1339 行（入口），组件测试 8 组断言；CDP 冒烟全绿 |
| W7 | 入口再拆：shell/sync/actions/bindings 四模块，入口 14 行；前端 `checkJs` 类型检查（`typecheck:web`）0 错误 | 最大模块 718 行；`npm run typecheck:web` 0 错误；CDP 冒烟 3 组全绿 |
| W8 | Diff 语法高亮（内置 tokenizer，TS/CSS/JSON 等）、j/k 文件、[/] hunk、c 行批注快捷键 | 高亮 token 实测 7 keys/1 string/1 number/1 comment；j/k 跳转 [1,0,2]；组件测试 11 组 |
| W9 | 任务详情抽屉（验收/复核/时间线/恢复重派）、深链 task/log/evidence、并排 Diff + 折叠全部 | 深链 3 条实测打开正确；并排/折叠 CDP 通过；组件测试 13 组 |
| W10 | 日志工具/证据搜索摘要/集成修复/g-快捷键/复制链接/B4 memo/A5 静态安全与 ETag/A6 视觉脚本/E1-E2 状态播报 | 6 项 CDP 全过、CSP 头单测、视觉脚本 5 图 |

---

## 1. 性能（P0，收益最直接）

| ID | 任务 | 范围 | 验收标准 | 估时 |
|---|---|---|---|---|
| B1 ✅ | Feed 条目级 memo：按 `entryKey + 指纹` 缓存 HTML（含 formatTime 缓存），只重建变化条目 | `workspace.js`、`workspace-studio.js`（`feedFingerprint`） | 实测单次更新 10–12ms；重复事件 DOM 不重建（2.5–4ms） | 已完成 |
| B2 ✅ | SSE 合批：100ms 窗口合并渲染；页面隐藏暂停、滚动中顺延 | `workspace.js`（`scheduleFeedFlush`） | 实测 50 事件 / 1.5s 仅 8 次渲染，p95 7.3ms | 已完成 |
| B3 ✅ | 长会话窗口化：默认渲染最近 150 条，「展开更早」/滚动到顶自动展开并保持滚动位置 | `workspace-studio.js`（`feedWindowSlice`） | 1000 条会话 DOM 1142 节点（原 7601）；展开 91→181 条、滚动锚定 | 已完成 |
| B4 ✅ | 协作视图 memo：按任务/派工/卡片/输出版本缓存 `buildCollaboration` | `workspace-collaboration.js` | 相同快照复用对象；状态变化正确失效（单测） | 已完成 |

## 2. 工程化与可测性（P0）

| ID | 任务 | 范围 | 验收标准 | 估时 |
|---|---|---|---|---|
| A1 ✅ | 拆分为 state/render/feed/review/dialogs/shell/sync/actions/bindings，入口 14 行；最大模块 718 行（bindings，可再拆） | `web/js/workspace-*.js` | 无循环依赖、行为不变；入口 14 行 | 已完成 |
| A2 ✅ | 前端类型检查：`tsconfig.web.json`（allowJs+checkJs，DOM 宽松声明），`npm run typecheck:web` | `tsconfig.web.json`、`web/js/workspace-globals.d.ts` | 0 错误；已接入 `test:web` | 已完成 |
| A3 ✅ | `happy-dom` 组件测试：reconcile/展开态/工具卡/竞速卡/Markdown/Diff/已读/深链 | `test/workspace-dom.ts` | 8 组 20+ 断言；`npm run test:web` 已接入 `npm test` | 已完成 |
| A5 ✅ | 静态服务：ETag/304、nosniff、Referrer-Policy、X-Frame-Options、CSP（script/style/font/connect） | `src/admin.ts`、`test/web-controls.ts` | 304 与安全头单测；CSP 允许自托管脚本与 Google Fonts | 已完成 |
| A6 ✅ | 视觉基线脚本：静态服务 + Edge headless + 固定夹具，输出 5 张截图 | `scripts/workspace-visual.mjs`（`npm run visual:workspace`） | `output/visual-*/` 生成 feed/collaboration/tasks/review/review-split | 已完成 |

## 3. 审阅体验（P1）

| ID | 任务 | 范围 | 验收标准 | 估时 |
|---|---|---|---|---|
| C1 ✅ | Diff 语法高亮（内置 tokenizer，按扩展名识别 TS/JSON/CSS/PY/GO/RS/SH，MD 与未知语言退回纯文本） | `workspace-render.js`（`highlightCode/languageForPath`） | 无第三方依赖；字符串/注释安全转义；token 颜色跟随主题 | 已完成 |
| C2 ✅ | 并排视图 + 折叠/展开全部；并排模式只读（行批注仅统一视图） | `workspace-review.js`（`renderSplitDiff`） | 增删行成对展示；折行开关在并排下同样生效 | 已完成 |
| C4 ✅ | Diff 键盘：`j/k` 文件、`[`/`]` hunk、`c` 打开首条增删行批注 | `workspace-review.js`（`navigateReview/startReviewComment`） | 输入框/弹窗内不拦截；跳转高亮目标文件 | 已完成 |
| C5 ✅ | 日志抽屉：跟随开关、搜索高亮、复制、下载 `.log` | `workspace-dialogs.js`、`workspace-bindings.js` | 输入搜索实时标记；跟随可暂停；复制/下载内容与界面一致 | 已完成 |
| C6 ✅ | 证据抽屉：文本搜索（任务/证据/集成/盲审）+ 复制摘要 | `workspace-collaboration.js`（`filterReviewEvidenceByText/summarizeReviewEvidence`） | 搜索与状态筛选可叠加；摘要与导出同源 | 已完成 |

## 4. 协作能力与深链（P1）

| ID | 任务 | 范围 | 验收标准 | 估时 |
|---|---|---|---|---|
| D1 ✅ | 任务详情抽屉：验收/机器检查/复核/对抗/派工与恢复时间线/关联改动 + 恢复·补资料·重派入口 | `workspace-studio.js`（`renderTaskDetail`）、`workspace-dialogs.js` | 数据全部来自 `/api/state`；任务卡标题点击打开；测试覆盖转义 | 已完成 |
| D3 ✅ | 集成修复入口：失败/冲突时在交付面板选成员 `repair` | `workspace-collaboration.js`、`workspace-bindings.js` | 与终端 `/integrate repair` 等价；二次确认 | 已完成 |
| D4 ✅ | 深链扩展：`#/task/<id>`、`#/evidence[/task/<id>]`、`#/log/<jobId>`（沿用 replaceState + hashchange） | `workspace-route.js`、`workspace-bindings.js` | 三条深链实测打开正确；非法片段回落 feed | 已完成 |
| D5 ✅ | 快捷键：`g c/t/e`、`?` 帮助面板、`Esc` 关闭、`/` 搜索 | `workspace-bindings.js`、帮助弹窗 | 与 `⌘K`、`Alt+1..4`、j/k 不冲突 | 已完成 |
| D6 ✅ | 复制当前视图链接（⋯ 菜单 + 命令面板） | `workspace-bindings.js`、`workspace-dialogs.js` | 复制 `location.href`，含当前深链 | 已完成 |

## 5. 细节与一致性（P2）

| ID | 任务 | 验收标准 |
|---|---|---|
| E1 ✅ | 断线时状态点为警示色并显示「连接断开」 | `workspace-shell.js`、CSS | 断线/恢复即时切换 | 已完成 |
| E2 ✅ | 流式与执行结束的 `aria-live` 播报（隐藏 announcer） | `web/workspace.html`、`workspace-shell.js` | 读屏可播报开始/结束 | 已完成 |
| E3 | Ops 页（`web/style.css`）与 Workspace 共用主题 token | 切主题两页一致；删除无人引用的 ops 样式 |
| E4 ✅ | 字体离线兜底：系统字体栈（Inter/Noto → Segoe/雅黑）已内置 | CSS | 断网无阻塞、字宽塌陷可接受 | 已完成 |
| E5 | 移动端手势：左滑返回、下拉刷新（可选） | 不破坏滚动与输入 |

---

## 6. 建议排期

| 顺序 | 内容 | 说明 |
|---|---|---|
| 1 | B1 + B2 | 直接解决长会话卡顿，改动集中在 feed 渲染 |
| 2 | A1 + A3 | 拆分后补 DOM 测试，后续所有改动受益 |
| 3 | C1 + C4 | 审阅体验最影响「愿不愿意在网页上做代码判断」 |
| 4 | D1 + D4 | 任务上下文与可分享链接补齐协作闭环 |
| 5 | A5 + A6 + E1–E4 | 运维与一致性收尾 |

## 7. 质量门禁（所有任务通用）

1. `npx tsc -p .` + （A2 完成后）`tsc -p tsconfig.web.json`
2. `npm run check:web`（已接入 `npm test`）
3. `node --no-warnings test/workspace-collaboration.mjs` + 相关 node 测试
4. CDP 冒烟：三视图 / 证据 / 日志 / 筛选 / 导出，零未捕获异常
5. 性能或可访问性有改动时：附数据与截图
