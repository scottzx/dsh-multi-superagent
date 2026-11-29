/**
 * L0 manifest contract for the Coach gateway.
 * Loads a node manifest or a single service, then checks method names and JSON Schema
 * before any `/invoke` request leaves the process.
 */
import type { MethodDescriptor, NodeManifest, Service } from '@1agents/dreammate-network'

/** L0 `GET /manifest` document. The protocol type is `NodeManifest`. */
export type Manifest = NodeManifest
export type { MethodDescriptor, Service }

/** Default node-agent manifest. A gateway that has no `/manifest` of its own falls back here. */
export const DEFAULT_NODE_MANIFEST_URL = 'http://127.0.0.1:36908/manifest'
/** Service id of the loopback a2a-gateway inside that manifest. */
export const COACH_GATEWAY_SERVICE_ID = 'a2a-gateway'
/**
 * Every gateway RPC the Coach client actually sends.
 * `loadContract` refuses a manifest that does not declare all of them.
 */
export const COACH_GATEWAY_METHODS = [
  'execution_get',
  'execution_process_requests',
  'ticket_get',
  'execution_process_answer',
  'execution_review',
  'execution_continue',
  'execution_cancel',
  'session_message_send',
] as const

export type CoachContractCode =
  | 'MANIFEST_UNAVAILABLE'
  | 'SERVICE_NOT_FOUND'
  | 'INVALID_MANIFEST'
  | 'UNKNOWN_METHOD'
  | 'INVALID_PARAMS'
  | 'INVALID_RETURNS'

/** Fail-closed contract error. `issues` are human-readable and include a JSON path such as `$.reviewStatus`. */
export class CoachContractError extends Error {
  readonly code: CoachContractCode
  readonly method?: string
  readonly issues?: readonly string[]
  constructor(code: CoachContractCode, message: string, details: { method?: string; issues?: readonly string[] } = {}) {
    super(message)
    this.name = 'CoachContractError'
    this.code = code
    if (details.method !== undefined) this.method = details.method
    if (details.issues !== undefined) this.issues = details.issues
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function joinPath(path: string, key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => sameJson(item, right[index]))
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => sameJson(a[key], b[key]))
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return isRecord(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'null': return value === null
    default: return false
  }
}

function typeIssues(type: unknown, value: unknown, path: string): string[] {
  if (type === undefined) return []
  const listed = typeof type === 'string' ? [type] : Array.isArray(type) && type.every(item => typeof item === 'string') ? type as string[] : undefined
  if (!listed) return [`${path} has an invalid schema`]
  if (listed.some(item => matchesType(item, value))) return []
  return [`${path} must be ${listed.join(' or ')}`]
}

function schemaIssues(schema: unknown, value: unknown, path: string): string[] {
  if (schema === true || schema === undefined) return []
  if (schema === false) return [`${path} is not allowed`]
  if (!isRecord(schema)) return [`${path} has an invalid schema`]
  return validateJsonSchema(schema, value, path)
}

function objectIssues(schema: Record<string, unknown>, value: Record<string, unknown>, path: string): string[] {
  const issues: string[] = []
  const properties = isRecord(schema.properties) ? schema.properties : undefined
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (typeof key !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) issues.push(`${joinPath(path, key)} is required`)
    }
  }
  if (isRecord(schema.propertyNames)) {
    for (const key of Object.keys(value)) issues.push(...validateJsonSchema(schema.propertyNames, key, joinPath(path, key)))
  }
  const known = new Set(properties ? Object.keys(properties) : [])
  if (properties) {
    for (const [key, sub] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) issues.push(...schemaIssues(sub, value[key], joinPath(path, key)))
    }
  }
  if ('additionalProperties' in schema && schema.additionalProperties !== true) {
    for (const key of Object.keys(value)) {
      if (known.has(key)) continue
      if (schema.additionalProperties === false) issues.push(`${joinPath(path, key)} is not allowed`)
      else issues.push(...schemaIssues(schema.additionalProperties, value[key], joinPath(path, key)))
    }
  }
  return issues
}

function stringIssues(schema: Record<string, unknown>, value: string, path: string): string[] {
  const issues: string[] = []
  if (typeof schema.minLength === 'number' && value.length < schema.minLength) issues.push(`${path} must be at least ${schema.minLength} characters`)
  if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) issues.push(`${path} must be at most ${schema.maxLength} characters`)
  if (typeof schema.pattern === 'string') {
    try {
      if (!new RegExp(schema.pattern).test(value)) issues.push(`${path} must match /${schema.pattern}/`)
    } catch { issues.push(`${path} has an invalid pattern`) }
  }
  return issues
}

