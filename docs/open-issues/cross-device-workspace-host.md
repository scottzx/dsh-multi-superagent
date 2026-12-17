# Open Issue: Cross-Device Workspace Binding & Remote `host:<remote>` Execution

- **Status**: Open (Reserved Extension Slot)
- **Alignment**: 1ACP PR #156 (`host:<remote>` addressing)
- **Model Field**: `Superagent.host?: string` (validated against `/^host:[A-Za-z0-9_.-]+$/`)

## Current Behavior

- When `Superagent.host` is omitted, the resident superagent runs on the local DSH host and binds against local `ctx.workspaceRegistry` via `Superagent.workspaceId` (which resolves and validates its canonical local `directory`).
- `Superagent.host` is accepted, validated (`host:<remote>`), persisted in SQLite JSON, exposed via `GET /orchestrator/api/superagents`, `orchestrator_read superagents`, and surfaced in the resident's persona prompt.
- Cross-device workspace resolution, remote host reachability checks, and cross-device session dispatch are **not** implemented yet.

## Future Scope (Not Yet Implemented)

1. **Cross-Device Workspace Discovery**: Query remote DSH / 1ACP nodes (`host:<remote>`) to list remote project workspaces alongside local `ctx.workspaceRegistry` entries in `GET /orchestrator/api/workspaces` and `orchestrator_read workspaces`.
2. **Remote Host & Workspace Validation**: Verify that a specified `host:<remote>` target is online/authorized in the 1ACP mesh and that `workspaceId` exists on that target host rather than looking it up in local `ctx.workspaceRegistry`.
3. **Remote Resident Session Dispatch & Routing**: Provision, bind, wake, and route resident PM/specialist sessions and delegated workers on the target `host:<remote>` instead of only the local DSH host.
