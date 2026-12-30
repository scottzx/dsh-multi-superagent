# PM 会话换壳轮转与 `dsh-pm` 受控启动规范（双边对齐版）

> 状态：**Phase 0 双边契约已拍板冻结（`dsh-superagent` × `1acp`），供 Phase 1 编码实现与 Phase 2 五场景 E2E 联调直接依据**。
> 关联文档（分工互链，不合并）：
> - **1ACP 协议与 RPC 真相源**：`1acp/docs/design/pm-session-rotation-and-acp-launch-contract.md`（分支 `feat/pm-session-rotate-acp-launch`，互链 `1acp/docs/superagent-1acp-boundary.md`）
> - **本仓角色换壳与 `dsh-pm` 规范真相源**：本文档（`dsh-superagent/docs/pm-session-rotation.md`）
> - **业务线组织与三方上下文边界真相源**：[superagent-worker-1acp-boundary.md](./superagent-worker-1acp-boundary.md)
> - **可部署角色与权限模板**：[dsh-pm.agent.md](../examples/dsh-pm.agent.md)、[dsh-pm.settings.json](../examples/dsh-pm.settings.json)

---

## 1. 背景与核心不变量：换壳不换人

常驻业务 PM（`Superagent`）在运行期可能需要切换底层运行壳层（例如从外部 ACP 代理 `agy2-pm` 切回原生 DSH `dsh-superagent-superagent`，再切往新的 ACP 代理班次：`agy#1 → standard#2 → agy#3`）。为了避免换模型/换后端导致业务记忆割裂、在途任务丢失或新旧双活脑裂，双方冻结以下核心不变量：

1. **逻辑身份 `Superagent.id` 稳定不变**：
   - `Superagent.id` 是业务线的永久逻辑主键，与单次运行的 DSH `SessionId` 解耦。
   - 角色提示文件 `AGENTS.md`、角色工作目录 `<project>/.1agents/roles/<id>/`（无项目绑定时为 `<stateDir>/.1agents/roles/<id>/`）、以及 `tdai-memory` 命名空间 `agent:<id>`（由 `resolveSuperagentMemoryNamespace` 按当前活跃 `sessionId` 动态解析，兼容历史 `legacyId` 目录）**零迁移自动继承**。
2. **本期采用「单向新班次」轮转语义**：
   - 每次切壳均创建全新 DSH Session 作为新班次（`agy#1 → standard#2 → agy#3`），**不做旧壳热回切**。
   - 切壳完成后立即归档旧壳 Session，触发 `1acp` 约 2s 周期的 `DSH_ACP_ARCHIVE_SWEEP_MS` 自动回收旧 ACP 子进程与槽位，避免常驻槽位泄漏。
   - 班次历史按时间顺序记录在 `Superagent.sessionHistory[]`，供面板与操作者跨班次连续回看。
3. **双边防脑裂与在途消息零丢失**：
   - 1ACP 网关将旧壳标记为 `rotatedOutTo: toOriginSessionId`，拒绝旧壳再派单或执行任何写操作。
   - `dsh-superagent` 写入 `KV.sessions.forwards` 持久转发规则，配合 `agent/inbox/inserted` 兜底在途消息，并通过 `agent/pre-step` 在旧壳被手工取消归档时仍强拒绝模型步进。

---

## 2. 议题一（A1）：ACP Profile 受控启动与 `dsh-pm` 角色规范

### 2.1 `1acp` `AgentProfile.launch` 受控启动契约

为支持外部 ACP 代理以专用 PM 角色与独立配置目录启动，同时杜绝命令行注入与权限逃逸，`1acp` 在 `AgentProfile` 上新增可选 `launch` 子对象：

| 字段 | 适用范围 | 约束与服务端行为 |
|---|---|---|
| `launch.customAgent` | 仅 `agent: "antigravity"` 允许 | 必须满足正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；服务端拼装为 `--agent <customAgent>` |
| `launch.appDataDir` | 仅 `agent: "antigravity"` 允许 | 必须满足正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；服务端拼装为 `--app-data-dir <appDataDir>` |

