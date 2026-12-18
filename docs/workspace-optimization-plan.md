# /workspace 优化完整方案

> 目标版本：Lemma Workspace（`web/workspace.html` + `web/js/workspace*.js`）
> 现状：功能已覆盖发令、协作现场、任务板、Diff 审阅、证据抽屉、日志抽屉、深链与搜索；主要短板转为**可测性、性能上限、审阅深度与运维细节**。
> 约束（来自 `AGENTS.md`）：面向 coding 场景、终端与网页能力等价、不引入通用业务框架/SDK 抽象；Windows/PowerShell 7 环境；离线测试不烧 API。

---

## 1. 现状评估

### 1.1 已具备

| 能力 | 位置 | 状态 |
|---|---|---|
| 三栏外壳（导航 / 对话 / 审阅）与四模式发令 | `workspace.js` `setMode` / 提交链路 | 稳定 |
| 协作现场（桑基流向、阶段条、动态、交付证据） | `workspace-collaboration.js` | 稳定，含单测 |
| 任务板 + 恢复/补资料/重派/解锁/取消派工/查看日志 | `workspace-studio.js` `renderTaskBoard` | 功能完整 |
| 审查证据（验收/复核/对抗/集成/盲审、筛选、Markdown+JSON 导出） | `workspace-collaboration.js` | 功能完整 |
| 对话搜索（高亮、键盘导航）、重命名、项目切换 | `workspace.js` | 功能完整 |
| URL 深链（视图 / 改动） | `workspace-route.js` | 仅 feed / collaboration / tasks / change |
| 行级批注、打回返工、Diff 逐文件跳转 | `workspace.js` | 可用 |
| 静态服务 | `src/admin.ts` `serveStatic` | `cache-control: no-cache`，无校验器、无安全头 |

### 1.2 主要问题（按影响排序）

1. **`workspace.js` 单文件 2195 行**：状态、渲染、事件、对话框、项目选择器、命令面板混在一起，修改成本与回归风险高；纯函数难复用、难测试。
2. **前端零自动化**：现有测试是「字符串断言 + 手工 CDP 脚本」。真实 DOM 行为（事件绑定、focus、dialog、竞态）没有回归保护，每次改动都靠人工点。
3. **Feed 渲染是「全量重建 + 字符串 diff」**：每条 SSE 事件都重建全部条目 HTML；长会话（>500 条）会明显抖动，且 `requestAnimationFrame` 每帧仍有全量计算。
4. **审阅深度不足**：无语法高亮、无并排视图、无「已读」标记、无键盘 j/k 浏览；长 diff 只能滚动。
5. **深链不完整**：只到「改动」，无法直接分享「某个任务 / 某份证据 / 某条日志」；`history` 只用 `replaceState`，浏览器前进后退不生效。
6. **可访问性与健壮性缺口**：无全局错误兜底、流式输出无 `aria-live` 播报、弹窗焦点管理依赖原生 `dialog`、移动端未做触控尺寸校验。
7. **静态资源与安全细节**：手工 `?v=studio-N` 易漏改；无 `ETag`/`Last-Modified`（`no-cache` 下每次全量传输）；无 CSP / `X-Content-Type-Options` / `Referrer-Policy`。
8. **可观测性缺失**：前端异常、慢渲染、导出/筛选使用情况没有记录，问题只能靠用户复述。

---

## 2. 优化原则

1. **薄外壳**：网页只做投影与控制，所有执行语义留在 Durable/内核；前端不新增业务规则。
2. **无构建步骤**：继续 ESM 直出静态文件，不引入打包器；拆分靠多文件 `import`。
3. **纯函数优先**：渲染与投影保持「state → html/markdown」纯函数，可直接单测；DOM 副作用集中在少量模块。
4. **渐进替换**：每个 PR 可独立上线、可回滚；不做一次性重写。
5. **预算法开发**：先定性能与体积预算，再改实现；超预算不合并。
6. **零新依赖优先**：确需真实 DOM 测试时只引入 1 个 devDependency（`happy-dom`），运行时不新增依赖。