function numberIssues(schema: Record<string, unknown>, value: number, path: string): string[] {
  const issues: string[] = []
  if (typeof schema.minimum === 'number' && value < schema.minimum) issues.push(`${path} must be >= ${schema.minimum}`)
  if (typeof schema.maximum === 'number' && value > schema.maximum) issues.push(`${path} must be <= ${schema.maximum}`)
  return issues
}

function arrayIssues(schema: Record<string, unknown>, value: unknown[], path: string): string[] {
  const issues: string[] = []
  if (typeof schema.minItems === 'number' && value.length < schema.minItems) issues.push(`${path} must have at least ${schema.minItems} items`)
  if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) issues.push(`${path} must have at most ${schema.maxItems} items`)
  if ('items' in schema) {
    for (let index = 0; index < value.length; index += 1) issues.push(...schemaIssues(schema.items, value[index], `${path}[${index}]`))
  }
  return issues
}

function unionIssues(kind: 'anyOf' | 'oneOf', branches: unknown[], value: unknown, path: string): string[] {
  let matched = 0
  for (const branch of branches) if (schemaIssues(branch, value, path).length === 0) matched += 1
  if (kind === 'anyOf') return matched > 0 ? [] : [`${path} does not match anyOf`]
  if (matched === 1) return []
  return [matched === 0 ? `${path} does not match any oneOf schema` : `${path} matches more than one oneOf schema`]
}

/**
 * Draft 2020-12 subset used by the live `a2a-gateway` method schemas:
 * `type` (including arrays), `properties`, `required`, `additionalProperties`, `propertyNames`,
 * `enum`, `const`, `minLength`, `maxLength`, `minimum`, `maximum`, `items`, `minItems`, `maxItems`,
 * `anyOf`, `oneOf`, and `pattern` (used by the other gateway methods).
 * Unknown keywords are ignored. Returns one human-readable issue per failed constraint, each with a path.
 */
export function validateJsonSchema(schema: boolean | Record<string, unknown>, value: unknown, path = '$'): string[] {
  if (schema === true) return []
  if (schema === false) return [`${path} is not allowed`]
  const issues = [
    ...typeIssues(schema.type, value, path),
    ...'const' in schema && !sameJson(value, schema.const) ? [`${path} must be ${JSON.stringify(schema.const)}`] : [],
    ...Array.isArray(schema.enum) && !schema.enum.some(item => sameJson(value, item))
      ? [`${path} must be one of ${schema.enum.map(item => JSON.stringify(item)).join(', ')}`] : [],
  ]
  if (isRecord(value)) issues.push(...objectIssues(schema, value, path))
  if (typeof value === 'string') issues.push(...stringIssues(schema, value, path))
  if (typeof value === 'number') issues.push(...numberIssues(schema, value, path))
  if (Array.isArray(value)) issues.push(...arrayIssues(schema, value, path))
  if (Array.isArray(schema.anyOf)) issues.push(...unionIssues('anyOf', schema.anyOf, value, path))
  if (Array.isArray(schema.oneOf)) issues.push(...unionIssues('oneOf', schema.oneOf, value, path))
  return issues
}

function objectParameters(value: unknown): value is MethodDescriptor['parameters'] {
  return isRecord(value) && value.type === 'object'
}

function checkedService(raw: Record<string, unknown>, serviceId: string): Service {
  if (raw.methods !== undefined && !isRecord(raw.methods)) {
    throw new CoachContractError('INVALID_MANIFEST', `${serviceId} methods must be an object`)
  }
  if (isRecord(raw.methods)) {
    for (const [name, descriptor] of Object.entries(raw.methods)) {
      if (!isRecord(descriptor) || !objectParameters(descriptor.parameters)) {
        throw new CoachContractError('INVALID_MANIFEST', `${serviceId}.${name} parameters must be a JSON Schema with type "object"`, { method: name })
      }
    }
  }
  return raw as unknown as Service
}

/**
 * Accept either a node manifest (`{ services: Service[] }`, the `:36908/manifest` shape)
 * or one service object (the shape a gateway may publish at its own `/manifest`).
 * Every declared method must already satisfy the L0 0.10.0 `parameters.type === "object"` rule.
 */
