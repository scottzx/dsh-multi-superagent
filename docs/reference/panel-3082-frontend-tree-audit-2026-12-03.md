---
title: ":3082 前端结构树与「负责人任务工单视图」深度调研报告"
author: "dsh-superagent Frontend Layout & Ticket UI Researcher (subagent) / PM"
date: "2026-12-03"
scope: "src/client/*, src/app/api.ts, src/app/http.ts, src/app/views/*, src/core/model.ts, src/core/stage.ts"
status: "read_only_audit_archived"
---

# `:3082` 前端结构树与「负责人任务工单视图」深度调研报告

> 调研范围：`/Users/scott/src/dsh-superagent` 下 `src/client/` 全部浏览器端源码、`src/app/api.ts`、`src/app/http.ts`、`src/app/views/*.ts` 及 `src/core/model.ts`、`src/core/stage.ts`（严格只读核查，所有路径与行号均来自当前 `HEAD` 源码）。

> 后续状态（2026-12-18 更新）：本报告记录的 `sidebar.right.tab.guide`（chain 接管原生指南页）现已移除——检查器改为通过 `sidebarRightTabs` 注册的并列右栏 tab（`dsh-superagent-inspector`，展开时位于第一个 tab，关闭按钮隐藏，被其他途径关闭后自动补回），原生指南页恢复渲染自身卡片。报告其余内容仍为 2026-12-03 快照。

---

## 一、完整前端结构树（Component & Layout Tree）

`dsh-superagent` 并非独立 SPA，而是作为 DSH（`:3082`）的 Cordis 浏览器插件，通过 `apply(ctx)`（`src/client/index.tsx:L239-L254`）向宿主注入 **6 个 UI Slot**（左侧图标、左侧名册、2 个主工作区面板、会话右侧检查栏/指南栏、插件管理配置页）。