---

## 3. 里程碑与任务清单

### 阶段 A：可测性与模块化（P0，约 2–3 人日）

| ID | 任务 | 文件 | 验收标准 | 估时 |
|---|---|---|---|---|
| A1 | 拆分 `workspace.js`：`workspace-state.js`（状态+prefs）、`workspace-feed.js`（feed 渲染）、`workspace-review.js`（审阅/批注/草稿）、`workspace-dialogs.js`（证据/日志/重命名/项目选择器）、`workspace-app.js`（绑定与入口） | `web/js/` | 每个文件 ≤600 行；无循环依赖；首屏行为不变 | 1.5d |
| A2 | 纯函数导出与 `// @ts-check` + JSDoc 类型 | 拆分后各模块 | `tsc --allowJs --checkJs --noEmit` 零错误；`renderX` 均为纯函数 | 0.5d |
| A3 | 引入 `happy-dom` 组件测试：mount `workspace.html` 骨架 → 触发事件 → 断言 DOM/请求 | `test/workspace-dom.ts`、`package.json` | 覆盖：模式切换、搜索过滤+键盘、证据筛选、任务操作按钮、对话框开关、深链还原 | 1d |
| A4 | `scripts/check-web.mjs`：模块语法、CSS 括号平衡、未使用类名、`?v=` 一致性、HTML id 引用完整性 | `scripts/`、`package.json` `check:web` | 命中人工发现的 4 类问题；CI 可跑 | 0.5d |
| A5 | 静态服务加固：`ETag`(mtime+size) + `304`、`X-Content-Type-Options`、`Referrer-Policy`、`Content-Security-Policy`（`script-src 'self'`、`style-src 'self' 'unsafe-inline'`） | `src/admin.ts` | 二次加载返回 304；CSP 下页面零违规（控制台无 CSP 报错） | 0.5d |

**阶段出口**：`npm run check:web` + `test/workspace-dom.ts` 全绿；`workspace.js` 消失，入口改为 `workspace-app.js`。

### 阶段 B：性能与规模（P1，约 2 人日）

| ID | 任务 | 文件 | 验收标准 | 估时 |
|---|---|---|---|---|
| B1 | Feed 增量渲染：按 `entryKey` 缓存 HTML（`id+updatedAt+status` 作版本），只重建变化的条目；避免每帧全量拼字符串 | `workspace-feed.js`、`workspace-studio.js` | 1000 条会话，单次 SSE 更新 p95 < 16ms（Performance panel） | 1d |
| B2 | SSE 合批：`items/live/job-output` 统一进 100ms 窗口，合并为一次渲染；滚动中暂停非可见区更新 | `workspace-app.js` | 50 events/s 突发下渲染 ≤10 次/s，滚动不掉帧 | 0.5d |
| B3 | 长列表窗口化：feed 超过 300 条时只渲染可视区 ±200 条，配「加载更早」入口 | `workspace-feed.js` | DOM 节点 ≤ 3000；内存 2h 会话 < 300MB | 0.5d |
| B4 | 协作视图 memo：`buildCollaboration` 按 `(topology.updatedAt, tasks.updatedAt, changes.updatedAt, cards.length)` 缓存 | `workspace-collaboration.js` | 空闲刷新重复调用零重复计算 | 0.25d |
| B5 | 响应式回归：360 / 768 / 1024 / 1440 四档截图对比，触控目标 ≥40px，`safe-area-inset` | CSS + 截图脚本 | 四档无横向滚动、无遮挡、操作可点 | 0.5d |

**预算**：本地首屏可交互 < 300ms；静态资源总量（gzip 前）< 350KB；单次交互响应 < 100ms。

### 阶段 C：审阅与日志体验（P1，约 2–3 人日）

