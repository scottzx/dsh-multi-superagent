/** Standard JSON-RPC 2.0 MCP server exposing dsh-superagent's 6 communication tools over stdio. */
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import { SuperagentApiClient, SuperagentApiError } from './client.ts'

const SERVER_INFO = { name: 'dsh-superagent-comms', version: '0.1.0' } as const
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

interface ToolEntry {
  readonly definition: McpToolDefinition
  readonly run: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

const NonEmpty = (max: number) => z.string().trim().min(1).max(max)
const IdSchema = NonEmpty(200)

const ListAgentsSchema = z.object({
  include_disabled: z.boolean().optional(),
}).strict()

const ListGroupsSchema = z.object({
  include_closed: z.boolean().optional(),
}).strict()

const NotifySchema = z.object({
  source: NonEmpty(160),
  event_id: NonEmpty(240),
  summary: NonEmpty(4000),
  mode: z.enum(['auto', 'direct', 'group']).optional(),
  at: z.array(IdSchema).max(5).optional(),
  team_id: IdSchema.optional(),
  event_type: NonEmpty(160).optional(),
  fallback: z.boolean().optional(),
  task_id: IdSchema.optional(),
  trigger_id: IdSchema.optional(),
  reply_to: IdSchema.optional(),
}).strict()

const SendGroupMessageSchema = z.object({
  team_id: IdSchema,
  text: NonEmpty(4000),
  at: z.array(IdSchema).max(5).optional(),
  reply_to: IdSchema.optional(),
}).strict()

const ReadGroupSchema = z.object({
  team_id: IdSchema,
  after: NonEmpty(100).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  messages_only: z.boolean().optional(),
}).strict()

const ReadDirectSchema = z.object({
  superagent_id: IdSchema,
  after: NonEmpty(100).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict()

function formatError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return `Invalid parameters: ${error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`
  }
  if (error instanceof SuperagentApiError) {
    return error.code ? `${error.message} (code: ${error.code})` : error.message
  }
  return error instanceof Error ? error.message : String(error)
}

function buildTools(client: SuperagentApiClient): Map<string, ToolEntry> {
  const entries: ToolEntry[] = [
    {
      definition: {
        name: 'superagent_list_agents',
        description: '列出所有可用的 SuperAgent 智能体成员（含 id、名称、角色、能力标签、工作目录、停用状态）以及服务运行健康状态。给智能体发私信或 @ 成员前先调用本工具确认真实 superagent_id。List available SuperAgent members and runtime health.',
        inputSchema: {
          type: 'object',
          properties: {
            include_disabled: {
              type: 'boolean',
              description: '是否包含已停用的 specialist，默认 false。',
            },
          },
          additionalProperties: false,
        },
      },
      run: async raw => {
        const args = ListAgentsSchema.parse(raw)
        const state = await client.state()
        const superagents = args.include_disabled
          ? state.superagents
          : state.superagents.filter(item => !item.disabled)
        return {
          master_id: state.masterId,
          paused: state.paused,
          health: state.health,
          superagents,
        }
      },
    },
    {
      definition: {
        name: 'superagent_list_groups',
        description: '列出 SuperAgent 的群聊列表（含 team_id、名称、成员、群主 leadId、是否纯智能体旁观群 observerOnly、是否暂停 paused 及任务统计）。在群里发言或读群消息前先调用本工具确认真实 team_id。List SuperAgent group conversations.',
        inputSchema: {
          type: 'object',
          properties: {
            include_closed: {
              type: 'boolean',
              description: '是否包含已解散/关闭的历史群聊，默认 false。',
            },
          },
          additionalProperties: false,
        },
      },
      run: async raw => {
        const args = ListGroupsSchema.parse(raw)
        const list = await client.teams()
        const teams = args.include_closed ? list.teams : list.teams.filter(team => !team.closed)
        return { teams }
      },
    },
    {
      definition: {
        name: 'superagent_notify',
        description: '向 SuperAgent 投递私聊优先消息或外部事件通知（对应 POST /orchestrator/api/events/notify）。默认 mode=auto：未指定 team_id 且 at 为单个有效 specialist 时优先投递到其原生 1:1 私聊会话（superagent-<id>）；指定 team_id、mode=group、多人 at 或触发回退时投递到群聊或 all-hands。通过 source + event_id 幂等去重。Deliver a direct-first notification or message to a SuperAgent specialist or group.',
        inputSchema: {
          type: 'object',
          properties: {
            source: { type: 'string', description: '事件或调用来源标识（如 dreammate、calendar、ci、workflow）。' },
            event_id: { type: 'string', description: '同一 source 下的唯一幂等事件 ID；重复发送相同 source+event_id 会去重不重复唤醒。' },
            summary: { type: 'string', description: '发送给智能体的消息或事件摘要内容（1-4000 字符）。' },
            mode: { type: 'string', enum: ['auto', 'direct', 'group'], description: '投递模式：auto（默认，单目标优先 1:1 私聊）、direct（强制私聊）、group（走群聊）。' },
            at: { type: 'array', items: { type: 'string' }, maxItems: 5, description: '目标 specialist id 列表（最多 5 个，例如 ["alice"]）。' },
            team_id: { type: 'string', description: '显式指定目标群聊 team_id（指定后走群聊通道）。' },
            event_type: { type: 'string', description: '可选事件类型标签（如 task.reminder、build.failed）。' },
            fallback: { type: 'boolean', description: '未命中首选目标时是否允许回退到 all-hands，默认 true；false 则严格报错。' },
            task_id: { type: 'string', description: '可选关联任务 ID。' },
            trigger_id: { type: 'string', description: '可选关联触发器 ID。' },
            reply_to: { type: 'string', description: '可选回复的消息 ID（群聊模式生效）。' },
          },
          required: ['source', 'event_id', 'summary'],
          additionalProperties: false,
        },
      },
      run: async raw => {
        const args = NotifySchema.parse(raw)
        return await client.notify(args) as unknown as Record<string, unknown>
      },
    },
    {
      definition: {
        name: 'superagent_send_group_message',
        description: '以用户身份向指定 SuperAgent 群聊发送消息（对应 POST /orchestrator/api/teams/:id/message）。仅列入 at 的 specialist 会被唤醒回复；observerOnly 纯智能体旁观群不允许人类发言。Post a message into a specific SuperAgent group chat.',
        inputSchema: {
          type: 'object',
          properties: {
            team_id: { type: 'string', description: '目标群聊 ID（如 all-hands 或具体业务群 team_id）。' },
            text: { type: 'string', description: '发送的消息正文（1-4000 字符）。' },
            at: { type: 'array', items: { type: 'string' }, maxItems: 5, description: '可选要唤醒的 specialist id 列表（最多 5 个）；不传则仅记录不唤醒。' },
            reply_to: { type: 'string', description: '可选被回复的群消息 ID。' },
          },
          required: ['team_id', 'text'],
          additionalProperties: false,
        },
      },
      run: async raw => {
        const args = SendGroupMessageSchema.parse(raw)
        const result = await client.sendGroupMessage(args.team_id, {
          text: args.text,
          ...args.at ? { at: args.at } : {},
          ...args.reply_to ? { reply_to: args.reply_to } : {},
        })
        return { team_id: args.team_id, ...result }
      },
    },
    {
      definition: {
        name: 'superagent_read_group',
        description: '读取指定 SuperAgent 群聊的完整状态（群信息、成员在线/排队状态、任务与消息）或按 after 游标增量拉取最新群消息。Read a SuperAgent group state or pull incremental group messages.',
        inputSchema: {
          type: 'object',
          properties: {
            team_id: { type: 'string', description: '要读取的群聊 ID。' },
            after: { type: 'string', description: '可选 ISO 时间戳游标，仅返回晚于该时间的增量消息。' },
            limit: { type: 'integer', minimum: 1, maximum: 500, description: '返回消息条数上限（1-500）。' },
            messages_only: { type: 'boolean', description: '设为 true 时仅返回消息列表（增量接口），不返回群元信息与任务。' },
          },
          required: ['team_id'],
          additionalProperties: false,
        },
      },
      run: async raw => {
        const args = ReadGroupSchema.parse(raw)
        if (args.messages_only || args.after !== undefined) {
          const res = await client.teamMessages(args.team_id, {
            ...args.after ? { after: args.after } : {},
            ...args.limit !== undefined ? { limit: args.limit } : {},
          })
          return { team_id: args.team_id, messages: res.messages }
        }
        const detail = await client.teamDetail(args.team_id)
        const messages = args.limit !== undefined ? detail.messages.slice(-args.limit) : detail.messages
        return {
          team: detail.team,
          tasks: detail.tasks,
          statuses: detail.statuses,
          messages,
        }
      },
    },
    {
      definition: {
        name: 'superagent_read_direct',
        description: '读取指定 specialist 原生 1:1 私聊会话（superagent-<id>）的近期消息与实时运行状态（idle / working / offline），用于查看通过 superagent_notify 投递私信后的智能体回复。Read recent messages and status from a specialist 1:1 direct session.',
        inputSchema: {
          type: 'object',
          properties: {
            superagent_id: { type: 'string', description: 'specialist ID（例如 alice、pm-dsh-superagent），不支持 human（me）。' },
            after: { type: 'string', description: '可选 ISO 时间戳游标，仅返回晚于该时间的消息。' },
            limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回消息条数上限（1-200，默认 50）。' },
          },
          required: ['superagent_id'],
          additionalProperties: false,
        },
      },
      run: async raw => {
        const args = ReadDirectSchema.parse(raw)
        const res = await client.directMessages(args.superagent_id, {
          ...args.after ? { after: args.after } : {},
          ...args.limit !== undefined ? { limit: args.limit } : {},
        })
        return {
          superagent_id: res.superagentId,
          session_id: res.sessionId,
          status: res.status,
          messages: res.messages,
        }
      },
    },
  ]
  return new Map(entries.map(entry => [entry.definition.name, entry]))
}

/**
 * JSON-RPC 2.0 MCP server bridging `dreammate-node` (and any standard stdio MCP client) to `dsh-superagent`'s
 * loopback communication APIs without adding external MCP SDK runtime dependencies.
 */
export class SuperagentCommsMcp {
  private readonly tools: Map<string, ToolEntry>

