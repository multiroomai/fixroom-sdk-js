/**
 * @fixroom/sdk/pino: send pino's logs to Fixroom.
 *
 * As a transport (pino runs it in a worker thread, so it needs its own key):
 *
 * ```ts
 * const logger = pino({ transport: { target: '@fixroom/sdk/pino', options: { key: process.env.FIXROOM_KEY, host: 'https://fixroom.example.com', service: 'api' } } })
 * ```
 *
 * Or as a destination in the same process, using the client `init()` made:
 *
 * ```ts
 * import fixroomPino from '@fixroom/sdk/pino'
 * const logger = pino(pino.multistream([{ stream: process.stdout }, { stream: fixroomPino() }]))
 * ```
 */

import { Writable } from 'node:stream'

import { FixroomClient, type EmitInput } from './client.js'
import { getClient } from './index.js'
import type { ExceptionInfo, FixroomOptions, Level } from './types.js'

export type PinoOptions = Partial<FixroomOptions> & { client?: FixroomClient }

const NAMES: Record<string, Level> = { trace: 'trace', debug: 'debug', info: 'info', warn: 'warn', error: 'error', fatal: 'fatal' }

/** pino's numbers (10 trace … 60 fatal; custom levels fall into the nearest below), or a level name from `formatters.level`. */
export function pinoLevel(level: unknown): Level {
  if (typeof level === 'string') return NAMES[level] ?? 'info'
  const value = typeof level === 'number' ? level : 30
  return value >= 60 ? 'fatal' : value >= 50 ? 'error' : value >= 40 ? 'warn' : value >= 30 ? 'info' : value >= 20 ? 'debug' : 'trace'
}

/** pino's standard error serializer output: `{ type, message, stack }`. */
function exceptionOf(value: unknown): ExceptionInfo | undefined {
  if (!value || typeof value !== 'object') return undefined
  const error = value as { type?: unknown; name?: unknown; message?: unknown; stack?: unknown }
  if (typeof error.message !== 'string' && typeof error.stack !== 'string') return undefined
  const type = typeof error.type === 'string' ? error.type : typeof error.name === 'string' ? error.name : 'Error'
  return { type, message: typeof error.message === 'string' ? error.message : '', ...(typeof error.stack === 'string' ? { stacktrace: error.stack } : {}) }
}

/** One pino record as a Fixroom record. */
export function fromPino(record: Record<string, unknown>): EmitInput {
  const { level, time, msg, err, pid: _pid, hostname, v: _v, trace_id, span_id, traceId, spanId, ...rest } = record
  const exception = exceptionOf(err)
  const timestamp = typeof time === 'number' ? time : typeof time === 'string' ? Date.parse(time) : undefined
  const trace = traceId ?? trace_id
  const span = spanId ?? span_id
  return {
    level: pinoLevel(level),
    message: typeof msg === 'string' && msg ? msg : exception ? `${exception.type}: ${exception.message}` : '',
    ...(timestamp !== undefined && Number.isFinite(timestamp) ? { timestamp } : {}),
    attributes: { ...rest, ...(typeof hostname === 'string' ? { 'host.name': hostname } : {}) },
    ...(exception ? { exception, event: 'exception' } : {}),
    ...(typeof trace === 'string' ? { traceId: trace } : {}),
    ...(typeof span === 'string' ? { spanId: span } : {}),
  }
}

/**
 * A stream of pino's JSON lines into Fixroom. With `key` and `host` it makes
 * its own client (crash and signal handling are left to the app); without,
 * it uses the client `init()` made.
 */
export default function fixroomPino(options: PinoOptions = {}): Writable {
  const { client: given, ...settings } = options
  const own = !given && settings.key && settings.host ? new FixroomClient({ captureErrors: false, flushOnExit: false, ...settings as FixroomOptions }) : undefined
  const client = () => given ?? own ?? getClient()
  let pending = ''
  const take = (line: string) => {
    if (!line.trim()) return
    let record: unknown
    try { record = JSON.parse(line) } catch { record = undefined }
    if (record && typeof record === 'object' && !Array.isArray(record)) client()?.emit(fromPino(record as Record<string, unknown>))
    else client()?.info(line)
  }
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      pending += chunk.toString()
      let end: number
      while ((end = pending.indexOf('\n')) !== -1) {
        take(pending.slice(0, end))
        pending = pending.slice(end + 1)
      }
      callback()
    },
    final(callback) {
      take(pending)
      pending = ''
      const settled = own ? own.shutdown() : (client()?.flush() ?? Promise.resolve())
      settled.then(() => callback(), () => callback())
    },
  })
}

export { fixroomPino }