export function extractService(payload: unknown, serviceId: string): Service {
  if (!isRecord(payload)) throw new CoachContractError('INVALID_MANIFEST', 'manifest payload must be a JSON object')
  if (Array.isArray(payload.services)) {
    const found = payload.services.find(item => isRecord(item) && item.id === serviceId)
    if (!isRecord(found)) throw new CoachContractError('SERVICE_NOT_FOUND', `manifest has no service ${serviceId}`, { issues: [serviceId] })
    return checkedService(found, serviceId)
  }
  if (typeof payload.id === 'string') {
    if (payload.id !== serviceId) throw new CoachContractError('SERVICE_NOT_FOUND', `service ${payload.id} is not ${serviceId}`)
    return checkedService(payload, serviceId)
  }
  throw new CoachContractError('INVALID_MANIFEST', 'manifest payload is neither a node manifest nor a service')
}

/** A checked a2a-gateway service plus the first HTTP `base_url` from its `access` list. */
export class GatewayContract {
  readonly service: Service
  readonly baseUrl?: string
  constructor(service: Service) {
    this.service = service
    const http = service.access?.find(item => item.protocol === 'http' && typeof item.base_url === 'string' && item.base_url.trim() !== '')
    this.baseUrl = http?.base_url?.replace(/\/+$/, '')
  }
  private descriptor(method: string): MethodDescriptor | undefined {
    return this.service.methods?.[method]
  }
  /** Missing methods, and methods whose parameters are not `type: "object"`, are `UNKNOWN_METHOD`. */
  assertRequiredMethods(methods: readonly string[]): void {
    const missing = methods.filter(method => !objectParameters(this.descriptor(method)?.parameters))
    if (missing.length === 0) return
    throw new CoachContractError('UNKNOWN_METHOD', `a2a-gateway manifest is missing ${missing.join(', ')}`, { method: missing[0], issues: missing })
  }
  /** Whether the manifest declares `method` with object parameters. Unknown methods do not. */
  declares(method: string): boolean {
    return objectParameters(this.descriptor(method)?.parameters)
  }
  /** Whether `methods[method].parameters.properties` declares `paramName`. Unknown methods do not. */
  supportsParam(method: string, paramName: string): boolean {
    const properties = this.descriptor(method)?.parameters?.properties
    return isRecord(properties) && Object.prototype.hasOwnProperty.call(properties, paramName)
  }
  validateParams(method: string, params: unknown): void {
    const parameters = this.descriptor(method)?.parameters
    if (!objectParameters(parameters)) {
      throw new CoachContractError('UNKNOWN_METHOD', `unknown gateway method ${method}`, { method })
    }
    const issues = validateJsonSchema(parameters, params)
    if (issues.length > 0) throw new CoachContractError('INVALID_PARAMS', issues.join('; '), { method, issues })
  }
  /**
   * Validate a successful response when `returns` is a JSON Schema object that declares `type`.
   * Omitted or typeless `returns` (the live gateway today) is skipped until 1acp fills it in.
   */
  validateReturns(method: string, response: unknown): void {
    const returns = this.descriptor(method)?.returns
    if (!isRecord(returns) || !('type' in returns)) return
    const issues = validateJsonSchema(returns, response)
    if (issues.length > 0) throw new CoachContractError('INVALID_RETURNS', issues.join('; '), { method, issues })
  }
}

export interface LoadGatewayContractOptions {
  manifestUrls: readonly string[]
  serviceId: string
  fetchImpl?: typeof fetch
  requiredMethods: readonly string[]
}

/**
 * Try each manifest URL in order. HTTP failures, unreadable JSON, a missing service, or a schema
 * that fails the required-method check all fall through. Nothing usable throws `MANIFEST_UNAVAILABLE`.
 */
export async function loadGatewayContract(options: LoadGatewayContractOptions): Promise<GatewayContract> {
  const fetchImpl = options.fetchImpl ?? fetch
  const failures: string[] = []
  for (const url of options.manifestUrls) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout?.(5000) })
      if (!response.ok) {
        failures.push(`${url} -> HTTP ${response.status}`)
        continue
      }
      const text = await response.text()
      const payload = text ? JSON.parse(text) as unknown : undefined
      const service = extractService(payload, options.serviceId)
      const contract = new GatewayContract(service)
      contract.assertRequiredMethods(options.requiredMethods)
      return contract
    } catch (error) {
      if (error instanceof CoachContractError && error.code !== 'MANIFEST_UNAVAILABLE') {
        failures.push(`${url}: ${error.message}`)
        continue
      }
      if (error instanceof CoachContractError) throw error
      failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new CoachContractError('MANIFEST_UNAVAILABLE', failures.join('; ') || 'no coach gateway manifest URL was provided', { issues: failures })
}
