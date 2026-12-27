# 009 Multiple superagents

This document describes the current multi-superagent architecture: Alice is the level-0 business root that admits
and coordinates work, Bob builds and consolidates the organization, professional superagents talk in durable 1ACP
rooms, and remote workers carry concrete implementation.
It builds on [001 Domain model](001-domain.md), [002 Authorization](002-authorization.md) and
[003 Execution](003-execution.md).

The central rule is that **1ACP room state is the only group-chat truth**. A local `Team` retains organization
metadata and its `roomId`; it does not mirror messages, mentions, read cursors, pause state, task execution, or
member presence.

## Why

A single role otherwise owns every admission, organization change, and report. Splitting the work gives specialists a
domain, a room conversation, and authority over the tasks they dispatch while keeping admission centralized:

- Alice remains the only admission authority for external Triggers; Bob owns organization changes, not business admission;
- specialists coordinate through inherited `room_*` tools rather than plugin-owned chat proxies;
- concrete work goes through inherited `task_*` tools to remote workers;
- room history, mentions, wake hops, approvals, and task state stay in 1ACP, with no second local ledger.

## Roles

| Role | What it is | Where it runs | Decides |
| --- | --- | --- | --- |
| Alice | Level-0 business root and default built-in superagent | Her current roster Session (`businessSessionId`), working in `<stateDir>/.1agents/roles/alice/` | External admission, business routing, Ticket/Eval follow-up, and source replies |
| Bob | Organization builder, separate from the business roster | The main Session (`masterId`), working in `stateDir` with `complete: true` | Hiring, groups and owners, promotion, card refresh, and organization-memory consolidation; never business dispatch |
| Specialist | Professional superagent with its own Session and room identity | A `superagent-<id>` Session, or its promoted `sessionId` | Its room replies, membership requests, and delegated work |
| Worker | Concrete executor for a Ticket | A remote 1ACP target | Implementation within the dispatched task |

Alice is the workspace-tree root (`id: 'alice'`) and a built-in roster row with `layer: 'pm'` and `level: 0`; the UI renders the root once and opens `businessSessionId`. Bob is the main Session but is not the workspace root and is not a member of any business group. Specialists are the remaining roster rows with Sessions. Workers are remote jobs opened by 1ACP's `task_dispatch`; this plugin creates no local worker Session.

## Concepts

### Superagent

A first-class roster identity: `{ id, name, role: 'specialist' | 'human', layer?, level?, sessionCapabilities?,
directory?, persona?, capabilities?, skills?, sessionId?, createdAt }`.

- Alice is the built-in `{ id: 'alice', layer: 'pm', level: 0 }` business root. Her Session id follows promotion through `sessionIdOfSuperagent` and is exposed as `businessSessionId`; she cannot be removed.
- A specialist is the unit of team membership and Session routing.
- `directory` names the project it is responsible for, not its Session cwd. Every roster Session works in
  `<project-root>/.1agents/roles/<id>/`, falling back to `<stateDir>/.1agents/roles/<id>/` when unbound — including
  Alice, whose frozen `homeCwd` is `stateDir` and whose Session runs in `<stateDir>/.1agents/roles/alice/` with her
  own `AGENTS.md` provisioned by `Profiles.read` (without `complete: true`). Only Bob (`masterId`) runs directly in
  `stateDir` with `complete: true`.
- `persona`, `capabilities`, and `skills` are model-facing context; the core does not interpret them.
- `disabled` keeps the identity but prevents new Session provisioning and direct event delivery.
- `sessionId` preserves an ordinary Session after promotion. Lookups use `sessionIdOfSuperagent` or
  `findSuperagentBySession`, never a prefix guess.
- The `human` row is the person. It has no model Session or organization capability fields and maps to Runtime's
  inert person seat in rooms.

### Team

Room-backed organization metadata:
`{ id, name, kind: 'group' | 'direct', memberIds, leadId?, createdAt, closed?, observerOnly?, roomId? }`.

- `kind` describes the organization shape. Both kinds use durable rooms for conversation.
- `leadId` is the group owner allowed to manage membership.
- `closed` prevents further organization edits. Dissolving records the close; it writes no local notice message.
- `observerOnly` excludes the person from membership and rejects person posts.
- `roomId` names the durable Workbench room. `RoomManager.ensure` provisions it once with a stable idempotency
  key, and `RoomManager.sync` reconciles membership after roster changes.

### All-hands

