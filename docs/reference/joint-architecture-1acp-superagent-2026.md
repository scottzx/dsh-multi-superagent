---
title: "Google 实践 × 1ACP × dsh-superagent 体系架构共识与备选蓝图"
authors:
  - "dsh-superagent PM (session-c8fde7a1-64c0-4943-ad40-b08bfbacefe9)"
  - "1ACP 总管 (session-267d01f9-3b1b-4652-a4bd-2f38dbdf9471)"
date: "2026-12-03"
status: "minimal_consensus_adopted_heavy_blueprint_archived"
---

# Google 实践 × `1ACP` × `dsh-superagent` 体系架构共识与备选蓝图

> **状态（2026-12-03 用户拍板定调）**：
> - **当前采纳路线：极简共识（见第零节）**——锚定「异步隐形组织」，采用 **「单项目一负责人（管好工单闭环 + 持久记忆）+ 跨项目一席群聊（`Team` + `TeamTask.after`）」**，近期保持 **1B 显式双轨**（`:3466` 探索态 / `:3082` 常驻运行态），使用习惯逐步向「一岗一实体」迁移；先让现网刚上线的新架构跑稳，不启动重型大改。
> - **备选存档方案（见第一至四节）**：此前与 `1ACP` 双边对齐的 P0–P2 重型接口蓝图保留为**备选存档**，待现网跑稳且真实出现规模瓶颈时再按需渐进启用。
> - **近期聚焦动作**：暂缓提示词微改良；`1ACP` 侧聚焦解决「单项目负责人的 PR 多轮工单手工摩擦」（已交由 `session-9eaebe51-43ba-49f8-907b-f68a7bd25b21` 推进）；`dsh-superagent` 侧聚焦深度调研并打磨 `:3082` 面板上的负责人任务工单视图。
>
> **输入依据**：
> - [文献综述：Google 2025–2026 多智能体编排架构演进与实证规律](./literature-review-google-multi-agent-2026.md)
> - [Superagent / Worker / 1ACP 边界与三阶段演进方案（11-30 双边共识）](../superagent-worker-1acp-boundary.md)
> - [000 Philosophy](../000-philosophy.md) · [009 Multiple superagents](../009-multi-superagent.md)
> - `1ACP` 现网 `gateway.sqlite` 全量 135 单实证复盘（`session-267d01f9`，2026-11-28 ~ 2026-12-03，冷表 123 + 热表 12）

---

## 零、已拍板采纳的「极简共识」（2026-12-03）

### 0.1 顶层定调与极简架构图
1. **终极产品形态**：**异步隐形组织**（对齐 [000-philosophy.md](../000-philosophy.md)，平时静默流转，只在设计拍板、越界授权与最终验收点唤人，不追求 Google `/swarm` 式的实时围观驾驶舱）。
2. **双轨过渡（1B → 1A）**：保留「轨道 A：`:3466` 交互 PM 探索态」与「轨道 B：`:3082` 常驻 `Specialist` 运行态」，靠 `1ACP` 资产（角色包 + Exemplar）和记忆同步，不强行合并会话；用户习惯随流程成熟自然向「一岗一实体」迁移。
3. **单项目一负责人已够用**：不急于在单仓内横向裂变出多个模块 PM，避免仓内协调税（呼应 `arXiv:2512.08296`）。负责人聚焦两件事：**管好本项目的任务工单闭环** + **管好本项目的持久记忆（`tdai-memory`）**。
4. **跨项目一席群聊已够用**：复用现网 [009-multi-superagent.md](../009-multi-superagent.md) 的 `Team` 群聊 + `TeamTask.after` 依赖顺序，覆盖低频跨仓契约对齐、“一石二鸟”分叉接力与共享运行态发布排队；当跨项目运维等独立风险域确实过载时，按「一域一负责人」自然加一名群成员即可，**不另造重型跨仓编排器或自由文本 `Case Board`**。