```text
DSH Host (:3082) ── apply(ctx) [src/client/index.tsx:L239-L254]
│
├─ [Slot: sidebar.panellist] (id='dsh-superagent', order=10)
│   └─ HammerIcon [src/client/index.tsx:L37-L41]  // 切入管理面板
│
├─ [Slot: sidebar.workspaces] (priority=-1_000_000，抢占并替换原生会话列表)
│   └─ MountedRoster [src/client/index.tsx:L221-L235]
│       └─ RosterBoundary [src/client/index.tsx:L264-L268]
│           └─ PanelProvider (仅传 openSession，未传 navigate!) [src/client/index.tsx:L226-L233]
│               └─ Roster [src/client/roster.tsx:L226-L385]
│                   ├─ 窄轨模式 (!wide): Bob + 最多6位业务主理 + 最多5个群聊头像 [L298-L324]
│                   └─ 宽栏模式 (wide): [L331-L384]
│                       ├─ 筛选框 Input (筛选角色/工单/状态) [L333-L337]
│                       ├─ Bob 编排总控入口 (打开 masterId 原生 1:1 Session) [L338-L350]
│                       ├─ 业务主理区块 + Create (新建业务主理 Modal) [L25-L61, L352-L363]
│                       │   └─ SpecialistBranch (可折叠树) [src/client/roster.tsx:L129-L218]
│                       │       ├─ 主理行 -> 打开 native Session `superagent-<id>` [L152-L161]
│                       │       ├─ 只读参谋行 (companionSessionId) -> 打开 companion Session [L170-L177]
│                       │       ├─ 活跃工位列表 (visible: !worker.archived) [L178-L197]
│                       │       │   ├─ 本地 DSH -> openSession(worker.sessionId)
│                       │       │   ├─ 远端 A2A -> openA2A(worker) + 外链 a2aWorkbenchUrl
│                       │       │   └─ hover 出现「归档」按钮 -> POST tickets/:id/archive
│                       │       └─ 已归档折叠区 (archived: worker.archived) + 「取消归档」[L198-L215]
│                       └─ 群聊区块 (kind==='group'，全员群置顶) -> 打开 GROUP_PANEL_ID [L364-L383]
│
├─ [Slot: main, key='dsh-superagent']  // 管理面板（居中单栏 max-width: 960px）
│   └─ Mounted [src/client/index.tsx:L202-L210]
│       └─ App [src/client/app.tsx:L231-L260] (持有 sessionStorage 路由栈 + 监听 TEAM_OPEN)
│           └─ PanelProvider (唯一注入真实 navigate / back / openSession 的根) [L257-L259]
│               └─ Pages [src/client/app.tsx:L196-L228]
│                   ├─ Header [src/client/app.tsx:L180-L194]
│                   │   ├─ SearchBox + SearchResults (全局 combobox 搜索工单/线程/触发) [L89-L178]
│                   │   ├─ Glossary (中英术语表 + 5态图形图例 Modal) [L37-L69]
│                   │   └─ 「与 Bob 对话」按钮 (openSession(masterId)) [L189-L190]
│                   ├─ SegmentedTabs (7 个顶层页签) [src/client/controls.tsx:L89-L116]
│                   │   路由表 [src/client/route.ts:L7-L19]:
│                   │   1. overview   -> OverviewPage [src/client/overview.tsx:L68-L112]
│                   │      ├─ Section「待处理工单」: TicketLine(question, onChanged) [L82-L86]
│                   │      ├─ Section「系统问题」: ProblemLine [L11-L66, L87-L90]
│                   │      ├─ Section「过去 24 小时」: 到达/被过滤/已评估/接单或续做/放弃发送 [L91-L100]
│                   │      └─ Section「执行器」: 执行中/A2A在途/并发上限/排队/等待新触发 [L101-L110]
│                   │   2. source     -> SourceStatus [src/client/source.tsx:L141-L156]
│                   │      └─ SourceRow [L95-L139] + 24h 被过滤触发折叠 + DroppedReplies [L70-L94]
│                   │   3. trigger    -> TriggerStatus [src/client/trigger.tsx:L10-L27] (列表)
│                   │                    | ThreadPage [src/client/thread.tsx:L108-L176] (详情)
│                   │      ├─ 订阅此线程的工单: TicketLine [L140-L143]
│                   │      ├─ 线程决定折叠: DecisionLine [L144-L149]
│                   │      ├─ 关联线程列表 [L150-L155]
│                   │      ├─ 触发时间线: TriggerItem + automatedRuns 折叠 [L28-L56, L156-L168]
│                   │      └─ 取消订阅 ConfirmButton [L169-L174]
│                   │   4. eval       -> EvalStatus [src/client/eval.tsx:L16-L65]
│                   │      ├─ SegmentedControl 双轨切换: intake (入口意图评估) | delivery (交付验收评审)
│                   │      ├─ intake 轨: 5筛选 Pill + DecisionLine [src/client/rows.tsx:L95-L123]
│                   │      └─ delivery 轨: 4裁决 Pill + ReviewLine [src/client/rows.tsx:L126-L151]
│                   │   5. execution  -> ExecutionStatus [src/client/execution.tsx:L14-L55] (列表)
│                   │                    | TicketPage [src/client/ticket.tsx:L108-L201] (详情)
│                   │      ├─ ExecutionStatus: 执行器负载指标 + 暂停/恢复 + 5状态 Pill + TicketLine 列表
│                   │      └─ TicketPage:
│                   │          ├─ PageHead (标题 + 打开原文 / 重试 / 打开Session或网关工作台) [L130-L138]
│                   │          ├─ 状态行 (StageMark + 授权强度 + 发起人 + 更新时间) [L140-L145]
│                   │          ├─ 提示横幅 (Attention待人工决定 / blocked或failed报告 / deliveryError) [L147-L158]
│                   │          ├─ MandateDetails (触发源/决策理由/方向证据/授权范围/策略版本) [L68-L106]
│                   │          ├─ 未送达输入 InputList [L14-L38, L160-L163]
│                   │          ├─ 订阅的线程 ThreadLine 列表 [L164-L167]
│                   │          ├─ 5个折叠 Details: 派工(>1次才显) / 环境 / 通道 / 已送达输入 / 标识 [L168-L194]
│                   │          └─ 危险区: 停止工单 ConfirmButton [L195-L199]
│                   │   6. team       -> TeamPage [src/client/team.tsx:L451-L453]
│                   │      ├─ TeamHome [L385-L411]:
│                   │      │   ├─ BobCard [L36-L75]
│                   │      │   ├─ SpecialistsSection (卡片网格 + CreateSpecialist / EditSpecialistModal / ProfileForm) [L77-L216]
│                   │      │   └─ 群聊/私聊列表: CreateTeam [L218-L275] + TeamLine [L277-L311]
│                   │      └─ TeamDetail [L413-L448]:
│                   │          ├─ PageHead + ChangeOwner [L335-L362] + CloseTeam [L364-L383]
│                   │          ├─ 团队信息 KV [L427-L442]
│                   │          ├─ 任务列表: TeamTaskLine [L313-L333, L443-L445]
│                   │          └─ TeamChat [src/client/chat.tsx:L143-L193] (StatusStrip + Bubble + Composer + ProfileForm)
│                   │   7. settings   -> SettingsPage [src/client/settings.tsx:L13-L38] (左侧5分组导航)
│                   │      ├─ source     -> SettingsProvider + SourceSettings / SourceCard [src/client/source.tsx:L14-L68]
│                   │      ├─ eval       -> SettingsProvider + EvalSettings (PolicyBlock / AdmissionTable / EvalBlock) [src/client/eval.tsx:L171-L262]
│                   │      ├─ execution  -> SettingsProvider + ExecutionSettings + EnvironmentVariables [src/client/execution.tsx:L58-L131]
│                   │      ├─ prompts    -> PromptsPage / PromptsEditor (edit|full|history + Diff) [src/client/prompts.tsx:L20-L295]
│                   │      └─ deployment -> DeploymentPage (DSH ConfigForm 机器限额) [src/client/deployment.tsx:L33-L84]
│
├─ [Slot: main, key='dsh-superagent-group']  // 独立全高群聊工作区（与管理面板分离）
│   └─ MountedGroupChat [src/client/index.tsx:L213-L219]
│       └─ PanelProvider (仅传 openSession，未传 navigate!) [L216-L218]
│           └─ GroupChatPage [src/client/group-chat.tsx:L421-L632]
│               ├─ 顶栏 Header (面包屑返回管理面板 + 群名/群主 + 侧栏开关 + 群信息抽屉开关 + 设置图标) [L530-L572]
│               ├─ 主聊天列 (.dt-gc-main): 消息流 MessageTurn [L54-L105] + 回到底部 + GroupComposer [L161-L326]
│               ├─ 右侧抽屉 A (按需打开): InfoDrawer [L328-L418] (成员列表/私聊/工作说明 + TeamTasks + 暂停/换群主/收口)
│               ├─ 右侧检查栏 B (≥1200px 默认展开): ConversationRightSidebar (mode='group', 宽 320px) [L619-L627]
│               └─ 弹窗: ProfileForm (编辑成员 AGENTS.md & 查看 Skills) [src/client/chat.tsx:L199-L239]
│
├─ [Slot: rightbar.session (priority=1_000_000 兜底) & sidebar.right.tab.guide (chain 替换)]
│   └─ registerSessionSidebar [src/client/index.tsx:L188-L199]
│       └─ GuideInspector / GuideInspectorBody [src/client/index.tsx:L147-L173]
│           ├─ 若是 superagent-* / orchestrator-* 会话 (非 companion-*):
│           │   ├─ SuperagentSessionInspector -> PanelProvider (无 navigate/openSession!) [L107-L109]
│           │   │   └─ SessionInspectorBody [L91-L105]
│           │   │       └─ ConversationRightSidebar (mode='specialist') [src/client/right-sidebar.tsx:L288-L360]
│           │   │           ├─ Tab「任务」: TasksPanel -> TaskRows (活跃委派工单) [L128-L171]
│           │   │           ├─ Tab「状态」: SpecialistStatus (目录/ACP角色/在线/能力) [L215-L254]
│           │   │           └─ Tab「记忆」: MemoryPanel (只读 AGENTS.md + 已结束工单 outcomes) [L257-L282]
│           │   └─ 底部原生工具快捷栏: GuideQuickButtons (动态读取 DSH sidebarRightTabs.guide()) [L139-L155]
│           └─ 若是其他 DSH 原生会话: 渲染原生工具启动页 (工作区文件/新建终端/浏览器等) [L157-L161]
│
└─ [Slot: plugins.row.config, key='dsh-superagent#dsh-superagent']
    └─ PluginConfig -> PanelProvider(10s) -> PluginPage -> DeploymentPage(accounts=true) [src/client/deployment.tsx:L87-L98]
```