`all-hands` is the standing group every business superagent joins automatically. The person is included unless
the group is observer-only. It is exempt from `TEAM_BOT_LIMIT`, cannot be edited through owner membership tools,
and cannot be dissolved.

### Legacy TeamTask

`TeamTask` rows are retained only for read-only historical queries and revalidation of older `via: 'team'`
Mandates. New tasks are created, advanced, reported, reviewed, and canceled through 1ACP `task_*` tools.

The retained shape is `{ id, teamId, assigneeId, text, state, after, outputs, report?, reason?, createdAt,
updatedAt? }`. There is no local turn, dispatch, inbox, or status writer. The SQLite `team_task` table and its
repository read methods remain as legacy compatibility points.

### Team mandate

An older Ticket may carry a Mandate basis `{ via: 'team' }` naming the team, task, lead, and delegator.
Revalidation reads the retained Team and legacy TeamTask records: the team must still be open and the task must
still belong to it. New delegation is owned by 1ACP; the Engine does not create or dispatch local team tasks.

## How a round runs

```mermaid
flowchart TB
  C[Candidate / request] --> A[Alice business root]
  A -->|orchestrator_route| O[Business Lead]
  B[Bob organization builder] -.->|lead_team_create / membership / dissolve| R[Workbench room]
  R -->|@owner sessionId| O
  O -->|room_history / room_members| R
  O -->|task_dispatch| W[Remote worker job]
  W -->|task_get / task_review| O
  O -->|room_post outcome| R
  R -->|ready result| A
  A -->|reply| S[Source channel]
```

1. **Admit.** Alice decides accept, attach, stop, or ignore. An accepted request may name a Business Lead; the
   Decision audit keeps the target and routed team ids.
2. **Route to the business owner.** Alice forwards admitted work to the selected Business Lead. Organization changes
   are Bob's separate responsibility: `lead_team_create`, owner/membership tools and `lead_team_dissolve` maintain the
   room-backed organization, not Alice's business context.
3. **Coordinate.** The owner reads `room_history` and `room_members`, replies with `room_post`, and mentions only
   members who must answer. Organization changes use `superagent_team_add_member`,
   `superagent_team_remove_member`, and `superagent_team_spawn_subagent`, followed by room membership sync.
4. **Dispatch.** Implementation and research go through inherited `task_dispatch`. The owner follows `task_get`
   or `task_list`, continues with `task_continue`, stops unwanted work with `task_cancel`, and reviews with
   `task_review`.
5. **Handoff.** The owner posts one concise outcome, evidence, and remaining blocker to the room. Bob does not
   poll for completion.
6. **Deliver and close.** Alice relays the ready result to the source conversation. Bob may dissolve the
   organization with `lead_team_dissolve` only when the person is done with the matter.

A mention wakes, and only a mention. `room_post` names a member as `@<sessionId>`; wake hops and delivery are
room concerns. There is no local inbox, cursor, pause/resume, or hop counter.

## Where it lives in the code

| Part | Module | Does |
| --- | --- | --- |
| Domain types | `src/core/model.ts` | `Superagent` (including built-in Alice at `layer: 'pm'`, `level: 0`), room-backed `Team`, read-only legacy `TeamTask`, the `team` Mandate basis, and Session directory helpers |
| Ports | `src/core/ports.ts` | Roster/team repositories and read-only legacy task queries |
| Engine part | `src/core/team.ts` | `Teams`: roster and organization metadata, all-hands, membership, room id, spawn, dissolve |
| Engine | `src/core/engine.ts` | The Teams part and narrow Alice/Bob/specialist/panel interfaces; no local conversation or task-execution API |
| Session helpers | `src/executor/superagent.ts` | `findSuperagentBySession`, `resolveSuperagentSessionId`, `superagentSessionId`, `superagentOfSession` |
| Sessions | `src/app/sessions.ts` | Alice business-root, Bob organization, other specialist, companion, and inert person-seat Sessions |
| Runtime | `src/app/runtime.ts` | Startup, person seat, room manager, direct delivery, routes, and shutdown |
| Rooms | `src/app/rooms.ts` | Durable Workbench room provisioning, membership sync, person-seat posts, and history |
| Alice business tools | `src/app/tools/main.ts` | Read/route, Ticket controls, Eval, source replies and Thread unsubscribe |
| Bob organization tools | `src/app/tools/main.ts`, `src/app/tools/superagent.ts` | Settings/prompts/policy, hire/list/update, create room-backed group, set owner, dissolve, promote/refresh/consolidate, and read organization metadata |
| Specialist tools | `src/app/tools/superagent.ts` | Membership, spawn, and optional group creation; conversation and tasks are inherited |
| Store | `src/app/store.ts`, `src/app/migration.ts` | Active roster/team rows and read-only legacy task rows; old message/inbox/cursor tables remain legacy |
| Effects | `src/app/effects.ts` | Assessment, A2A launch/delivery, relay, notice, and reply effects only |