**安全硬约束（Fail-Closed）**：
- 服务端仅按白名单拼装为 `['--agent', customAgent, '--app-data-dir', appDataDir]`。
- 非 `antigravity` 代理携带 `customAgent` / `appDataDir` 或字段不匹配上述正则时直接拒绝启动。
- **绝不放行**裸 `args` 字段，**绝不放行** `--dangerously-skip-permissions` 等越权参数。

### 2.2 示例 Profile：`agy2-pm`

推荐将 PM 专用 ACP Profile 定义为 `agy2-pm`：复用 `agy2` 的 `home` 目录以共享 macOS keychain 登录态，同时通过 `appDataDir` 隔离 `settings.json` 与 MCP schema 目录，避免污染日常开发用 `agy2` 配置：

```json
{
  "id": "agy2-pm",
  "agent": "antigravity",
  "home": "~/.1agents/acp-profiles/agy2",
  "launch": {
    "customAgent": "dsh-pm",
    "appDataDir": "antigravity-cli-pm"
  }
}
```

目录对应关系（以 `home = ~/.1agents/acp-profiles/agy2`、`appDataDir = antigravity-cli-pm` 为例）：
- 角色定义文件：`<home>/.gemini/config/agents/dsh-pm.md`（或工作区 `<workspace>/.agents/agents/dsh-pm.md`；来源模板：[examples/dsh-pm.agent.md](../examples/dsh-pm.agent.md)）
- 权限围栏文件：`<home>/.gemini/antigravity-cli-pm/settings.json`（来源模板：[examples/dsh-pm.settings.json](../examples/dsh-pm.settings.json)）
- MCP 懒加载 schema 目录：`<home>/.gemini/antigravity-cli-pm/mcp/<serverName>/<toolName>.json`

### 2.3 `dsh-pm` 角色模板硬规范

模板位于 [examples/dsh-pm.agent.md](../examples/dsh-pm.agent.md)（部署时命名为 `dsh-pm.md`），冻结要求如下：

1. **Frontmatter 最小工具面**：
   - `mainAgent: true`
   - `subagent: false`
   - `excludeDefaultComponents: true`
   - `tools: ["read_file"]` —— 显式移除 `run_command`、`write_file`、`edit_file`、`invoke_subagent`、`swarm` 等本地执行、写盘与原生子代理工具。
2. **强制保留 2 行 MCP Schema 绝对路径提示**：
   - **实测依据**：开启 `excludeDefaultComponents: true` 后，Antigravity 会一并剥离内置的默认 MCP schema 路径说明；且真机 `agy 1.6.3` 下 `read_file` 要求绝对路径（传字面 `~` 会报错 `path is not absolute`）。
   - **强制约定**：`dsh-pm.md` 正文**必须包含 2 行 MCP schema 路径提示**，显式告知懒加载工具 schema 位于展开后的绝对路径 `<profileHome>/.gemini/<appDataDir>/mcp/<serverName>/<toolName>.json`（不要向 `read_file` 传字面 `~`），并在传复杂参数前用 `read_file` 查阅。

### 2.4 `dsh-pm.settings.json` 权限围栏

模板位于 [examples/dsh-pm.settings.json](../examples/dsh-pm.settings.json)，作为进程级纵深防御（即使 prompt 或模型尝试越权也会在 AGY 运行时拦截）：

```json
{
  "toolPermission": "request-review",
  "permissions": {
    "deny": [
      "command(*)",
      "write_file(*)",
      "execute_url(*)"
    ],
    "allow": [
      "mcp(dsh-superagent/*)",
      "mcp(oneagents-conversation/*)"
    ]
  }
}
```

### 2.5 PM 在 `agent.ctx.tools` 掩码下保留 `timeline_*` 与三层分工

