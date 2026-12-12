# Stage-1 PM guard probe

`scripts/stage1-pm-guard-probe.mjs` collects compact JSON evidence for the Stage-1 PM guard without starting or stopping a gateway.

## Prerequisites

- Node.js 22.15 or newer.
- A running gateway. The default is `http://127.0.0.1:36820`; override it with `--gateway`.
- For `declare` and `tamper`, export `ONEAGENTS_SUPERAGENT_TOKEN`. The script never prints it.
- For `mcp`, pass the 1acp checkout with `--acp /path/to/1acp` (or set `ACP_ROOT`). A direct `acp-service.js` path and `ACP_SERVICE_CLI` are also accepted. The script invokes:

  ```sh
  node <ACP>/packages/service/dist/bin/acp-service.js mcp --url <gateway> --profile coordinator
  ```

  The ACP MCP transport is newline-delimited JSON-RPC 2.0. The script sets `A2A_DEFAULT_ORIGIN_SESSION_ID`, `A2A_DEFAULT_SESSION_HOST`, and `A2A_DEFAULT_HOST_SESSION_ID` for the child.

## Commands

```sh
# Declare a PM session. resident defaults to true.
node scripts/stage1-pm-guard-probe.mjs declare \
  --session probe-pm --home "$PWD"

# Declare a non-PM session.
node scripts/stage1-pm-guard-probe.mjs declare \
  --session probe-worker --home "$PWD" --pm false

# Read the persisted capability stamp.
node scripts/stage1-pm-guard-probe.mjs get --session probe-pm

# PM: all 13 Layer B tools are visible and task_list succeeds.
node scripts/stage1-pm-guard-probe.mjs --acp /path/to/1acp \
  mcp --session probe-pm --call task_list

# Non-PM: no Layer B tools are visible; task_list returns the PM-stamp error.
node scripts/stage1-pm-guard-probe.mjs --acp /path/to/1acp \
  mcp --session probe-worker --call task_list

# Attempt to replace the frozen homeCwd. Success means the expected rejection was observed.
node scripts/stage1-pm-guard-probe.mjs tamper \
  --session probe-pm --home /tmp/tampered-home
```

`--host` overrides the session host. It defaults to `A2A_DEFAULT_SESSION_HOST`, then `dsh-superagent`.

## Restart read-back

The probe never restarts a gateway. After the operator restarts it through the normal service workflow, rerun the same read command to collect persisted-stamp evidence:

```sh
node scripts/stage1-pm-guard-probe.mjs get --session probe-pm
```

`declare` and `get` fail closed on non-2xx responses, any truthy `body.error`, an `originSessionId` echo mismatch, or malformed capabilities. `declare` also requires the echoed `pm`, `resident`, and `homeCwd` values to match exactly, with no extra capability keys. A JSON-RPC-style `{ result: ... }` wrapper is accepted, matching the production WorkbenchClient behavior.

Each command emits one compact JSON object. Exit status is zero only when the expected evidence was observed. In particular, `tamper` exits zero only for the gateway's frozen-capability rejection, not for an arbitrary HTTP error.
