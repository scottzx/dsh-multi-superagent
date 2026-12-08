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

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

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
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention` |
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
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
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

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 record migration converts older supported records at startup, and schema 12 adds the team tables.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `a2a-launch` | A2AExecutor | Submits a remote job for a pending Assignment, or continues the one before it, with the Ticket's request and an inferred Mandate's limits | 4, none while paused | 5 s doubling to 300 s; a definite rejection (no target, invalid parameters, a `4xx` other than `408`/`429`) becomes a `failed` Report on the Ticket, while a transient failure (network, timeout, `408`/`429`/`5xx`) retries |
| `a2a-delivery` | A2AExecutor | Continues the running remote job with a Ticket's waiting Inputs, in order | 4, none while paused | 2 s doubling to 60 s; a failure is recorded as the Ticket's `delivery` rather than a `failed` Report, and a transient one retries |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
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

`A2AExecutor` (`src/executor/a2a.ts`) is the only Executor. Every new Assignment runs as a remote A2A job on the loopback gateway, whether a specialist delegated a team task or an Eval accepted an external request: a new Assignment is frozen onto it by `Engine.assignmentExecutor` (`executor: 'a2a'`) before its launch is queued. `start` enqueues `a2a-launch`, `deliver` enqueues `a2a-delivery`, and `stop` cancels the remote job through `Store.afterCommit`, so a rolled-back end does not cancel it.

A launch submits a job (`execution_submit`) or continues the previous open one (`execution_continue`), as `jobBoundary` decides. Its prompt carries the origin Trigger first, rendered by the Runtime (`formatInput`: the trigger's full text, source link, routing note, and the message it replies to), then every waiting Input in order, and falls back to the assignment text or title only when neither yields one; an `inferred` Mandate appends `mandateInstructions`, so its rule scope travels with the work. `input.cwd` is the first absolute path among the delegation's `cwd`, the Ticket directory and the delegating specialist's project directory; when none names one, no `cwd` is sent and the target uses its own workspace, so a GitHub `owner/repo` slug can never travel as a directory and the orchestrator's state directory is never exposed to a remote agent. A fixed-role target receives neither `cwd` nor `roleId`.

`delegationOf` resolves the mandate's delegation spec with the delegator's `acpRoleId`: a plain role id is the default `roleId`, while any trimmed value containing `:` names a gateway `targetId`, so it becomes the target and never leaks into `roleId`. An explicit `target_id` or `role_id` on the delegation wins. `superagent_delegate` applies the same rule when it creates the mandate, so tool output and executor resolution agree.

#### Stage 1 delegation contract

A delegation may carry three Stage 1 parameters. They live on `A2ADelegationSpec` and travel only inside `execution_submit.input`, because the gateway's top-level schema is `.strict()`:

| Field | `execution_submit.input` | Meaning |
| --- | --- | --- |
| `sandboxMode` | `sandboxMode` | Fail-closed: only `read-only` is accepted (`z.literal`). |
| `atomicTaskId` | `atomicTaskId` | Atomic task template id, naming `.1agents/tasks/<atomicTaskId>/task.json`. It is not the team's internal `task_id`, which attaches a Ticket to a team task. |
| `skillPack` | `skillPack` | One skill pack name, or a list of up to 16. A list is cloned into the submit body. |

The worker's answer comes back as a compact receipt beside the status, never as a second status vocabulary. `parseExecutionOutcome` sanitizes it before anything stores or shows it: `atomicTaskReceipt` requires `schemaVersion === 1`, a boolean `ok` and a non-empty id (its own `atomicTaskId`, else its `taskId`), its `checks` are capped at 50 and its `rubric` keeps only `enforcement`, a finite `threshold` and at most 20 dimensions; `artifactLinks` accepts bare strings or `{ label, path, url, kind }` objects, up to 20, keeps only an `http(s)` URL as a link, and drops a bare string that carries any other URI scheme (`javascript:`, `data:`, `vbscript:`) instead of storing it in a field named `path`; strings are clipped so a verbose worker cannot bloat a prompt. The signature is `parseExecutionOutcome(record, status)`, and `parseExecutionOutcomeFromResponse(raw, fallbackStatus?)` reads a whole gateway answer with it, deriving the status from the same unwrapped record.

`suggestedNextSteps` obeys a consumer-side hard invariant: they are surfaced only when the execution status is `completed` and `atomicTaskReceipt.ok === true`, at most three. If a receipt or suggested steps were present but that does not hold, the outcome carries `suggestedNextSteps: []`, so no view or tool can offer a next step from a failed or unfinished run. They are read-only suggestions and are never triggered automatically.

The sanitized `ExecutionOutcome` is stored on `Assignment.outcome`, beside the L0 `DelegationMirror` rather than inside it, so the mirror stays 100% pure L0 `snake_case`. `assignmentDelegation` persists it when supplied; a quiet poll keeps the previous outcome, while `reconcile` writes whenever the mirror or the outcome changed.

Both halves of that quiet-poll rule are invariants, and they are enforced by one notion of "the outcome". `outcomeOf` computes a single effective outcome — the snapshot's, else the stored one — and that same value drives the write gate, the Report change detection and the Stage 1 summary suffix; comparing the stored outcome against a raw snapshot that omitted the receipt would read every quiet poll as a change. So **a quiet poll on the same attempt neither re-emits a Report nor strips the Stage 1 suffix from the stored summary**: the report, the team message and the main-Session relay all stay as they were. The other half is attempt binding: the outcome is stored with the `jobId` and `attemptId` that reported it, and **a new job (a sealed attempt replaced through `replacesJobRef`) or a new `attempt_id` clears the prior attempt's outcome** (`outcome: null` to `assignmentDelegation`) rather than carrying it forward. Every projection — `ticketDelegation`, the roster rows and `superagent_ticket_inspect` — only shows a receipt, a gate badge or a suggested next step while `outcomeMatchesDelegation` holds, so a previous attempt's PASS never labels running work.

`ticketDelegation` and the roster rows render it in the panel, and the Coach reader `superagent_ticket_inspect` returns `atomic_task_receipt`, `suggested_next_steps` and `artifact_links` beside `delegation`. The Coach reads the status and the receipt from the same unwrapped execution record (`parseExecutionOutcomeFromResponse`), so a receipt nested in `result` / `data` is never paired with a status the outer object lacks.

The gateway is the only source of state. `execution_get` snapshots become Reports through `mapExecutionToReport`: `queued` and `running` stay quiet, a `completed` job with an accepted frozen result is `ready`, `waiting_for_user` with a question is `waiting`, a dual-key proposal or an escalation is `blocked`, `failed` is `failed` and `canceled` is `dropped`. The `delegationMirror` is written before any later await, so `session_id` is durable as soon as the gateway returns it. A Ticket whose delegation names no target and whose Runtime has no `DSH_A2A_TARGET_ID` fails with a Report naming both, and never falls back to a local run.

A Report of a Ticket that is not a team delegation is steered to the main Session, which is what a person talks to, so a question, a result or a failure still reaches them; a team Ticket reports inside its team instead, which wakes the delegating specialist, and relays to the main Session when the team is closed or paused or has no active member left to wake. `activeCount` counts open Tickets with a running A2A Assignment for the panel's load. `resume` reads each running `a2a` job again with `execution_get` and relaunches pending `a2a` Assignments, never interrupting them; `executor` absent means a historical local `dsh` Assignment, the same rule the panel's `ticketExecutor` applies, so a pending one is not launched and a running one is interrupted, which restarts the Ticket as a new A2A Assignment with a recovery note instead of leaving it `working` forever. `stop` cancels the remote job after the ending transaction commits, except for a retry (which continues that job), a completed Ticket, and an Assignment whose report is already `ready`.

#### Process requests: `ask_user_question`

A remote job can ask a person directly: `permission`, `question` and `plan` process requests, with `question` the `ask_user_question` shape. `parsePendingProcessRequests(raw, fallbackJobId?, fallbackAttemptId?)` is the pure sanitizer. It unwraps the same `result` / `data` envelope as `gatewayRun`, reads the singular `pendingProcessRequest` / `pending_process_request` that `1acp@1.1.29` emits at the top level of `execution_get` as well as the `pendingRequests` / `pending_requests` / `pendingProcessRequests` / `requests` / `approvals` / `pending_approvals` arrays, drops closed statuses (`resolved`, `rejected`, `accepted`, `canceled`, `cancelled`, `abandoned`, `already_decided`), deduplicates by `requestId ?? id ?? approval_id`, and keeps `sourceJobId` and `attemptId` from the row first and the caller's fallbacks second, so a child job's question survives the multi-hop bubble-up bound to the attempt that asked it. A row that names no `kind` but carries human-facing text (`questions`, `prompt` or `summary`) is a `question`, because that is the human-only tier: only a row with nothing to read stays a `permission`. Questions are capped at 16 with 16 options each and all strings are clipped. Its result is three-valued: a list means those requests are pending, and a concrete row is the more specific signal it reads first, so it wins over an explicit `0` count in the same payload; `[]` is an explicit "none pending" (an array or singular field is present but yields no open item, a count is `0`, or the L0 status is terminal) and clears the stored list; `undefined` is a quiet poll that omitted every signal and keeps it.

The sanitized list travels as `ExecutionSnapshot.pending_requests`, then `A2AExecutor` stores the effective list on `Assignment.pendingRequests` beside the mirror, never inside it, so `delegation` stays 100% pure L0 `snake_case`. A snapshot that carries the field wins, including `[]`; a quiet poll keeps the stored list unless the job or attempt moved or the status is terminal. The same rule closes the old `Ticket.attention` blind spot: `mapExecutionToReport` now asks a person whenever `pending_requests` is non-empty, or when `waiting_for_user` carries a user action, a proposal count **or** a `pending_approval_id`, and it derives the question from the first `question` request's `questions[0].question` (then `prompt` / `summary`, with `(+N more)`), then `requires_user_action`, then the count or approval-id fallback.

Dismissal is bidirectional. When a person answers in the A2A Workbench instead of `:3082`, the next `reconcile` sees the stored list go non-empty → empty while the remote status is not terminal and no `pending_approval_id` remains: the evidence is "nothing is pending any more", so `waiting_for_user` counts too, which is the normal window before the gateway resumes the job. It passes `clearAttention: true` to `assignmentDelegation`, which withdraws any unsent attention reply, deletes `Ticket.attention`, and quietly turns a `waiting` report into `progress`; a `blocked` report is left alone, because a Coach escalation belongs to the blocker rather than to the request that was just resolved. `Engine.resolveProcessRequest(ticketId, requestId, assignmentId?)` does the same for an answer made on `:3082`, and also removes a mirror `pending_approval_id` that named the request; the route passes the Assignment id it authorized, and the call is a no-op on an ended Ticket or an ended Assignment (their `attention` and report are historical facts), and for a request the Assignment does not carry. Either path therefore returns `ticketStage` to `working` instead of leaving it on `answer` or dropping it to `idle`, and `apply()` does not re-raise a `waiting` mapping that asks nothing over an Assignment that already reports `progress`.

A `question` is human-only, on the same tier as a dual-key governance proposal (§5.4). `superagent_ticket_approve` refuses a final accept while one is open (`dualKey` now treats an open `kind === 'question'` as blocking, and it reads the Assignment's stored `pendingRequests` beside the gateway payloads, because a quiet poll may repeat nothing), and it refuses an `approval_id` that names one, so a specialist Coach can neither answer it nor rubber-stamp it; only a person answers through `:3082` or the Workbench. The mirror's scalar `pending_approval_id` is the same evidence when no structured source names that id: an id-named approval has no stated kind (the `:3082` route fails such a request closed too), so it counts as a human-only `question` and blocks the final accept, which would otherwise end the Ticket and destroy the banner the executor raised for it; an `approval_id` naming that exact id is still decided by its own structured row, so a Coach may approve a `permission` or `plan` it is entitled to decide. The id stops counting as open once `execution_get` explicitly answers that nothing is pending and carries no id of its own, so a stale stored mirror never fences a finished job. `superagent_ticket_inspect` returns the sanitized `pending_requests`: the `execution_get` and approvals answers are merged and deduplicated by request id, only an explicit empty list on `execution_get` means the gateway cleared them, an empty `approvals` array never hides the stored Assignment's ones, and an open mirror `pending_approval_id` is added as a compact `question` placeholder — so the fence is decided on evidence the Coach can also show, and the Coach never reads `pending_requests: []` while a person is being asked.

`:3082` is a trusted same-origin page relay, never an agent RPC. `POST tickets/:id/requests/:requestId/answer` passes the existing `sameOrigin` fence, validates a strict body (`outcome` in `accepted | canceled | cancelled | approved | rejected | abandoned`, bounded `answers` / `note` / `sourceJobId` / `expectedAttemptId` / `clientRequestId`), matches the request against the Ticket's stored `pendingRequests` or its mirror `pending_approval_id`, refuses a `sourceJobId` this delegation does not own (anti-spoofing), and narrows the outcome to the matched kind: `question` → `accepted | cancelled` with non-empty `answers` when accepted; `permission` → `approved | rejected | cancelled`; `plan` → `approved | rejected | abandoned | cancelled`. Both cancel spellings are accepted and normalized to `cancelled` before the relay, which is what the 1ACP process-request outcome wire uses (a different vocabulary from the L0 `ExecutionStatus` `canceled`). A request known only by a mirror `pending_approval_id` has no kind, so only `cancelled` is allowed for it and every other outcome is a 400. An ended Ticket, or an ended Assignment, is a 409: the relay never rewrites the record of work that is over. The host then calls the gateway's `answerProcessRequest`, which posts to `${gatewayUrl}/workbench/tasks/${sourceJobId}/process-requests/${requestId}/answers` with `{ clientRequestId, outcome, answers?, note?, decidedBy: { kind: 'person' }, expectedAttemptId? }` and an `Authorization: Bearer` header only when a Workbench token (`A2A_WORKBENCH_TOKEN` or host config) is set. It deliberately never calls `execution_process_answer`, whose contract forbids a human verdict. `already_decided` on HTTP 200 or 409 is an idempotent success: the route dismisses the local request (`resolveProcessRequest`, bound to the same Assignment), clears `Ticket.attention` when nothing remains, triggers a non-blocking `pollOnce`, and returns `{ ok: true, alreadyDecided: true }`.

The panel renders the same request inline. `PendingRequestList` draws the structured question (radio or checkbox, plus a custom answer), or a permission/plan prompt with a note and approve/reject; it shows the kind tag, a child-`sourceJobId` badge, and an `http(s)`-only "Open in A2A Workbench" link built from the parsed gateway origin and path. A single-select question submits either the picked option or the typed text, and the card clears one when the other is entered, so the visible state always matches what is sent. It is docked above the group composer, on the Ticket page, and summarized in the inspector as `待回答` / `待审批` (`hasPendingQuestion`, `pendingRequestCount`), all three only for a live Ticket; `teamDetail.pendingRequests` carries the team-wide rows for the group chat, each with the Workbench link of the job that asked.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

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

`Sessions` (`src/app/sessions.ts`) manages the three DeepSeek Harness Session roles the plugin owns: the orchestrator (Bob), each resident specialist, and each specialist's companion. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions. A specialist addresses its own `Superagent.sessionId` when one was set, such as after a promotion from an ordinary Session, and `superagent-<id>` otherwise; every lookup (`superagentOf`, the `agent-preset/selected` listener, `recoveryRole`, the runner, delivery, the A2A origin and the roster) goes through `sessionIdOfSuperagent` or `findSuperagentBySession` rather than reading a prefix.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent. A companion Session reads `runtime/companion` from that same current version at each request, so an override applies on the next turn. No Session binds a runtime skill scope any more: with no local Executor Sessions there is nobody to load those skills. A Session of the profile that is none of the three is left exactly as it is. `personaOf` adds the superagent's name, role, capabilities, skills, repository, Feishu CLI, project directory and default ACP execution target/role to its composed prompt; it does not repeat the removed-tool warning from `prompts/superagent.md`.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts` | Tool arguments of the main Session into calls of the core classes, and their results into cards |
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
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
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
| `src/core/team.ts` | `Teams`: the superagent identities, team conversations, their messages and tasks, the dispatch state machine, closing, and delegation |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | The schema 11 record migration: one step from schema 10 that writes every stored record in its current shape; schema 12 adds the team tables and needs no record conversion |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, `promptParts`, the order of a role's prompt sections, and `companionSection`, the current `{who}` companion template |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | Packaged text: `promptFile`, which joins a file's one-sentence lines into paragraphs, and the bundled skills |
| `src/app/sessions.ts` | Sessions: role prompts, persona attributes and tool guards for the orchestrator, specialist and companion Sessions |
| `src/app/missing-tool-recovery.ts` | `MissingToolRecovery`: bounded corrections (at most two consecutive) when a gateway replaces a missing tool call with its plain-text stop |
| `src/app/companion.ts` | Companion session ids, the built-in `{who}` companion prompt template, and the standing norms Session for a specialist that set `companionRoleId`; it is not a superagent and it is not in all-hands |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/promote.ts` | `promoteSuperagent`: forks an ordinary Session (or binds it) into a business superagent — every check that can fail runs before the fork, then the Session is recorded and decorated |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/tools/main.ts` | The main Session's tools: read-only intake target validation before a Decision, a direct team and handoff written only for a new accept, and a routing target restricted to accepts |
| `src/app/tools/superagent.ts` | The lead's and a specialist's team tools: propose, dispatch, close, read, report, talk and delegate, with prefixed `acpRoleId` routed to a gateway target |
| `src/app/tools/coach.ts` | The four Coach tools, structured delivery review records written on approve, send-back and stop, the queued companion note, read-only target discovery (`superagent_targets`), and exemplar capture/inspection (`superagent_exemplar_capture`, `superagent_exemplars`), with the loopback gateway port |
| `src/app/tools/gateway-manifest.ts` | The L0 manifest contract: load `a2a-gateway`, check method parameters before `/invoke`, and check a typed return value after a success |
| `src/app/http.ts` | The `/orchestrator/api` routes: the same-origin check, request limits and one status per kind of failure, and the authenticated `/orchestrator/mcp` endpoint routed before that check |
| `src/app/acp-mcp.ts` | `AcpMcpServer`: the Streamable HTTP JSON-RPC 2.0 MCP endpoint an external ACP superagent Session calls, fenced by a per-process HMAC token, the loopback interface and a live roster lookup, and gated by the same `superagentToolGuard` its native Session runs; it depends on an `@1agents/acp-service` that provides `oneagentsAcpMcp` (already deployed on this machine's `:3082`) and exposes the full `superagentTools + coachTools` set to the ACP specialist (a native DSH Session additionally inherits the profile's two `tdai-memory` search tools); and `registerAcpMcpProvider`, which injects the `dsh-superagent` provider into `oneagentsAcpMcp` when that service exists |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/reviews.ts` | The delivery reviews the Eval panel's delivery track lists: Coach review records, A2A delegation review outcomes (kept when the frozen result is unchanged) and Ticket-level acceptance, rework and stop, deduplicated and newest first |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/app/views/teams.ts` | The team list and a team's detail: its summary, tasks and messages |
| `src/executor/a2a.ts` | The only Executor: the loopback gateway client, the job boundary, the L2 to L1 report mapping, review verdicts preserved on unchanged results, prefixed `acpRoleId` delegation resolution, the launch prompt with the full Trigger and an inferred Mandate's limits, the absolute-directory fallback, fail-closed target selection, delivery, cancel and resume reconciliation |
| `src/executor/messages.ts` | The message helpers the views and the Executor share: `workerSessionId` (display only), `workerParentSessionId`, `sourceTrigger`, `triggerMessage`, `batchLine`, `batchOf`, `inputResource`, `inputMessage` and `mandateInstructions` |
| `src/executor/superagent.ts` | The superagent runner: one Session per specialist, `superagentTaskMessage`, `inboxMessage`, `INBOX_DEBOUNCE_MS`, `superagentSessionId`, `superagentOfSession`, and its launches, deliveries and inbox wake-ups |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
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
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/team.tsx` | The Team tab: the list of team conversations, one team's tasks and messages, and closing a round |
| `src/client/roster.tsx`, `roster.css` | The specialist roster that takes the sidebar's session list: who is on the team, each one's status, the group chats, and the first-letter avatars |
| `src/client/presence.ts` | The status a roster row shows (idle, asking, working, done) and the local memory of which finished rows a person has not opened yet |
| `src/client/chat.tsx`, `chat.css` | The team chat: bubbles and cards, the mention picker that turns a choice into the structured `at` list, each superagent's live status, and the composer |
| `src/client/group-chat.tsx`, `group-chat.css` | The full-height group chat workspace, separate from the settings panel, with its return breadcrumb and inspector dock |
| `src/client/pending-request-card.tsx` | The inline process-request cards: a structured question (radio, checkbox, custom answer), a permission or plan with a note, the child-job badge, the `http(s)`-only Workbench link, and the `already_decided` dismissal |
| `src/client/right-sidebar.tsx`, `right-sidebar.css` | The Muse-style conversation inspector: `任务 / 状态 / 记忆` tabs for group chats and 1:1 superagent Sessions, with a read-only handbook digest and A2A Workbench links |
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

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. The bundle's `cordis.patch.yml` inserts the three plugins, with Feishu disabled.

## Tests

| Test | Covers |
| --- | --- |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/team.spec.ts` | The team of superagents: registering identities and teams, the dispatch state machine, dependency ordering and cycles, routing messages to running turns, closing a round, and delegating to a worker |
| `tests/a2a-executor.spec.ts` | A2A job boundaries, the L2 to L1 mapping, session write-back, executor pinning, prompt rendering with `formatInput` and an inferred Mandate, the absolute-directory fallback, fail-closed target selection, resume reconciliation, prefixed `acpRoleId` resolution and team-report idempotency |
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
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs, the continue it sends to the running A2A job, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host and in-memory A2A gateway, through tools and HTTP |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for the main Session, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, a pause that holds an A2A launch or delivery, an effect retried after a transient gateway failure, a cancel that waits for the ending transaction, and the message each kind of Input renders |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/acp-mcp.spec.ts` | The Streamable HTTP MCP surface an external ACP superagent Session uses: the `oneagentsAcpMcp` provider (an active superagent's default or promoted Session is offered the endpoint; an ordinary Session, the person, a companion, a disabled superagent and an agent without HTTP MCP are not), the request fence (`405`, `403`, `401`, and access lost the moment a superagent is disabled or rebound), and the JSON-RPC loop on a running Runtime: `initialize`, a `202` notification, `ping`, `tools/list` with the same schemas the native Session registers, a real `superagent_team_message` that speaks as the superagent, a real `superagent_delegate` that files a Ticket and reaches the gateway with the promoted Session as origin, `-32602` for an unknown tool, and an `isError` result for bad arguments |
| `tests/coach.spec.ts` | Coach tools: dual-key refusal, L2-before-L1 review, sending a ticket back, stop, escalate, the delegated-ticket tool guard, and direct delegation with prefixed `acpRoleId` |
| `tests/gateway-manifest.spec.ts` | Coach gateway manifest: the eight live methods, a renamed method or parameter refused before `/invoke`, manifest fallback, and typed return values |
| `tests/companion.spec.ts` | Companion session ids, the norms prompt and its hot override, superagent persona attributes, and that the companion is not a superagent or an all-hands member |
| `tests/memory-tools.spec.ts` | The cross-store memory search tools: Bob and a specialist may call them, and a specialist's inherited allow-list is exactly those two |
| `tests/missing-tool-recovery.spec.ts` | A missing-tool stop queues at most two corrections for master, superagent, and companion Sessions, and does not loop; the composed superagent prompt carries the warning once |
| `tests/panel-roster.spec.tsx` | The sidebar tree: companion and worker rows, archive and unarchive, title tooltips and the initial-load skeleton |
| `tests/promote-superagent.spec.ts`, `tests/promote-superagent.spec.tsx` | Forking an ordinary Session into a business superagent: the `Superagent.sessionId` rules (uniqueness, reserved prefixes, the person), `POST superagents/promote` in `fork` and `bind` mode, validation that short-circuits before `fork()` so no orphan Session is created, the inherited project directory, and the whole chain that then addresses the new Session — `TeamMessageDelivery`, `SuperagentRunnerImpl`, `workerParentSessionId` and the roster the panel reads — plus, in the jsdom half, the panel's fork offer and the full inspector a promoted `session-<uuid>` opens |
| `tests/group-chat.spec.tsx` | The dedicated Group Chat workspace: localized composer hint and active send state |
| `tests/wave1-ui.spec.ts` | Wave 1 CSS geometry, AA contrast tokens and localized headings, empty states and confirmation copy |
| `tests/wave2-views.spec.ts` | Wave 2 ticket briefs, A2A delegation metadata and the local/A2A executor load split |
| `tests/wave2-error-localization.spec.ts` | Localized host and gateway error phrases with an actionable hint and a folded raw original |
| `tests/right-sidebar.spec.tsx` | The three inspector tabs in group and specialist modes, handbook and outcomes, and the A2A Workbench URL helper |
| `tests/wave2-ui.spec.tsx` | A2A worker routing, a released local Session, the roster filter and state shapes, the group-chat breadcrumb and inspector mounts, and the grouped Team/prompt sections |
| `tests/wave3-visual-system.spec.tsx` | Wave 3 design tokens for light and DSH dark modes, accent discipline, color+shape status encoding, the glossary legend and two-column grid, keyboard-navigable in-flow search results, anti-jitter widths and the unified card language |
| `tests/pr16-5-premain-polish.spec.tsx` | Pre-main QA polish: overflow-safe inspector labels and team-card paths, the guide-chain session takeover with native quick actions, narrow group-chat backdrop and Escape dismissal, contrast-token fixes, localized read-only probe errors, and the zero-result search ARIA guard |
| `tests/pr22-stage1-contract.spec.ts` | The PR 22 Stage 1 dual-track contract: `superagent_delegate`'s fail-closed `sandbox_mode` (including a delegation that passes only that field), `atomic_task_id` kept apart from the team `task_id`, `skill_pack` saved on the mandate, the three fields forwarded only inside `execution_submit.input`, the pure `parseExecutionOutcome` sanitizer with its clips, caps and non-`http(s)` scheme drop, the hard invariant that never surfaces a suggested next step for a failed or unfinished execution, `reconcile` outcome persistence beside a pure L0 mirror, the quiet poll that neither re-emits a Report nor strips its Stage 1 suffix, the attempt binding that clears a prior job's or attempt's outcome, the Coach's compact receipt, and the Ticket and roster projections |
| `tests/pr22-stage1-ui.spec.tsx` | The Stage 1 panel surfaces in both languages: the compact atomic task receipt section with its gate, checks, rubric, safe artifact links and read-only suggestions, the suggestions hidden on FAIL, and the read-only / atomic task / gate badges in the inspector rows |
| `tests/pr23-ask-user-question.spec.ts` | PR 23 §5.4: the `parsePendingProcessRequests` sanitizer (singular and array forms, multi-hop child job, closed-status filtering, explicit `[]` versus a quiet poll, caps and clips), the `Ticket.attention` blind-spot fix, the executor's stored requests, the bidirectional Workbench dismissal that returns the stage to `working`, `Engine.resolveProcessRequest`, the Coach human-only fence for `question` (by id and final accept) with `pending_requests` on inspect, the mirror `pending_approval_id` fence and its inspect placeholder (blocking the final accept, still allowing a `permission` by id, and yielding to an explicit empty `execution_get`), the `:3082` route's same-origin fence, strict body, kind-narrowed outcomes and `sourceJobId` anti-spoofing, the exact Workbench URL and `decidedBy: { kind: 'person' }` contract with optional bearer token and `already_decided` idempotence, `teamDetail.pendingRequests`, and the PR 22 fallback `attempt_id` residual |
| `tests/pr23-ask-user-question-ui.spec.tsx` | The inline process-request UI in both languages: a single-select question with its child-job badge and dual-entry Workbench link, a multi-select question with a free-text answer, permission approve/reject with a note, the `already_decided` notice, the mirror-only approval banner, the group-chat dock, and the inspector's `待回答` / `待审批` badges |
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
| `tests/mcp.spec.ts` | The MCP server and its HTTP client against the management API |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx`, `panel-team.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/dual-eval-reviews.spec.ts`, `tests/dual-eval-intake.spec.ts`, `tests/panel-dual-eval.spec.tsx` | The two evaluation tracks: the delivery review projection and `GET reviews`, intake routing to a Business Lead through Policy and the intake tools (including replay and non-accept refusals), and the dual-track panel with routing badges and the rule routing dropdown, including stale bindings |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |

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
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 record migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases. A database of a newer version refuses to start; `src/app/migration.ts` upgrades a database of the pre-release schema 10 once, at start, and refuses an older one.

