# Superagent / Worker / 1ACP 边界与三阶段演进方案（双边对齐版）

> 状态：**`dsh-superagent` PM 与 `1acp` PM 已双边对齐（2026-11-30），待用户拍板启动 Phase 0 实案共验**。
> 关联文档（分工互链，不合并）：
> - **L1/L2 运行时协议与通道边界真相源**：[1acp/docs/superagent-1acp-boundary.md](file:///Users/scott/Documents/01-开发项目/1agents/network/1acp/docs/superagent-1acp-boundary.md)（事实/结论、三通道、自动/人工、反向通道）
> - **业务线组织、上下文归属与三阶段模板演进真相源**：本文档（`dsh-superagent/docs/superagent-worker-1acp-boundary.md`）
> - **PM 会话换壳轮转与 `dsh-pm` 受控启动真相源**：[pm-session-rotation.md](./pm-session-rotation.md)（互链 1ACP 协议与 RPC 真相源：`1acp/docs/design/pm-session-rotation-and-acp-launch-contract.md`，分支 `feat/pm-session-rotate-acp-launch`）
> - **1ACP 标杆捕获与复现保留提案**：[1acp/docs/proposals/exemplar-capture-distill-reproduce-20261129.md](file:///Users/scott/Documents/01-开发项目/1agents/network/1acp/docs/proposals/exemplar-capture-distill-reproduce-20261129.md)
> - **跨仓统一术语真源（Glossary）**：`1acp/docs/glossary.md`（前端词典：`packages/service/workbench-ui/src/glossary.ts`）
> - **参考历史会话**：`session-1a8bba4d-0387-469c-b995-3d6c24a01f78`（Mac 存储瘦身 / `mole` 实案）、`session-2c6a48ea-f817-42b5-b9cf-84c948a9fda4`（早期框架讨论）
> - **代码基线**：`dsh-superagent` `main @ 42285fa`（已内置 per-specialist `tdai-memory`：`4d077bf` / `42285fa`）；`@1agents/acp-service@1.1.4`。

---

## 1. 上下文四分与三方边界（双边对齐）

核心原则：**过程可丢弃（不占 Superagent 对话窗口），逻辑被沉淀；上下文按职责拆开，各归一方，不重复造轮子。**

| 归属方 | 持有的上下文 | 生命周期与落盘 | 核心职责 | 明确不做 |
|---|---|---|---|---|
| **Superagent**<br/>（按**业务线**划分；`Superagent.directory` 可选，天然支持非代码业务线） | **业务上下文**，显式拆成两小块：<br/>1. **用户策略 / 红线 / 历史索引卡 / 模板得分**<br/>2. **本机环境档案（Host/Env Profile）**（如 `mole` 路径、NAS 挂载点、超时红线——派单时作入参，不写死进模板） | 长期持续；落在各业务线独立的 `tdai-memory`（`42285fa` 已就绪）+ role brief；绝不把完整执行日志塞进窗口 | 1. 承接同类型、同职责业务<br/>2. 接单先查自身 `tdai-memory`，按第 1/2/3 次分流<br/>3. **一切探索与执行均经 `task_dispatch` 派单**（Ticket 是授权单元）<br/>4. 按 `task_review` 验收并沉淀极简索引卡<br/>5. 发起 Capture / Distill 提名（纳入 Ticket 账本） | 不自己动手跑命令/读大文件；不做逆向萃取（Distill）；不代人批准 `promote` 或高危操作 |
| **Companion**<br/>（`superagent-companion-<pmId>`，1:1 常驻） | 共享只读视角（读工作区、复盘信号、草案与复现报告） | 常驻 1:1 规范讨论间，不入 `all-hands`、不打断主工作回合 | **前台只读议事厅**：接复盘信号，陪人 1:1 讨论「哪些是特例/哪些该固化」、审阅 1ACP 草案与复现报告、提出业务记忆或规范修改建议 | **严格只读**（`companion.ts:45-46`）：不跑命令、不改文件、不接派单/验收/`promote` 审批权；1ACP 不再另建第二套常驻伴生聊天窗口 |
| **1ACP**<br/>（模板工厂 + 执行账本） | **方法上下文（环境无关模板）** + **证据/标杆层（Exemplar Snapshot）**：<br/>- 标杆层：Capture 冻结的只读 Exemplar 包（与规范本体分离）<br/>- 规范层：`ROLE.md` / `QA.md` / `checklist.json` / `checks/` / `routing.json` | 长期、有版本、可冻结（`trial` → `formal` 只读快照 + `rollback`） | **后台按单工厂（无常驻聊天）**：<br/>1. 执行事实与全链路账本（job / attempt / revision / digest / 原始轨迹）<br/>2. 确定性 Capture（支持 `jobId` 与原生 DSH `sessionId`）<br/>3. 按单 Distill / Reproduce-Verify 与 `rsi` 评测<br/>4. 模板目录发现、路由与双钥匙 `promote` / `rollback` | 不替 Superagent 存业务偏好与环境硬编码；不反写 Superagent Ticket 状态机 |
| **Worker**<br/>（单次执行者） | **任务上下文**（本单输入 + 环境入参 + 模板方法 + 工具调用过程） | **一次性**，单结束即丢弃（原始轨迹留盘供按需 Capture） | 按授权与模板执行，交付产物 + 自检证据 | 不跨单记忆业务，不决定下次派谁 |

---

## 2. 核心闭环：「第 1 次探索 → 第 2 次回溯建标 → 第 3 次直接调用」

```mermaid
flowchart TD
  Req["用户提出业务需求"] --> Mem["Superagent 检索本业务线 tdai-memory"]
  Mem -- "无记录（第 1 次）" --> S1["1. 探索：task_dispatch trial 单<br/>Worker 跑完后过程留盘不进窗口<br/>Superagent 仅写入极简索引卡（结果/红线/环境档案/jobId）"]
  Mem -- "有历史探索，无 formal 模板（第 2 次）" --> S2["2. 回溯建标：<br/>Superagent 调 1ACP exemplar_capture（jobId 或 sessionId）<br/>→ 复用 task_dispatch 派 role-distiller 产出标准草案<br/>→ 人（可在 Companion 陪议）确认标准<br/>→ 派干净上下文 Worker 验证复现<br/>→ 人双钥匙 promote 为 formal，模板 ID 写回记忆"]
  Mem -- "命中 formal 模板（第 3 次及以后）" --> S3["3. 直接复用：<br/>Superagent 查 target_list 命中 formal 模板<br/>带本机环境档案入参直接派单<br/>自动完成安全分级动作，高危项交人决策，回写结果指标"]
```

### 真实实案解剖：`session-1a8bba4d-0387-469c-b995-3d6c24a01f78`（Mac 存储瘦身 / `mole`）

- **实测代价**：单次会话 **1,129 事件、277,283 tokens、79 次 bash、63 次 `dreammate_invoke`**，跑近 3 小时仍在折腾 `expect` 驱动 `mo slim` TUI。
- **根因**：忘了 `mole` 在 `2026-11-12` 已清理过 30.49 GB、忘了 `/Users/scott/ssd` 有 `2026-10-30` 的 `资料库/按项目/` + 76,924 条 `manifest.jsonl` 规范（仅挂载点变更为 SMB 导致 1,267 个断链），白搜了 11 节点 / 520 方法，写了 10 份临时 `audit_a..j.sh`。
- **按新边界拆解后的形态**：
  - **丢弃过程（留盘不进窗口）**：520 工具搜索、`molo` 拼写排查、10 份 `audit_*.sh`、`script`/FIFO/`expect` TUI 折腾日志与轮询 `sleep`。
  - **Superagent `tdai-memory`（< 500 字，归属非代码业务线 `ops-mac-storage`）**：
    - *本机环境档案*：`mole` 路径 `/opt/homebrew/bin/mole`、NAS `/Users/scott/ssd`（SMB，原挂载 `/Volumes/小新PSSD/`）、`bash.exec` 300s 限制；
    - *用户红线*：A（mole 安全清理）+ B（mole 盲区纯缓存）可先干；C（NAS 归档）+ D（模拟器/App 删除）必须先讨论；
    - *历史索引*：`session-1a8bba4d`（+29 GB，修 1,267 断链，产物 `/Users/scott/Desktop/storage-audit/`）→ 绑定模板 `mac-storage-slim`。
  - **1ACP 角色包（环境无关，`~/.1agents/library/.1agents/roles/mac-storage-slim/`）**：
    - `ROLE.md`：优先读入参 + 步骤 ① 确定性探测环境与断链 → ② `mo clean/slim/installer --dry-run` → ③ mole 盲区纯缓存预演 → ④ 输出 A/B/C/D 分级清单；默认 `--dry-run`、不碰用户文档/源码/git/iCloud 占位符；TTY（`mo slim`/`mo installer`）与 `sudo` **直接输出人工终端命令**，禁止死磕 TUI。
    - `QA.md` + `checklist.json`：前后 `df -h` 对比、预演在前、断链抽验、高危项零越权。

---

## 3. 跨进程调用契约与已核实的源码硬约束

> **Step 1 已落地**：常驻 Superagent 原生继承 1ACP 的 Layer A（10 个：`session_identity`、`session_bind`、`conversation_send`、`conversation_reply`、`conversation_inbox`、`role_rules_get`、`room_create`、`room_members`、`room_post`、`room_history`）与 Layer B（13 个：`task_dispatch`、`task_get`、`task_list`、`task_continue`、`task_cancel`、`task_review`、`approval_list`、`approval_answer`、`target_list`、`exemplar_capture`、`telemetry_read`、`todo_list`、`todo_update`），由 `oneagents-acp` 注册到 DSH `ctx.tools` 与 `/1agents-acp/mcp`；派单、验收、审批、目标发现、样板与遥测归 1ACP，本仓不再封装对应代理工具。本仓只保留外部源（飞书 / GitHub `Eval → Ticket`，授权基点非 `team`）的薄 `A2AExecutor`（`execution_submit` / `execution_continue` / `execution_get` / `execution_cancel` / `execution_target_get`），以及 `:3082` 直连 `:36814` Workbench 的 REST + SSE 读取（任务、任务详情、审批、带 `X-Workbench-Page-Relay` 的答复回传、`session_bind`），不再有 5 秒轮询代理与镜像待办。群聊与任务执行统一由 1ACP `room_*` / `task_*` 承担；本仓 `Team` 只保留组织元数据与 `roomId`。

### 3.1 Capture + Distill 分层契约（不硬塞 `ticket_proposal_raise`）
- **Capture（轻量确定性 RPC，无模型，如 `exemplar_capture`）**：
  - 联合入参同时支持 `jobId` 与存量原生 DSH `sessionId`：
    `source: { kind: 'job', jobId } | { kind: 'dsh_session', sessionId, host? }` + `artifactPaths?` + `annotation` + `businessLine?`。
  - 1ACP 本地读盘剥离噪音，冻结只读 Exemplar 包，只返回 `exemplarId` + 紧凑摘要（原文绝不塞进 Superagent 窗口）。
- **Distill & Reproduce-Verify（复用 `execution_submit` → 固定 `role-distiller` / `role-reproduce` 目标）**：
  - 100% 复用现有 Ticket↔jobId 账本、按需 reconcile（无 5s 轮询）、1ACP `task_review` 审阅、`waiting_for_user` 追问 2–3 题、`resultRevision/resultDigest` 冻结与沙箱边界（`role-distiller` 仅可写 `trial` 资产区，严禁触碰业务目录与 `formal`）。

### 3.2 非代码业务线角色库与目录发现（4 条源码硬约束）
1. **非代码角色库必须带独立 `.git` 锚点**（1ACP `worktree-projection.ts:4-6,84`）：DSH 仅从最近 `.git` 祖先热加载技能与规则，裸目录会向上爬穿被拒。推荐建用户级独立 git 仓 **`~/.1agents/library/`**（内部沿用标准 `.1agents/roles/<roleId>/`），加入网关 `projectDiscovery.explicitRoots`；运行时参照现有 `ppt-beautifier` 绑定受控固定 `cwd`（如 `~/.local/share/1agents/roles/<roleId>/workspace`）+ `loadRole: true` + `sandbox`。
2. **`target_list` 为选模板主数据源**（`execution_project_scan/list` 仅返回未登记草案，不可直接 `execution_submit`）。1ACP 侧需在 Phase 1 给 `ExecutionTarget`（`targets.ts:45-55`）补充轻量的 `tags?` / `domain?`（或 `metadata?`）并在 `describe()` 透出绑定角色的 `lifecycle`（`trial`/`formal`）。
3. **Manifest `returns` 补齐**：实测 `:36814/manifest` 中 `execution_target_list/get/probe` 与 `execution_project_scan/list` 目前 `hasReturns: false`，1ACP 需先在 `method-returns.ts` 补齐，便于 1ACP Workbench 与本仓薄客户端做 fail-closed 契约校验。
4. **`dsh-superagent` 固定角色 `cwd` 处理**（`src/executor/a2a.ts` 的 `directoryOf`）：非代码 Superagent（`directory: undefined`）天然不传 `input.cwd`；但若**绑了仓库的 Superagent** 调用 1ACP **固定角色**（不接受 `cwd` 覆盖），Phase 1 需按 target 类型跳过自动继承 `input.cwd`。

---

## 4. 与历史框架（`session-2c6a48ea`）的对照

| 维度 | `2c6a48ea` 当时设计 | 现状 / 本版定稿 |
|---|---|---|
| Worker 执行层 | `A2AExecutor`（仅剩外部源工单的薄执行器，本地 `DshExecutor` 已退场）+ 1ACP 协调工具 + `trial/formal` | **已落地**（Stage 1–3 PR 1–8 已在 `:3082` 共驻跑通；PR 19 完成 A2A-only 切换） |
| 持久化记忆 | 当时缺具体机制 | **`main @ 4d077bf / 42285fa` 已内置 per-specialist `tdai-memory`** |
| 组织粒度 | 项目群 / 主理 / 子智能体（按项目/仓库） | **调整**：Superagent **按业务线划分**（含非代码业务线；`directory` 已可选） |
| 探索归口 | 允许拉子智能体直接探索 | **收紧**：所有探索一律经 Superagent `task_dispatch` 落账 |
| 经验沉淀 | 写回角色 brief + skill | **拆分**：业务策略+环境档案→Superagent `tdai-memory`；方法模板→1ACP 角色包；Exemplar 标杆包→1ACP 只读层 |
| 事件驱动唤起 | Webhook / DreamMate Node + `event_id` 幂等 + 私聊优先 | **保留（后置独立阶段）** |

---

## 5. 分阶段路线图（双边一致）

| 阶段 | 目标 | 双边动作 |
|---|---|---|
| **Phase 0：实案共验**<br/>（先不写重代码，实案驱动） | 围绕 `session-1a8bba4d` 手工走通 ① Capture → ② Distill → ③ 干净上下文 Reproduce-Verify → ④ 人确认标准，记录真实摩擦 | - **1ACP**：从 `session-1a8bba4d` + `~/Desktop/storage-audit/` 冻结首份只读 Exemplar；在 `~/.1agents/library/.1agents/roles/mac-storage-slim/` 产最小 `trial` 角色包（环境参数化），并向 Superagent 输出 <500 字业务卡+环境档案。<br/>- **dsh-superagent**：在 `:3082` 用 `ops-mac-storage` 业务线 Superagent 仅凭 `tdai-memory` 极简卡派 `mac-storage-slim` `trial` 单，**严格只跑 `--dry-run`/只读审计（绝不二次删文件）** + 跑 1 次变体输入（如单目录或模拟 NAS 未挂载降级），核验 0 重搜工具 / 0 拼错 / 0 死磕 TUI。 |
| **Phase 1：双边最小接口补齐**<br/>（基于 Phase 0 摩擦清单拆 PR） | 打通程序化模板发现、业务线记忆索引与 Capture/Distill 调用面 | - **1ACP**：补 `method-returns.ts`（5 方法 `returns`）、`targets.ts`（`tags/domain` + `lifecycle` 透出）、轻量 `exemplar_capture` RPC 与 `role-distiller` 固定目标。<br/>- **dsh-superagent**：补 `A2AExecutor` 固定角色跳过自动 `cwd`、在 `prompts/superagent.md` 固化「第 1/2/3 次分流 + 极简索引卡」规范；模板发现、样板捕获与派单由 1ACP 的 `target_list` / `exemplar_capture` / `task_dispatch` 直接承担，本仓不再封装代理工具。 |
| **Phase 2：推送订阅与事件唤起** | 降延迟与空轮询；对接外部事件触发 | - **1ACP**：修复 `gateway.ts:701` 跳过 owner session 后开放 `notification_subscribe`。<br/>- **dsh-superagent**：接入订阅通知（`:3082` 直接消费 `:36814` 的 REST + SSE，不再保留 5s 轮询代理）；按需推进 `2c6a48ea` 的 Webhook/事件唤起。 |

---

## 6. 统一术语映射（跨仓真源）

跨仓用户可见层统一术语以 `1acp/docs/glossary.md` 为单一真源（1ACP 工作台前端单点映射位于 `packages/service/workbench-ui/src/glossary.ts`，本仓中文 UI 文案对齐于 `src/client/locales.ts`）。

### 三条消歧铁律

1. **`Ticket` 跨仓消歧**：`dsh-superagent` 的 `Ticket` 统一称 **授权工单（简称工单，Work Order）**；`1acp` 的 `Ticket` 统一称 **质检单（QA Sheet）**。
2. **「渠道」永久专留给通讯侧**：`trial / formal` 统一称 **版本阶段（试跑版 / 正式版）**；**通讯渠道（Channel）** 仅指飞书、企微、GitHub 等消息收发与回复通道。
3. **`ticket_proposal` 视觉拆分**：界面中按风险分为 **规则改进建议（Rule Suggestion）** 与 **高危治理审批（Governance Approval）**，不再混称「规范提议」。

### 核心 L1 中文 ↔ L3 协议映射表

| L1 标准中文名 | 职责 / 含义 | L3 协议与代码标识（向后兼容冻结） |
|---|---|---|
| **业务主理** | 负责某条业务线的长期智能体，管记忆、派单和把关 | `Superagent` / `specialist` |
| **只读参谋** | 1:1 陪人复盘和审草案的只读参谋，只给建议不动手 | `superagent-companion-*` / `companionRoleId` |
| **执行工位**（或**执行器**） | 领单干活的一次性智能体，干完交成品 | `Worker` / `Executor` |
| **执行角色** | 可接单干活的已登记目标（绑定角色模板或托管机器） | `ExecutionTarget` / `resident_agent` / `acpRoleId` |
| **把关教练**（简称**教练**） | 代表业务主理答复执行求助、做初步验收的监督者 | `actor.kind = "coach"` / `approval_list` / `approval_answer` |
| **授权工单（简称工单）** vs **质检单** | 前者管准入授权立项与最终汇报；后者挂在单次执行上管自检与退修 | `dsh-superagent` `Ticket` + `Mandate` vs `1acp` `Ticket` / `ticket_*` |
| **版本阶段（试跑版 / 正式版）** vs **通讯渠道** | 前者是角色模板的生命周期阶段；后者是飞书、GitHub 等消息通道 | `lifecycle` / `development.channel` (`trial`/`formal`) vs `dsh-superagent` `Channel` |
| **执行求助** | 执行工位中途卡住，向人或教练发起的临时确认（权限/计划/提问） | `process_request` / `execution_process_*` |
| **收藏样板** | 将跑顺的好结果冻结存为只读样板供提炼 | `exemplar_capture` / `exemplar_*` |
| **模板提炼器** | 从收藏样板剔除噪音，提炼参数化试跑版模板与业务记忆卡 | `role-distiller` |
| **规则改进建议** vs **高危治理审批** | 前者为常规规则/自检改进；后者为必须真人双钥匙批准的高危变更 | `ticket_proposal` (`check`/`role`/`qa`/`locked`) vs `GovernanceProposalKind` (`eval_change`/`permission_escalation`/`promote_formal`) |

> **向后兼容冻结声明**：L3 底层协议方法名、L0 `snake_case` 契约字段、HTTP 路由、落盘账本结构，以及本仓 `docs/001-domain.md` 中的英文内部领域术语（如 `Superagent`、`Ticket`、`Channel`、`Eval`、`Mandate`）保持冻结不变，仅在 L1 用户可见层与新增文档中通过词典完成对齐。
