import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { Service } from '@1agents/dreammate-network'
import { COACH_GATEWAY_ORIGIN, HttpCoachGateway } from '../src/app/tools/coach.ts'
import {
  COACH_GATEWAY_METHODS, COACH_GATEWAY_SERVICE_ID, CoachContractError, DEFAULT_NODE_MANIFEST_URL,
  extractService, loadGatewayContract, validateJsonSchema, type Manifest,
} from '../src/app/tools/gateway-manifest.ts'

const origin = COACH_GATEWAY_ORIGIN
const actor = { kind: 'coach' as const, agent: 'pm', sessionId: 'superagent-pm' }

function coachService(): Service {
  const path = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/a2a-gateway-coach-methods.json')
  return structuredClone(JSON.parse(readFileSync(path, 'utf8')) as Service)
}
function nodeManifest(service: Service): Manifest {
  return { node_id: 'node', name: 'node', type: 'macos', services: [service] }
}
function props(service: Service, method: string): Record<string, unknown> {
  const properties = service.methods?.[method]?.parameters.properties
  if (!properties) throw new Error(`fixture ${method} has no properties`)
  return properties
}
function invokeCount(fetchImpl: ReturnType<typeof vi.fn>, url = `${origin}/invoke`): number {
  return fetchImpl.mock.calls.filter(call => String(call[0]) === url).length
}
async function contractError(run: Promise<unknown>): Promise<CoachContractError> {
  try { await run }
  catch (error) {
    if (error instanceof CoachContractError) return error
    throw error
  }
  throw new Error('expected a CoachContractError')
}

describe('JSON Schema subset', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'count', 'tags', 'flag', 'extra'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 4, pattern: '^[a-z]+$' },
      count: { type: 'integer', minimum: 1, maximum: 3 },
      tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: ['string', 'null'] } },
      flag: { type: 'boolean', const: true },
      mode: { enum: ['a', 'b'] },
      extra: { anyOf: [{ type: 'number' }, { type: 'null' }] },
      choice: { oneOf: [
        { type: 'object', required: ['form'], additionalProperties: false, properties: { form: { const: 'notice' } } },
        { type: 'object', required: ['form'], additionalProperties: false, properties: { form: { const: 'relay' } } },
      ] },
      bag: { type: 'object', propertyNames: { type: 'string', minLength: 1, maxLength: 8 }, additionalProperties: { type: 'integer' } },
    },
  } as Record<string, unknown>
  const ok = { name: 'ab', count: 2, tags: ['x', null], flag: true, extra: null, choice: { form: 'notice' }, bag: { n: 1 } }

  it('accepts the keywords the live gateway uses and names the failing path', () => {
    expect(validateJsonSchema(schema, ok)).toEqual([])
    expect(validateJsonSchema(schema, { ...ok, name: 'Ab' }).join('\n')).toContain('$.name')
    expect(validateJsonSchema(schema, { ...ok, count: 1.5 }).join('\n')).toContain('$.count must be integer')
    expect(validateJsonSchema(schema, { ...ok, count: 0 }).join('\n')).toContain('$.count must be >= 1')
    expect(validateJsonSchema(schema, { ...ok, tags: [] }).join('\n')).toContain('$.tags')
    expect(validateJsonSchema(schema, { ...ok, tags: ['x', 'y', 'z'] }).join('\n')).toContain('$.tags')
    expect(validateJsonSchema(schema, { ...ok, tags: [1] }).join('\n')).toContain('$.tags[0]')
    expect(validateJsonSchema(schema, { ...ok, flag: false }).join('\n')).toContain('$.flag')
    expect(validateJsonSchema(schema, { ...ok, mode: 'c' }).join('\n')).toContain('$.mode')
    expect(validateJsonSchema(schema, { ...ok, extra: 'no' }).join('\n')).toContain('$.extra')
    expect(validateJsonSchema(schema, { ...ok, choice: { form: 'other' } }).join('\n')).toContain('$.choice')
    expect(validateJsonSchema(schema, { ...ok, bag: { '': 1 } }).join('\n')).toMatch(/\$\.bag\[/)
    expect(validateJsonSchema(schema, { ...ok, bag: { n: 'x' } }).join('\n')).toContain('$.bag.n')
    expect(validateJsonSchema(schema, { ...ok, bogus: true }).join('\n')).toContain('$.bogus is not allowed')
    expect(validateJsonSchema(schema, {})).toEqual(expect.arrayContaining([
      '$.name is required', '$.count is required', '$.tags is required', '$.flag is required', '$.extra is required',
    ]))
  })

  it('accepts a boolean schema without treating true as an object', () => {
    expect(validateJsonSchema(true, { any: 'value' })).toEqual([])
    expect(validateJsonSchema(true, false, '$.flag')).toEqual([])
    expect(validateJsonSchema(false, { any: 'value' })).toEqual(['$ is not allowed'])
    expect(validateJsonSchema(false, 1, '$.extra')).toEqual(['$.extra is not allowed'])
  })
})