**共享基础原语与弹窗组件**：
- **无上下文原语**（`src/client/controls.tsx:L1-L263`）：`Icon`、`Button`、`Tag`、`Pill`、`SegmentedTabs`、`SegmentedControl`、`Input`、`Switch`、`StateDot`/`Dot`（含双编码形状）、`DisclosureRow`、`Modal`（Portal + 焦点陷阱 + Escape 监听）、`InfoTip`（Portal 浮层）。
- **上下文感知组件**（`src/client/widgets.tsx:L1-L151`）：`When`、`Section`、`Hint`、`LabelValue`、`KeyValues`、`MarkdownLite`、`ClampText`、`ConfirmButton`（内置确认 Modal）、`SessionButton`、`ExternalLink`、`ActionLink`、`StageMark`、`PageHead`、`StatusHead`、`CheckSetupButton`。
- **共享列表行**（`src/client/rows.tsx:L1-L189`）：`TicketLine`、`ThreadLine`、`DecisionLine`、`ReviewLine`、`ThreadChip`、`Earlier`。
- **草稿与设置套件**（`src/client/draft.tsx:L1-L203`、`src/client/settings-kit.tsx:L1-L278`）：`useDraft`（`sessionStorage` 持久化 + `merge3` 三路合并）、`SaveBar`、`SettingsProvider`、`useBlockDraft`、`ModelField`、`ConfigHistory`、`SourceField`/`RowsField`。