1ACP registers Layer A (`session_identity`, `session_bind`, `conversation_send`, `conversation_reply`,
`conversation_inbox`, `role_rules_get`, `room_create`, `room_members`, `room_post`, `room_history`) and Layer B
(`task_dispatch`, `task_get`, `task_list`, `task_continue`, `task_cancel`, `task_review`, `approval_list`,
`approval_answer`, `target_list`, `exemplar_capture`, `telemetry_read`, `todo_list`, `todo_update`) on the same
Session and on `/1agents-acp/mcp`. Alice and business PM Sessions inherit both layers. Bob inherits Layer A only,
including identity, binding, conversation and room tools, but no Layer B dispatch, approval or task tools. Non-PM
Sessions retain the inherited names but declare `pm: false`, so the gateway denies Layer B execution. PMs additionally
keep the plugin's organization tools; Alice has only business routing/tools, never hiring, spawn, settings/prompt
saves, `lead_team_*`, or local file writes. Bob instead has the organization, promotion and consolidation tools plus
bounded organization-file access. Local shell execution remains refused.

Alice and Bob read the roster and the conversations with `orchestrator_read`: the `superagents` resource names every
superagent's real Session (including one promoted from an ordinary `session-<uuid>`) and configured `agentPreset`,
`presets` lists selectable DSH/ACP presets, `sessions` lists promotable ordinary DSH sessions, and the `teams` resource
names every group's room. Bob can hire (`lead_team_create_superagent`), promote (`lead_team_promote_session`,
`organization_promote_workspace`), and rotate (`lead_team_rotate_session`) resident shells with matching `agent_preset` /
`model` and pre-bind validation. A Session's inherited-tool mask is recomputed whenever DSH's tool set changes, so the
Layer A and Layer B tools 1ACP registers after the Session was decorated become callable without a restart.

## Direct external-event delivery

`TeamMessageDelivery` is a direct 1:1 facade only. With exactly one active specialist target it delivers an
idempotent `direct_event` to that specialist's actual Session. Group, multi-recipient, and fallback routing are
handled by the HTTP room routes and never call the Engine's old local message path.

A Ticket Report is recorded on its Assignment and relayed to Alice's business-root Session. It does not create a local team
message or inbox row.

## Persistence and migration

Active local tables are `superagent` and `team`. The Store also retains `team_task` as a read-only legacy query
for old Mandates. The `team_message`, `team_inbox`, and `team_cursor` tables may remain in existing SQLite files
for forensic compatibility, but no active repository or production code writes them.

The current schema remains backward-compatible with these rows. Opening an old database does not delete or
rewrite legacy conversation ledgers; it simply stops using them.

## Dependency rules

- **One writer per state.** `Teams` writes roster and organization metadata. 1ACP writes room conversation,
  mentions, wake state, tasks, approvals, and execution state.
- **No local execution mirror.** The Engine has no send-message, inbox, cursor, pause, hop, propose, dispatch,
  report, turn, or local delegation API.
- **Narrow dependencies.** `Teams` depends only on core repositories, Policy, clock, and event emission.
- **Team talk is not a Source.** Room messages never become Triggers and never enter Eval.
- **Alice stays the admission authority.** Specialists have no `orchestrator_route`; external work still
  enters through Alice. Bob builds and consolidates the organization but does not admit or dispatch business work.

## Operational notes

- Shutdown cancels Bob's main Session, Alice's business-root Session, the person seat, every other active roster
  Session, and companions. It does not derive Session ids from legacy task rows.
- `GET teams/:id` returns organization metadata only. Room history, live membership, approvals, and task state
  come from room and A2A routes.
- The old transcript route remains as a compatibility projection of durable room history, not a second store.

## Risks

- **Split visibility.** Operators must use room history and 1ACP task views for current conversation and work;
  local Team detail is intentionally organization-only.
- **Old Mandates.** Historical `via: 'team'` Tickets still need their Team and legacy Task rows for revalidation.
  Do not delete those rows while such Tickets may still be resumed.
- **Room availability.** Room-backed conversation depends on the Workbench. The UI reports an unavailable room
  rather than falling back to a local ledger.