describe('extractService', () => {
  it('reads a node manifest or a single service and rejects a parameters schema that is not type object', () => {
    const service = coachService()
    expect(extractService(nodeManifest(service), COACH_GATEWAY_SERVICE_ID).id).toBe('a2a-gateway')
    expect(extractService({ services: [service] }, COACH_GATEWAY_SERVICE_ID).id).toBe('a2a-gateway')
    expect(extractService(service, COACH_GATEWAY_SERVICE_ID).methods?.execution_get?.parameters.type).toBe('object')
    expect(() => extractService({ services: [] }, COACH_GATEWAY_SERVICE_ID)).toThrow(expect.objectContaining({ code: 'SERVICE_NOT_FOUND' }))
    expect(() => extractService({ id: 'other' }, COACH_GATEWAY_SERVICE_ID)).toThrow(expect.objectContaining({ code: 'SERVICE_NOT_FOUND' }))
    expect(() => extractService(null, COACH_GATEWAY_SERVICE_ID)).toThrow(expect.objectContaining({ code: 'INVALID_MANIFEST' }))
    for (const parameters of [{}, { foo: 1 }, { type: 'string' }]) {
      const broken = coachService()
      Object.assign(broken.methods!.execution_cancel!, { parameters })
      expect(() => extractService(broken, COACH_GATEWAY_SERVICE_ID)).toThrow(expect.objectContaining({ code: 'INVALID_MANIFEST', method: 'execution_cancel' }))
    }
  })
})

