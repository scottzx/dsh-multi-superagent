---
name: dsh-superagent-comms
description: 通过 DreamMate Node MCP（mcp-superagent）调用本机 DSH SuperAgent 的通讯能力：查询在线智能体（如 Alice、项目经理）与群聊列表、向单个智能体发送私聊优先消息/外部事件通知、在指定群聊发言并 @ 唤醒成员、读取群消息以及读取 specialist 的 1:1 私聊回复。当需要给 SuperAgent 发私信、群发消息、投递事件通知、查看回复或检查在线智能体与群聊状态时使用。
---

# DSH SuperAgent 通讯能力（DreamMate Node MCP）

本技能对应本机 `dreammate-node` 中注册的 MCP 服务 `mcp-superagent`，对接运行在 `http://127.0.0.1:3082` 的 DSH SuperAgent（`--profile superagent`）。

## 通道模型与能力边界

不要混淆三条通道和权限边界：

- **1:1 原生私聊（`superagent-<id>`）**：唯一私信通道。调用 `superagent_notify` 且未指定 `team_id`、仅指定单个有效 specialist 时，消息直接进入该 specialist 的原生 DSH Session 并唤醒它；用 `superagent_read_direct` 查看它的回复与运行状态。
- **群聊（`Team` / `all-hands`）**：面向多智能体协作或多人类讨论的群会话。指定 `team_id`、`mode: "group"`、多人 `at` 或触发回退时走群通道；人类主动在群里发言用 `superagent_send_group_message`，读群历史/增量消息用 `superagent_read_group`。
- **旁观群（`observerOnly: true`）**：纯智能体业务讨论群，人类不在成员列表中（仅旁观可读）。可以 `superagent_read_group` 查看进展，不能用 `superagent_send_group_message` 发言（会返回 `notAMember`）。
- **权限边界**：`mcp-superagent` 仅提供**通讯闭环（查、发、读）**，不暴露建群、解散群、改群主或招聘/修改智能体等管理权限（建群默认保留给 Bob）。默认共享范围为 `local`（仅本机 Agent 可调用）。

## 先确认服务在线

```sh
dreammate-node cli inspect --agent http://127.0.0.1:36908 --service mcp-superagent
```

能看到下面 6 个工具即说明服务在线。服务不可达或报错时先看「注册、共享范围与排障」。

调用顺序遵循 DreamMate 规范：**搜索 → 读契约 → 调用**（宿主 MCP 下为 `dreammate_search_tools` → `dreammate_inspect` → `dreammate_invoke`）。参数以 `inspect` 返回的实际 Schema 为准。

## 1. 六个通讯工具

| 工具 | 用途 | 必填参数 | 要点 |
| --- | --- | --- | --- |
| `superagent_list_agents` | 列出智能体成员与服务健康状态 | 无 | 可选 `include_disabled`（默认 `false`）；发消息前先查真实 `id` |
| `superagent_list_groups` | 列出群聊及其成员、状态、任务数 | 无 | 可选 `include_closed`（默认 `false`）；注意 `observerOnly`、`paused` 标记 |
| `superagent_notify` | 私聊优先投递消息/外部事件通知 | `source`, `event_id`, `summary` | 默认 `mode: "auto"`；单人 `at` 走 1:1 私聊，多人/`team_id`/`mode: "group"` 走群聊；同 `source + event_id` 幂等去重；可选 `event_type`, `fallback`, `task_id`, `trigger_id`, `reply_to` |
| `superagent_send_group_message` | 以用户身份在指定群聊发言 | `team_id`, `text` | 仅列入 `at` 的 specialist 会被唤醒（最多 5 个）；可选 `reply_to`；`observerOnly` 群拒绝发言 |
| `superagent_read_group` | 读取群详情或增量拉取群消息 | `team_id` | 传 `after` 或 `messages_only: true` 走轻量增量消息接口；否则返回群摘要、任务、成员状态与消息；可选 `limit`（1–500） |
| `superagent_read_direct` | 读取 specialist 1:1 私聊消息与状态 | `superagent_id` | 返回 `session_id`、`status`（`idle` / `working` / `offline`）与消息列表；可选 `after`、`limit`（1–200，默认 50） |

## 2. 典型调用（CLI）