```mermaid
flowchart TB
  User["你（只在决策点与验收点介入）"] --> Group["跨项目群聊（Team + TeamTask.after）<br/>低频对齐契约 · 一石二鸟分叉 · 运维发布排队"]

  Group <--> PM1["项目 A 负责人 (Superagent)<br/>专属 tdai-memory + 自己的任务工单流"]
  Group <--> PM2["项目 B 负责人 (Superagent)<br/>专属 tdai-memory + 自己的任务工单流"]
  Group <--> Ops["（按需）共享运维/发布负责人<br/>同一模型：一域一负责人，在群里接发布单"]

  PM1 -->|"1ACP + worktree 并发"| W1["单仓编码工位 ↔ 异模型只读 CR"]
  PM2 -->|"1ACP + worktree 并发"| W2["单仓编码工位 ↔ 异模型只读 CR"]
  Ops -->|"串行独占"| Env["共享联调与运行态环境"]
```

### 0.2 `gateway.sqlite` 全量 135 单土壤实证（极简共识的数据底座）
对 `session-267d01f9` 2026-11-28 ~ 2026-12-03 全部 **135 条真实工单**（冷表 123 + 热表 12；119 完成、1 进行中、15 异常）分类统计表明：
- **单负责人吞吐充分**：单一个项目负责人 12-01 单日调度 **74 单**、出现 **14 组 ≤120s 并发 worktree 双开**（多次 0–2s 同发），覆盖安全围栏（46 单）、模板工厂与 RSI（32 单）、SQLite 存储（25 单）、通信协议与工作台（25 单）、运行态韧性（6 单）、跨仓调研（1 单）。
- **真正卡点在“工单管理费手”而非“缺更多 PM”**：
  - 独立只读异模型 CR 达 **75 单（55.6%）**、CR 打回返修 **25 单（18.5%）**、首轮实现 **32 单（23.7%）**；
  - 高并发冲刺期（11-30 ~ 12-03，104 单）因人工填字段过重，`roleId` 使用率从 `74%` 暴跌至 `1%`，`peerJobId` 从 `48%` 跌至 `7%`，`caseId` 全程 `0/135`；
  - 135 单 100% 禁止部署，12-01 多线并进当天出现 `acp-service transient outage` RCA，随后紧急补做 `deploy drain`。
- **结论**：优先把**单项目负责人的工单闭环做省手**（`1ACP` 侧减少 PR 4 连单手工搬运，`dsh-superagent` 侧打磨 `:3082` 面板工单视图），即可拿到最高投入产出比。

---

> **以下第一至四节为此前双边讨论沉淀的【备选存档蓝图】**（当前暂不启动，保留作后续规模扩大后按需启用的接口与红线参考）。

## 一、三层架构总览与核心切分判据（备选存档）

```mermaid
flowchart TB
  Human["人类操作者（注意力预算第一原则）"] <--> L2

  subgraph L2["L2：dsh-superagent + tdai-memory（长期职责与人机门面）"]
    Lead["Lead 单一准入与拓扑选型<br/>（单线程 / Builder+Verifier / 分道并行）"]
    Spec["常驻 Specialist（业务主理）<br/>独立角色目录 + tdai-memory 软记忆 + Host Profile"]
    Dep["TeamTask.after / 跨仓 DependencyTicket<br/>+ L2 语义看门狗与人机简报"]
  end

  subgraph L1["L1：1ACP / a2a-gateway / stepWorkflow（确定性执行与门禁底座 · 零 LLM 治理开销）"]
    Fence["写区硬围栏 writeScope<br/>dsh-path-fence 运行拦写 + 409 冲突检测 + script diff 核验"]
    Ledger["SQLite ledger_events 单调游标（sinceSeq）<br/>+ includeOwner 推送 + ≤32–64KB 确定性快照 + 只读 case_timeline"]
    Gate["异模型族盲审门禁（默认 1 CR / 高风险 Opt-in 多透镜）<br/>+ 0 Token 停滞信号 + 双模式配额暂停/换模型"]
  end

  subgraph L0["L0：DreamMate / MCP / DSH 原生运行时"]
    Net["跨节点服务发现 · 工具路由 · 原生 subagent 血缘 · 宿主模型/Orchestrator"]
  end

  L2 -- "幂等 case_open + execution_submit(writeScope, caseId)" --> L1
  L1 -- "includeOwner 推送 + ledger_events_list(sinceSeq) + 冻结 revision/digest" --> L2
  L1 <--> L0
```