describe('HttpCoachGateway manifest contract', () => {
  function gateway(service: Service, fetchImpl: typeof fetch) {
    return new HttpCoachGateway(origin, fetchImpl, { manifest: nodeManifest(service) })
  }
  function okFetch() {
    const seen: { method: string; params: Record<string, unknown> }[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> })
      return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    })
    return { seen, fetchImpl }
  }

  it('lets all eight coach methods through the live schemas and then posts /invoke', async () => {
    const { seen, fetchImpl } = okFetch()
    const client = gateway(coachService(), fetchImpl as unknown as typeof fetch)
    await client.executionGet('job-1', 'superagent-pm')
    await client.approvalsList('job-1', 'superagent-pm')
    await client.ticketGet('job-1', 'superagent-pm')
    await client.processAnswer({ jobId: 'job-1', approvalId: 'prc-1', outcome: 'approved', agent: 'pm', originSessionId: 'superagent-pm', stopTask: true, note: 'ok' })
    await client.executionReview({ originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1', reviewStatus: 'accepted', decidedBy: actor, note: 'ok' })
    await client.executionContinue({ jobId: 'job-1', originSessionId: 'superagent-pm', prompt: 'Cover the rail.', initiatedBy: actor })
    await client.executionCancel('job-1', 'superagent-pm')
    await client.sessionMessageSend({ originSessionId: 'superagent-pm', sessionId: 'superagent-companion-pm', text: 'note', deliveryMode: 'queue', summary: 'note', correlation: { ticket_id: 't1', job_id: 'job-1' } })
    expect(seen.map(call => call.method)).toEqual([...COACH_GATEWAY_METHODS])
    expect(invokeCount(fetchImpl)).toBe(8)
    expect(seen[0]?.params).toEqual({ originSessionId: 'superagent-pm', jobId: 'job-1', includeDelegationMirror: true })
    expect(seen[7]?.params).toMatchObject({ fromSessionId: 'superagent-pm', toSessionId: 'superagent-companion-pm', mode: 'queue', correlation: { ticket_id: 't1', job_id: 'job-1' } })
  })

  it('refuses a manifest that renames a required method before any /invoke', async () => {
    const service = coachService()
    const methods = service.methods!
    methods.execution_process_request_renamed = methods.execution_process_requests!
    delete methods.execution_process_requests
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const client = gateway(service, fetchImpl as unknown as typeof fetch)
    await expect(client.loadContract()).rejects.toBeInstanceOf(CoachContractError)
    await expect(client.loadContract()).rejects.toMatchObject({ code: 'UNKNOWN_METHOD' })
    await expect(client.approvalsList('job-1', 'superagent-pm')).rejects.toMatchObject({ code: 'UNKNOWN_METHOD' })
    expect(invokeCount(fetchImpl)).toBe(0)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects params that disagree with the manifest before /invoke', async () => {
    const renamed = coachService()
    const review = props(renamed, 'execution_review')
    review.review_status = review.reviewStatus
    delete review.reviewStatus
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const client = gateway(renamed, fetchImpl as unknown as typeof fetch)
    await expect(client.executionReview({
      originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1',
      reviewStatus: 'accepted', decidedBy: actor,
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS', method: 'execution_review' })
    const error = await contractError(client.executionReview({
      originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1',
      reviewStatus: 'accepted', decidedBy: actor,
    }))
    expect(error.issues?.join('\n')).toContain('$.reviewStatus')
    expect(invokeCount(fetchImpl)).toBe(0)

    const tightened = coachService()
    const mode = props(tightened, 'session_message_send').mode as { enum: string[] }
    mode.enum = ['steer']
    const correlation = props(tightened, 'session_message_send').correlation as { properties: Record<string, unknown> }
    delete correlation.properties.ticket_id
    const messageFetch = vi.fn(async () => new Response('{}', { status: 200 }))
    const messages = gateway(tightened, messageFetch as unknown as typeof fetch)
    const rejected = await contractError(messages.sessionMessageSend({
      originSessionId: 'superagent-pm', sessionId: 'superagent-companion-pm', text: 'note', deliveryMode: 'queue',
      correlation: { ticket_id: 't1', job_id: 'job-1' },
    }))
    expect(rejected.code).toBe('INVALID_PARAMS')
    expect(rejected.issues?.join('\n')).toContain('$.mode')
    expect(rejected.issues?.join('\n')).toContain('$.correlation.ticket_id')
    expect(invokeCount(messageFetch)).toBe(0)
  })

  it('does not load a method whose parameters omit type object', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    for (const parameters of [{}, { foo: 1 }]) {
      const service = coachService()
      Object.assign(service.methods!.ticket_get!, { parameters })
      const client = gateway(service, fetchImpl as unknown as typeof fetch)
      await expect(client.loadContract()).rejects.toMatchObject({ code: 'INVALID_MANIFEST' })
      await expect(client.ticketGet('job-1', 'superagent-pm')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('falls back from a 404 gateway manifest to the node manifest, and prefers a direct service document', async () => {
    const service = coachService()
    const seen: string[] = []
    const fallback = vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url)
      seen.push(target)
      if (target === `${origin}/manifest`) return new Response('missing', { status: 404 })
      if (target === DEFAULT_NODE_MANIFEST_URL) return new Response(JSON.stringify({ services: [service] }), { status: 200 })
      seen.push(String(init?.body))
      return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    })
    const client = new HttpCoachGateway(origin, fallback as unknown as typeof fetch, {
      manifestUrls: [`${origin}/manifest`, DEFAULT_NODE_MANIFEST_URL],
      requireManifest: true,
    })
    await expect(client.executionCancel('job-1', 'superagent-pm')).resolves.toEqual({ jobId: 'job-1' })
    expect(seen.filter(url => url.endsWith('/manifest'))).toEqual([`${origin}/manifest`, DEFAULT_NODE_MANIFEST_URL])
    expect(invokeCount(fallback)).toBe(1)

    const directSeen: string[] = []
    const direct = vi.fn(async (url: string) => {
      directSeen.push(String(url))
      if (String(url) === `${origin}/manifest`) return new Response(JSON.stringify(service), { status: 200 })
      return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    })
    const preferred = new HttpCoachGateway(origin, direct as unknown as typeof fetch, {
      manifestUrls: [`${origin}/manifest`, DEFAULT_NODE_MANIFEST_URL],
    })
    await preferred.executionCancel('job-1', 'superagent-pm')
    expect(directSeen).not.toContain(DEFAULT_NODE_MANIFEST_URL)
    expect(invokeCount(direct)).toBe(1)
  })

  it('does not cache a failed manifest load', async () => {
    let up = false
    const service = coachService()
    const fetchImpl = vi.fn(async (url: string) => {
      if (!up) return new Response('down', { status: 503 })
      if (String(url).endsWith('/manifest')) return new Response(JSON.stringify(service), { status: 200 })
      return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    })
    const client = new HttpCoachGateway(origin, fetchImpl as unknown as typeof fetch, { manifestUrls: [`${origin}/manifest`] })
    await expect(client.loadContract()).rejects.toMatchObject({ code: 'MANIFEST_UNAVAILABLE' })
    up = true
    await expect(client.loadContract()).resolves.toMatchObject({ service: { id: 'a2a-gateway' } })
    await expect(client.executionCancel('job-1', 'superagent-pm')).resolves.toEqual({ jobId: 'job-1' })
  })

  it('sends execution_get without includeDelegationMirror when the manifest does not declare it', async () => {
    const service = coachService()
    delete props(service, 'execution_get').includeDelegationMirror
    const seen: Record<string, unknown>[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { params: Record<string, unknown> }
      seen.push(body.params)
      if ('includeDelegationMirror' in body.params) return new Response(JSON.stringify({ error: 'Invalid method parameters' }), { status: 400 })
      return new Response(JSON.stringify({ jobId: 'job-1', delegationMirror: { job_id: 'job-1' } }), { status: 200 })
    })
    const client = gateway(service, fetchImpl as unknown as typeof fetch)
    await expect(client.executionGet('job-1', 'superagent-pm')).resolves.toMatchObject({ jobId: 'job-1' })
    expect(seen).toEqual([{ originSessionId: 'superagent-pm', jobId: 'job-1' }])
    expect(invokeCount(fetchImpl)).toBe(1)
  })

  it('fail-closes on a typed returns schema and skips that check when ticket_get reports no ticket', async () => {
    const review = {
      originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1',
      reviewStatus: 'accepted' as const, decidedBy: actor,
    }
    const returns = {
      type: 'object', required: ['reviewStatus', 'resultRevision'], additionalProperties: false,
      properties: {
        reviewStatus: { type: 'string', enum: ['accepted', 'changes_requested'] },
        resultRevision: { type: 'string', minLength: 1 },
      },
    }
    const valid = coachService()
    valid.methods!.execution_review!.returns = returns
    const validFetch = vi.fn(async () => new Response(JSON.stringify({ reviewStatus: 'accepted', resultRevision: 'rev-1' }), { status: 200 }))
    await expect(gateway(valid, validFetch as unknown as typeof fetch).executionReview(review)).resolves.toEqual({ reviewStatus: 'accepted', resultRevision: 'rev-1' })
    expect(invokeCount(validFetch)).toBe(1)

    const wrongType = coachService()
    wrongType.methods!.execution_review!.returns = returns
    const wrongFetch = vi.fn(async () => new Response(JSON.stringify({ reviewStatus: 1, resultRevision: 'rev-1' }), { status: 200 }))
    const wrong = await contractError(gateway(wrongType, wrongFetch as unknown as typeof fetch).executionReview(review))
    expect(wrong.code).toBe('INVALID_RETURNS')
    expect(wrong.issues?.join('\n')).toContain('$.reviewStatus')
    expect(invokeCount(wrongFetch)).toBe(1)

    const missingField = coachService()
    missingField.methods!.execution_review!.returns = returns
    const missingFetch = vi.fn(async () => new Response(JSON.stringify({ resultRevision: 'rev-1' }), { status: 200 }))
    const missing = await contractError(gateway(missingField, missingFetch as unknown as typeof fetch).executionReview(review))
    expect(missing.code).toBe('INVALID_RETURNS')
    expect(missing.issues?.join('\n')).toContain('$.reviewStatus')
    expect(invokeCount(missingFetch)).toBe(1)

    const ticket = coachService()
    ticket.methods!.ticket_get!.returns = { type: 'object', required: ['jobId'], properties: { jobId: { type: 'string' } } }
    const ticketFetch = vi.fn(async () => new Response(JSON.stringify({ error: '没有任务单' }), { status: 400 }))
    await expect(gateway(ticket, ticketFetch as unknown as typeof fetch).ticketGet('job-1', 'superagent-pm')).resolves.toBeNull()
    expect(invokeCount(ticketFetch)).toBe(1)
  })

  it('uses the manifest base URL only when the caller did not pass an origin', async () => {
    const service = coachService()
    service.access = [{ protocol: 'http', base_url: 'http://10.1.2.3:36814/' }]
    const seen: string[] = []
    const fetchImpl = vi.fn(async (url: string) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    })
    const inferred = new HttpCoachGateway(undefined, fetchImpl as unknown as typeof fetch, { manifest: service })
    await inferred.executionCancel('job-1', 'superagent-pm')
    const pinned = new HttpCoachGateway('http://127.0.0.1:36814', fetchImpl as unknown as typeof fetch, { manifest: service })
    await pinned.executionCancel('job-1', 'superagent-pm')
    expect(seen).toEqual(['http://10.1.2.3:36814/invoke', 'http://127.0.0.1:36814/invoke'])
  })

  it('keeps older 8-method manifests loadable, fails closed when target methods are absent, and validates params and optional returns when declared', async () => {
    const baseline = coachService()
    const baselineFetch = vi.fn(async () => new Response(JSON.stringify({ targets: [] }), { status: 200 }))
    const legacyClient = gateway(baseline, baselineFetch as unknown as typeof fetch)
    await expect(legacyClient.loadContract()).resolves.toMatchObject({ service: { id: 'a2a-gateway' } })
    await expect(legacyClient.targetList()).rejects.toMatchObject({ code: 'UNKNOWN_METHOD', method: 'execution_target_list' })
    await expect(legacyClient.targetGet('t1')).rejects.toMatchObject({ code: 'UNKNOWN_METHOD', method: 'execution_target_get' })
    await expect(legacyClient.targetProbe('t1')).rejects.toMatchObject({ code: 'UNKNOWN_METHOD', method: 'execution_target_probe' })
    expect(invokeCount(baselineFetch)).toBe(0)

    const withTargets = coachService()
    withTargets.methods!.execution_target_list = {
      description: 'list targets',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
    } as NonNullable<Service['methods']>[string]
    withTargets.methods!.execution_target_get = {
      description: 'get target',
      parameters: { type: 'object', additionalProperties: false, required: ['targetId'], properties: { targetId: { type: 'string', minLength: 1 } } },
    } as NonNullable<Service['methods']>[string]
    withTargets.methods!.execution_target_probe = {
      description: 'probe target',
      parameters: { type: 'object', additionalProperties: false, required: ['targetId'], properties: { targetId: { type: 'string', minLength: 1 } } },
    } as NonNullable<Service['methods']>[string]

    const untypedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string }
      if (sent.method === 'execution_target_list') return new Response(JSON.stringify({ targets: [{ targetId: 't1' }] }), { status: 200 })
      if (sent.method === 'execution_target_get') return new Response(JSON.stringify({ targetId: 't1', kind: 'host' }), { status: 200 })
      return new Response(JSON.stringify({ targetId: 't1', health: 'ok' }), { status: 200 })
    })
    const untyped = gateway(withTargets, untypedFetch as unknown as typeof fetch)
    await expect(untyped.targetList()).resolves.toEqual({ targets: [{ targetId: 't1' }] })
    await expect(untyped.targetGet('t1')).resolves.toEqual({ targetId: 't1', kind: 'host' })
    await expect(untyped.targetProbe('t1')).resolves.toEqual({ targetId: 't1', health: 'ok' })
    await expect(untyped.targetGet('')).rejects.toMatchObject({ code: 'INVALID_PARAMS', method: 'execution_target_get' })
    expect(invokeCount(untypedFetch)).toBe(3)

    const typed = structuredClone(withTargets)
    typed.methods!.execution_target_probe!.returns = {
      type: 'object',
      required: ['targetId', 'health'],
      properties: { targetId: { type: 'string' }, health: { type: 'string' } },
    }
    const okTypedFetch = vi.fn(async () => new Response(JSON.stringify({ targetId: 't1', health: 'healthy' }), { status: 200 }))
    await expect(gateway(typed, okTypedFetch as unknown as typeof fetch).targetProbe('t1')).resolves.toEqual({ targetId: 't1', health: 'healthy' })

    const badTypedFetch = vi.fn(async () => new Response(JSON.stringify({ targetId: 't1', health: 123 }), { status: 200 }))
    const bad = await contractError(gateway(typed, badTypedFetch as unknown as typeof fetch).targetProbe('t1'))
    expect(bad.code).toBe('INVALID_RETURNS')
    expect(bad.method).toBe('execution_target_probe')
    expect(bad.issues?.join('\n')).toContain('$.health')
  })

  it('keeps older 8-method manifests loadable, fails closed when exemplar methods are absent, and validates params and optional returns when declared', async () => {
    const baseline = coachService()
    const baselineFetch = vi.fn(async () => new Response(JSON.stringify({ exemplars: [], total: 0 }), { status: 200 }))
    const legacyClient = gateway(baseline, baselineFetch as unknown as typeof fetch)
    await expect(legacyClient.loadContract()).resolves.toMatchObject({ service: { id: 'a2a-gateway' } })
    await expect(legacyClient.exemplarCapture({
      originSessionId: 'superagent-pm',
      source: { kind: 'job', jobId: 'job-1' },
      annotation: { whyWorthDistilling: 'Good run' },
    })).rejects.toMatchObject({ code: 'UNKNOWN_METHOD', method: 'exemplar_capture' })
    await expect(legacyClient.exemplarGet('ex-1')).rejects.toMatchObject({ code: 'UNKNOWN_METHOD', method: 'exemplar_get' })
    await expect(legacyClient.exemplarList()).rejects.toMatchObject({ code: 'UNKNOWN_METHOD', method: 'exemplar_list' })
    expect(invokeCount(baselineFetch)).toBe(0)

    const withExemplars = coachService()
    withExemplars.methods!.exemplar_capture = {
      description: 'capture exemplar',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['source', 'annotation'],
        properties: {
          originSessionId: { type: 'string', minLength: 1 },
          source: {
            type: 'object',
            additionalProperties: false,
            required: ['kind'],
            properties: {
              kind: { type: 'string', enum: ['job', 'dsh_session'] },
              jobId: { type: 'string', minLength: 1 },
              sessionId: { type: 'string', minLength: 1 },
              host: { type: 'string', minLength: 1 },
              cwd: { type: 'string', minLength: 1 },
            },
          },
          artifactPaths: { type: 'array', items: { type: 'string', minLength: 1 } },
          annotation: {
            type: 'object',
            additionalProperties: false,
            required: ['whyWorthDistilling'],
            properties: {
              whyWorthDistilling: { type: 'string', minLength: 1 },
              humanRedlines: { type: 'array', items: { type: 'string', minLength: 1 } },
            },
          },
          businessLine: { type: 'string', minLength: 1 },
          targetRoleId: { type: 'string', minLength: 1 },
          exemplarId: { type: 'string', minLength: 1 },
        },
      },
    } as NonNullable<Service['methods']>[string]
    withExemplars.methods!.exemplar_get = {
      description: 'get exemplar',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['exemplarId'],
        properties: { exemplarId: { type: 'string', minLength: 1 } },
      },
    } as NonNullable<Service['methods']>[string]
    withExemplars.methods!.exemplar_list = {
      description: 'list exemplars',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          businessLine: { type: 'string', minLength: 1 },
          targetRoleId: { type: 'string', minLength: 1 },
          sourceKind: { type: 'string', enum: ['job', 'dsh_session'] },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    } as NonNullable<Service['methods']>[string]

    const untypedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string }
      if (sent.method === 'exemplar_capture') return new Response(JSON.stringify({ exemplarId: 'ex-1', lifecycle: 'frozen_readonly' }), { status: 200 })
      if (sent.method === 'exemplar_get') return new Response(JSON.stringify({ exemplarId: 'ex-1', capturedAt: 't' }), { status: 200 })
      return new Response(JSON.stringify({ exemplars: [{ exemplarId: 'ex-1' }], total: 1 }), { status: 200 })
    })
    const untyped = gateway(withExemplars, untypedFetch as unknown as typeof fetch)
    await expect(untyped.exemplarCapture({
      originSessionId: 'superagent-pm',
      source: { kind: 'job', jobId: 'job-1' },
      annotation: { whyWorthDistilling: 'Good run' },
      businessLine: 'pm',
    })).resolves.toEqual({ exemplarId: 'ex-1', lifecycle: 'frozen_readonly' })
    await expect(untyped.exemplarGet('ex-1')).resolves.toEqual({ exemplarId: 'ex-1', capturedAt: 't' })
    await expect(untyped.exemplarList({ businessLine: 'pm', sourceKind: 'job', limit: 10 })).resolves.toEqual({ exemplars: [{ exemplarId: 'ex-1' }], total: 1 })
    await expect(untyped.exemplarCapture({
      source: { kind: 'job', jobId: 'job-1' },
      annotation: { whyWorthDistilling: '' },
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS', method: 'exemplar_capture' })
    await expect(untyped.exemplarGet('')).rejects.toMatchObject({ code: 'INVALID_PARAMS', method: 'exemplar_get' })
    await expect(untyped.exemplarList({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID_PARAMS', method: 'exemplar_list' })
    expect(invokeCount(untypedFetch)).toBe(3)

    const typed = structuredClone(withExemplars)
    typed.methods!.exemplar_capture!.returns = {
      type: 'object',
      required: ['exemplarId', 'lifecycle'],
      properties: { exemplarId: { type: 'string' }, lifecycle: { const: 'frozen_readonly' } },
    }
    typed.methods!.exemplar_list!.returns = {
      type: 'object',
      required: ['exemplars', 'total'],
      properties: { exemplars: { type: 'array' }, total: { type: 'integer' } },
    }
    const okTypedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string }
      if (sent.method === 'exemplar_capture') return new Response(JSON.stringify({ exemplarId: 'ex-1', lifecycle: 'frozen_readonly' }), { status: 200 })
      return new Response(JSON.stringify({ exemplars: [], total: 0 }), { status: 200 })
    })
    const okTyped = gateway(typed, okTypedFetch as unknown as typeof fetch)
    await expect(okTyped.exemplarCapture({
      source: { kind: 'dsh_session', sessionId: 's-1' },
      annotation: { whyWorthDistilling: 'Good run' },
    })).resolves.toEqual({ exemplarId: 'ex-1', lifecycle: 'frozen_readonly' })
    await expect(okTyped.exemplarList()).resolves.toEqual({ exemplars: [], total: 0 })

    const badTypedFetch = vi.fn(async () => new Response(JSON.stringify({ exemplarId: 'ex-1', lifecycle: 'mutable' }), { status: 200 }))
    const badCapture = await contractError(gateway(typed, badTypedFetch as unknown as typeof fetch).exemplarCapture({
      source: { kind: 'dsh_session', sessionId: 's-1' },
      annotation: { whyWorthDistilling: 'Good run' },
    }))
    expect(badCapture.code).toBe('INVALID_RETURNS')
    expect(badCapture.method).toBe('exemplar_capture')
    expect(badCapture.issues?.join('\n')).toContain('$.lifecycle')
  })
})

describe('loadGatewayContract', () => {
  it('reports every URL when none of them can supply the service', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response('nope', { status: 404 }))
    await expect(loadGatewayContract({
      manifestUrls: [`${origin}/manifest`, DEFAULT_NODE_MANIFEST_URL],
      serviceId: COACH_GATEWAY_SERVICE_ID,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      requiredMethods: COACH_GATEWAY_METHODS,
    })).rejects.toMatchObject({ code: 'MANIFEST_UNAVAILABLE' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })
})
