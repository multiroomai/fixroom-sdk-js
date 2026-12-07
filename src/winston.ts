/**
 * @fixroom/sdk/winston: a winston transport.
 *
 * ```ts
 * import { FixroomTransport } from '@fixroom/sdk/winston'
 *
 * const logger = winston.createLogger({
 *   format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.json()),
 *   transports: [new winston.transports.Console(), new FixroomTransport({ level: 'info' })],
 * })
 * ```
 *
 * It behaves as a `winston-transport` does (an object-mode stream with
 * `log()`), without depending on it.
 */

import { Writable } from 'node:stream'

import { FixroomClient } from './client.js'
import { getClient } from './index.js'
import type { FixroomOptions, Level } from './types.js'

const LEVEL = Symbol.for('level')
const MESSAGE = Symbol.for('message')
const SPLAT = Symbol.for('splat')

/** npm and syslog level names as Fixroom levels. */
const LEVELS: Record<string, Level> = {
  emerg: 'fatal', alert: 'fatal', crit: 'fatal', error: 'error', warning: 'warn', warn: 'warn',
  notice: 'info', info: 'info', http: 'info', verbose: 'debug', debug: 'debug', silly: 'trace',
}

export type WinstonInfo = { level: string; message?: unknown; [key: string | symbol]: unknown }

export type FixroomTransportOptions = Partial<FixroomOptions> & {
  /** The most verbose level this transport takes, by winston's names. Default: the logger's level. */
  level?: string
  silent?: boolean
  client?: FixroomClient
}

export class FixroomTransport extends Writable {
  level?: string
  silent: boolean
  /** Set by winston when the logger pipes into this transport. */
  levels?: Record<string, number>
  parent?: { level?: string }
  private readonly own?: FixroomClient
  private readonly given?: FixroomClient

  constructor(options: FixroomTransportOptions = {}) {
    super({ objectMode: true })
    const { level, silent, client, ...settings } = options
    this.level = level
    this.silent = Boolean(silent)
    this.given = client
    if (!client && settings.key && settings.host) this.own = new FixroomClient({ captureErrors: false, ...settings as FixroomOptions })
    // What winston-transport does: learn the logger's levels when piped to.
    this.on('pipe', (logger: { levels?: Record<string, number>; level?: string }) => {
      this.levels = logger.levels
      this.parent = logger
    })
  }

  private client() { return this.given ?? this.own ?? getClient() }

  /** winston's transport interface. */
  log(info: WinstonInfo, callback?: () => void) {
    const { level: _level, message, stack, timestamp, name, [LEVEL]: rawLevel, [MESSAGE]: _formatted, [SPLAT]: _splat, ...rest } = info as WinstonInfo & { stack?: unknown; timestamp?: unknown; name?: unknown }
    const levelName = String(rawLevel ?? info.level)
    const text = typeof message === 'string' ? message : message === undefined ? '' : JSON.stringify(message)
    const time = typeof timestamp === 'string' ? Date.parse(timestamp) : typeof timestamp === 'number' ? timestamp : undefined
    this.client()?.emit({
      level: LEVELS[levelName] ?? 'info',
      message: text,
      ...(time !== undefined && Number.isFinite(time) ? { timestamp: time } : {}),
      attributes: rest,
      // format.errors({ stack: true }) leaves the error's stack on the info.
      ...(typeof stack === 'string' ? { exception: { type: typeof name === 'string' ? name : 'Error', message: text, stacktrace: stack }, event: 'exception' } : {}),
    })
    callback?.()
  }

  _write(info: WinstonInfo, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    // winston's own uncaught-exception records: the SDK reports those itself.
    if (!this.silent && info.exception !== true && this.accepts(info)) this.log(info)
    callback()
  }

  private accepts(info: WinstonInfo) {
    const threshold = this.level ?? this.parent?.level
    const levels = this.levels
    if (!threshold || !levels) return true
    const wanted = levels[threshold]
    const given = levels[String(info[LEVEL] ?? info.level)]
    return wanted === undefined || given === undefined || given <= wanted
  }

  /** Called by winston when the transport is removed or the logger closes. */
  close() {
    void (this.own ? this.own.shutdown() : this.client()?.flush())
  }

  _final(callback: (error?: Error | null) => void) {
    const settled = this.own ? this.own.shutdown() : (this.client()?.flush() ?? Promise.resolve())
    settled.then(() => callback(), () => callback())
  }
}

export default FixroomTransport