```sh
# 1) 查看当前在线的 SuperAgent 成员与健康状态
dreammate-node cli invoke --agent http://127.0.0.1:36908 --service mcp-superagent \
  --method superagent_list_agents --params '{}'

# 2) 查看当前活跃群聊
dreammate-node cli invoke --agent http://127.0.0.1:36908 --service mcp-superagent \
  --method superagent_list_groups --params '{}'

# 3) 私聊优先：给单个 specialist（如 alice）发私信（幂等投递）
dreammate-node cli invoke --agent http://127.0.0.1:36908 --service mcp-superagent \
  --method superagent_notify \
  --params '{"source":"dreammate","event_id":"dm-20261124-001","summary":"请帮我汇总今天的项目阻塞项。","at":["alice"]}'

# 4) 读取 alice 的 1:1 私聊最新回复与运行状态
dreammate-node cli invoke --agent http://127.0.0.1:36908 --service mcp-superagent \
  --method superagent_read_direct \
  --params '{"superagent_id":"alice","limit":10}'

# 5) 在指定群里发言并只唤醒项目经理
dreammate-node cli invoke --agent http://127.0.0.1:36908 --service mcp-superagent \
  --method superagent_send_group_message \
  --params '{"team_id":"all-hands","text":"请同步当前交付进度。","at":["pm-dsh-superagent"]}'

# 6) 增量读取群消息（按上一条消息的 at 时间戳）
dreammate-node cli invoke --agent http://127.0.0.1:36908 --service mcp-superagent \
  --method superagent_read_group \
  --params '{"team_id":"all-hands","after":"2026-11-24T04:00:00.000Z","limit":50}'
```

在支持 DreamMate MCP 的宿主中，等价使用 `dreammate_search_tools`（例如 `query: "给 superagent 发私信"`）→ `dreammate_inspect`（`service_id: "mcp-superagent"`, `method: "superagent_notify"`）→ `dreammate_invoke`。

## 3. 操作纪律

- **先查再发**：发消息前先调 `superagent_list_agents` 或 `superagent_list_groups` 获取真实 `id`，不要凭记忆猜测 `superagent_id` 或 `team_id`。
- **幂等键规范**：调用 `superagent_notify` 必须提供有语义且稳定的 `source` + `event_id`。重试同一通知时复用同一个 `event_id`（服务端返回 `deduped: true, woke: []`）；发送新消息时必须更换新的 `event_id`。
- **超时先读不盲重发**：写调用超时或连接中断时，不要立刻换新 `event_id` 重发，先用 `superagent_read_direct` 或 `superagent_read_group` 核实消息是否已落盘。
- **单人沟通走私聊**：只找一位 specialist 时优先用 `superagent_notify`（`mode: "auto"` 或 `"direct"`，`at: ["<id>"]`），不要动辄在 `all-hands` 广播刷屏。
- **关注运行状态**：发完私聊后调 `superagent_read_direct`，若 `status` 为 `working`，说明该 specialist 仍在思考或执行工具，稍后再按 `after` 游标拉取即可；`idle` 表示本轮已结束。
- **尊重旁观群**：看到群的 `observerOnly: true` 时，只读不写，不要强行调用 `superagent_send_group_message`。

## 4. 注册、共享范围与排障

### 注册或刷新 MCP 来源

`mcp-superagent` 通过本仓库构建产物 `lib/mcp.js` 以 stdio 方式接入本机 `dreammate-node`：

```sh
dreammate-node mcp add --config '{"mcpServers":{"superagent":{"type":"stdio","sharing":"local","command":"/opt/homebrew/bin/node","args":["/Users/scott/src/dsh-superagent/lib/mcp.js","--url","http://127.0.0.1:3082"]}}}'
```

如果 `lib/mcp.js` 重新构建且工具契约有更新，执行刷新即可：

```sh
dreammate-node mcp refresh mcp-superagent
```

### 切换共享范围（local / network）

默认使用 `local`（仅本机 Agent 可发现和调用）。如确需跨设备调用，可在网关所在本机显式放开（随时可切回）：

```sh
# 放开到 DreamMate 网络
dreammate-node mcp share mcp-superagent --scope network

# 收回仅本机访问
dreammate-node mcp share mcp-superagent --scope local
```

### 常见排障

- **提示 `Cannot reach dsh-superagent at http://127.0.0.1:3082`**：说明底层 DSH SuperAgent 服务未启动或正在重启，先运行 `/Users/scott/src/dsh-superagent/scripts/dsh-superagent status` 核查。
- **返回 `notAMember`**：目标群是 `observerOnly: true`（纯智能体业务群），人类身份不能发言，请改用 `superagent_read_group` 旁观或改发 1:1 私聊。
- **返回 `unknownSuperagent` / `superagentDisabled`**：目标 specialist 不存在或已停用，先调 `superagent_list_agents`（必要时 `include_disabled: true`）核对。
- **`superagent_read_direct` 返回 `Human has no direct agent session`**：`me` 是人类身份，没有 agent session，不能作为 `superagent_id`。
