import type { Attributes, ExceptionInfo } from './types.js'

/**
 * Turning whatever an application logs into plain JSON, at the moment it is
 * logged: an object mutated after `log()` must not change the record, and a
 * circular structure, a BigInt, or a DOM node must never throw inside a logger.
 */

const MAX_DEPTH = 5
const MAX_KEYS = 50
const MAX_ARRAY = 50
const MAX_STRING = 8_192

export function isErrorLike(value: unknown): value is Error {
  return value instanceof Error
    || (Boolean(value) && typeof value === 'object' && typeof (value as Error).message === 'string' && typeof (value as Error).stack === 'string')
}

export function normalize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  switch (typeof value) {
    case 'string': return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value
    case 'number': return Number.isFinite(value) ? value : String(value)
    case 'boolean': return value
    case 'bigint': return value.toString()
    case 'function': return `[Function ${(value as { name?: string }).name || 'anonymous'}]`
    case 'symbol': return value.toString()
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  if (isErrorLike(value)) return `${value.name || 'Error'}: ${value.message}`
  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? '[Array]' : '[Object]'
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => normalize(item, depth + 1, seen))
    if (value instanceof Map) return normalize(Object.fromEntries([...value.entries()].slice(0, MAX_KEYS)), depth, seen)
    if (value instanceof Set) return normalize([...value].slice(0, MAX_ARRAY), depth, seen)
    // A DOM node would serialize its whole tree; its tag says enough.
    if (typeof (value as { nodeType?: unknown }).nodeType === 'number' && typeof (value as { nodeName?: unknown }).nodeName === 'string') return `[${(value as { nodeName: string }).nodeName}]`
    const output: Record<string, unknown> = {}
    let count = 0
    for (const key of Object.keys(value)) {
      if (count++ >= MAX_KEYS) break
      let item: unknown
      try { item = (value as Record<string, unknown>)[key] } catch { item = '[Unreadable]' }
      if (item !== undefined) output[key] = normalize(item, depth + 1, seen)
    }
    return output
  } finally {
    seen.delete(value)
  }
}

/** Error name, message, and stack, following `cause` a few levels as Node and browsers print it. */
export function describeError(error: unknown): ExceptionInfo {
  if (isErrorLike(error)) {
    let stacktrace = error.stack ?? ''
    let cause = (error as { cause?: unknown }).cause
    for (let depth = 0; cause !== undefined && depth < 3; depth += 1) {
      stacktrace += `\nCaused by: ${isErrorLike(cause) ? (cause.stack ?? `${cause.name}: ${cause.message}`) : safeString(cause)}`
      cause = isErrorLike(cause) ? (cause as { cause?: unknown }).cause : undefined
    }
    return { type: error.name || error.constructor?.name || 'Error', message: error.message, ...(stacktrace ? { stacktrace } : {}) }
  }
  return { type: 'Error', message: typeof error === 'string' ? error : safeString(error) }
}

export function safeString(value: unknown) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(normalize(value)) ?? String(value) } catch { return String(value) }
}

/**
 * Attributes as JSON, with the first error in them lifted out as the record's
 * exception: `log.error('payment failed', { err })` is the common shape.
 */
export function prepareAttributes(input: Attributes | undefined): { attributes?: Record<string, unknown>; exception?: ExceptionInfo } {
  if (!input) return {}
  let exception: ExceptionInfo | undefined
  const raw: Attributes = {}
  for (const [key, value] of Object.entries(input)) {
    if (!exception && isErrorLike(value)) exception = describeError(value)
    raw[key] = value
  }
  const attributes = normalize(raw) as Record<string, unknown>
  return { ...(Object.keys(attributes).length ? { attributes } : {}), ...(exception ? { exception } : {}) }
}

/** `console.log('a', 1, { b })` as one message, and the first error among the arguments. */
export function formatArguments(args: unknown[]): { message: string; exception?: ExceptionInfo } {
  let exception: ExceptionInfo | undefined
  const parts = args.map((arg) => {
    if (isErrorLike(arg)) {
      exception ??= describeError(arg)
      return `${arg.name || 'Error'}: ${arg.message}`
    }
    return typeof arg === 'string' ? arg : safeString(arg)
  })
  return { message: parts.join(' '), ...(exception ? { exception } : {}) }
}