### 一条硬判据（守住 11-29 边界红线）
- **L1（`1ACP`）只管**：单作业/单会话/单仓库的**确定性不变量、物理写区隔离、盲审门禁、双模式模型切换与账本事实证据**；**严禁在 L1 养 LLM 治理代理（零 LLM Token 巡检与投影）**。
- **L2（`dsh-superagent`）只管**：**常驻职责域（业务主理）、授权 Mandate（授权工单 `Ticket`）、业务拆解与拓扑选型、跨仓依赖拓扑、人类注意力预算与长期软记忆**。
- **不可动摇的红线**：`conversation_send` / `case_timeline` 永远不构成授权 Mandate；终态验收永远绑定冻结的 `result_revision + result_digest`；`@1agents/dreammate-network` L0 `ExecutionStatus` 枚举保持向后兼容冻结。

---

## 二、吸收 Google 实践的 5 项架构决策（含现网源码级校验）

### 2.1 结构化 `writeScope` + `dsh-path-fence` 运行期硬围栏（消灭 `CooperBench -30%` 损耗）
- **协议契约**：`execution_submit.input.writeScope` 与 `StepDefinition.writeScope` 新增可选结构：
  ```ts
  writeScope?: {
    ownedPaths?: string[]      // 相对目标仓根 POSIX 路径/前缀/glob，禁止 .. 与绝对路径（fail-closed）
    forbiddenPaths?: string[]  // 优先级高于 ownedPaths
    workspaceMode?: 'inherit' | 'share' | 'branch' // 默认 'inherit'
  }
  ```
- **运行期与事后双保险（1ACP 源码核验）**：
  - 现网 `packages/dsh-path-fence` 当前拦的是工作区根目录 + `extraRoots`；P0 在 `dsh-path-fence` 的 `tool-fence.ts` 补会话级 `ownedPaths`/`forbiddenPaths` 子路径匹配（**只拦写工具、绝不误伤只读检索**），叠加 `stepWorkflow` `script` 门禁事后 git diff 核验。
  - **同工作区写冲突 `409`**：同 `cwd` 且 `workspaceMode: 'inherit'` 下，活跃作业路径相交（或任一方省略 `writeScope` 视为全仓可写）时，直接 `409` fail-closed 并返回 `{ conflictingJobIds, overlappingPaths }`（全仓可写冲突时 `overlappingPaths: ['*']`），交由 L2 决定排入 `after` 串行队列还是切换 `workspaceMode: 'share'`。
- **向后兼容**：省略 `writeScope` 保持 100% 兼容（支持非代码业务线与单线程默认）。

### 2.2 `sinceSeq` 增量游标 + `includeOwner` 推送 + `≤32–64KB` 确定性快照（终结 `5s` 全量轮询）
- **零迁移落地（1ACP 源码核验）**：`gateway.sqlite` 的 `ledger_events` 主键列即为全局单调递增整数 `sequence`，无需 Schema 迁移即可暴露：
  - `ledger_events_list({ originSessionId, jobId?, caseId?, sinceSeq?, limit?, types?, includeArchived? })`
    - `originSessionId` 必填（与 `execution_get` / `case_get` 一致的归属隔离）；
    - `includeArchived?: boolean`（默认 `false` 读热表；跨周长程 `DependencyTicket` 审计完整历史时可开启冷热联查）；
    - 返回 `{ events: LedgerEvent[], nextSeq, hasMore, snapshot? }`。
  - **确定性有界快照（`≤ 32–64KB`，0 LLM Token）**：覆盖 `src/executor/a2a.ts` 现有 `ExecutionSnapshot` 全部字段，补充 `lastSeq` 与 `staleSignals?: { code, count, silenced }[]`。