PM 会话不再裁剪 DSH 原生 Timeline：`src/app/sessions.ts` 从 `PM_STRIPPED_PROMPT_SECTIONS` 移除 `timeline:planning`，并将 `DSH_TIMELINE_HOST_TOOLS`（`timeline_tree`、`timeline_tasks`、`timeline_pull`、`timeline_read`、`timeline_reply`）并入 `PM_RETAINED_HOST_TOOLS`。PM 在 `agent.ctx.tools` 掩码下保留宿主实际注册的 `timeline_*`（宿主未启用 `@deepseek-ai/dsh-timeline` 时安全无副作用），且仍尊重 `member.toolPolicy.deniedTools` 的显式拒绝；经 1ACP `timeline-bridge.ts` 检查 `agent.ctx.tools` 的 ACP PM 同样保留这些工具。PM 遵守三层分工：房间/Issue/话题管项目级需求与架构讨论；挂载了 DSH 原生 `timeline_*` 时，用会话任务树管理过程拆解、优先级与进度里程碑（派单后可将 jobId 记入叶子 note）；1ACP `todo` + `task` 专管跨会话 A2A 派单、隔离、独立 CR 与门禁验收（优先在 `task(action="dispatch")` 内联 todo）。

按 1ACP M5（1B + 2A）契约，启用 Timeline 时以会话任务树作为权威任务树账本，1ACP 扩展账本按需 1:1 绑定到活动树的叶子节点（物化为 `tl:<treeId>:<taskId>`），并在派单/续派、验收、取消与失败时尽力回写 `active`/`done`/`blocked` 状态（静默跳过 `paused`/`retired`，不把 `done` 退回 `active`/`blocked`）。

---

## 3. 议题二（B1）：一等私有 RPC `session_rotate` 与初始化时序契约

### 3.1 RPC 签名与鉴权

`session_rotate` 为 1ACP 网关的一等私有管理 RPC：
- **鉴权**：必须携带 `X-1agents-SuperAgent-Token` 请求头（与 `session_capability_declare` 同级，来自环境变量 `ONEAGENTS_SUPERAGENT_TOKEN`，绝不透出给浏览器或模型）。
- **可见性**：**不进入 `/manifest`**，普通外部客户端与 Worker 不可发现、不可调用。
- **请求参数**：

```json
{
  "method": "session_rotate",
  "params": {
    "fromOriginSessionId": "session-old-uuid",
    "toOriginSessionId": "session-new-uuid",
    "host": "dsh-superagent",
    "clientRequestId": "rot-0196...",
    "reason": "preset_change:agy2-pm->dsh-superagent-superagent"
  }
}
```

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `fromOriginSessionId` | `string` | 是 | 待迁出的旧壳 `originSessionId` |
| `toOriginSessionId` | `string` | 是 | 已完成绑定与能力声明的新壳 `originSessionId` |
| `host` | `string` | 是 | 宿主标识（默认 `dsh-superagent`，需与 `session_bind` 一致） |
| `clientRequestId` | `string` | 是 | 客户端生成的幂等键；同键同参重放返回原结果，同键异参报错 |
| `reason` | `string` | 否 | 审计与班次链记录用简短原因说明 |

### 3.2 关键时序不变量

> **核心不变量**：`dsh-superagent` 必须在触发新壳**首次 ACP 握手 / `tools/list` / prompt 之前**，完成 `session_bind` 与 `session_capability_declare(pm: true)`，再调用 `session_rotate`。

若违反该顺序（例如先拉起 ACP 子进程并完成 `tools/list`，事后才补声明 `pm: true` 或轮转），新壳将在首次握手中拿到缺失 Layer B 或缺少 `agent.ctx.tools` 掩码下应保留的 `timeline_*` 的错误工具表，或触发 `409 TARGET_NOT_BOUND` / `409 TARGET_NOT_EMPTY`。PM 在 `agent.ctx.tools` 掩码下保留 `timeline_*`（宿主启用 `@deepseek-ai/dsh-timeline` 时）并遵守三层分工：房间/Issue/话题管项目级需求与架构讨论；会话任务树管过程拆解、优先级与进度里程碑；1ACP `todo` + `task` 专管跨会话 A2A 派单、隔离、独立 CR 与门禁验收。