## Model-facing interfaces

### Main Session tools

The main Session has 14 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session also has DeepSeek Harness's `skill`, `bash`, `read`, `read_image`, `job_output`, `job_list` and `job_kill`. Avoiding code reads is a prompt rule, not a tool restriction.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`). Shell commands and job waits return after 5 seconds. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `SUPERAGENT_PRESET` for a specialist Session.

The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor reporting

Every Executor runs remotely: `A2AExecutor` (`src/executor/a2a.ts`) submits each Assignment to the 1ACP `a2a-gateway` at `A2A_GATEWAY_URL`, continues the running job with each Input, and reads that job's snapshot back. No local Executor Session or worktree is created: what the remote agent reads, it reads with the tools of its own target, and everything it reports returns as the job's result instead of a tool call.

A launch prompt is the Assignment's source Trigger or Input as the host renders it, with `mandateInstructions` in `src/executor/messages.ts` adding an inferred mandate's limits and `delegationPrompt` appending the mode, checks and outputs. Later Inputs continue the same job as `execution_continue` prompts.

This plugin decorates three kinds of Session: the main Session, with the routing tools listed above; a superagent's, with the team, delegation and coach tools in `src/app/tools/superagent.ts` and `src/app/tools/coach.ts`; and a companion's, restricted to the read-only set in `src/app/sessions.ts`. An Executor is none of them: its target runs the agent remotely, and this host registers no tools for it.

Reporting is the job's result, not a tool call. `mapExecutionToReport` maps the snapshot's `status`, `review_status`, `escalated`, `requires_user_action` and `summary` onto one report state, `progress`, `waiting`, `ready`, `blocked`, `failed` or `dropped`, and the host records it as the Assignment's Report and relays it to the main Session through `reportRelay` in `src/app/notices.ts`. A team Ticket's report wakes its delegating specialist instead, and a closed or paused team falls back to the main Session. When the gateway sends no `summary`, the mapped state supplies a fixed sentence.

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
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