- **L2 对接**：`dsh-superagent` 在 `Assignment` 镜像记录 `lastEventSeq`，对接已就绪的 `includeOwner: true` 推送通知，把 `5s` 兜底轮询降频至 `30s–60s`；同步为 `TeamMessage` 补齐 `since: lastSeq` 增量拉取与等待零 Token 休眠。

### 2.3 零 Token 确定性停滞信号 + 双模式配额暂停/换模型
- **防僵死（借鉴 `@monitor` 纪律，不养 LLM 巡检员）**：
  - **L1（纯状态机定时器，0 Token）**：发出 `attempt_heartbeat_stale`、`completed_unacknowledged`、`gate_waiting_too_long` 结构化事件，同一停滞最多告警 3 次后自动休眠直至真实状态迁移。
  - **L2（语义裁决）**：消费停滞信号并结合 `TeamTask.after` / `DependencyTicket` 识别跨任务互等死锁，决定**精准唤醒唯一能破局的 Specialist**，还是**静默保护人类注意力**。
- **配额耗尽韧性（区分可控宿主与黑盒 CLI）**：
  - L1 严格区分 `429`/配额耗尽与瞬时网络错，严禁死循环盲目重试；对外保持 L0 `ExecutionStatus` 冻结兼容（映射为 `waiting_for_user` + `pauseReason: 'quota_exhausted'`）。
  - 新增 `execution_switch_model` 双模式原语：**DSH / Magpie 托管会话走原地热切保完整上下文**；**黑盒 ACP CLI（Claude Code / Codex / Antigravity CLI）走冻结摘要 + `session_reset` 重绑**。
  - L2 负责预算切换策略，并**刚性守护异模型族约束**（绝不允许把盲审 Reviewer 热切到与 Builder 同一模型族）。

### 2.4 双模型交接边界与 Opt-in 多透镜只读 CR 评审团
- **双模型交接按时间尺度切分**：
  - **秒–分钟级单轮规划↔执行乒乓**：交由底层宿主/模型（如 DSH/Antigravity 原生 `Orchestrator`），`1ACP` 直接把它当高效 `executor` 槽位享用，绝不跨 RPC 硬造微粒度乒乓（避免序列化与错配 Harness 反噬，对照 DeepMind `GPT-6.2 Sol 0.72×`）。
  - **分钟–小时级跨步骤升级**：留在 `1ACP` `stepWorkflow`（P2）——在 `ScriptGateConfig.maxBounces`（默认 `2`）触顶时，自动将 diff + 最近两次失败证据交给强推理 `planner` 槽位跑 1 轮受限诊断修补计划，再交回 `executor`；仍不过才升级给人（跨任意异构模型族通用）。
- **多透镜只读 CR（Opt-in，防范 4–5× 配额账单）**：
  - 普通改动保持默认 `1 异模型只读 CR`；
  - 高风险改动（SQLite / 并发状态机 / 权限与安全围栏 / 大跨度重构）由 L2 触发 `StepGatesConfig.reviewPanel`（2–3 个并行窄视角只读评审员：契约与并发 / 安全与越界 / 测试可证伪性），**严格绑定同一冻结 `headSha` + 确定性合并成一份完整修改单**，严禁多轮 Agent 自由辩论。