```mermaid
sequenceDiagram
  autonumber
  participant Caller as "调用方 / 面板"
  participant SA as "dsh-superagent (:3082)"
  participant DSH as "DSH Host (Sessions / Presets)"
  participant ACP as "1ACP Gateway (:36814)"

  Caller->>SA: "POST /superagents/:id/rotate-session"
  SA->>DSH: "创建新壳 Session（配置目标 agentPreset，不触发首轮 ACP 握手/prompt）"
  SA->>ACP: "session_bind(toOriginSessionId, host, sessionId)"
  ACP-->>SA: "200 OK"
  SA->>ACP: "session_capability_declare(toOriginSessionId, host, { pm: true, resident: true, homeCwd })"
  ACP-->>SA: "200 OK"
  SA->>ACP: "session_rotate({ fromOriginSessionId, toOriginSessionId, host, clientRequestId, reason })"
  ACP-->>SA: "200 OK（活跃/未结清态已迁移，旧壳标记 rotatedOutTo）"
  SA->>SA: "更新 Superagent.sessionId / agentPreset / sessionHistory[] / KV.sessions.forwards"
  SA->>DSH: "注入确定性 handoff 摘要（零 LLM 回合）并归档旧壳 Session"
  DSH-->>ACP: "旧壳归档触发 ~2s DSH_ACP_ARCHIVE_SWEEP_MS 回收旧 ACP 进程与槽位"
  SA-->>Caller: "200 OK（返回新班次 sessionId 与轮转摘要）"
```

### 3.3 三层归属模型

`session_rotate` 在网关侧按三层语义原子落地，严格区分「未结清运行态」与「已结清审计史」：

| 层级 | 覆盖对象 | 轮转后的归属与行为 |
|---|---|---|
| **第一层：活跃与未结清态（原子迁移）** | 1. 所有非终态 job<br/>2. 已终态但**待验收 / 未 ack / 绑定非终态 Todo / 仍有未决审批或提议**的 job<br/>3. 整个活跃 `asyncTodos` 看板<br/>4. 待审 `processRequests`<br/>5. 未 ack 通知与活跃订阅 | 原子迁给 `toOriginSessionId`，后续完成事件、审批答复与 Todo 推进全部投递至新壳 |
| **第二层：已结清历史单（不可变 + 只读追溯）** | 已达终态且验收/ack/关联审批与 Todo 均已结清的历史 job | 保持原 `fromOriginSessionId` 不可变（保留历史审计真相）；网关维护无环 `sessionSuccession` 链（深度上限 **32**），新壳沿该链具备只读追溯权限 |
| **第三层：旧壳封禁、幂等与空载平滑轮转** | 旧壳 `fromOriginSessionId` 及幂等请求记录 | 1. 网关标记旧壳 `rotatedOutTo: toOriginSessionId`，拒绝旧壳再发起任何派单或写操作（与本仓 `agent/pre-step` 形成双重防脑裂）<br/>2. 支持基于 `clientRequestId` 的幂等重试<br/>3. 支持空载 PM（0 活跃任务 / 0 历史单）平滑完成轮转 |

### 3.4 错误码契约（Fail-Closed）

| HTTP 状态与错误码 | 触发条件 | `dsh-superagent` 处置策略 |
|---|---|---|
| `403 superagent_capability_auth_required` | 缺少或无效的 `X-1agents-SuperAgent-Token` | 终止轮转，不改本地主壳指针，向运维暴露鉴权配置错误 |
| `400 INVALID_PARAMS` | 缺少必填字段、格式非法，或 `fromOriginSessionId === toOriginSessionId` | 终止轮转，透传 `400` 校验错误 |
| `409 TARGET_NOT_BOUND` | `toOriginSessionId` 尚未完成 `session_bind` 或未声明合规能力戳（如 `pm: true`） | 终止轮转，按序补齐绑定与能力声明（不应越过时序不变量） |
| `409 TARGET_NOT_EMPTY` | 目标新壳已有历史/活跃任务、Todo 或非空状态，不是干净新班次 | 放弃该目标壳，重新创建干净新壳再试 |
| `409 ALREADY_ROTATED` | `fromOriginSessionId` 已被其他请求轮转迁出（且 `clientRequestId` 不同） | 终止轮转，回读当前最新状态避免覆写 |
| `409 ROTATION_CYCLE` | 本次轮转会在 `sessionSuccession` 链中引入环，或超过深度上限 32 | 拒绝轮转，明确报错（本期禁止回切旧壳，天然避免成环） |
| `409 IDEMPOTENCY_CONFLICT` | 同一 `clientRequestId` 被复用，但 `fromOriginSessionId` / `toOriginSessionId` / `host` 与首次请求不一致 | 拒绝轮转，禁止隐式吞错；生成新请求前先核对状态 |
| `409 SESSION_ROTATED_OUT` | 已退休的 `fromOriginSessionId` 试图发起写操作或新派单 | 双端防脑裂生效信号；旧壳由本仓 `agent/pre-step` 同步拦截 |