| ID | 任务 | 文件 | 验收标准 | 估时 |
|---|---|---|---|---|
| C1 | Diff 语法高亮：内置极简 tokenizer（TS/JS/JSON/CSS/MD），未知语言降级纯文本 | `workspace-review.js` | 无第三方依赖；10k 行 diff 渲染 < 200ms | 1d |
| C2 | 并排（side-by-side）与折叠全部/展开全部；状态存 localStorage | 同上 | 两种视图可切换且保持滚动锚点 | 0.5d |
| C3 | 「已读」标记：按 `changeId:path` 记录，侧栏与文件条显示未读计数 | 同上 + CSS | 刷新后保留；全部已读时按钮变绿 | 0.5d |
| C4 | Diff 键盘导航：`j/k` 上下文件、`[`/`]` 跳改动、`c` 添加行批注 | 同上 | 不干扰输入框与弹窗 | 0.5d |
| C5 | 日志抽屉增强：跟随开关、复制全部、下载 `.log`、按关键字高亮 | `workspace-dialogs.js` | 10k 行日志滚动流畅；导出内容与界面一致 | 0.5d |
| C6 | 证据抽屉按任务名/编号搜索 + 「复制证据摘要」 | `workspace-collaboration.js`、`workspace-dialogs.js` | 搜索与筛选可叠加；摘要与导出 Markdown 同源 | 0.5d |

### 阶段 D：协作能力与深链补全（P2，约 2–3 人日）

| ID | 任务 | 文件 | 验收标准 | 估时 |
|---|---|---|---|---|
| D1 | 任务详情抽屉：备注时间线、每次派工、恢复计划、验收与复核历史、关联改动 | `workspace-dialogs.js` | 数据全部来自 `/api/state`，不新增接口；空态清晰 | 1d |
| D2 | 任务依赖缩略图（DAG 小图）与「阻塞原因」一跳定位 | `workspace-studio.js` | 点击节点跳对应任务卡 | 0.5d |
| D3 | 集成修复入口：失败/冲突时在交付面板直接选成员 `repair`（走 `/api/integrations/:id/repair`） | `workspace-collaboration.js` | 与终端 `/integrate repair` 等价；二次确认 | 0.5d |
| D4 | 深链扩展：`#/task/<id>`、`#/evidence`、`#/log/<jobId>`、`#/evidence?...filter=`；改用 `history.pushState` + `hashchange` | `workspace-route.js`、`workspace-app.js` | 前进/后退可还原视图；刷新保持；非法片段回落 | 0.5d |
| D5 | 快捷键体系：`g c / g t / g e`、`?` 帮助面板、`Esc` 统一关闭层 | `workspace-app.js` | 与现有 `⌘K`、`/`、`Alt+1..4` 不冲突；帮助面板可搜索 | 0.5d |
| D6 | URL 分享：菜单与命令面板提供「复制当前视图链接」 | `workspace-app.js` | 链接打开后视图/筛选/选中项一致 | 0.25d |

---

## 4. 质量门禁（每个 PR 必过）

1. `npx tsc -p .`（后端）与 `npx tsc --allowJs --checkJs --noEmit -p tsconfig.web.json`（前端 JSDoc 检查）。
2. `node --test test/workspace-dom.ts` + 现有 `test/workspace-collaboration.mjs`。
3. `npm run check:web`（结构/死代码/版本号一致性）。
4. `npm run test:workspace-ui`（CDP 冒烟：加载 → 切三个视图 → 开证据/日志 → 筛选 → 导出 → 无未捕获异常）。
5. 可访问性检查清单：键盘可达新交互、`aria-*` 完整、对比度 ≥ 4.5:1、`prefers-reduced-motion` 生效。
6. 性能预算：Feed 更新 p95、首屏可交互时间、DOM 节点数（记录到 PR 描述）。

---

## 5. 指标看板（改造前 → 目标）

