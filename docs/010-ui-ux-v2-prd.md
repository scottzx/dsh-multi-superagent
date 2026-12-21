# dsh-superagent UI/UX v2 迭代 PRD 与 3D 无人值守看板演进规划

- **文档状态**：已确认执行（用户已拍板 **`1A / 2A / 3A`**，从 Wave 1 起按波次推进）
- **基线提交**：`main` @ `a8b8438`（DeepSeek Harness `0.3.0-rc.2`，`pnpm check` 101 文件 / 1713 用例通过，三轮双端实机 QA 全绿签收）
- **输入来源**：三轮 `bsk_evolver` 桌面端 + H5 实机巡检沉淀、代码现状核查、以及用户关于「有人值守对话管理 × 无人值守 3D 可视化办公室（参考腾讯马维斯 Marvis）」双模式切换的产品构想

---

## 一、约束红线

1. **双端口隔离**：所有改动限定在 `/Users/scott/src/dsh-superagent`（仅影响 `:3082`），**严禁修改 `:3080`（`desk` profile）或 DSH 宿主源码**。
2. **2 Mbps 弱网预算**：
   - 不新增高频轮询接口；所有新状态指示（活跃人数、审批角标、分桶任务、3D 实时工位）统一复用现有 `state` / `teams` / `a2a/tasks` / `workspace-roster` / `sessions` 订阅与 `sharedEtagCache`（`ETag/304` + `br/gzip`）。
   - Wave 1–4 `lib/client.js` 压缩后增量控制在 **+15 KB gzip 以内**；Wave 5 3D 看板必须独立懒加载 chunk（未切入 3D 模式时 **0 B 传输开销**）。
3. **DSH 0.3 公开槽位契约**：仅使用已验证的 DSH 0.3 槽位（`sidebar.workspaces`、`main`、`sidebar.panellist`、`rightbar.session`、`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title`、`shell.bottom`）。早期版本用 `sidebar.right.tab.guide`（chain）接管原生指南页，现已改为并列右栏 tab（`dsh-superagent-inspector`），原生指南页恢复。

---

## 二、已拍板的 3 项产品/视觉决策

- **决策 1 = `1A`（左侧栏净化 · 低风险）**：保留 DSH 原生 `SidebarRoot` 顶部导航，专注净化 `dt-roster` 内部（迁出 `/absolute/path 激活` 与归档工作区至弹窗/`团队` Tab，默认折叠 `E2E-*`/`MCP-*`/已关闭群，统一按钮与计数口径）。
- **决策 2 = `2A`（H5 `< 768px` 移动指挥栏）**：利用 DSH 空闲的 `shell.bottom` 槽位，仅在 `< 768px` 渲染底部 3 入口（`消息` / `待办·角标` / `团队`），低频配置收进「更多设置」，桌面端零影响。
- **决策 3 = `3A`（浅色模式 Surface 层级）**：浅色模式下 `.dt-page` 采用极浅中性灰 `#F7F8FA`，卡片 `#FFFFFF` + 轻边框；深色模式完全沿用 DSH 原生暗色 Token。

---

## 三、分阶段迭代规划（Wave 1 – Wave 5）

### Wave 1：高信噪比决策与遗留收口（本批立即实施）
- **WP-1A · 右侧栏任务 3 桶分层 + H5 手动再开右侧栏修复**
  - 文件：`src/client/right-sidebar.tsx`、`src/client/right-sidebar.css`、`src/client/index.tsx`、`src/client/locales.ts`
  - 任务 3 桶：`需要关注（待拍板/失败/受阻）`（置顶默认展开 + 柔红/橙左边框）→ `进行中`（默认展开）→ `已完成 (N)`（默认折叠，一键展开）。
  - H5 手动再开右侧栏修复：`installRightbarGuard` 补齐 `click` / `touchstart` 手势监听，确保移动端主动点击「打开右侧边栏」时正常放行全屏打开，不再误判为自动恢复导致半屏溢出。
- **WP-1B · 概览驾驶舱化 & 「工作区裁决」去工程化**
  - 文件：`src/client/overview.tsx`、`src/client/workspace-decisions.tsx`、`src/client/client.css`、`src/client/locales.ts`
  - 顶部 4 格可点击指标卡：`待人工拍板` / `失败·系统问题` / `执行中（本地 + A2A）` / `在线业务主理`。
  - 「工作区裁决」默认展示目录名 + 摘要 + 触发任务数胶囊（完整路径与 UUID 收进折叠详情并支持复制），手填 `静默毫秒` 改为自然语言快捷选项（`1 分钟 / 10 分钟 / 1 小时 / 24 小时 / 自定义`），零后端接口改动。

