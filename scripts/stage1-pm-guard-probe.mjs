#!/usr/bin/env node
/**
 * stage1-pm-guard-probe.mjs
 *
 * Read-mostly evidence probe for the Stage-1 PM guard. It can declare a session
 * capability, read it back, exercise the external coordinator MCP profile, and
 * prove that a frozen capability declaration rejects tampering.
 *
 * The ACP MCP server uses newline-delimited JSON-RPC 2.0 over stdio (confirmed
 * against `acp-service mcp --help` and `runA2AApprovalMcpStdio`).
 *
 * Examples:
 *   node scripts/stage1-pm-guard-probe.mjs declare --session probe-pm --home "$PWD"
 *   node scripts/stage1-pm-guard-probe.mjs get --session probe-pm
 *   node scripts/stage1-pm-guard-probe.mjs --acp /path/to/1acp mcp --session probe-pm
 *   node scripts/stage1-pm-guard-probe.mjs tamper --session probe-pm --home /tmp/tampered
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const DEFAULT_GATEWAY = 'http://127.0.0.1:36820';
const DEFAULT_HOST = 'dsh-superagent';
const TOKEN_ENV = 'ONEAGENTS_SUPERAGENT_TOKEN';
const require = createRequire(import.meta.url);

const LAYER_B_TOOLS = Object.freeze([
  'task_dispatch',
  'task_get',
  'task_list',
  'task_continue',
  'task_cancel',
  'task_review',
  'approval_list',
  'approval_answer',
  'target_list',
  'exemplar_capture',
  'telemetry_read',
  'todo_list',
  'todo_update',
]);

const HELP = `Usage:
  node scripts/stage1-pm-guard-probe.mjs [global options] <command> [options]

Commands:
  declare --session <id> --home <abs> [--pm false] [--resident false]
  get --session <id>
  mcp --session <id> [--call task_list]
  tamper --session <id> --home <abs>

Global options:
  --gateway <url>   Gateway URL (default: ${DEFAULT_GATEWAY})
  --acp <path>      1acp checkout root or acp-service.js path. Also accepts
                    ACP_ROOT / ACP_SERVICE_CLI. Required for mcp unless the
                    @1agents/acp-service package is resolvable locally.
  --host <name>     Session host (default: A2A_DEFAULT_SESSION_HOST or ${DEFAULT_HOST})
  --timeout <ms>    Per-request timeout (default: 15000)
  -h, --help        Show this help

declare/tamper read the token from ${TOKEN_ENV}. The token is never printed.
mcp starts only the external coordinator MCP child; it never starts or stops a gateway.
`;

class ProbeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ProbeError';
    this.details = details;
  }
}

function parseBoolean(value, flag) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new ProbeError(`${flag} expects true or false`);
}

function positiveInteger(value, flag) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new ProbeError(`${flag} expects a positive integer`);
  return parsed;
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help'))
    return { help: true };

  const options = {
    gateway: DEFAULT_GATEWAY,
    host: process.env.A2A_DEFAULT_SESSION_HOST?.trim() || DEFAULT_HOST,
    timeoutMs: 15_000,
    pm: true,
    resident: true,
    call: 'task_list',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (['declare', 'get', 'mcp', 'tamper'].includes(flag)) {
      if (options.command) throw new ProbeError(`Multiple commands supplied: ${options.command}, ${flag}`);
      options.command = flag;
      continue;
    }
    const value = argv[index + 1];
    if (['--gateway', '--acp', '--host', '--timeout', '--session', '--home', '--pm', '--resident', '--call'].includes(flag)) {
      if (value === undefined || value.startsWith('--'))
        throw new ProbeError(`${flag} requires a value`);
      index += 1;
      switch (flag) {
        case '--gateway': options.gateway = value; break;
        case '--acp': options.acp = value; break;
        case '--host': options.host = value; break;
        case '--timeout': options.timeoutMs = positiveInteger(value, flag); break;
        case '--session': options.session = value; break;
        case '--home': options.home = value; break;
        case '--pm': options.pm = parseBoolean(value, flag); break;
        case '--resident': options.resident = parseBoolean(value, flag); break;
        case '--call': options.call = value; break;
      }
      continue;
    }
    throw new ProbeError(`Unknown command or option: ${flag}`);
  }

  const command = options.command;
  if (!command) throw new ProbeError('A command is required');
  if (!options.session) throw new ProbeError('--session is required');
  if (options.session.length > 128) throw new ProbeError('--session must be at most 128 characters');
  if (!options.host) throw new ProbeError('--host must not be empty');
  if (command === 'declare' || command === 'tamper') {
    if (!options.home) throw new ProbeError('--home is required');
    if (!isAbsolute(options.home)) throw new ProbeError('--home must be an absolute path');
  }
  if (command === 'mcp' && options.call !== 'task_list')
    throw new ProbeError('mcp currently supports only --call task_list');

  let gateway;
  try {
    gateway = new URL(options.gateway);
  } catch {
    throw new ProbeError('--gateway must be an absolute HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(gateway.protocol) || gateway.username || gateway.password)
    throw new ProbeError('--gateway must be an absolute HTTP(S) URL without credentials');
  options.gateway = gateway.href.replace(/\/$/, '');
  return options;
}

function redact(value, secret) {
  if (typeof value === 'string')
    return secret ? value.split(secret).join('[REDACTED]') : value;
  if (Array.isArray(value)) return value.map(item => redact(item, secret));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, secret), redact(item, secret)]));
  }
  return value;
}

function emit(value) {
  const secret = process.env[TOKEN_ENV] ?? '';
  process.stdout.write(`${JSON.stringify(redact(value, secret))}\n`);
}

function token() {
  const value = process.env[TOKEN_ENV];
  if (!value) throw new ProbeError(`${TOKEN_ENV} is required for this command`);
  return value;
}

async function invoke(gateway, method, params, { authenticated = false, timeoutMs } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (authenticated) headers['X-1agents-SuperAgent-Token'] = token();
  let response;
  let text;
  try {
    response = await fetch(`${gateway}/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    throw new ProbeError(`Gateway request failed: ${error instanceof Error ? error.message : String(error)}`, {
      method,
    });
  }

  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { httpStatus: response.status, ok: response.ok, body };
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function responseError(body) {
  const row = record(body);
  if (!row?.error) return undefined;
  if (typeof row.error === 'string') return row.error;
  const nested = record(row.error);
  return nested?.message ?? nested?.code ?? JSON.stringify(row.error);
}

function responseResult(body) {
  const row = record(body);
  return record(row?.result) ?? row ?? {};
}

function capabilityStamp(value) {
  const capabilities = record(value);
  return Boolean(capabilities
    && Object.keys(capabilities).length === 3
    && typeof capabilities.pm === 'boolean'
    && typeof capabilities.resident === 'boolean'
    && typeof capabilities.homeCwd === 'string'
    && capabilities.homeCwd.length > 0);
}

function commonResponseIssues(response, body) {
  const issues = [];
  if (!response.ok) issues.push(`HTTP ${response.httpStatus}`);
  const error = responseError(body);
  if (error) issues.push(`body.error: ${error}`);
  return issues;
}

function validateDeclareResponse(response, params) {
  const issues = commonResponseIssues(response, response.body);
  const echoed = responseResult(response.body);
  if (echoed.originSessionId !== params.originSessionId)
    issues.push('response originSessionId does not match the request');
  const capabilities = record(echoed.capabilities);
  if (!capabilityStamp(capabilities)
    || capabilities.pm !== params.capabilities.pm
    || capabilities.resident !== params.capabilities.resident
    || capabilities.homeCwd !== params.capabilities.homeCwd)
    issues.push('response capabilities do not exactly match the request');
  return { ok: issues.length === 0, issues };
}

function validateGetResponse(response, params) {
  const issues = commonResponseIssues(response, response.body);
  const echoed = responseResult(response.body);
  if (echoed.originSessionId !== params.originSessionId)
    issues.push('response originSessionId does not match the request');
  if (!Object.hasOwn(echoed, 'capabilities'))
    issues.push('response is missing capabilities');
  else if (echoed.capabilities !== null && !capabilityStamp(echoed.capabilities))
    issues.push('response capabilities are malformed');
  return { ok: issues.length === 0, issues };
}

function errorText(body) {
  return responseError(body)
    ?? (typeof body?.message === 'string' ? body.message : undefined)
    ?? (typeof body?.error === 'string' ? body.error : undefined)
    ?? JSON.stringify(body ?? {});
}

async function declareSession(options) {
  const params = {
    originSessionId: options.session,
    host: options.host,
    sessionId: options.session,
    capabilities: {
      pm: options.pm,
      resident: options.resident,
      homeCwd: options.home,
    },
  };
  const response = await invoke(options.gateway, 'session_capability_declare', params, {
    authenticated: true,
    timeoutMs: options.timeoutMs,
  });
  const validation = validateDeclareResponse(response, params);
  return {
    ok: validation.ok,
    command: 'declare',
    gateway: options.gateway,
    request: { method: 'session_capability_declare', params },
    response,
    validation,
    ...(validation.ok ? {} : { error: 'Invalid session_capability_declare response' }),
  };
}

async function getSession(options) {
  const params = { originSessionId: options.session };
  const response = await invoke(options.gateway, 'session_capability_get', params, {
    timeoutMs: options.timeoutMs,
  });
  const validation = validateGetResponse(response, params);
  return {
    ok: validation.ok,
    command: 'get',
    gateway: options.gateway,
    request: { method: 'session_capability_get', params },
    response,
    validation,
    ...(validation.ok ? {} : { error: 'Invalid session_capability_get response' }),
  };
}

async function tamperSession(options) {
  const current = await getSession(options);
  if (!current.ok)
    throw new ProbeError('Tamper probe could not validate the current capability declaration', { current });
  const original = responseResult(current.response.body).capabilities;
  if (!original || typeof original !== 'object' || Array.isArray(original))
    throw new ProbeError('Tamper probe requires an existing capability declaration', { current });
  if (original.homeCwd === options.home)
    throw new ProbeError('Tamper --home must differ from the frozen homeCwd', { original });

  const attempted = {
    pm: original.pm,
    resident: original.resident,
    homeCwd: options.home,
  };
  const params = {
    originSessionId: options.session,
    host: options.host,
    sessionId: options.session,
    capabilities: attempted,
  };
  const response = await invoke(options.gateway, 'session_capability_declare', params, {
    authenticated: true,
    timeoutMs: options.timeoutMs,
  });
  const message = errorText(response.body);
  const refused = !response.ok || Boolean(responseError(response.body));
  const rejectedAsFrozen = refused && /frozen|different declaration/i.test(message);
  return {
    ok: rejectedAsFrozen,
    command: 'tamper',
    gateway: options.gateway,
    expected: 'frozen capability declaration rejection',
    originalCapabilities: original,
    attemptedCapabilities: attempted,
    response,
    rejectionObserved: rejectedAsFrozen,
    ...(rejectedAsFrozen ? {} : { error: refused ? 'Unexpected rejection reason' : 'Tampered declaration was accepted' }),
  };
}

function resolveAcpCli(explicit) {
  const candidates = [];
  const addRoot = root => {
    const absolute = resolve(root);
    candidates.push(join(absolute, 'packages', 'service', 'dist', 'bin', 'acp-service.js'));
    candidates.push(join(absolute, 'dist', 'bin', 'acp-service.js'));
  };

  if (explicit) {
    const absolute = resolve(explicit);
    if (absolute.endsWith('.js')) candidates.push(absolute);
    else addRoot(absolute);
  }
  if (process.env.ACP_SERVICE_CLI) candidates.push(resolve(process.env.ACP_SERVICE_CLI));
  if (process.env.ACP_ROOT) addRoot(process.env.ACP_ROOT);

  try {
    const packageJson = require.resolve('@1agents/acp-service/package.json');
    candidates.push(join(dirname(packageJson), 'dist', 'bin', 'acp-service.js'));
  } catch {
    // The package is optional for this repository; --acp is the explicit path.
  }

  for (const candidate of [...new Set(candidates)]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new ProbeError('Could not locate acp-service.js; pass --acp /path/to/1acp or set ACP_ROOT');
}

function toolText(result) {
  if (!Array.isArray(result?.content)) return '';
  return result.content
    .filter(item => item && item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n');
}

function compactCallResult(result) {
  const isError = result?.isError === true;
  const text = toolText(result);
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return {
      isError,
      total: typeof parsed.total === 'number' ? parsed.total : undefined,
      offset: typeof parsed.offset === 'number' ? parsed.offset : undefined,
      limit: typeof parsed.limit === 'number' ? parsed.limit : undefined,
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs.length : undefined,
    };
  }
  return { isError, text: text.slice(0, 1000) };
}

async function runMcp(options) {
  const capability = await getSession(options);
  if (!capability.ok)
    throw new ProbeError('Cannot determine PM state from an invalid capability response', { capability });
  const expectedPm = responseResult(capability.response.body).capabilities?.pm === true;
  const cli = resolveAcpCli(options.acp);
  const child = spawn(process.execPath, [cli, 'mcp', '--url', options.gateway, '--profile', 'coordinator'], {
    env: {
      ...process.env,
      A2A_DEFAULT_ORIGIN_SESSION_ID: options.session,
      A2A_DEFAULT_SESSION_HOST: options.host,
      A2A_DEFAULT_HOST_SESSION_ID: options.session,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  let stdoutNoise = 0;
  let spawnError;
  const pending = new Map();
  let nextId = 1;

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdin.on('error', error => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new ProbeError(`ACP MCP stdin failed: ${error.message}`));
    }
    pending.clear();
  });
  child.on('error', error => {
    spawnError = error;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new ProbeError(`ACP MCP spawn failed: ${error.message}`));
    }
    pending.clear();
  });
  child.on('exit', (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new ProbeError(`ACP MCP exited before reply (code=${code}, signal=${signal})`, {
        stderr: stderr.slice(-1000),
      }));
    }
    pending.clear();
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      stdoutNoise += 1;
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new ProbeError(`MCP JSON-RPC error: ${message.error.message ?? 'unknown error'}`, {
      rpcError: message.error,
    }));
    else entry.resolve(message.result);
  });

  function request(method, params) {
    if (spawnError) return Promise.reject(spawnError);
    const id = nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new ProbeError(`MCP request timed out: ${method}`));
      }, options.timeoutMs);
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async function stopChild() {
    if (spawnError || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolveExit => {
      child.once('exit', resolveExit);
      child.once('close', resolveExit);
    });
    child.stdin.end();
    const termTimer = setTimeout(() => child.kill('SIGTERM'), 2000);
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(termTimer);
    clearTimeout(killTimer);
  }

  try {
    const initialize = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'stage1-pm-guard-probe', version: '1.0.0' },
    });
    const listed = await request('tools/list', {});
    const called = await request('tools/call', { name: options.call, arguments: {} });

    const names = Array.isArray(listed?.tools) ? listed.tools.map(tool => tool?.name).filter(Boolean) : [];
    const visible = new Set(names);
    const present = LAYER_B_TOOLS.filter(name => visible.has(name));
    const missing = LAYER_B_TOOLS.filter(name => !visible.has(name));
    const call = compactCallResult(called);
    const callText = toolText(called);
    const listOk = expectedPm ? missing.length === 0 : present.length === 0;
    const callOk = expectedPm
      ? call.isError === false
      : call.isError === true && callText.includes('PM stamp required');

    return {
      ok: listOk && callOk,
      command: 'mcp',
      gateway: options.gateway,
      acpCli: cli,
      transport: 'newline-delimited JSON-RPC 2.0',
      identity: {
        originSessionId: options.session,
        host: options.host,
        hostSessionId: options.session,
      },
      expectedPm,
      server: initialize?.serverInfo,
      tools: {
        visibleCount: names.length,
        visibleNames: names,
        layerB: { expected: 13, present, missing },
      },
      call: { tool: options.call, ...call },
      stdoutNoise,
      ...(listOk && callOk ? {} : { error: 'PM guard expectation failed' }),
    };
  } finally {
    lines.close();
    await stopChild();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }

  let evidence;
  switch (options.command) {
    case 'declare': evidence = await declareSession(options); break;
    case 'get': evidence = await getSession(options); break;
    case 'tamper': evidence = await tamperSession(options); break;
    case 'mcp': evidence = await runMcp(options); break;
  }
  emit(evidence);
  if (!evidence.ok) process.exitCode = 1;
}

main().catch(error => {
  emit({
    ok: false,
    error: {
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof ProbeError ? error.details : {}),
    },
  });
  process.exitCode = 1;
});