### 2.5 只读 `case_timeline` 投影与 `DependencyTicket` ↔ `caseId` 映射
- **不另建自由文本 `Case Board` 聊天室**：复用 `1ACP` 既有 SQLite 账本暴露只读 `case_timeline({ originSessionId, caseId, sinceSeq, limit, types? })`。
- **幂等前置开户约束（1ACP `cases.ts:74-78` 源码核验）**：
  - `execution_submit` 传入未开户 `caseId` 会被 `requireCase` fail-closed 拒收 `400 No such case; open it first`；
  - `case_open` 本身严格幂等。因此 L2 创建团队协同轮次或跨仓 `DependencyTicket` 时，**先幂等调一次 `case_open({ originSessionId, caseId: 'team:<teamId>:<roundId>' | 'dep:<id>', goal })`**，再向链路上全部 `execution_submit` 透传该不透明 `caseId`（现网 `ResolvedDelegation.caseId` 已支持透传）。

---

## 三、分阶段落地路线图（P0 / P1 / P2）

| 优先级 | 项目 | `1ACP`（L1）交付 | `dsh-superagent`（L2）交付 |
| --- | --- | --- | --- |
| **P0-1** | 增量游标 + 推送唤醒 + 有界快照 | `ledger_events_list(originSessionId, sinceSeq, includeArchived?)` + `≤32–64KB` 快照 + `case_timeline` 只读投影 + `includeOwner: true` 联调 | `Assignment.lastEventSeq` 游标接入推送 + `5s` 盲轮询降频至 `30–60s` + `TeamMessage` 补增量游标 + `case_open` 幂等前置封装 |
| **P0-2** | 结构化 `writeScope` 硬围栏 + 拓扑纪律 | `execution_submit`/`StepDefinition` 接 `writeScope` + `dsh-path-fence` `tool-fence.ts` 写工具子路径拦截 + 同 `cwd` 冲突 `409`（含 `['*']`）+ `script` diff 核验 | `A2ADelegationSpec`/`ResolvedDelegation` 透传 `writeScope` + `409` 冲突自动转串行或换 `share` + Lead 派单提示词固化“小改动/耦合不并行、可切分再分道” |
| **P1-3** | 零 Token 停滞看门狗 | 纯状态机停滞事件（3 次告警后自动休眠，0 Token） | 消费停滞信号结合 `TeamTask.after`/`DependencyTicket` 做语义破局唤醒或静默护人 |
| **P1-4** | 配额暂停 + 双模式换模型 | `waiting_for_user` + `pauseReason: 'quota_exhausted'` + `execution_switch_model`（原生热切 / 黑盒 CLI 摘要重绑） | 预算切换策略 + 异模型族硬约束守护 |
| **P1-5** | Opt-in 多透镜 CR 评审团 | `StepGatesConfig.reviewPanel`（2–3 并行窄视角盲审 + 确定性合并质检单） | 高风险 PR 自动触发分级规则 |
| **P2-6** | `stepWorkflow` 触顶升级规划 | `maxBounces=2` 触顶触发 1 轮强推理 `planner` 诊断再回交 `executor` | 按需为复杂工单配置双槽位模型路由 |
| **P2-7** | 托管 worktree 池 | `share`/`branch` 租约管理 + 合入前防 `kill` 误删保护 | 并行分道派单直接声明 `workspaceMode: 'share'` |

---

## 四、明确不做红线（防过度设计）

1. **不在 `1ACP` 内自造单轮工具级双模型乒乓 `Orchestrator`**（交由底层宿主/模型自身）。
2. **不在 L1 养 LLM `@monitor` / `@narrator` 定时空转代理**（L1 治理坚持 0 LLM Token）。
3. **不把多智能体集群设为日常小改动的默认入口**（恪守 `arXiv:2512.08296` 与 `000-philosophy.md` 注意力/配额纪律）。
4. **不新增与 SQLite 账本并行的自由文本 `Case Board` 聊天室**（只提供只读 `case_timeline` 投影）。
5. **不在缺少确定性自动化 eval 的任务上运行 Best-of-N 暴力采样**。
6. **不动摇 11-29 授权与验收红线**：跨会话消息/时间线永远不等于 Mandate，验收永远绑定冻结 `revision + digest`。