---

## 二、数据流与后端接口映射（Panel API & State）

### 2.1 传输与状态机制
1. **纯 HTTP 轮询，无 SSE / WebSocket 推送**：
   - 管理接口统一挂载在 `/orchestrator/api/*`（`src/app/http.ts:L450-L467`），仅允许 loopback 或 Tailscale HTTPS，校验 `x-orchestrator-request: 1`（`src/app/http.ts:L94-L106`、`src/client/api.ts:L33-L40`）。
   - 前端 `usePoll`（`src/client/api.ts:L67-L102`）串行队列轮询，JSON 深度相等去重，失败保留上次数据，页面隐藏 6 倍降频，切回前台立即刷新。
   - **各处周期**：`PanelProvider` 轮询 `GET state`（5s）；`Roster` 轮询 `GET superagents`（5s）与 `GET teams`（5s）；`GroupChatPage` 轮询 `GET teams/:id`（2.5s）；`TeamChat` 额外以 `setInterval` 3s 轮询 `GET teams/:id`；`MemoryPanel` 轮询 `GET superagents/:id/profile`（30s）。
2. **宿主实时状态订阅（非 HTTP）**：
   - `Roster`（`src/client/roster.tsx:L235-L267`）订阅 DSH 宿主 `ctx.sessions.list` 与 `uiSession.sessionStatus`，经 `usePresence`（`src/client/presence.ts:L69-L96`）计算 4 态在线状态（`request` > `working` > `done` > `idle`）。
3. **跨组件通信**：
   - 路由与群聊状态持久化在 `sessionStorage`，通过 `window.dispatchEvent(CustomEvent)` 派发 `TEAM_OPEN` / `GROUP_OPEN`（`src/client/route.ts:L53-L73`）。**目前不存在 `TICKET_OPEN` 事件**。

### 2.2 核心接口与视图投影映射表