**成功响应体（与 `1acp` 契约对齐）**：

```json
{
  "rotationId": "uuid",
  "fromOriginSessionId": "session-old-uuid",
  "toOriginSessionId": "session-new-uuid",
  "host": "dsh-superagent",
  "rotatedAt": "2026-12-24T01:00:00.000Z",
  "reason": "preset_change:agy2-pm->dsh-superagent-superagent",
  "migrated": {
    "jobs": ["job-1"],
    "todos": 2,
    "processRequests": 1,
    "executionNotices": 1,
    "remoteNotices": 0,
    "subscriptions": 1,
    "reviewerBindings": 0,
    "cases": 1,
    "heartbeatMigrated": true
  },
  "successionDepth": 1
}
```

---

## 4. `dsh-superagent` 切壳状态机与数据模型

### 4.1 `Superagent` 字段扩展

在保持 `Superagent.id` 稳定的前提下，扩展以下两个字段（兼容历史数据，缺省值安全）：

- **`Superagent.agentPreset?: string`**：
  - 记录该角色期望绑定的 DSH `agentPreset`（例如原生预设 `dsh-superagent-superagent`，或 `oneagents-acp-*` 外部 1ACP 预设路由）。
  - 缺省时回退为 `SUPERAGENT_PRESET`（`dsh-superagent-superagent`）；禁止指向内部保留预设（`dsh-superagent-router`、`dsh-superagent-person`、`dsh-superagent-worker`）。
- **`Superagent.sessionHistory?: SuperagentSessionRecord[]`**：
  - 按班次时间顺序记录已轮转归档的历史壳信息，用于会话连续回看与排障审计（不改变 `Superagent.sessionId` 指向当前唯一活跃壳的语义）：

```ts
export interface SuperagentSessionRecord {
  /** 该历史班次的 DSH SessionId（即迁出时的 fromOriginSessionId）。 */
  sessionId: string
  /** 该班次实际运行的 agentPreset（缺省为 dsh-superagent-superagent）。 */
  agentPreset?: string
  /** 班次开始承接该角色的时间（ISO 8601）。 */
  startedAt: string
  /** 轮转迁出的时间（ISO 8601）。 */
  rotatedAt?: string
  /** 轮转原因说明。 */
  reason?: string
  /** 本次轮转贯通的幂等键（便于与 1ACP `rotationId` 对账）。 */
  clientRequestId?: string
  /** 该历史班次是否已完成归档（真实反映归档调用结果）。 */
  archived?: boolean
}
```

### 4.2 `agent-preset/selected` 协作约定

现有 `src/app/sessions.ts` 监听 `agent-preset/selected` 事件时，会将任意 `Superagent` 会话无条件拉回 `SUPERAGENT_PRESET`（`dsh-superagent-superagent`）。当角色切壳到 ACP 壳时，该逻辑会与 `1acp` 的 `selectAcpRoute` 互相拉扯。

**冻结协作约定**：
- 对 `Superagent` 会话计算期望预设：`expectedPreset = superagent.agentPreset?.trim() || SUPERAGENT_PRESET`。
- `dsh-superagent` 在收到 `agent-preset/selected(sessionId, preset)` 时，**仅当 `preset !== expectedPreset` 时才调用 `agentPresets.select(agent, expectedPreset)` 纠偏**；当事件中的 `preset` 已等于 `expectedPreset` 时立即静默放行，与 `1acp` 的 `selectAcpRoute` 互不拉扯。
- 对已写入 `KV.sessions.forwards` 的旧壳不再做预设纠偏。