  constructor(client: SuperagentApiClient) {
    this.tools = buildTools(client)
  }

  /** Returns the advertised MCP tool definitions. */
  listTools(): McpToolDefinition[] {
    return [...this.tools.values()].map(entry => entry.definition)
  }

  /** Processes one decoded JSON-RPC message and returns a response object, or `null` for notifications. */
  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const req = raw as Partial<JsonRpcRequest>
    const hasId = req.id !== undefined
    const id = req.id ?? null
    if (typeof req.method !== 'string') {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method' } } : null
    }
    if (req.method.startsWith('notifications/')) {
      return null
    }
    if (req.method === 'initialize') {
      const requested = typeof req.params?.protocolVersion === 'string' && req.params.protocolVersion.trim()
        ? req.params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      }
    }
    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }
    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: this.listTools() } }
    }
    if (req.method === 'tools/call') {
      const name = typeof req.params?.name === 'string' ? req.params.name : ''
      const args = req.params?.arguments
      const entry = this.tools.get(name)
      if (!entry) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] },
        }
      }
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: 'Tool arguments must be a JSON object' }] },
        }
      }
      try {
        const data = await entry.run((args as Record<string, unknown> | undefined) ?? {})
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          },
        }
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: formatError(error) }],
          },
        }
      }
    }
    if (!hasId) return null
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } }
  }

  /** Serves newline-delimited JSON-RPC 2.0 over `input`/`output` stdio streams until `input` closes. */
  runStdio(input: Readable, output: Writable): Promise<void> {
    return new Promise(resolve => {
      const rl = createInterface({ input, crlfDelay: Infinity })
      const inflight = new Set<Promise<void>>()
      let closed = false
      const finish = () => { if (closed && inflight.size === 0) resolve() }
      const write = (response: JsonRpcResponse) => {
        if (!output.writableEnded) output.write(`${JSON.stringify(response)}\n`)
      }
      rl.on('line', line => {
        const trimmed = line.trim()
        if (!trimmed) return
        let decoded: unknown
        try {
          decoded = JSON.parse(trimmed)
        } catch {
          write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }
        const job = this.handleMessage(decoded).then(response => {
          if (response) write(response)
        }).catch(error => {
          const id = decoded && typeof decoded === 'object' && 'id' in decoded ? (decoded as JsonRpcRequest).id ?? null : null
          write({ jsonrpc: '2.0', id, error: { code: -32603, message: formatError(error) } })
        }).finally(() => {
          inflight.delete(job)
          finish()
        })
        inflight.add(job)
      })
      rl.on('close', () => {
        closed = true
        finish()
      })
    })
  }
}
