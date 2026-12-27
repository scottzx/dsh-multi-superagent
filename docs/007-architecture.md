# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[A2AExecutor]
  executor -->|execution_submit, execution_continue, execution_get| gateway[a2a-gateway]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures Bob's organization Session and Alice's business-root Session exist, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into Alice's business-root Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now` and `emit`.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result and the attention message, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did |
| Alice | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Alice | `candidateDelivered(evalId)` | The Eval's candidate reached Alice's business-root Session: its deadline counts from now |
| Alice | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Alice | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Alice | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Alice | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Alice, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention` |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The A2AExecutor never interrupts a live remote job: at start (`resume`) it reads each running `a2a` job again with `execution_get` and queues again the launches that wait, oldest Ticket first |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached Alice's business-root Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message has arrived since. Automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and the Executor Session history names it (`workerSessionId` in `src/executor/messages.ts`, display only since the A2A cutover).

Alice is the level-0 business root and a built-in roster `Superagent`: `{ id: 'alice', layer: 'pm', level: 0, sessionCapabilities }`. She is also the stable workspace-tree root (`WORKSPACE_ROOT_ID`, `id: 'alice'`), so the tree renderer must not repeat her as a child. `Runtime.businessSessionId()` resolves her current Session, including a promoted Session id, and `GET state` exposes it as `businessSessionId`. Bob is the separate organization builder addressed by `masterId`; he is neither the workspace root nor a roster member. A roster `Superagent` carries `layer: 'pm' | 'specialist'` and a non-negative `level`; historical non-root rows default to level-1 PMs. `sessionCapabilities` is the frozen `{ pm, resident, homeCwd }` declaration (plus the optional acp-pm/v1 `roleKind`/`roleId` identity, one-time backfillable and then frozen), with `pm` matching the layer. `superagentSessionCapabilities` derives the compatibility declaration without mutating the roster, while startup and Session provisioning explicitly backfill missing fields. `sessionWorkingDirectory` computes every roster Session cwd—including Alice (L0) and every positive-level PM and non-PM—as `<project-root>/.1agents/roles/<id>/`, falling back to `<stateDir>/.1agents/roles/<id>/` when no project is bound. Alice's frozen `homeCwd` is `stateDir`, so her Session runs in `<stateDir>/.1agents/roles/alice/` with her own `AGENTS.md` provisioned by `Profiles.read` (and without `complete: true`); only Bob (`masterId`) runs directly in `stateDir` with `complete: true` on his system prompt.

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it, which `waitsForPerson` reads. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 record migration converts older supported records at startup. Schema 12 and 13 added the team tables; the active repositories now keep only roster/team metadata and read-only legacy tasks.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into Alice's business-root Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `a2a-launch` | A2AExecutor | Submits a remote job for a pending Assignment, or continues the one before it, with the Ticket's request and an inferred Mandate's limits | 4, none while paused | 5 s doubling to 300 s; a definite rejection (no target, invalid parameters, a `4xx` other than `408`/`429`) becomes a `failed` Report on the Ticket, while a transient failure (network, timeout, `408`/`429`/`5xx`) retries |
| `a2a-delivery` | A2AExecutor | Continues the running remote job with a Ticket's waiting Inputs, in order | 4, none while paused | 2 s doubling to 60 s; a failure is recorded as the Ticket's `delivery` rather than a `failed` Report, and a transient one retries |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into Alice's business-root Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into Alice's business-root Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### A2AExecutor

`A2AExecutor` (`src/executor/a2a.ts`) is the only Executor this plugin still drives, and it is thin: it runs Assignments created from an external Source's accepted Eval (Feishu, GitHub) and reconciles historical A2A Assignments, which keeps the plugin's external intake alive without a local executor. A team dispatch is 1ACP's own: `task_dispatch` opens the job through `:36814`, so this plugin neither proxies the dispatch nor reviews it. A new external Assignment is frozen onto the A2A executor by `Engine.assignmentExecutor` (`executor: 'a2a'`) before its launch is queued. `start` enqueues `a2a-launch`, `deliver` enqueues `a2a-delivery`, and `stop` cancels the remote job through `Store.afterCommit`, so a rolled-back end does not cancel it.

A launch submits a job (`execution_submit`) or continues the previous open one (`execution_continue`), as `jobBoundary` decides. Its prompt carries the origin Trigger first, rendered by the Runtime (`formatInput`: the trigger's full text, source link, routing note, and the message it replies to), then every waiting Input in order, and falls back to the assignment text or title only when neither yields one; an `inferred` Mandate appends `mandateInstructions`, so its rule scope travels with the work. `input.cwd` is the first absolute path among the delegation's `cwd`, the Ticket directory and the delegating specialist's project directory; when none names one, no `cwd` is sent and the target uses its own workspace, so a GitHub `owner/repo` slug can never travel as a directory and the orchestrator's state directory is never exposed to a remote agent. A fixed-role target receives neither `cwd` nor `roleId`.

`delegationOf` resolves the mandate's delegation spec with the delegator's `acpRoleId`: a plain role id is the default `roleId`, while any trimmed value containing `:` names a gateway `targetId`, so it becomes the target and never leaks into `roleId`. An explicit `target_id` or `role_id` on the delegation wins. 1ACP's `task_dispatch` applies the same rule when it creates the mandate, so tool output and executor resolution agree. The loopback client beside it is deliberately minimal — `execution_submit`, `execution_continue`, `execution_get`, `execution_cancel` and `execution_target_get` — with no manifest probing and no coach-tool contract.

#### Stage 1 delegation contract

A delegation may carry three Stage 1 parameters. They live on `A2ADelegationSpec` and travel only inside `execution_submit.input`, because the gateway's top-level schema is `.strict()`:

| Field | `execution_submit.input` | Meaning |
| --- | --- | --- |
| `sandboxMode` | `sandboxMode` | Fail-closed: only `read-only` is accepted (`z.literal`). |
| `atomicTaskId` | `atomicTaskId` | Atomic task template id, naming `.1agents/tasks/<atomicTaskId>/task.json`. It is not the team's internal `task_id`, which attaches a Ticket to a team task. |
| `skillPack` | `skillPack` | One skill pack name, or a list of up to 16. A list is cloned into the submit body. |

The worker's answer — its receipt, its artifact links and its suggested next steps — is no longer parsed by this plugin's executor. Step 1 reads it straight from `:36814`, and `WorkbenchClient.getTask` (`src/app/workbench-client.ts`) is the one sanitizer. `parseReceipt` keeps a receipt only when `schemaVersion` is exactly `1` with a boolean `ok` and a non-empty id (`atomicTaskId`, else `taskId`), and its `checks` keep only rows carrying an id and a boolean `ok`; `parseArtifacts` accepts bare strings or `{ label, path, url, kind }` objects, up to 20, keeps only an `http(s)` URL as a link, and drops an entry whose URL **or** `path` carries any other URI scheme (`javascript:`, `data:`, `vbscript:`); every string is clipped before it reaches a view. `artifactLinks` falls back to `resultArtifacts` whenever the primary list is empty, so a job that reported only one of the two still shows its deliverables.

`suggestedNextSteps` obeys a consumer-side hard invariant: `gateSuggestedNextSteps` surrenders them only when the execution status is `completed` and `atomicTaskReceipt.ok === true`, at most three, so a failed or unfinished run carries none. The panel re-checks both halves itself (`A2AJobDetail` in `src/client/right-sidebar.tsx`, `AtomicTaskReceiptSection` in `src/client/ticket.tsx`), so a hand-written payload can never offer a step the gate forbade. They are read-only suggestions and are never triggered automatically.

What Step 1 stopped doing is *writing* a mirror of the outcome and of the open process requests: `A2AExecutor` no longer records an `ExecutionOutcome`, an `Assignment.outcome` or an `Assignment.pendingRequests` row when it observes a gateway snapshot. The `ExecutionOutcome` vocabulary, `Assignment.outcome` and the pending-request types stay, and so do the view projections that read them, but only as backward-compatible read fallbacks for records written before Step 1: `ticketDelegation` still projects a stored `atomicTaskReceipt` / `artifactLinks` / `suggestedNextSteps` when the outcome names the same job and attempt the delegation carries, and a live Ticket still falls back to a mirrored `pendingRequests` row when `:36814` cannot be asked. Nothing writes those fields any more, so they can only be history. The live surfaces read the Workbench directly — the Ticket page and the inspector through `GET a2a/tasks/:jobId` — which is what keeps a live view from going stale against the authority.

There is no quiet-poll rule left to enforce, because there is no poll and nothing live is stored. An external job is read when a launch, a delivery or a startup reconciliation asks for it, and — while one runs — when the Workbench event stream says it moved. `A2AExecutor` raises that stream on demand (`ensureWatching` in `src/executor/a2a.ts`): it opens one `openEventStream({ includeSnapshot: false })` while `activeCount() > 0`, reconciles on `task_updated` / `process_request` / `process_request_resolved` / `resync_required` when the event names a job it runs (and always on `resync_required` or an event that names none), aborts the stream as soon as no running A2A Assignment is left or the host pauses or closes, and re-opens it with a 2s → 4s → 8s → 30s backoff whose timer is `unref`'d and cleared the moment watching stops. **No timer polls the gateway.**

`ticketDelegation` and the roster rows render the mirror in the panel, and 1ACP's own task reader `task_get` reads the receipt, the artifact links and the suggested next steps from the Workbench's record, so the panel and a specialist always see the same facts from the same source.

The gateway is the only source of state. `execution_get` snapshots become Reports through `mapExecutionToReport`: `queued` and `running` stay quiet, a `completed` job with an accepted frozen result is `ready`, `waiting_for_user` with a question is `waiting`, a dual-key proposal or an escalation is `blocked`, `failed` is `failed` and `canceled` is `dropped`. The `delegationMirror` is written before any later await, so `session_id` is durable as soon as the gateway returns it. A Ticket whose delegation names no target and whose Runtime has no `DSH_A2A_TARGET_ID` fails with a Report naming both, and never falls back to a local run.

Every Ticket Report is recorded on its Assignment and relayed to Alice's business-root Session, so a question, result, or failure reaches the person. Room conversation and task follow-up stay in 1ACP; the Engine writes no local team message or inbox row. `activeCount` counts open Tickets with a running A2A Assignment for the panel's load. `resume` reads each running `a2a` job again with `execution_get` and relaunches pending `a2a` Assignments, never interrupting them; `executor` absent means a historical local `dsh` Assignment, the same rule the panel's `ticketExecutor` applies, so a pending one is not launched and a running one is interrupted, which restarts the Ticket as a new A2A Assignment with a recovery note instead of leaving it `working` forever. `stop` cancels the remote job after the ending transaction commits, except for a retry (which continues that job), a completed Ticket, and an Assignment whose report is already `ready`; that same commit also closes the event stream when the Ticket it ended was the last one an external Assignment was running.

#### Process requests: `ask_user_question`

An open process request is the `:36814` Workbench's fact, and it is the single source of truth for it. A job that needs a person raises one of three kinds: `question` (human-only, with `question`/`questions`/`options`), `permission` (a tool call awaiting approve or reject, which is what carries `toolTitle` and `toolDetail`) or `plan` (approve, reject or abandon). `GET a2a/approvals` (`summary=1`) is where the group dock, the inspector and 1ACP's own `approval_list` read the open rows, and `GET a2a/tasks/:jobId` carries the same row inline as `pendingProcessRequest`. A request raised by a child job bubbles up under the `sourceJobId` of the job that actually asked, so a multi-hop delegation still shows the row on its parent's surface and the answer is posted back to that `sourceJobId`; `WorkbenchClient` parses `question` / `questions` / `options` into bounded records (`parseQuestions`, `options`, exhausted at 16 questions and 16 options of clipped text) rather than passing them through raw.

Nothing mirrors that list. `mapExecutionToReport` (`src/executor/a2a.ts`) still raises `Ticket.attention` for the external path, but from the gateway snapshot alone: `requires_user_action`, a proposal count, a dual-key proposal or a `pending_approval_id` are what a person is owed, while a `waiting_for_user` with none of those signals stays a quiet `waiting` that asks nobody. The panel's answerable list is not mirrored at all — it is read live, as the next paragraph describes.

Dismissal is the Workbench's fact, not a stored one. `apply()` does not re-raise a `waiting` mapping that asks nothing over an Assignment that already reports `progress`, so `ticketStage` returns to `working` instead of staying on `answer` or dropping to `idle` after a request was answered; a `blocked` report is left alone, because an escalation belongs to the blocker rather than to the request that was just resolved. `Engine.resolveProcessRequest(ticketId, requestId, assignmentId?)` remains the local command for a request this plugin records as answered; it is a no-op on an ended Ticket or an ended Assignment, and for a request the Assignment does not carry.

A `question` is human-only, on the same tier as a dual-key governance proposal (§5.4), and that tier is 1ACP's now. `approval_list` and `approval_answer` are the only readers and deciders of a process request, so a specialist can neither answer a question nor rubber-stamp one; only a person answers through `:3082` or the Workbench. This plugin still raises `Ticket.attention` from the evidence the snapshot carries, because a person has to be told even while the Workbench is unreachable; an id it names is treated as a human-only `question`, which is how the `:3082` route fails such a request closed when the Workbench cannot say what it is.

`:3082` is a trusted page relay, never an agent RPC, and it forwards a person's answer straight to the Workbench with no store of its own. `POST a2a/tasks/:sourceJobId/requests/:requestId/answer` passes the existing `sameOrigin` fence and validates a strict body (`outcome` in `accepted | canceled | cancelled | approved | rejected | abandoned`, bounded `answers` / `note` / `expectedAttemptId` / `clientRequestId`, and an optional `kind`), then narrows the outcome to that kind: the page's `kind` is checked against the Workbench's own live task first — `GET /workbench/tasks/:sourceJobId`, and a `kind` that disagrees with the request the task still carries is a `400` with nothing forwarded, while a task that no longer carries the request is relayed anyway so `:36814` can answer its canonical `already_decided` — and the outcome is then narrowed: `question` → `accepted | cancelled` with non-empty `answers` when accepted; `permission` → `approved | rejected | cancelled`; `plan` → `approved | rejected | abandoned` (a plan that is dropped is abandoned, never cancelled — `:36814` knows no `cancelled` outcome for one). An accepted question's `answers` are keyed by the question TEXT, which is what `:36814` validates (`request.questions.map(question => question.question)`): the browser card sends those keys, and the relay rewrites a body keyed by `question.id` from the live task's own `questions` before forwarding it. Both cancel spellings are accepted and normalized to `cancelled` before the relay, which is what the 1ACP process-request outcome wire uses (a different vocabulary from the L0 `ExecutionStatus` `canceled`). A request whose kind the page did not name has no kind, so only `cancelled` is allowed for it and every other outcome is a 400. `WorkbenchClient.answerProcessRequest` posts to `${gatewayUrl}/workbench/tasks/${sourceJobId}/process-requests/${requestId}/answers` with `{ clientRequestId, outcome, answers?, note?, decidedBy: { kind: 'person' }, expectedAttemptId? }`, an `Authorization: Bearer` header when a Workbench token is configured and the `X-Workbench-Page-Relay` secret, both read from the gateway config file (`~/.config/1agents/a2a-gateway.json`, mode `0600`) or the environment; the secrets never reach the browser. It deliberately never calls `execution_process_answer`, whose contract forbids a human verdict. `already_decided` on HTTP 200 or 409 is an idempotent success (`{ ok: true, alreadyDecided: true }`), a Conflict the Workbench names is a 409, and an unreachable or refusing Workbench is a 502 that leaves the panel usable.

The panel renders the same request inline. `PendingRequestList` draws the structured question (radio or checkbox, plus a custom answer), or a permission/plan prompt with a note and approve/reject; it shows the kind tag, a child-`sourceJobId` badge, and an `http(s)`-only "Open in A2A Workbench" link built from the parsed gateway origin and path. A single-select question submits either the picked option or the typed text, and the card clears one when the other is entered, so the visible state always matches what is sent. Each card scopes its radio `name` with `useId()`, so the same approval rendered twice on one page (the group dock and an inspector detail) keeps two independent answers, while `data-request-id` still names the request. It is docked above the group composer from the group's live approvals — `GET a2a/approvals` for the bot Sessions, resubscribed by the SSE proxy through `useA2ALive` (`src/client/a2a-live.ts`), with `live.unavailable` saying why the dock is empty — read on the Ticket page from the live task (`GET a2a/tasks/:jobId`, re-read on every reload and after an answer, with the mirrored request as the fallback when `:36814` is unavailable), and summarized in the inspector as `待回答` / `待审批` (`hasPendingQuestion`, `pendingRequestCount`), all three only for a live Ticket and each with the Workbench link of the job that asked. `GET teams/:id` returns organization metadata only; approvals and task state come from the live A2A and room routes.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets Alice's business-root Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment or fields listed in `SETUP_FIELDS` (`src/deployment.ts`).

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

A resident superagent reads no local `work`, subscription or reply instructions: `promptParts` gives it only the shared and role text, the team sections, its handoff rules and the generated environment. `runtime/companion` is the `{who}` template for the read-only companion Session, not one of those role prompts; `companionSection` fills it from the current configuration. The removed-tool warning lives once, in `prompts/superagent.md`.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages the DeepSeek Harness Session identities the plugin owns: Alice's business-root Session (`businessSessionId`), Bob's organization Session (`masterId`), each other resident PM or non-PM superagent, each specialist's companion, and the inert person seat. `ensure` initializes the Session's role model and decorates it; callers provision the role directory first (`Profiles.read` in Runtime before a direct ensure). Bob runs directly in `stateDir` (and sets `complete: true` on his system prompt); Alice and every other roster role run in `sessionWorkingDirectory(superagent, stateDir)` (so Alice runs in `<stateDir>/.1agents/roles/alice/` with her own `AGENTS.md` provisioned by `Profiles.read`, without `complete: true`). A specialist addresses its own `Superagent.sessionId` when one was set, such as after a promotion from an ordinary Session, and `superagent-<id>` otherwise; every lookup (`superagentOf`, the `agent-preset/selected` listener, `recoveryRole`, delivery, the A2A origin and the roster) goes through `sessionIdOfSuperagent` or `findSuperagentBySession` rather than reading a prefix.

The inherited tool surface is layer-specific. `restrict` is the visibility lock and `tools.guard` is the execution lock, so a tool registered later cannot widen either surface.

| Session | Inherited allow-list | Plugin-owned tools | Local execution |
| --- | --- | --- | --- |
| Alice (L0 business root) | memory (2) + `PM_RETAINED_HOST_TOOLS` (11) + Layer A (10) + Layer B (13) | business routing, Ticket, Eval, reply and unsubscribe tools; no local writes, hiring, spawn, settings/prompt saves or `lead_team_*` | Local FS/shell/`web_search` refused; `PM_RETAINED_HOST_TOOLS` (`web_fetch`, `skill`, `schedule_*`, `timeline_*`) explicitly retained |
| Bob (organization builder) | memory (2) + Layer A (10); no Layer B | settings/prompt/policy tools, `lead_team_*`, workspace promotion, card refresh and consolidation; bounded `read`/`write`/`edit`/`glob`/`grep` | Shell and delegated execution refused; organization-file writes allowed |
| PM | memory (2) + `PM_RETAINED_HOST_TOOLS` (11) + Layer A (10) + Layer B (13) | add/remove/spawn organization tools, plus create_group when enabled | Local FS/shell/`web_search` refused; `PM_RETAINED_HOST_TOOLS` (`web_fetch`, `skill`, `schedule_*`, `timeline_*`) explicitly retained |
| Non-PM | memory (2) + Layer A (10) + Layer B (13) names | none; `pm: false` makes the gateway deny Layer B execution | Refused |
| Companion | its read-only set | none | Refused |

Layer A is the frozen 10-name set `session_identity`, `session_bind`, `conversation_send`, `conversation_reply`, `conversation_inbox`, `role_rules_get`, `room_create`, `room_members`, `room_post`, `room_history`. Layer B is the frozen 13-name set `task_dispatch`, `task_get`, `task_list`, `task_continue`, `task_cancel`, `task_review`, `approval_list`, `approval_answer`, `target_list`, `exemplar_capture`, `telemetry_read`, `todo_list`, `todo_update`. Alice and PM Sessions inherit both layers plus the explicitly retained host tools in `PM_RETAINED_HOST_TOOLS` (`web_fetch`, `skill`, `schedule_create`, `schedule_list`, `schedule_view`, `schedule_edit`, `timeline_tree`, `timeline_tasks`, `timeline_pull`, `timeline_read`, `timeline_reply`), while all other local FS, shell, and `web_search` tools remain strictly refused; Bob inherits Layer A only and never receives dispatch, approval or task tools. Non-PM Sessions retain the inherited names but declare `pm: false`, so the gateway denies Layer B execution. The plugin owns no parallel conversation or task-execution tools. The ACP MCP endpoint runs the same guard. If `oneagents-acp` arrives after decoration, the `oneagentsAcpMcp` injection lifts the old mask and recomputes it with `inheritedTools`, so late coordinator names become visible without ever naming an unknown tool.

Every non-companion Session is bound in the Workbench and then receives `session_capability_declare`: Alice and PMs declare `pm: true`; Bob and non-PMs explicitly declare `pm: false`, and `homeCwd` is `stateDir` for Alice and Bob (while Alice's Session working directory is `<stateDir>/.1agents/roles/alice/`) and the project root for positive-level roster roles. Provisioning awaits the attempt so the first turn cannot start before the stamp was tried; a failure is logged and never prevents the Session from being returned. `Runtime.startup` backfills missing historical `layer`, `level` and `sessionCapabilities` fields once, and `ensureSuperagentSession` does the same for newly created roles before binding.

`prompt` delivers once per request id. `relay` and `notify` enqueue Alice's business-root Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent. A companion Session reads `runtime/companion` from that same current version at each request, so an override applies on the next turn. No Session binds a runtime skill scope any more: with no local Executor Sessions there is nobody to load those skills. A Session of the profile that is none of those roles is left exactly as it is. `personaOf` adds the superagent's name, role, capabilities, skills, repository, Feishu CLI, project directory and default ACP execution target/role to its composed prompt; it does not repeat the removed-tool warning from `prompts/superagent.md`.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify Alice's business-root Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for Alice's business-root Session |
| `src/app/tools/main.ts` | Tool arguments of Alice's and Bob's root Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- The GitHub Source binds reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- Sessions and Prompts register built-in skills only for GitHub and Feishu. Migration converts their schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/mcp/index.ts` | The stdio MCP entry that registers dsh-superagent's communication tools with DreamMate Node |
| `src/mcp/client.ts` | `SuperagentApiClient`: the loopback management API the MCP bridge calls |
| `src/mcp/server.ts` | `SuperagentCommsMcp`: the JSON-RPC MCP server for those tools |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, both root Sessions and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/core/model.ts` | The domain types, among them the typed Ticket with its append-only `DeliveryReview` records and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point: Decisions, Tickets, Assignments and append-only Coach delivery reviews, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/team.ts` | `Teams`: superagent identities, room-backed team organization metadata, all-hands, membership, spawn, room id, and dissolve; legacy tasks are read-only |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `SUPERAGENT_ID_PREFIX`, `newSuperagentId` (`sa-<uuid>` logical superagent ids), and `key` (content-derived ids equal for equal inputs) |
| `src/core/avatars.ts` | Catalog, validators and static PNG URL helpers for the built-in 20 static Q-style superagent avatars (`assets/roster-avatars-20/`) |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | Alice's business-root Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 record migration and additive team schema migrations; legacy message/inbox/cursor tables may remain but are not active repositories |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, `promptParts`, the order of a role's prompt sections, and `companionSection`, the current `{who}` companion template |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions: role prompts, persona attributes and tool guards for Alice's business-root Session, Bob's organization Session, specialists and companions; the inherited-tool mask is refreshed whenever DSH's tool set changes |
| `src/app/organization-paths.ts` | The organization file boundary in one place: `bobWritePathAllowed` (the deployment state directory and `.1agents/roles/` trees, minus the deployment database files) and `residentWritePathAllowed` (a specialist's bound workspace); the Session guard and Bob's own file tools share it by construction |
| `src/app/missing-tool-recovery.ts` | `MissingToolRecovery`: bounded corrections (at most two consecutive) when a gateway replaces a missing tool call with its plain-text stop |
| `src/app/pm-anti-poll.ts` | `PmAntiPollGuard`: per-turn anti-polling circuit breaker for resident PM Sessions (blocks post-dispatch same-turn polls, duplicate poll targets, and excess status queries while logging repeated wall hits without cancelling the turn) |
| `src/app/companion.ts` | Companion session ids, the built-in `{who}` companion prompt template, and the standing norms Session for a specialist that set `companionRoleId`; it is not a superagent and it is not in all-hands |
| `src/app/delivery.ts` | `AgentDelivery`: once-per-request Session delivery across restarts; `TeamMessageDelivery`: direct 1:1 external-event delivery only |
| `src/app/session-shell.ts` | Shared Session shell lifecycle primitives: `ShellError`, `validatePresetAndModel`, `assertNoForwardCycle`, multi-key `withShellLock`, `safeReleaseSession`, `safeArchiveSession`, `cleanupOrphanSession`, `mintRoleShellSession`, and fault-tolerant `finalizeShellPostCommit` |
| `src/app/promote.ts` | `promoteSuperagent`: unified 5-stage promotion (new `sa-<uuid>` shell in `<roleDir>` with optional one-step `agentPreset`/`model`, or merge into an existing superagent) with strict `bindSession` before optional Option A 1ACP `session_rotate`, deterministic memory inheritance, always-on forwarding, and source auto-archiving (refusing in-place `bind`) |
| `src/app/session-handoff.ts` | Deterministic memory handoff extractor (`1session trajectory --view handoff --no-index --json` with event-log fallback) plus unified YAML-sanitized `formatShellMemoryMarkdown`, `writeShellMemoryFile`, and `formatShellHandoffInjection` templates shared by promote, merge, and rotate |
| `src/app/session-rotate.ts` | `rotateSuperagentSession`: one-hop session shell rotation for resident superagents (including Alice L0 root) across DSH and external ACP presets, delegating shell primitives to `session-shell.ts` and memory/injection formatting to `session-handoff.ts`, enforcing `session_bind` + `session_capability_declare` strictly before 1ACP `session_rotate`, cycle refusal, `sessionHistory`, always-on forwards, and archival |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role, including `superagents` (with real `sessionId` and `agentPreset`), `workspaces`, `presets` (selectable DSH/ACP presets), `sessions` (promotable ordinary DSH sessions), and `teams` (group rooms) |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | Alice's business routing/Ticket/Eval tools and Bob's settings, prompt, policy, organization, workspace promotion (with optional `agent_preset`/`model`), and consolidation tools |
| `src/app/tools/files.ts` | Bob's organization file tools: `lead_file_tree`, `lead_file_mkdir` and `lead_file_move`, fenced to the organization files by `organization-paths.ts`; the scaffolding tool is reserved (`RESERVED_SCAFFOLD_TOOL`) and not registered |
| `src/app/tools/superagent.ts` | Roster and room-backed organization tools: hire (with `agent_preset`/`model`, pre-flight checks, and pre-bind parity), promote session (`lead_team_promote_session`), rotate session (`lead_team_rotate_session`), list/update, create, set owner, dissolve, read metadata, membership, and subagent spawn. Conversation and task execution are inherited from 1ACP |
| `src/app/workbench-client.ts` | The direct `:36814` Workbench client: task and approval reads, `task_get`-shaped detail with its receipt, gate, artifacts and pending request, the answer relay with `decidedBy: { kind: 'person' }` and the `X-Workbench-Page-Relay` secret, `session_bind`, read-only `session_binding_get`, frozen `session_capability_declare` (role-aware echo and one-time roleKind/roleId backfill), private `session_rotate`, the four private `pm_scope_*` RPCs, the Server-Sent Events stream, and the sanitizers of all of them |
| `src/app/sse.ts` | `text/event-stream` framing shared by the proxy and the executor: `SseParser` (chunk-safe frames that keep their original text), `originSessionsOf` (the origin Sessions a payload names, at its top level or under `task`/`request`), and `frameBelongsTo` (whether a frame is meant for the Sessions a page asked about) |
| `src/app/rooms.ts` | Durable Workbench room provisioning, membership sync, person-seat posts, and history; 1ACP owns conversation state |
| `src/app/workspace-roster.ts` | Active resident roster: activity archive and wake, path-compressed tree projection, unbound resident support, and residency decisions (including optional `agentPreset`/`model` and pre-bind on workspace promotion) |
| `src/app/pm-scope-sync.ts` | 1ACP `acp-pm/v1` PM Scope sync: independent `normalizePmScopePath` (realpath, no `.git`/worktree fold, refuses relative and temporary isolation worktree paths) and `PmScopeSync` (private `pm_scope_register`/`pm_scope_update`/`pm_scope_archive` lifecycle hooks plus the startup two-phase idempotent replay, excluding Alice/stateDir, specialists and archived PMs, warn-only without token or gateway) |
| `src/app/workspaces.ts` | Local DSH workspace discovery and binding against `ctx.workspaceRegistry` (`listLocalWorkspaces`, `resolveLocalWorkspaceBinding`, `resolveWorkspaceUpdate`) for `GET /orchestrator/api/workspaces`, `orchestrator_read workspaces`, resident create/update/promote routes, and Bob's hiring tools; cross-device `host:<remote>` execution remains reserved and tracked in `docs/open-issues/cross-device-workspace-host.md` |
| `src/app/resident-triggers.ts` | `ResidentTriggerDispatcher`: generic event-driven and manual trigger scheduler for resident superagents (normalizes Workbench SSE and Engine domain events, matches `parent`/`workspace`/`all` scopes, enforces `(targetSessionId, ruleId, eventKey)` idempotency and per-rule cooldowns, records bounded audit logs, and delivers asynchronously via `'queue'` mode only) |
| `src/app/memory-consolidation.ts` | Birth cards, genesis files, sleep consolidation, and stage-signal interpretation |
| `src/core/workspace-tree.ts` | Path-compressed workspace tree: nearest active ancestor, dynamic reparenting, and archive collapse |
| `src/infra/workspace-path.ts` | Canonical workspace paths, including live and deleted git worktree folding |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure, the authenticated `/orchestrator/mcp` endpoint routed before that check, the `a2a/*` reads and answer relay that stream from the Workbench, and the `/orchestrator/api/a2a/events` SSE proxy fenced on the page origin |
| `src/app/acp-mcp.ts` | `AcpMcpServer`: the Streamable HTTP JSON-RPC 2.0 MCP endpoint an external ACP superagent Session calls, fenced by a per-process HMAC token, the loopback interface and a live roster lookup, and gated by the same `superagentToolGuard` its native Session runs; it depends on an `@1agents/acp-service` that provides `oneagentsAcpMcp` (already deployed on this machine's `:3082`) and exposes the plugin's own org and group tools to the ACP specialist (1ACP's Layer A and Layer B tools are registered beside them by `oneagents-acp`; a native DSH Session additionally inherits the profile's two `tdai-memory` search tools); and `registerAcpMcpProvider`, which injects the `dsh-superagent` provider into `oneagentsAcpMcp` when that service exists |
| `src/app/tool-catalog.ts` | Cross-repo `oneagentsToolCatalog` Cordis service contract (`CapabilityPack`, `OneAgentsToolCatalog`, `OneAgentsToolCatalogService`), `DEFAULT_ONEAGENTS_TOOL_CATALOG` fallback packs (`communication`, `planning`, `delegation`, `observability`, `pm`), hard `LOCAL_EXECUTION_TOOL_SET` security fence (`sanitizeToolCatalog`), and deterministic pack expansion/resolution helpers (`expandPackIds`, `defaultPackIdsForRole`, `resolvePacks`, `resolveBobCatalogTools`) |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/reviews.ts` | The delivery reviews the Eval panel's delivery track lists: Coach review records, A2A delegation review outcomes (kept when the frozen result is unchanged) and Ticket-level acceptance, rework and stop, deduplicated and newest first |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/app/views/rooms.ts` | Normalized room snapshot, history, member, and process-request views |
| `src/app/views/teams.ts` | The team list and organization-only detail, plus the legacy transcript projection of durable room history |
| `src/executor/a2a.ts` | The only Executor this plugin drives: the minimal loopback gateway client (`execution_submit`, `execution_continue`, `execution_get`, `execution_cancel`, `execution_target_get`), the job boundary, the L2 to L1 report mapping, review verdicts preserved on unchanged results, prefixed `acpRoleId` delegation resolution, the launch prompt with the full Trigger and an inferred Mandate's limits, the absolute-directory fallback, fail-closed target selection, delivery, cancel and resume reconciliation, for external Source Tickets and historical A2A Assignments |
| `src/executor/messages.ts` | The message helpers the views and the Executor share: `workerSessionId` (display only), `workerParentSessionId`, `sourceTrigger`, `triggerMessage`, `batchLine`, `batchOf`, `inputResource`, `inputMessage` and `mandateInstructions` |
| `src/executor/superagent.ts` | Session lookup helpers only: `findSuperagentBySession`, `resolveSuperagentSessionId`, `superagentSessionId`, and `superagentOfSession` |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/json.ts` | `losslessJson`: the cleaning that keeps a tool's output lossless JSON, as DSH's output check requires |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, and subscribed Threads |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | The pull request rules: which pull requests a Ticket follows (`claimPull`, `observePull`), the closes it reports to the Engine, and `pullEndNotices`, the chat notice of a Ticket that ended merged or closed |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager; also the conversation's right column, where the inspector is registered as its own tab type (`dsh-superagent-inspector`, its id and its kind) with keyed body and title slots, seeded as the first tab beside DSH's native guide — which keeps its own page — and restored when another route closes it |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/a2a-live.ts` | The panel's live A2A state: tasks and approvals read straight from the `a2a/*` routes, refreshed by the `/orchestrator/api/a2a/events` stream with a debounce and no interval polling; an unreachable Workbench leaves the panel rendering with a stated reason |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/team.tsx` | The Team management tab: roster, room-backed group list, organization detail, owner changes, and close |
| `src/client/resident-form.tsx` | Compact shared resident configuration form and create/edit modals: identity layer (unique PM vs specialist), role-kind presets, tool boundary controls, declarative trigger rules, explicit parent picker with cycle filtering, and workspace PM conflict preview |
| `src/client/roster.tsx`, `roster.css` | The specialist roster that takes the sidebar's session list: who is on the team, each one's status, and the group chats. Status uses the v4 75-state orthogonal icon kit (3 shells × 5 main states × 5 subtask bars + decoupled `hasUnread`) |
| `src/client/roster-kitten.tsx`, `roster-kitten-state.ts`, `dsh-roster-75-tokens.css` | The v4 75-state orthogonal roster icon renderer (`RosterKittenAvatar`, shared zero-size `RosterKittenSprite` `<defs>`), pure shell/main/sub/unread mapper (`error > warning > running > unread > idle` subtask bar priority), and external dual-theme token stylesheet (`prefers-reduced-motion` and `.motion-reduced`) |
| `src/client/kittens/r4/dsh-roster-75-sprite.svg` | Verified v4 (r4) orthogonal icon sprite (`viewBox` 32×32, 3 shells, 5 main icons, 5 subtask bars, decoupled `hasUnread` emerald star), no embedded style and no CDN |
| `src/client/presence.ts` | The status a roster row shows (idle, asking, working, done) and the local memory of which finished rows a person has not opened yet |
| `src/client/session-status-dot.tsx` | DSH 0.3 native session status resolver (`warning / ongoing / error / done / idle`, including subagent counts) and breathing dual-arc `NativeStateDot` / trailing `NativeStatusSlot` components |
| `src/client/chat.tsx`, `chat.css` | The shared superagent profile editor; room conversation is rendered by `group-chat.tsx` |
| `src/client/room-live.ts` | Room snapshot and SSE state: bounded history upsert, membership, wake hops, and process requests |
| `src/client/workspace-decisions.tsx` | Pending residency decisions: promote, stage1-template, and ignore |
| `src/client/workspace-model.ts` | Workspace roster and decision view normalization for the panel |
| `src/client/workspace-tree.tsx` | Path-compressed resident tree and archived-workspace revival |
| `src/client/room-view.ts` | Pure room-message and transcript row mapping for the group chat |
| `src/client/group-chat.tsx`, `group-chat.css` | The full-height group chat workspace, separate from the settings panel, with its return breadcrumb and inspector dock |
| `src/client/pending-request-card.tsx` | The inline process-request cards: a structured question (radio, checkbox, custom answer), a permission or plan with a note, the child-job badge, the `http(s)`-only Workbench link, and the `already_decided` dismissal |
| `src/client/right-sidebar.tsx`, `right-sidebar.css` | The Muse-style conversation inspector: `任务 / 状态 / 记忆` tabs for group chats and 1:1 superagent Sessions, with a read-only handbook digest and A2A Workbench links |
| `src/client/avatar-picker.tsx` | Reusable static Q-style superagent avatar renderer (`SuperagentAvatar`, falling back to `KittenSquareAvatar`) and the 20-avatar picker modal (`AvatarPickerModal`) |
| `src/client/mobile-bar.tsx`, `mobile-bar.css` | The H5 (`< 768px`) `shell.bottom` 3-entry mobile command bar (`消息` / `待办` with live badge / `团队`) and shared narrow-viewport hook, reading shared panel state with zero extra polling |
| `src/client/office/index.ts`, `adapter.tsx`, `office-locales.ts`, `office-model.ts`, `office-scene.tsx`, `office-kittens.tsx`, `office-page.tsx`, `office.css` | Wave 5 (Option B) self-contained Command Office module behind one public entry (`index.ts`): `adapter.tsx` is the single host-injection seam (`OfficeAdapter` + context), `office-locales.ts` owns the 67 bilingual copy entries, `office-model.ts` is a pure domain projection & collision-free layout (L0 Glass Cabin + Feishu/GitHub cabinets, L1 studio pods, Catnip Coffee & Treadmill Lounge, 2×6 Elastic Hot-Desk Array), `office-scene.tsx` and `office-kittens.tsx` are inline SVG actors with 5-state GPU motion tokens, `office-page.tsx` is the adapter-driven view, and `office.css` carries dual light/dark themes with explicit fallbacks on every `--dt-*` token and `prefers-reduced-motion` / `.motion-paused` support — zero external CDN or extra polling |
| `src/client/office-panel-host.tsx` | Host adapter for the Office module: the only place that binds PanelProvider, the shared A2A SSE hook, the workspace roster query and `GET teams` into an `OfficeAdapter`, so the module itself never imports a host service |
| `src/client/workspace-root.ts` | Dependency-free leaf holding the workspace-root id and predicate, shared by the host workspace store and the pure Office projection so the latter no longer pulls in the panel provider and global stylesheet |
| `src/app/profiles.ts` | A superagent's own files: the role directory its Session runs in, the `AGENTS.md` DSH injects from it (read, written, and guarded by mtime), and the skills it can read |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |
| `src/app/pm-reply-guard.ts` | `PmReplyGuard`: a single-shot reminder when a room-woken resident PM ends its turn without `room_post`, carrying the wake's `topicId` marker when there is one |
| `src/core/workbench-link.ts` | `workbenchTaskHref`, the one http(s)-only 1ACP Workbench task link shared by the Office projection and the panel |
| `src/client/direct-commands.ts` | Pure Direct Room `/` slash command registry, filtering, and inline trigger matching |
| `src/client/direct-mode.ts` | Per-Session direct-room/native display mode and its local persistence |
| `src/client/direct-room.tsx` | The embedded 1:1 Direct Room: topic lobby ↔ focused floor view, approvals, composer, and native header avatar |
| `src/client/dsh-primitives.tsx` | Thin adapter over DSH 0.3 client primitives with local fallbacks for tests (buttons, state dot, shimmer, Markdown, user bubble, composition guard) |
| `src/client/room-composer.tsx` | The room composer shared by Direct Room and Group Chat: drafts, IME guard, idempotent `messageId`, mentions, slash commands, and the direct-mode topic title/reply hint |
| `src/client/room-topics.ts` | Pure flat topic model: effective topic id, title precedence, lobby grouping and ordering, and the sessionStorage topic unread watermarks |
| `src/client/room-turn-nav.tsx` | The shared DSH-style turn navigator rail and scroll-tracking hook for Direct Room and Group Chat |
| `src/client/room-unread.ts` | Client-side explicit room unread watermarks, baseline seeding and room activity events |
| `src/client/roster-order.ts` | Persistent manual drag-and-drop ordering for sidebar resident PMs and group chats |

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. The bundle's `cordis.patch.yml` inserts the three plugins, with Feishu disabled.

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/team.spec.ts` | Roster and room-backed organization metadata, membership and limits, Session ids, and read-only legacy TeamTask queries |
| `tests/a2a-executor.spec.ts` | A2A job boundaries, the L2 to L1 mapping, session write-back, executor pinning, prompt rendering with `formatInput` and an inferred Mandate, the absolute-directory fallback, fail-closed target selection, resume reconciliation, prefixed `acpRoleId` resolution and Alice's business-root Session report relay without local team state |
| `tests/a2a-only.spec.ts` | The A2A cutover: every new Ticket runs as an A2A job with `executor: 'a2a'` pinned, an external Eval Ticket carries its full Trigger, source link and inferred limits without ever sending a repository slug as `cwd`, a missing target fails closed, and a historical local-executor Ticket still renders read-only |
| `tests/mcp.spec.ts` | The MCP bridge: the management API client and the stdio JSON-RPC server |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to Alice's business-root Session, the tools that act on it, what a burst costs, the continue it sends to the running A2A job, and Alice's business-root Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host and in-memory A2A gateway, through tools and HTTP |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for Alice's business-root Session and Bob's organization Session, and the shapes and checks of their root tools |
| `tests/bob-file-tools.spec.ts` | Bob's organization file tools: the tree under a directory, a new folder with its parents, a moved folder, the boundary they refuse to leave, and the scaffolding tool that stays reserved |
| `tests/superagent-workspace-tools.spec.ts` | Superagent read-only workspace tools (`superagent_workspace_tree` and `superagent_workspace_read`): project/role root binding & fallback, ignore/depth/limit/symlink rules, line-range & 400-line/32 KiB UTF-8-safe truncation, binary/size/sensitive-file blocking, role-policy gating, and `deniedTools` opt-out |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, a pause that holds an A2A launch or delivery, an effect retried after a transient gateway failure, a cancel that waits for the ending transaction, and the message each kind of Input renders |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/acp-mcp.spec.ts` | The Streamable HTTP MCP surface an external ACP superagent Session uses: the `oneagentsAcpMcp` provider (an active superagent's default or promoted Session is offered the endpoint; an ordinary Session, the person, a companion, a disabled superagent and an agent without HTTP MCP are not), the request fence (`405`, `403`, `401`, and access lost the moment a superagent is disabled or rebound), and the JSON-RPC loop on a running Runtime: `initialize`, a `202` notification, `ping`, `tools/list` with the same schemas the native Session registers, a real `superagent_team_add_member` that syncs the superagent's Workbench room, `-32602` for an unknown tool, and an `isError` result for bad arguments |
| `tests/companion.spec.ts` | Companion session ids, the norms prompt and its hot override, superagent persona attributes, and that the companion is not a superagent or an all-hands member |
| `tests/memory-tools.spec.ts` | The cross-store memory search tools: Bob and every roster role may call them; each role's complete inherited allow-list is pinned in `tests/step1-sessions-allowlist.spec.ts` |
| `tests/missing-tool-recovery.spec.ts` | A missing-tool stop queues at most two corrections for master, superagent, and companion Sessions, and does not loop; the composed superagent prompt carries the warning once |
| `tests/pm-anti-poll.spec.ts` | Resident PM `system-prompt/assemble` de-pollution (preserving `tdai:profile` and `dsh-superagent-policy`), `prompts/superagent.md` async turn discipline, and `PmAntiPollGuard` Rule A/Rule B/wall-hit/role-isolation behavior |
| `tests/panel-roster.spec.tsx` | The sidebar tree: Alice as the single workspace root opening her business Session, Bob's separate wide/rail entry, companion and worker rows, archive and unarchive, title tooltips and the initial-load skeleton |
| `tests/roster-kitten-state.spec.ts` | The v4 75-state orthogonal matrix (3 shells × 5 main × 5 subtask bars), strict `error > warning > running > unread > idle` bar priority, decoupled `hasUnread` star, sprite symbol integrity, and external token stylesheet's dual theme & reduced-motion channels |
| `tests/promote-superagent.spec.ts`, `tests/promote-superagent.spec.tsx` | Promoting an ordinary Session into a business superagent via deterministic memory inheritance: `Superagent.sessionId` rules, creating a new native `dsh-superagent-superagent` Session or merging into an existing superagent while preserving its `sessionId`, writing `tdai-memory/inherited-*.md` and silent `agent.inject`, always-on conversation forwarding (`agent/inbox/inserted`, `agent/pre-step` rejection even if unarchived, chain forwarding and cycle refusal), source auto-archiving, refusal of `mode: 'bind'` (400) and already-forwarded sources (409), plus the panel UI tests |
| `tests/session-handoff.spec.ts` | Deterministic memory handoff extractor: `1session trajectory --view handoff --no-index --json` invocation and env preservation, deterministic fallback extraction (last 10 turns, ~8000 chars, omitting reasoning/tool results), filename sanitization, path-fenced `tdai-memory` persistence, and `agent.inject` formatting |
| `tests/session-rotate.spec.ts` | One-hop PM session rotation: configurable `agentPreset` & `sessionHistory`, Alice L0 rotation, `agent-preset/selected` anti-tug-of-war, strict `session_bind` + `session_capability_declare` before `session_rotate` ordering, compensation rollback, `WorkbenchClient.sessionRotate` contract, forwarding split-brain guard, and HTTP `POST /superagents/:id/rotate-session` route |
| `tests/room-live.spec.tsx` | Room live snapshots, SSE updates, mention/wake rendering, and bounded history |
| `tests/room-view.spec.ts` | Pure room message, member, and transcript projections |
| `tests/step2-room-server.spec.ts` | Room REST routes, person-seat posting, normalized history, and compatibility transcript responses |
| `tests/step2-rooms.spec.ts` | RoomManager provisioning, membership sync, person-seat identity, and observer-only behavior |
| `tests/stage2-workbench-activity.spec.ts` | Workbench activity and residency-decision client contracts |
| `tests/stage2-workspace-api.spec.ts` | Workspace roster and decision HTTP routes |
| `tests/stage2-workspace-roster.spec.ts` | Activity archive, absolute-path wake, and promote/template/ignore choices |
| `tests/workspace-roster.spec.ts` | Roster projection against canonical activity and card updates |
| `tests/workspace-stage2.spec.tsx` | Alice-rooted compressed tree rendering and Session navigation, archived revival, and decision cards without polling |
| `tests/workspace-tree.spec.ts` | Canonical paths, path compression, explicit parent hierarchy, same-cwd PM attachment, unbound residents, parent warnings, custom root ids, reparenting, archive collapse, and Alice as root |
| `tests/resident-session-identity.spec.ts` | Schema v15 native sessionId migration & idempotency, workspace unique PM invariant, specialist coexistence, explicit parent write-time guards, companion all-hands opt-out, root resolution, and legacyId role directory fallback |
| `tests/resident-tool-boundary.spec.ts` | PM vs specialist tool permission matrix, companion preset & overrides, workspace write-path fence (`..` traversal & symlink escape blocking), native guard vs `/orchestrator/mcp` parity, live `refreshRestrictionsFor` hot reload, `Sessions.createNative` native `session-<uuid>` minting, unified `sessions/:sessionId/resident` HTTP API, `legacyId` fallback, and enriched `orchestrator_read superagents` |
| `tests/tool-catalog.spec.ts` | Business-semantic `oneagentsToolCatalog` capability packs: Cordis injection & live `onChange` hot-refreshing of `tools.restrict`/`tools.guard` across Bob, Alice, PMs, Companion, and Specialists with clean fallback on unload; PR #155 slimmed tool names; opt-in pack mounting/revocation and dynamic prompt `skillIds`; role red lines and transitive `requires` expansion; hard `LOCAL_EXECUTION_TOOL_SET` security fence; and `GET tool-catalog` HTTP endpoint |
| `tests/local-workspace-binding.spec.ts` | Local DSH `workspaceId` binding against `ctx.workspaceRegistry`, reserved `host:<remote>` validation and persistence, auto-generated IDs on `lead_team_create_superagent` (strictly rejecting manual `id`), `GET /orchestrator/api/workspaces` and `orchestrator_read workspaces` with `stateDir`/role-dir filtering and resident PM occupancy, promote/update binding, persona surfacing, and Bob's capability-pack prompt contract |
| `tests/bob-shell-tools.spec.ts` | Bob's shell-lifecycle tools (`lead_team_create_superagent` `agent_preset`/`model` & pre-bind validation parity, `lead_team_promote_session`, `lead_team_rotate_session`, `organization_promote_workspace` optional preset/model) and `orchestrator_read` `presets`, `sessions`, and `superagents.agentPreset` |
| `tests/resident-triggers.spec.ts` | `ResidentTriggerDispatcher` normalization of Workbench SSE & Engine domain events, `parent`/`workspace`/`all` scope matching, `(targetSessionId, ruleId, eventKey)` idempotency, per-rule `cooldownMs` throttling, strictly `'queue'` delivery, `triggerManual` + `POST sessions/:sessionId/trigger`, bounded logs, and SSE watch lifecycle |
| `tests/phase4-resident-ui.spec.tsx` | Phase 4 frontend UI: explicit-parent non-flattening in `placeWorkspaceNodes` & `office-model`, native `sessionId` resolution without prefix guessing, shared resident create/edit form (no slug id, unique PM conflict warning, specialist presets & tool policy, companion 3-rule preset, parent cycle filter), ordinary session bind/fork (`PUT sessions/:sessionId/resident`), resident demote (`DELETE sessions/:sessionId/resident`, root disabled) & manual wake (`POST sessions/:sessionId/trigger`), and `workspace-tree` explicit-parent & `parentWarning` badges |
| `tests/stage3-memory.spec.ts` | Birth sanitizing, non-destructive genesis files, sleep facts, and stage signals |
| `tests/step2-tool-migration.spec.ts` | Organization-only tool surface with inherited room/task coordination |
| `tests/step2-workbench-client.spec.ts` | Workbench room REST/SSE client contracts and sanitizers |
| `tests/group-chat.spec.tsx` | The dedicated Group Chat workspace: localized composer hint and active send state |
| `tests/wave1-ui.spec.ts` | Wave 1 CSS geometry, AA contrast tokens and localized headings, empty states and confirmation copy |
| `tests/wave2-views.spec.ts` | Wave 2 ticket briefs, A2A delegation metadata and the local/A2A executor load split |
| `tests/wave2-error-localization.spec.ts` | Localized host and gateway error phrases with an actionable hint and a folded raw original |
| `tests/right-sidebar.spec.tsx` | The three inspector tabs in group and specialist modes, handbook and outcomes, and the A2A Workbench URL helper |
| `tests/avatar-picker.spec.tsx` | The 20-avatar catalog and packaged PNG integrity, the static `/orchestrator/api/avatars/:size/:filename` HTTP route and traversal guard, `PUT superagents/:id/avatar` persistence, and the `SpecialistStatus` avatar picker UI |
| `tests/wave2-ui.spec.tsx` | A2A worker routing, a released local Session, the roster filter and state shapes, the group-chat breadcrumb and inspector mounts, and the grouped Team/prompt sections |
| `tests/wave2-roster-surface.spec.tsx` | Wave 2 UI/UX v2 (WP-2A + WP-2B): folded closed/E2E/MCP groups with search auto-expand and rail hiding, Manage Workspaces modal in Roster and on-demand in Team tab, unified sidebar Create button and count tooltips, and light-mode `--dt-surface-canvas` hierarchy with dark-theme isolation |
| `tests/wave3-visual-system.spec.tsx` | Wave 3 design tokens for light and DSH dark modes, accent discipline, color+shape status encoding, the glossary legend and two-column grid, keyboard-navigable in-flow search results, anti-jitter widths and the unified card language |
| `tests/wave3-group-pulse.spec.tsx` | Wave 3 UI/UX v2 (WP-3): `deriveGroupPulse` aggregation across sessions/workers/A2A/approvals, working avatar breathing rings with `prefers-reduced-motion` guard, header active indicator, compact single-line collaboration pulse bar, and right-sidebar `focusBucket` jump |
| `tests/wave4-mobile-command.spec.tsx` | Wave 4 UI/UX v2 (WP-4): `mobileTodoBadgeCount` and `99+` capping, zero-polling `MobileCommandBar` desktop hiding vs H5 3-entry bar/badge/navigation, H5 compact tabs and folded settings groups vs desktop preservation, closed-group pulse-bar suppression and attention tooltip, and `mobile-bar.css` token/media guards |
| `tests/wave5-office.spec.tsx` | Wave 5 (Option I) Unattended Command Office: `buildOfficeModel` L0/L1/temp-pool/metrics projection and isometric layout collision-freedom, `<OfficePanelHost />` rendering and 1-click drill-down (1:1 session, group chat, ticket detail, attended mode switch), filter/zoom/reduced-motion controls, zero extra `GET superagents` calls, and `office.css` dark-theme/reduced-motion/fallback guards |
| `tests/office-module-boundary.spec.tsx` | Command Office module boundary: the module directory imports no host service at runtime (only type-only host contracts and pure shared leaves), a single public entry, the pure projection stays React-free, the view renders from an injected adapter with no PanelProvider, drill-down/refresh go through injected services, missing adapter fails loudly, and the 67-entry bilingual copy slice is owned by the module |
| `tests/pr16-5-premain-polish.spec.tsx` | Pre-main QA polish: overflow-safe inspector labels and team-card paths, the right-sidebar inspector tab body/title registration with sibling quick actions, narrow group-chat backdrop and Escape dismissal, contrast-token fixes, localized read-only probe errors, and the zero-result search ARIA guard |
| `tests/rightbar-inspector-tab.spec.ts` | The inspector's own right-sidebar tab type: registry definition, guide-slot seeding as tab 0 with the native guide restored as its peer, collapse-safe presence, and reopening after an indirect close |
| `tests/stage1-role-model.spec.ts` | Stage 1 role identity and capability fields: historical PM defaults, shared role directories, frozen declarations, API/tool/promote pass-through, and the non-PM's empty plugin-owned tool surface |
| `tests/step1-workbench-client.spec.ts` | The direct `:36814` Workbench client and the `:3082` proxy: the task/approval/answer wire calls, the `resultArtifacts` → `artifactLinks` fallback (including an empty primary list) and the unsafe-scheme filter on a `path`, the `suggestedNextSteps` completion gate, the `Authorization` bearer plus `X-Workbench-Page-Relay` headers, `decidedBy: { kind: 'person' }`, `canceled` → `cancelled`, the live-kind check that refuses a kind the Workbench contradicts, `already_decided` on 200/409 versus an `attempt_mismatch` conflict, the idempotent `session_bind` cache, the per-call timeout and a caller's own abort, graceful degradation when the Workbench is down, the SSE proxy's stream headers, query whitelist, page-origin fence and upstream abort, its multi-Session frame filter (one upstream stream for a whole group), and a client that leaves during the handshake (no 502 written) |
| `tests/acp-pm-v1.spec.ts` | The `acp-pm/v1` finalized contract: the `pm` capability pack (`issue`/`pr`, the five default roles, Bob's communication+pm-only resolver), SessionCapabilities optional `roleKind`/`roleId` consistency and one-time backfill freezing, the WorkbenchClient role-aware echo/backfill and the four private `pm_scope_*` RPCs with token/HTTP/`PM_*` error preservation, the independent `normalizePmScopePath` (no `.git`/worktree fold, isolation worktree refusal) and `PmScopeSync` two-phase startup replay plus lifecycle hooks (Alice/stateDir/specialist/archived exclusions, disabled/session-rotate never archive, warn-only offline) |
| `tests/step1-sessions-allowlist.spec.ts` | The frozen 1ACP Step 1 tool contract: Layer A (10) and Layer B (13) verbatim; Alice/Bob/PM/non-PM `restrict` allow-lists and guards; the PM organization-tool builder and empty non-PM builder; automatic bind plus capability declaration for every non-companion role; provisioned-cwd handoff and mask release; and the late `oneagents-acp` refresh |
| `tests/step1-ui-live.spec.tsx` | The live `:3082` A2A surfaces in both languages: the approval card leading with `toolTitle`/`toolDetail`, single/multi/free-text questions, the answer posted to the asking job (no ticket id), `already_decided`, two cards for the same approval keeping separate radio groups, the inspector's receipt/badge rows and lazy job detail with both halves of the suggestion gate, the Ticket page's live task read and its inline answer card, the group chat's docked approvals, one connection naming every member with one debounced refresh per SSE burst and no polling, and the unavailable-Workbench note |
| `tests/pr22-stage1-ui.spec.tsx` | The Stage 1 panel surfaces in both languages: the compact atomic task receipt section with its gate, checks, rubric, safe artifact links and read-only suggestions, the suggestions hidden on FAIL, and the read-only / atomic task / gate badges in the inspector rows |
| `tests/dsh-03-ux-fixes.spec.tsx` | DSH 0.3.0-rc.2 UI/UX fixes: left sidebar `useSectionScroller` scroll handoff and manifest inject, unbound specialist merge and persistent org-tree/worker collapse, conversation box tokens and mutually exclusive drawers, DockKit right-sidebar styles/navigation/`close()`, and the top-bar `:3080` dual-tab switcher with descriptor cleanup |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 record migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/profiles.spec.ts` | A superagent's per-member directory, its `AGENTS.md` round trip and conflict guard, the size limit, and the skills it can read from each source |
| `tests/prompts.spec.ts` | Prompt validation, assembly, role slimming, the companion template and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/sidebar-workspace-view.spec.tsx` | The single `sidebar.workspaces` seat: roster/native switching through real SlotCore priority shadowing, persisted and synchronized view mode, the Roster switch button, the native header button, and the native-mode health-check exemption |
| `tests/mcp.spec.ts` | The MCP server and its HTTP client against the management API |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx`, `panel-team.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/dual-eval-reviews.spec.ts`, `tests/dual-eval-intake.spec.ts`, `tests/panel-dual-eval.spec.tsx` | The two evaluation tracks: the delivery review projection and `GET reviews`, intake routing to a Business Lead through Policy and the intake tools (including replay and non-accept refusals), and the dual-track panel with routing badges and the rule routing dropdown, including stale bindings |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |
| `tests/direct-room.spec.tsx` | The embedded 1:1 Direct Room: topic lobby and focused floor view, composer and slash commands, approvals, native header avatar, and scroll behaviors |
| `tests/dsh-primitives-and-composer.spec.tsx` | The DSH 0.3 primitive adapter and its fallbacks, and the shared room composer (drafts, IME guard, mentions, idempotent sends) |
| `tests/pm-reply-guard.spec.ts` | The single-shot reply guard for room-woken PM turns and its `topicId`-aware reminder |
| `tests/room-topics.spec.ts` | Flat topic identity and titles, lobby grouping and ordering, local topic unread watermarks, and the topic naming/query HTTP routes |
| `tests/room-unread.spec.ts` | Explicit room unread watermarks, baseline seeding, and room activity events |
| `tests/roster-order.spec.tsx` | Persistent manual drag-and-drop ordering for sidebar resident PMs and group chats |
| `tests/setup-isolation.spec.ts` | The test harness guard that blocks fetch calls to the live `:36814` gateway |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; `working-directory.ts`, the fake working-directory service that records every Session's directory and every change to it; and `async.ts`.

## Persistence

One SQLite file, `<stateDir>/orchestrator.sqlite`, which only the Store opens.

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 record migration queues what earlier versions kept for Alice's business-root Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `superagent` | Roster identities and their Session/capability metadata | Engine |
| `team` | Room-backed organization metadata and `roomId` | Engine |
| `team_task` | Legacy task rows retained read-only for historical queries and old team Mandate revalidation | Legacy only |
| `team_message`, `team_inbox`, `team_cursor` | Legacy local conversation ledgers; tables may remain, with no active reader or writer | Legacy only |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Bob organization Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Root Session tools

Alice's business-root Session has 11 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority. Alice has no local file-writing, hiring or role-spawning tools; implementation and research go to business PMs through Layer B.

Bob's organization Session has no routing, Ticket, Eval or Layer B tools. Its application surface is `orchestrator_read` (including `presets`, `sessions`, `workspaces`, and `superagents` with `agentPreset`), `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save`, the `lead_team_*` organization and shell-lifecycle tools (`lead_team_create_superagent` with `agent_preset`/`model` and pre-bind parity, `lead_team_promote_session`, `lead_team_rotate_session`, list/update, group management), `organization_promote_workspace` (with optional `agent_preset`/`model`), `organization_refresh_card`, and `organization_consolidate` for promotion and organization-memory sedimentation, and the three organization file tools `lead_file_tree`, `lead_file_mkdir` and `lead_file_move`. Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The three file tools are plugin-owned, so the Session's `tools.guard` does not run for them; they enforce the organization file boundary themselves, with the same fence the guard applies to Bob's `write` and `edit` calls: a path must resolve inside the deployment state directory or a `.1agents/roles/` directory, and the deployment database files are never a target. `lead_file_tree` lists the folders and files under a directory, `lead_file_mkdir` creates a folder with its missing parents, and `lead_file_move` moves or renames a folder without ever overwriting an existing destination. A scaffolding tool is reserved for a later round (`RESERVED_SCAFFOLD_TOOL` in `src/app/tools/files.ts`) and is not registered, so Bob never finds a tool that refuses every call.

The two roots have deliberately different inherited masks and guards. Alice keeps the two memory searches, the explicitly retained host tools in `PM_RETAINED_HOST_TOOLS` (`web_fetch`, `skill`, `schedule_create`, `schedule_list`, `schedule_view`, `schedule_edit`, `timeline_tree`, `timeline_tasks`, `timeline_pull`, `timeline_read`, `timeline_reply`), and 1ACP Layer A/B, plus her business tools and no organization-builder tools. Bob keeps the two memory searches and Layer A only, plus his own organization tools and bounded `read`/`write`/`edit`/`glob`/`grep` access for organization files. All other local filesystem, shell, job, `web_search`, and subagent tools remain strictly refused for Alice (and Bob gets no shell, job, web, skill, or subagent tools); Bob's file writes do not grant him business dispatch.

### Presets

New Bob Sessions use `dsh-superagent-router` (`ROUTER_PRESET`), whose bounded file tools support organization work; Alice and other roster roles use `dsh-superagent-superagent` (`SUPERAGENT_PRESET`). If the Web UI selects another preset before the first turn, `Sessions` restores the role's preset. Bob alone receives the `danger-full-access` permission preset; that permission does not widen his tool mask or guard. Alice, other roster roles and companions keep their preset's own permission.

### Executor reporting

No Executor runs locally. A team job is 1ACP's and this plugin never opens it; an external Ticket's Assignment is submitted by the thin `A2AExecutor` (`src/executor/a2a.ts`) to the 1ACP `a2a-gateway` at `A2A_GATEWAY_URL`, continued with each Input, and read back as a snapshot. No local Executor Session or worktree is created: what the remote agent reads, it reads with the tools of its own target, and everything it reports returns as the job's result instead of a tool call.

A launch prompt is the Assignment's source Trigger or Input as the host renders it, with `mandateInstructions` in `src/executor/messages.ts` adding an inferred mandate's limits and `delegationPrompt` appending the mode, checks and outputs. Later Inputs continue the same job as `execution_continue` prompts.

This plugin decorates five kinds of Session: Alice's business-root Session, with the routing and Ticket tools listed above; Bob's organization Session, with settings, organization, promotion, consolidation and bounded file tools; another roster role's, with the layer-specific surface in the Sessions section; a companion's, restricted to the read-only set in `src/app/sessions.ts`; and an inert person seat with no tools or model turns. 1ACP's Layer A (`session_identity`, `session_bind`, `conversation_send`, `conversation_reply`, `conversation_inbox`, `role_rules_get`) and Layer B (`task_dispatch`, `task_get`, `task_list`, `task_continue`, `task_cancel`, `task_review`, `approval_list`, `approval_answer`, `target_list`, `exemplar_capture`, `telemetry_read`, `todo_list`, `todo_update`) are registered on the same Session by `oneagents-acp`, on DSH `ctx.tools` and on `/1agents-acp/mcp`; the Session mask decides which layer sees them. An Executor is none of them: its target runs the agent remotely, and this host registers no tools for it. The plugin keeps no coach-tool layer of its own: dispatch, review, approval, targets, exemplars, telemetry and todos are 1ACP's. Group conversation uses 1ACP's `room_*` tools; this plugin keeps only roster and organization tools.

The mask is recomputed whenever DSH's tool set changes: the 1ACP coordinator tools register after several awaits, long after a Session was decorated, so the `tools/change` signal is what admits them. A refresh that would apply the same list again does not, so the change its own mask write emits does not start another one.

Reporting is the job's result, not a tool call. `mapExecutionToReport` maps the snapshot's `status`, `review_status`, `escalated`, `requires_user_action` and `summary` onto one report state, `progress`, `waiting`, `ready`, `blocked`, `failed` or `dropped`, and the host records it as the Assignment's Report and relays it to Alice's business-root Session through `reportRelay` in `src/app/notices.ts`. Every report is relayed to Alice's business-root Session; no local team notification is written. When the gateway sends no `summary`, the mapped state supplies a fixed sentence.

The worker preset remains declared in `cordis.patch.yml` for Sessions created before the A2A cutover; `WORKER_PRESET` in `src/app/sessions.ts` keeps its name, and no new Session runs under it.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or a report.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `superagents` | Every superagent: id, name, role, layer, level, directory, the Session it answers on, and its disabled state and capabilities |
| `teams` | Every team: id, name, kind, the room it talks in, its owner and its members |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

The `superagents` and `teams` lists belong to the main Session: a worker reads its own Ticket, never the roster. They name the Session a PM answers on, including one promoted from an ordinary `session-<uuid>`, and the room a group talks in, so a reader reaches it with `conversation_send` or `room_post`.

Every resource answers with lossless JSON: `readResource` cleans the value, so a key that holds `undefined` is gone rather than present without a value, and DSH's output check accepts what the tool returns.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into Alice's business-root Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while Alice's business-root Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking Alice's business-root Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. Alice's business-root Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove Bob's `master-id` record. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