| 指标 | 现状（估） | 目标 |
|---|---|---|
| 首屏可交互（本地） | ~400–600ms | < 300ms |
| 1000 条会话单次更新 | 全量重建，~40–80ms | p95 < 16ms |
| 50 events/s 突发渲染次数 | 每事件一次 | ≤ 10 次/s |
| DOM 节点（长会话） | 线性增长 | ≤ 3000 |
| 前端自测覆盖 | 0 个 DOM 测试 | ≥ 12 场景 |
| 控制台异常 | 依赖人工观察 | 0（CI 断言） |
| 静态资源传输 | 每次全量 | 二次 304 |

---

## 6. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 拆分引入循环依赖/初始化顺序问题 | 按「纯函数 → 状态 → DOM」单向依赖；入口只 import 一次；每个 PR 只搬一个区域 |
| 增量渲染导致状态丢失（展开态/滚动/选区） | 复用现有 `reconcileFeed` 的保留策略，新增版本键；补 DOM 测试覆盖展开态与滚动 |
| 窗口化影响搜索/跳转 | 搜索命中先跳到目标区间再渲染；保留「加载更早」与锚点定位 |
| CSP 误伤内联样式/预览图 | 先 `Content-Security-Policy-Report-Only` 观察一周，再切强制；`style-src` 放开 `'unsafe-inline'` |
| `happy-dom` 与真实浏览器差异 | 只用于组件级断言；关键流程保留 CDP 冒烟（真实 Edge） |
| 并行改动冲突（多人同时改 workspace） | A1 拆分先行；拆分后按文件分工；CSS 按层（layout / 组件 / 视图）分区 |

回滚策略：每个阶段独立可回退；A1 拆分保持 `workspace.html` 单入口与相同 `?v=`，回退只需恢复入口文件；B/C/D 功能用 localStorage 开关或 URL 参数灰度（如 `?swap=1`）。

---

## 7. 排期建议

| 阶段 | 内容 | 人日 | 依赖 |
|---|---|---|---|
| A | 可测性与模块化 | 2–3 | 无 |
| B | 性能与规模 | 2 | A 完成（或与 A3 并行） |
| C | 审阅与日志 | 2–3 | A 完成 |
| D | 协作与深链 | 2–3 | A/B 完成（D4 依赖 A1） |
| 合计 | | 8–11 人日 | |

并行建议：A1/A2 由一人先做（0.5d 出骨架），之后 B、C、D 可分三路并行，A3/A4/A5 随路补齐。

---

## 8. 立即可开工的前 5 个 PR

1. **PR-1（A3+A4）**：`happy-dom` + `test/workspace-dom.ts` 覆盖现有 6 个交互；`scripts/check-web.mjs` 落地 `npm run check:web`。
2. **PR-2（A1 第一批）**：抽出 `workspace-collaboration.js` 之外的状态与 prefs、深链、对话框到独立模块，`workspace.js` 只留绑定（单文件降到 ≤900 行）。
3. **PR-3（A5）**：`ETag/304` + 安全头 + 去掉手工版本号（用内容哈希注入或 `no-cache` + validator）。
4. **PR-4（B1）**：Feed 条目级 memo + 合批，附带性能对比截图。
5. **PR-5（C5+C6）**：日志抽屉复制/下载/跟随；证据搜索 + 摘要复制。

---

## 9. 明确不做

- 不迁移 React/Vue/Svelte，不引入打包器与设计系统。
- 不新增运行时依赖；devDependency 仅允许 `happy-dom`（以及可选的 `@axe-core/playwright` 用于本地可访问性自查）。
- 不为「未来多领域适配」抽象前端 SDK 或插件体系（见 `AGENTS.md`）。
- 不改动执行语义：所有状态仍由 Pi Durable / 内核决定，网页只做投影与控制。

---

## 10. 待办归口

方案中的未完成项（性能、可测性、静态服务、审阅增强）与新增项统一维护在 **[workspace-backlog.md](workspace-backlog.md)**，本文只保留设计与工程原则。