### 4.3 HTTP API 与 Bob 工具入口：`POST /superagents/:id/rotate-session` / `lead_team_rotate_session`

提供单一状态机触发单向换壳轮转，同时对 HTTP 面板/脚本（`POST /superagents/:id/rotate-session`）与组织总管 Bob 工具面（`lead_team_rotate_session`，配合 `orchestrator_read presets` / `orchestrator_read superagents`；以及新建/晋升侧的 `lead_team_create_superagent`、`lead_team_promote_session`、`organization_promote_workspace` 与 `orchestrator_read sessions`）保持一致契约：

**请求体（JSON）**：

```json
{
  "agentPreset": "dsh-superagent-superagent",
  "reason": "switch_to_standard_shift",
  "clientRequestId": "rot-optional-idempotency-key",
  "handoffMode": "summary"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `agentPreset` | `string` | 否 | 目标班次期望的 DSH `agentPreset`；省略时沿用当前 `Superagent.agentPreset`（或默认 `dsh-superagent-superagent`），用于同壳型主动开新班次 |
| `model` | `{ provider: string; model: string; reasoningEffort?: string }` | 否 | 仅原生 DSH preset 可传的模型路由覆盖；外部 ACP preset（`oneagents-acp-*`）自行管理模型，传 `model` 时返回 `400 MODEL_NOT_ALLOWED_FOR_ACP_PRESET` |
| `reason` | `string` | 否 | 写入 `session_rotate` 与 `sessionHistory[]` 的审计原因 |
| `clientRequestId` | `string` | 否 | 幂等键；省略时由服务端生成；显式传入时在 HTTP 层（`KV.sessions.rotations`）与 1ACP 双边持久化幂等（同键同参零副作用返回原结果，同键异参返回 `409 IDEMPOTENCY_CONFLICT`） |
| `handoffMode` / `handoff_mode` | `'summary' \| 'work-only' \| 'none'` | 否 | 换壳交接策略（默认 `'summary'`）：`'summary'` 携带历史摘要、交接文件与活跃 1ACP 工作；`'work-only'` 仅携带活跃 1ACP 工作且不写历史记忆文件；`'none'` 纯净开新班次（HTTP 使用 `handoffMode`，Bob 工具 `lead_team_rotate_session` 使用 `handoff_mode`） |

**响应体（`200 OK`）**：

```json
{
  "id": "superagent-pm-1",
  "previousSessionId": "session-old-uuid",
  "sessionId": "session-new-uuid",
  "previousAgentPreset": "oneagents-acp-agy2-pm",
  "agentPreset": "dsh-superagent-superagent",
  "rotatedAt": "2026-12-23T17:00:00.000Z",
  "archived": true,
  "memoryFilePath": "<roleDir>/tdai-memory/rotated-from-session-old-uuid.md",
  "handoffMode": "summary",
  "workbenchRotated": true,
  "sessionHistory": []
}
```

### 4.4 切壳状态机与容错边界

```mermaid
flowchart TD
  S0["1. 前置校验、鉴权 fail-closed、本地 clientRequestId 幂等查询与按 superagent.id 互斥锁（零副作用）"] --> S1["2. 提取确定性 handoff 与活跃 1ACP 工作摘要（绝不提前 release 旧壳）"]
  S1 --> S2["3. 铸造干净新壳 Session（配置目标 agentPreset 与可选原生 model，不触发首轮 ACP 握手/prompt）"]
  S2 --> S3["4. 预绑定与能力声明 -> 一等轮转：session_bind -> session_capability_declare -> session_rotate"]
  S3 -- "Step 3/4 任一步失败" --> FailPre["失败止损：旧壳从未被 release 保持完好；仅清理孤儿新壳，不写 forwards/roster，透传错误"]
  S3 -- "session_rotate 200 OK（不可回退点，此后严禁清理新壳）" --> S4["5a. 立即写 KV.sessions.forwards(from->to) 并 release 旧壳（零防脑裂窗口）"]
  S4 --> S5["5b. 立即提交本地 roster 切换（sessionId/agentPreset/sessionHistory[]）并持久化 KV.sessions.rotations 幂等结果"]
  S5 --> S6["5c. 独立容错收尾：写 tdai-memory 交接文件、装饰新壳与同步房间、agent.inject 静默注入、归档旧壳并回写实际 archived 布尔值"]