| 业务域 | HTTP 端点 (`src/app/api.ts` / `http.ts`) | 后端投影函数 | 前端消费组件 / Hook | 核心返回字段 |
|---|---|---|---|---|
| **全局运行态** | `GET state` | `stateView` (`http.ts:L134-L141`) | `PanelProvider` -> `usePanelData()` | `setup`, `load`, `masterId`, `paused`, `health`, `a2aWorkbenchUrl`, `superagents` |
| **概览与待办** | `GET overview` | `overview` (`views/overview.ts:L38-L79`) | `OverviewPage` | `problems[]`, `person[]`（`stage==='person'`）, `executor`, `flow` (24h), `policyVersion` |
| **工单列表** | `GET tickets?state=&offset=&limit=` | `ticketList` (`views/tickets.ts:L35-L42`) | `ExecutionStatus` | `items: TicketRow[]`, `total`, `next_offset`；按 `updatedAt` 倒序 |
| **工单详情** | `GET tickets/:id` | `ticketPage` -> `ticketDetail` (`views/tickets.ts:L64-L97`) | `TicketPage` | `TicketLine` 全部字段 + `mandate`/`basis`/`channels`/`decision`/`assignments[]`/`inputs[]`/`threads[]`/`environment[]`（**未透出 `ticket.reviews`**） |
| **工单写操作** | `POST tickets/:id/{retry,stop,archive}` | `http.ts:L231-L240` | `TicketLine`, `TicketPage`, `Roster` | `retry`/`stop` 走 `engine`；`archive` 仅写 `KV.ui.archivedWorkers` |
| **业务主理与工位** | `GET/POST superagents`, `GET superagents/:id/profile`, `PUT agents-md`, `GET skills/:name` | `superagentList` -> `workersOf` (`views/teams.ts:L119-L151`) | `Roster`, `SessionInspectorBody`, `GroupChatPage`, `TeamHome`, `MemoryPanel` | `SuperagentRow` + `workers: RosterWorkerRow[]`（`via==='team' && delegator===id`） |
| **群聊与团队任务** | `GET/POST teams`, `GET teams/:id`, `POST teams/:id/{message,pause,owner,close}` | `teamList`, `teamDetail`, `memberStatuses` (`views/teams.ts:L163-L209`) | `Roster`, `TeamPage`, `GroupChatPage`, `TeamChat` | `team`, `tasks: TeamTaskRow[]`, `messages[]`, `statuses[]` |
| **评估与交付验收** | `GET decisions`, `POST decisions/:id/dismiss`, `GET reviews` | `decisionList` (`views/threads.ts`), `reviewList` (`views/reviews.ts:L53-L126`) | `EvalStatus` (`intake` / `delivery`) | `DecisionRow`, `ReviewRow`（含 `verdict`/`superagentName`/`targetId`/`jobId`/`workbenchUrl`/`note`/`reviewer`） |
| **线程/触发/全局搜** | `GET threads`, `GET threads/:key`, `POST unsubscribe/requeue`, `GET search?q=` | `threadList`, `threadDetail`, `search` | `TriggerStatus`, `ThreadPage`, `SearchBox` | 线程订阅工单列表、时间线、全局搜索（工单最多 10 条） |

---

## 三、「负责人的任务工单视图」深度剖析

### 3.1 工单与任务在 `:3082` 的 9 处散落入口

| # | 位置与组件 | 展示实体 | 分组 / 筛选 / 排序 | 用户操作与 `:36814` 深链 |
|---|---|---|---|---|
| **1** | 左侧名册树 `Roster` -> `SpecialistBranch` (`roster.tsx:L129-L218`) | 业务主理委派的 `RosterWorkerRow` | 按主理分组；单框模糊筛；未归档 vs 已归档折叠；`updatedAt` 倒序 | 本地开 Session；A2A 外链 `:36814`，点整行 `openA2A` **为 no-op**；hover 单条归档 |
| **2** | 1:1 右侧栏 `SuperagentSessionInspector` (`right-sidebar.tsx:L128-L282`) | 「任务」Tab = 活跃工位；「记忆」Tab = 已结束 `outcomes` | 按当前主理隔离；无筛选/搜索 | 外链 `:36814`；「查看工单详情」**为 no-op** |
| **3** | 群聊右侧栏 + `InfoDrawer` (`group-chat.tsx:L375-L399, L511-L520, L616-L627`) | `InfoDrawer` 仅 `TeamTask`；右侧栏把 `TeamTask` 与群成员 `RosterWorkerRow` 混拼 | 无筛选、无按人分组、无去重 | 仅 `RosterWorkerRow` 有 `:36814` 外链；点击详情为 no-op 且误传 `TeamTask.id` |
| **4** | 管理面板「概览」`OverviewPage` (`overview.tsx:L82-L86`) | 全系统 `stage==='person'` 工单 | 无负责人分组/筛选，`updatedAt` 倒序 | 回答/重试/停止/详情；Workbench 链接仅 `actions.retry` 为真时渲染 (`rows.tsx:L49-L51`) |
| **5** | 管理面板「执行」列表 `ExecutionStatus` (`execution.tsx:L14-L55`) | 全系统 `TicketRow`（20 条/页） | 5 状态 Pill；**不支持按负责人/执行器筛选** | 非 `person` 行隐藏 `A2A 委派`、`targetId`、Workbench 链接与行内操作 |
| **6** | 管理面板「工单详情」`TicketPage` (`ticket.tsx:L108-L201`) | 单个 `Ticket` | 单栏线性展开 + 5 折叠区 | 打开原文/重试/停止/Session 或 `:36814`；**无 `reviews[]`、无 `pendingApprovalId`** |
| **7** | 管理面板「评估 → 交付验收」`EvalStatus` (`eval.tsx:L16-L65`) | 全系统 `ReviewRow`（30 条/页） | 4 裁决 Pill + 24h 窗口 | 进 `TicketPage` 或跳 `:36814` |
| **8** | 管理面板「团队详情」`TeamDetail` (`team.tsx:L313-L333`) | `TeamTaskRow` | 无筛选，最旧在前 | 纯只读，不链向关联 `Ticket` |
| **9** | 线程详情 & 全局搜索 `ThreadPage` / `SearchBox` | 订阅工单 / 搜索命中（最多 10 条） | 线程归组 / 关键词 | 只读跳转 |