### Wave 2：左侧栏通讯录净化 & 浅色 Surface 层次
- **WP-2A · 左侧栏通讯录净化**（决策 `1A`）：将 `/absolute/path 激活` 与「已归档工作区」迁出通讯录进入「管理工作区」弹窗与 `团队` Tab；默认折叠 `closed` 与 `E2E-*`/`MCP-*` 测试群；统一 `+ 新建业务主理` 按钮样式并补齐计数口径说明。
- **WP-2B · 浅色 Surface 层级**（决策 `3A`）：引入 `--dt-surface-canvas: #f7f8fa`，卡片 `#ffffff` + `1px` 细灰边，拉出层次呼吸感。

### Wave 3：多智能体群聊协作实时感
- **WP-3 · 群聊活跃态与协作脉搏**：执行中成员头像柔和呼吸环（遵守 `prefers-reduced-motion`）、群顶栏动态显示 `N 位成员执行中`、输入区上方轻量单行协作状态条（点击一键跳右侧栏对应分桶），零新增轮询。

### Wave 4：H5 移动指挥端（`< 768px`）
- **WP-4 · `shell.bottom` 3 入口指挥栏**（决策 `2A`）：仅在 `< 768px` 挂载底部 3 入口（`消息` / `待办` + 待审批/失败红点 / `团队`），适配 iOS `safe-area-inset-bottom`，管理页内低频设置（`来源 / 提示词 / 部署`）收入「更多设置」。

---

### Wave 5（远景专项）：无人值守 3D 可视化指挥看板（参考腾讯马维斯 Marvis × Agent Office）

#### 1. 核心定位：双模式一键互切
- **有人值守模式**（当前打磨的主界面）：左侧常驻智能体通讯录 + 1:1 对话 / 群聊派单 + Superagent 管理面板。
- **无人值守模式**（3D 可视化办公室看板）：独立 `main` 面板（或管理页顶部切换开关），一眼全景掌握整个多智能体组织的实时运行态势，点击 3D 场景中的任意角色/工位/告警灯，可直接钻取回对应 1:1 会话、群聊或工单详情。

#### 2. 空间分层映射（严格对齐 `dsh-superagent` 真实领域模型）
1. **顶层指挥区（L0 指挥台）**：
   - **Bob**（组织构建与沉淀）+ **Alice**（L0 业务总助），展示外部来源（飞书 / GitHub）入站触发光束与向各项目工区派单的动态流线。
2. **项目工区（L1 Workspace Zones，按 `workspace-roster` 动态生成）**：
   - 每个活跃项目（如 `dsh-superagent`、`1acp`、`dreammate-network`、`一芥天地`、`口播产线` 等）对应一块独立 3D 工区模块；
   - 工区内包含 **1 位项目 PM** + **若干专职助手 / Companion**，当群聊或直连消息往来时呈现气泡/连线交互动画。
3. **临时工区（弹性工位池，按活跃 `tickets` + `a2a/tasks` 动态进出）**：
   - 每条正在执行的本地执行器或远端 A2A 委派任务生成一个临时工位（“临时工”领活干活），呈现忙碌打字/进度条动画；
   - **告警可视化**：`failed` / `blocked` / `pendingApproval` / `pendingQuestion` 亮红/橙信标，一眼识别卡点并支持点击就地拍板；任务 `ended/completed` 后自动交活离场。
4. **右侧精简运营浮层**（参考马维斯右侧运营看板）：
   - 实时聚合今日吞吐、当前活跃工位数、待人工拍板快捷列表，直接复用 Wave 1 的驾驶舱 KPI 与 3 桶任务数据。

#### 3. 技术与弱网落地策略（待 Wave 1–4 收口后另出专项技术设计）
- **数据层零重复建设**：直接消费 Wave 1–3 沉淀的 `state` + `workspace-roster` + `a2a/tasks`（均已带 `ETag/304` + `br` 压缩）及 `sessions.list` 实时状态。
- **渲染引擎选型备选**（届时由用户拍板）：
  - 方案 I：轻量 2.5D 等距 SVG/Canvas（包体 < 30KB gzip，2 Mbps 弱网与 iPhone H5 极速秒开、零 WebGL 发热）；
  - 方案 II：Three.js / React Three Fiber 轻量化低模（Low-Poly）3D 办公室（通过独立懒加载 chunk 按需加载，不影响日常对话首屏，并保留弱网/移动端降级开关）。

---

## 四、验收门禁
- 每波完成后均需通过：`pnpm check`（`tsc --noEmit` + 全量 `vitest run` + `tsdown` 构建）→ 重启 `:3082` 实测 → 通知 `bsk_evolver` 执行桌面端 + H5 双端只读回归截图验收。