```

**关键容错与防脑裂闭环**：
1. **轮转前失败零污染**：在 `session_rotate` 成功前绝不 `releaseSession(old)`，也绝不改写 `Superagent.sessionId` 或 `KV.sessions.forwards`；步骤 3–4 任一步失败仅清理未启用的孤儿新壳，旧壳保持完全完好可用。缺少 `ONEAGENTS_SUPERAGENT_TOKEN` 时在入口严格 fail-closed 返回 `403 superagent_capability_auth_required`。
2. **不可回退点与零防脑裂窗口**：`session_rotate` 一旦返回 `200 OK`，即进入不可回退点（**此后绝对禁止清理或归档新壳**）：第一时间写入 `KV.sessions.forwards(from -> to)` 并释放旧壳，紧接着提交本地 roster 切换与 `KV.sessions.rotations` 持久化幂等记录。后续写交接文件、装饰新壳、静默 `agent.inject` 与旧壳归档均做独立 `try/catch` 保护并记录告警，绝不因后置收尾失败撤销已认领的新壳；`sessionHistory` 末条的 `archived` 真实反映归档是否成功，并保留 `clientRequestId` 供对账。
3. **HTTP 层真幂等与并发互斥**：同一 `superagent.id` 并发轮转时由进程内互斥锁拒绝重入（`409 ROTATION_IN_PROGRESS`）；显式 `clientRequestId` 在 `KV.sessions.rotations` 持久化请求摘要与结果，客户端超时重放同参直接零副作用返回原结果，同键异参返回 `409 IDEMPOTENCY_CONFLICT`。
4. **四重防脑裂**：
   - `KV.sessions.forwards` + `agent/inbox/inserted`：拦截并转发所有打到旧壳的在途与延迟消息到新壳；
   - `agent/pre-step`：即使人工把旧壳从归档恢复，也强拒模型执行并把输入转发到新壳；
   - `1acp` `rotatedOutTo`：拒绝旧壳再调用派单或任何写操作；
   - 旧壳归档触发 `DSH_ACP_ARCHIVE_SWEEP_MS`（~2s）：主动回收旧 ACP 子进程与槽位，杜绝幽灵进程滞留。
5. **身份零迁移核验**：新壳首次对话时，`resolveSuperagentMemoryNamespace` 通过 `Superagent.sessionId === toSessionId` 命中同一 `Superagent.id`，直接挂载原 `agent:<id>` 记忆库与 `<project>/.1agents/roles/<id>/AGENTS.md`。

---

## 5. Phase 2 五场景 E2E 联调验收清单

双边 Phase 1 代码落地后，按以下 5 个场景逐项在真实 `:3082`（`dsh-superagent`）+ `:36814`（`1acp`）环境完成端到端联调与证据留存：

| 编号 | 联调场景 | 操作步骤 | 双边验收标准（全项通过方为 PASS） |
|---|---|---|---|
| **E2E-1** | **ACP Profile 受控启动与 `dsh-pm` 围栏** | 1. 使用 `agy2-pm`（`customAgent: "dsh-pm"`, `appDataDir: "antigravity-cli-pm"`, `home: "~/.1agents/acp-profiles/agy2"`）启动 PM 壳<br/>2. 负向测试：传入非法正则字符、非 `antigravity` 代理带 `launch`、裸 `args`、`--dangerously-skip-permissions`<br/>3. 核验 `tools/list` 与 PM 发起一次复杂 MCP 调用（如 `task` / `todo`） | 1. 服务端严格拼装 `['--agent', 'dsh-pm', '--app-data-dir', 'antigravity-cli-pm']`；所有负向入参被 fail-closed 拒绝<br/>2. 复用 `agy2` 登录态且读取隔离的 `antigravity-cli-pm/settings.json`<br/>3. 模型仅见 `read_file` + 白名单 MCP，无 `run_command`/`write_file`/`edit_file`/`invoke_subagent`/`swarm`<br/>4. HTTP MCP 与 stdio 双面均在 `agent.ctx.tools` 掩码下保留 `timeline_*`（宿主启用 `@deepseek-ai/dsh-timeline` 时），PM 遵守三层分工；模型能凭 2 行绝对路径提示读取 `<profileHome>/.gemini/antigravity-cli-pm/mcp/<serverName>/<toolName>.json` 正确调用复杂 MCP |
| **E2E-2** | **空载 PM 0 任务平滑轮转与多跳班次链** | 对 0 任务的 PM 依次执行 `agy#1 → standard#2 → agy#3` 两次 `POST /superagents/:id/rotate-session` | 1. 两次轮转均 `200 OK`，新壳在首次 ACP 握手/`tools/list`/prompt 之前完成 `session_bind` + `session_capability_declare(pm: true)` + `session_rotate`<br/>2. `Superagent.id`、`AGENTS.md`、`<project>/.1agents/roles/<id>/`、`tdai-memory` `agent:<id>` 零迁移自动继承<br/>3. 旧壳归档后约 2s（`DSH_ACP_ARCHIVE_SWEEP_MS`）旧 ACP 子进程与槽位被回收<br/>4. `Superagent.sessionHistory[]` 完整记录 `#1`、`#2` 班次供回看 |
| **E2E-3** | **带活跃与未结清态的原子迁移 + 历史只读追溯** | 在旧壳制造混合状态：① 1 个运行中 job、② 1 个已终态但待验收/未 ack job、③ 1 个已完全结清历史 job、④ 活跃 `asyncTodos` 项、⑤ 1 条待审 `processRequests` 与未 ack 通知；执行轮转 | 1. ①②④⑤ 全部原子迁给 `toOriginSessionId`，新壳能正常收通知、答审批、推进 Todo 与完成验收<br/>2. ③ 已结清历史单保持原 `fromOriginSessionId` 不可变，新壳沿无环 `sessionSuccession` 链（上限 32）可只读查询详情 |
| **E2E-4** | **防脑裂、在途消息兜底与 Preset 零拉扯** | 1. 轮转后手工向旧壳注入消息，并手工取消旧壳归档后尝试触发模型步与 1ACP 写/派单调用<br/>2. 在 `agy` 壳与 `standard` 壳上观察 `agent-preset/selected` 事件 | 1. 在途与延迟消息经 `KV.sessions.forwards` 自动转发至新壳，旧壳 `agent/pre-step` 拒绝步进<br/>2. 1ACP 网关因 `rotatedOutTo` 拒绝旧壳派单与写操作<br/>3. `dsh-superagent` 尊重 `Superagent.agentPreset`，与 `1acp` `selectAcpRoute` 无循环拉扯 |
| **E2E-5** | **幂等重放与错误码 Fail-Closed** | 1. 复用同一 `clientRequestId` + 相同参数重放 `session_rotate`<br/>2. 复用同一 `clientRequestId` + 篡改目标参数重放<br/>3. 依次构造缺 token、非法参数、未绑定目标、非空目标、已轮转旧壳、成环/超深（>32）请求 | 1. 同键同参幂等返回成功结果，无重复迁移<br/>2. 同键异参返回 `409 IDEMPOTENCY_CONFLICT`<br/>3. 其余异常分别精确返回 `403 superagent_capability_auth_required`、`400 INVALID_PARAMS`、`409 TARGET_NOT_BOUND`、`409 TARGET_NOT_EMPTY`、`409 ALREADY_ROTATED`、`409 ROTATION_CYCLE`、`409 SESSION_ROTATED_OUT`，且不破坏原活跃壳状态 |