### 3.2 高频多轮 PR 场景压力评估（10–30 PR/周 × 多轮 CR + 并行 Worktree）
1. **扁平瀑布流失焦**：左侧名册与右侧栏把 40–100+ 个 R1/R2 实现与 CR 工单平铺堆叠，无按 PR/Case 分组与轮次折叠，只能逐条 hover 归档。
2. **多轮演进链路断裂**：`src/core/model.ts` 已存 `a2a.caseId` / `peerJobId` / `replacesJobId` / `roleId` / `cwd` 与 `ticket.reviews[]`，但视图层均未投影到工单页。
3. **跨面跳转断路**：日常主战场（1:1 会话右侧栏与左侧名册）点工单详情全为静默 no-op。
4. **并行 Worktree 路径隐藏过深**：列表态完全看不见目录/分支，详情页深埋在最底部「标识」折叠项内。

---

## 四、现网优点与具体卡点清单

### 4.1 现网已验证的优点（Waves 1–3 / PR 14–16.5）
- 统一 `--dt-*` 亮/暗双主题语义令牌与 5 态颜色+图形双编码（`client.css:L6-L9`、`controls.tsx:L146-L160`）。
- 非侵入式原生会话扩展（`registerSessionSidebar`，`index.tsx:L188-L199`），动态保留 DSH 原生工具快捷栏。
- 双轨评估（Intake + Delivery Review）与 Markdown 清洗摘要（`ticketBrief`，`records.ts:L120-L147`）。
- 设置草稿 `merge3` 三路合并与 ARIA combobox 全局搜索。

### 4.2 具体卡点清单（6 条，按优先级）

1. **【P0 Bug】跨面板「打开工单详情 / A2A 工位」全为静默 no-op + 群聊侧栏混塞 `TeamTask.id` + 1:1 右侧状态硬编码 `idle`**
   - 位置：`src/client/provider.tsx:L72-L74`、`src/client/index.tsx:L100, L103-L108, L216, L226`、`src/client/roster.tsx:L286`、`src/client/group-chat.tsx:L511-L520, L625`。
2. **【P0 信息架构】「执行」页无法按业务主理/执行器筛选，`TicketRow` 不透出归属人，非 `person` 行隐藏 A2A 信息**
   - 位置：`src/app/views/tickets.ts:L35-L42`、`src/app/views/records.ts:L199-L226`、`src/client/execution.tsx:L43-L53`、`src/client/rows.tsx:L28-L55`。
3. **【P0 链路断裂】工单详情页缺失 `ticket.reviews[]`、`pendingApprovalId`、`a2a.caseId/peerJobId/replacesJobId/roleId/cwd`**
   - 位置：`src/core/model.ts:L155-L168, L399`、`src/app/views/tickets.ts:L64-L97`、`src/app/views/records.ts:L154, L184`、`src/client/ticket.tsx:L108-L201`。
4. **【P1 交互闭环】缺乏批量归档已结束工单与面板内直接处置审批/追问闭环**
   - 位置：`src/app/http.ts:L231-L240`、`src/client/roster.tsx:L194-L195, L287-L292`。
5. **【P1 布局冗余】管理面板 960px 单栏无 Master-Detail 分栏；群聊右侧 `InfoDrawer` 与 `ConversationRightSidebar` 双抽屉重叠；Worktree 路径深埋底部**
   - 位置：`src/client/client.css:L20`、`src/client/group-chat.tsx:L328-L418, L616-L627`、`src/client/ticket.tsx:L188-L193`。
6. **【P2 状态同步】4 个独立 `<PanelProvider>` 重复 5s 轮询 `GET state` / `GET superagents`，`TeamChat` 额外 3s 重复轮询 `GET teams/:id`，跨栏刷新存在最多 5s 延迟**
   - 位置：`src/client/index.tsx:L108, L216, L226`、`src/client/app.tsx:L257`、`src/client/chat.tsx:L153-L159`。
