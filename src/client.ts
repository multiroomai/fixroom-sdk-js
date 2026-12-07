import { currentContext } from './context.js'
import { formatArguments, describeError, normalize, prepareAttributes } from './serialize.js'
import { LEVELS, type Attributes, type ExceptionInfo, type Feedback, type FeedbackResult, type FixroomOptions, type Level, type LogEvent, type User } from './types.js'

export const SDK_NAME = 'fixroom-js'
export const SDK_VERSION = '0.2.1'

/** A beacon body over this is refused by browsers (64 KiB across the page). */
const BEACON_LIMIT = 60_000
const REQUEST_TIMEOUT_MS = 10_000
const MAX_BACKOFF_MS = 60_000
const EXIT_FLUSH_MS = 2_000
const DEDUPE_WINDOW_MS = 60_000
/** Distinct errors tracked for dedupe; past it the oldest is reported and forgotten. */
const MAX_REPEAT_KEYS = 200
const SESSION_KEY = 'fixroom.session'

type NodeProcess = {
  on(event: string, listener: (...args: unknown[]) => void): void
  off(event: string, listener: (...args: unknown[]) => void): void
  listenerCount(event: string): number
  exit(code?: number): void
  kill(pid: number, signal?: string): boolean
  pid?: number
  version?: string
  versions?: { node?: string }
  exitCode?: number
}
type Timer = ReturnType<typeof setTimeout> & { unref?: () => void }

const nodeProcess = (): NodeProcess | undefined => {
  const candidate = (globalThis as { process?: NodeProcess }).process
  return candidate && typeof candidate.on === 'function' && candidate.versions?.node ? candidate : undefined
}
const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined'
const rank = (level: Level) => LEVELS.indexOf(level)
const CONSOLE_LEVEL = { debug: 'debug', log: 'info', info: 'info', warn: 'warn', error: 'error' } as const
type ConsoleMethod = keyof typeof CONSOLE_LEVEL

/** The console as it was before the SDK wrapped it, so the SDK's own messages never loop. */
const originalConsole = { ...console }

type Extra = { traceId?: string; spanId?: string; event?: string }

/** A record for `emit()`: what a logger adapter (pino, winston, …) hands over. */
export type EmitInput = Extra & {
  level: Level
  message: string
  /** Milliseconds since the epoch; now when left out. */
  timestamp?: number
  attributes?: Attributes
  /** Taken as given; otherwise the first error among the attributes. */
  exception?: ExceptionInfo
}

/** Accepts a record; false when it was not taken (disabled, stopped, below the level, or no client yet). */
type Sink = { enqueue(event: LogEvent): boolean }

/** Errors already reported, so the same thrown object is sent once however many layers catch it. */
const reported = new WeakSet<object>()

const randomId = () => {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (crypto?.randomUUID) return crypto.randomUUID()
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
}

/** One id per tab, kept across reloads (sessionStorage), or per page when storage is blocked. */
function browserSession(): string {
  try {
    const existing = sessionStorage.getItem(SESSION_KEY)
    if (existing) return existing
  } catch { /* storage blocked */ }
  const id = randomId()
  try { sessionStorage.setItem(SESSION_KEY, id) } catch { /* storage blocked */ }
  return id
}

/** What makes two errors "the same" for dedupe: level, type, message, and the top stack frame. */
function fingerprint(event: LogEvent) {
  const frame = event.exception?.stacktrace?.split('\n').find((line) => /^\s*at\s|@/.test(line))?.trim() ?? ''
  return `${event.level}\u0000${event.exception?.type ?? ''}\u0000${event.message}\u0000${frame}`
}

const userAttributes = (user: User) => {
  const output: Attributes = {}
  for (const [key, value] of Object.entries(user)) {
    if (value === undefined || value === null) continue
    output[key === 'username' ? 'user.name' : `user.${key}`] = key === 'id' ? String(value) : value
  }
  return normalize(output) as Record<string, unknown>
}

/** Logs with a set of attributes attached. `child()` makes one that adds more. */
export class Logger {
  private readonly sink: Sink

  /** @internal Use `init()` or `logger.child()`. */
  constructor(sink: Sink | null, protected readonly bound: Attributes) {
    // The client is its own sink; children write into their client.
    this.sink = sink ?? (this as unknown as Sink)
  }

  trace(message: string, attributes?: Attributes, extra?: Extra) { this.log('trace', message, attributes, extra) }
  debug(message: string, attributes?: Attributes, extra?: Extra) { this.log('debug', message, attributes, extra) }
  info(message: string, attributes?: Attributes, extra?: Extra) { this.log('info', message, attributes, extra) }
  warn(message: string, attributes?: Attributes, extra?: Extra) { this.log('warn', message, attributes, extra) }
  error(message: string | Error, attributes?: Attributes, extra?: Extra) { this.log('error', message, attributes, extra) }
  fatal(message: string | Error, attributes?: Attributes, extra?: Extra) { this.log('fatal', message, attributes, extra) }

  log(level: Level, message: string | Error, attributes?: Attributes, extra: Extra = {}) {
    if (message instanceof Error) return this.captureException(message, attributes, level)
    const prepared = prepareAttributes({ ...this.bound, ...attributes })
    this.sink.enqueue({ timestamp: Date.now(), level, message: String(message), ...prepared, ...extra })
  }

  /**
   * An error with its stack, like Sentry's `captureException`. Anything thrown
   * works, not only `Error`. The same thrown object is reported once, so a
   * request handler, an error middleware and a crash handler that all see it
   * send one record.
   */
  captureException(error: unknown, attributes?: Attributes, level: Level = 'error') {
    if (error !== null && typeof error === 'object' && reported.has(error)) return
    const exception = describeError(error)
    const prepared = prepareAttributes({ ...this.bound, ...attributes })
    const message = exception.message ? `${exception.type}: ${exception.message}` : exception.type
    const taken = this.sink.enqueue({ timestamp: Date.now(), level, message, ...(prepared.attributes ? { attributes: prepared.attributes } : {}), exception, event: 'exception' })
    if (taken && error !== null && typeof error === 'object') reported.add(error)
  }

  /** A record built elsewhere, e.g. by a pino or winston adapter, with its own time and exception. */
  emit(input: EmitInput) {
    const { level, message, timestamp, attributes, exception, ...extra } = input
    const prepared = prepareAttributes({ ...this.bound, ...attributes })
    const error = exception ?? prepared.exception
    this.sink.enqueue({
      timestamp: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now(),
      level, message: String(message),
      ...(prepared.attributes ? { attributes: prepared.attributes } : {}),
      ...(error ? { exception: error } : {}),
      ...extra,
    })
  }

  /** A logger that adds these attributes to everything it logs, e.g. `{ requestId }`. */
  child(attributes: Attributes): Logger {
    return new Logger(this.sink, { ...this.bound, ...attributes })
  }
}

/** `repeated`: errors held back by dedupe (sent as one record per window). */
export type ClientStats = { queued: number; sent: number; dropped: number; failed: number; repeated: number }

/**
 * A logger that finds its client when it logs: `fixroom.child()` made before
 * `init()` (at the top of a module, say) still logs once the app has started
 * the SDK.
 */
export function lazyLogger(resolve: () => FixroomClient | undefined, attributes: Attributes): Logger {
  return new Logger({ enqueue: (event) => resolve()?.enqueue(event) ?? false }, attributes)
}

export class FixroomClient extends Logger {
  private readonly options: Required<Pick<FixroomOptions, 'flushIntervalMs' | 'maxBatchSize' | 'maxQueueSize' | 'minLevel'>> & FixroomOptions
  private readonly endpoint: string
  private readonly enabled: boolean
  private readonly resource: Record<string, unknown>
  private queue: LogEvent[] = []
  private timer: Timer | undefined
  private sending: Promise<void> | undefined
  private backoffMs = 0
  private retryAt = 0
  private stopped = false
  private readonly counters = { sent: 0, dropped: 0, failed: 0, repeated: 0 }
  private readonly warned = new Set<string>()
  private readonly teardown: Array<() => void> = []
  /** Attributes on every record: `attributes` from init, then `setAttributes()`. Already normalized. */
  private context: Record<string, unknown>
  private user: Record<string, unknown> = {}
  private readonly dedupeMs: number
  private readonly repeats = new Map<string, { until: number; count: number; event: LogEvent; timer?: Timer }>()

  constructor(options: FixroomOptions) {
    // Init attributes live in the context rather than in `bound`, so loggers
    // made before init, console capture and crash reports all carry them.
    super(null, {})
    this.context = options.attributes ? normalize(options.attributes) as Record<string, unknown> : {}
    const dedupe = options.dedupe ?? true
    this.dedupeMs = dedupe === false ? 0 : Math.max(0, (dedupe === true ? undefined : dedupe.windowMs) ?? DEDUPE_WINDOW_MS)
    this.options = { flushIntervalMs: 2_000, maxBatchSize: 50, maxQueueSize: 1_000, minLevel: 'debug', ...options }
    this.endpoint = `${String(options.host ?? '').replace(/\/+$/, '')}/api/sdk/v1/logs`
    const fetchImpl = options.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    this.enabled = options.enabled !== false && Boolean(options.key && options.host && fetchImpl)
    if (options.enabled !== false && !this.enabled) {
      this.warnOnce('config', options.key && options.host ? 'no fetch is available in this runtime; pass `fetch` to init().' : '`key` and `host` are required; the SDK is disabled.')
    }
    // A browser first, as install() decides: an Electron renderer or a
    // bundle with a `process` shim is still a page.
    const browser = isBrowser()
    const node = browser ? undefined : nodeProcess()
    this.resource = {
      ...(options.service ? { 'service.name': options.service } : {}),
      ...(options.environment ? { 'deployment.environment': options.environment } : {}),
      ...(options.release ? { 'service.version': options.release } : {}),
      ...(node ? { 'process.runtime.name': 'nodejs', 'process.runtime.version': node.versions?.node, 'process.pid': node.pid } : {}),
      ...(browser && typeof navigator !== 'undefined' && navigator.userAgent ? { 'user_agent.original': navigator.userAgent } : {}),
      ...(browser && options.session !== false ? { 'session.id': browserSession() } : {}),
      ...options.resource,
    }
    if (this.enabled) this.install()
  }

  get stats(): ClientStats { return { queued: this.queue.length, ...this.counters } }

  /**
   * Who is using the app, on every record from now on (`user.id`,
   * `user.email`, `user.name`); `null` after they sign out. Keep it to what
   * you need to find their errors: these are stored with the logs.
   */
  setUser(user: User | null) {
    this.user = user ? userAttributes(user) : {}
  }

  /**
   * Sends what a user wrote as a customer ticket in the key's project. What
   * is queued is sent first, so the ticket finds this session's latest logs:
   * it carries the session, the release, the page path (never the query
   * string) and the user from `setUser()`. The project must accept in-app
   * feedback (Fixroom → Customer Tickets → Sources). Never throws.
   */
  async feedback(input: Feedback): Promise<FeedbackResult> {
    if (!this.enabled) return { ok: false, error: 'The SDK is disabled.' }
    const message = typeof input?.message === 'string' ? input.message.trim() : ''
    if (!message) return { ok: false, error: 'Feedback needs a message.' }
    await this.flush().catch(() => undefined)
    const fetchImpl = this.options.fetch ?? fetch
    const browser = isBrowser()
    const body = JSON.stringify({
      ...(browser ? { key: this.options.key } : {}),
      sdk: { name: SDK_NAME, version: SDK_VERSION },
      message,
      ...(input.subject ? { subject: input.subject } : {}),
      ...(input.email ? { email: input.email } : {}),
      ...(input.name ? { name: input.name } : {}),
      resource: this.resource,
      user: this.user,
      page: browser && typeof location !== 'undefined' ? { 'url.path': location.pathname } : {},
    })
    try {
      const response = await fetchImpl(this.endpoint.replace(/\/logs$/, '/feedback'), {
        method: 'POST',
        headers: browser ? { 'content-type': 'text/plain;charset=UTF-8' } : { 'content-type': 'application/json', authorization: `Bearer ${this.options.key}` },
        body,
      })
      const answer = await response.json().catch(() => ({})) as { id?: string; error?: string }
      if (response.ok && answer.id) return { ok: true, id: answer.id }
      return { ok: false, status: response.status, error: answer.error ?? `Fixroom answered ${response.status}.` }
    } catch (error) {
      this.debugLog('Fixroom is unreachable; the feedback was not sent', error)
      return { ok: false, error: 'Fixroom is unreachable.' }
    }
  }

  /** Adds attributes to every record from now on, e.g. `{ tenant: 'acme' }`. `undefined` removes one. */
  setAttributes(attributes: Attributes) {
    const next = { ...this.context }
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) delete next[key]
      else next[key] = normalize(value)
    }
    this.context = next
  }

  /** @internal Called by every logger. */
  enqueue(event: LogEvent): boolean {
    if (!this.enabled || this.stopped || rank(event.level) < rank(this.options.minLevel)) return false
    // The record's own attributes win, then the request's, then setAttributes(), then the user.
    const attributes = {
      ...(isBrowser() && typeof location !== 'undefined' ? { 'url.path': location.pathname } : {}),
      ...this.user, ...this.context, ...currentContext(), ...event.attributes,
    }
    if (Object.keys(attributes).length) event.attributes = attributes
    if (this.isRepeat(event)) return true
    this.accept(event)
    return true
  }

  private accept(event: LogEvent) {
    let final: LogEvent | null | undefined = event
    if (this.options.beforeSend) {
      try { final = this.options.beforeSend(event) }
      catch (error) { this.debugLog('beforeSend threw; the record is sent unchanged', error) }
    }
    if (!final) return
    this.queue.push(final)
    if (this.queue.length > this.options.maxQueueSize) {
      const excess = this.queue.length - this.options.maxQueueSize
      this.queue.splice(0, excess)
      this.counters.dropped += excess
      this.warnOnce('queue', `the queue is full (${this.options.maxQueueSize}); the oldest records are being dropped.`)
    }
    if (this.queue.length >= this.options.maxBatchSize && Date.now() >= this.retryAt) void this.flush()
    else this.schedule()
  }

  /** Sends everything queued. Resolves when it is sent, or kept for a retry. Never rejects. */
  async flush(): Promise<void> {
    if (!this.enabled) return
    if (this.sending) {
      await this.sending
      if (!this.queue.length) return
    }
    this.clearTimer()
    this.sending = this.drain().finally(() => { this.sending = undefined })
    await this.sending
  }

  /** Flushes, then stops: handlers removed, console restored, later logs ignored. */
  async shutdown(timeoutMs = 5_000): Promise<void> {
    if (this.stopped) return
    this.reportAllRepeats()
    await this.flushWithin(timeoutMs)
    this.stopped = true
    this.clearTimer()
    for (const undo of this.teardown.splice(0)) { try { undo() } catch { /* already gone */ } }
  }

  /** A flush that gives up waiting after `ms`; what is unsent stays queued. */
  private flushWithin(ms: number) {
    return Promise.race([this.flush(), new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms) as Timer; timer.unref?.() })])
  }

  // ── dedupe ─────────────────────────────────────────────────────────────

  /** True when the record repeats an error already sent in this window; it is counted instead. */
  private isRepeat(event: LogEvent) {
    if (!this.dedupeMs || rank(event.level) < rank('error')) return false
    const key = fingerprint(event)
    const now = Date.now()
    const seen = this.repeats.get(key)
    if (seen && now < seen.until) {
      seen.count += 1
      this.counters.repeated += 1
      if (!seen.timer) {
        seen.timer = setTimeout(() => this.reportRepeats(key), seen.until - now) as Timer
        seen.timer.unref?.()
      }
      return true
    }
    if (seen) this.reportRepeats(key)
    if (this.repeats.size >= MAX_REPEAT_KEYS) this.reportRepeats(this.repeats.keys().next().value as string)
    this.repeats.set(key, { until: now + this.dedupeMs, count: 0, event })
    return false
  }

  /** Sends one record for the repeats of an error, if there were any, and forgets it. */
  private reportRepeats(key: string) {
    const seen = this.repeats.get(key)
    if (!seen) return
    if (seen.timer) clearTimeout(seen.timer)
    this.repeats.delete(key)
    if (!seen.count || this.stopped) return
    this.accept({ ...seen.event, timestamp: Date.now(), attributes: { ...seen.event.attributes, 'log.repeated': seen.count, 'log.repeated_window_ms': this.dedupeMs } })
  }

  private reportAllRepeats() {
    for (const key of [...this.repeats.keys()]) this.reportRepeats(key)
  }

  // ── sending ────────────────────────────────────────────────────────────

  private async drain() {
    while (this.queue.length && !(this.retryAt && Date.now() < this.retryAt)) {
      const batch = this.queue.splice(0, this.options.maxBatchSize)
      const outcome = await this.send(batch)
      if (outcome === 'retry') {
        // Back to the front, in order, within the queue's bound.
        this.queue.unshift(...batch)
        if (this.queue.length > this.options.maxQueueSize) {
          const excess = this.queue.length - this.options.maxQueueSize
          this.queue.splice(this.queue.length - excess, excess)
          this.counters.dropped += excess
        }
        break
      }
    }
    if (this.queue.length) this.schedule()
  }

  private body(logs: LogEvent[], withKey: boolean) {
    return JSON.stringify({ ...(withKey ? { key: this.options.key } : {}), sdk: { name: SDK_NAME, version: SDK_VERSION }, resource: this.resource, logs })
  }

  private async send(batch: LogEvent[]): Promise<'ok' | 'retry' | 'dropped'> {
    const fetchImpl = this.options.fetch ?? fetch
    const browser = isBrowser()
    // In a browser the key rides in a text/plain body: a "simple" request needs
    // no CORS preflight. On a server, an Authorization header.
    const body = this.body(batch, browser)
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    const timeout = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) as Timer : undefined
    timeout?.unref?.()
    let response: Response
    try {
      response = await fetchImpl(this.endpoint, {
        method: 'POST',
        headers: browser ? { 'content-type': 'text/plain;charset=UTF-8' } : { 'content-type': 'application/json', authorization: `Bearer ${this.options.key}` },
        body,
        ...(browser && body.length < BEACON_LIMIT ? { keepalive: true } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      })
    } catch (error) {
      this.debugLog('Fixroom is unreachable; will retry', error)
      this.backOff()
      return 'retry'
    } finally {
      if (timeout) clearTimeout(timeout)
    }
    if (response.ok) {
      const result = await response.json().catch(() => ({})) as { accepted?: number; dropped?: number }
      this.counters.sent += result.accepted ?? batch.length
      this.counters.dropped += result.dropped ?? 0
      this.backoffMs = 0
      this.retryAt = 0
      return 'ok'
    }
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = Number(response.headers.get('retry-after'))
      this.backOff(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : undefined)
      return 'retry'
    }
    // 400, 401, 413: sending it again would get the same answer.
    this.counters.failed += batch.length
    const detail = await response.json().then((value: { error?: string }) => value.error ?? '').catch(() => '')
    this.warnOnce(`status-${response.status}`, `Fixroom refused ${batch.length} record(s) (${response.status})${detail ? `: ${detail}` : ''}`)
    return 'dropped'
  }

  private backOff(ms?: number) {
    this.backoffMs = ms ?? Math.min(this.backoffMs ? this.backoffMs * 2 : 1_000, MAX_BACKOFF_MS)
    this.retryAt = Date.now() + this.backoffMs
  }

  private schedule() {
    if (this.timer || this.stopped || !this.queue.length) return
    const wait = Math.max(this.options.flushIntervalMs, this.retryAt - Date.now())
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush() }, wait) as Timer
    // Never the reason a Node process stays alive.
    this.timer.unref?.()
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** The last records of a closing page. A beacon survives the unload; a fetch may not. */
  private flushWithBeacon() {
    this.reportAllRepeats()
    if (!this.queue.length) return
    const beacon = typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' ? navigator.sendBeacon.bind(navigator) : undefined
    if (!beacon) { void this.flush(); return }
    while (this.queue.length) {
      let count = Math.min(this.queue.length, this.options.maxBatchSize)
      let body = this.body(this.queue.slice(0, count), true)
      while (body.length > BEACON_LIMIT && count > 1) { count = Math.ceil(count / 2); body = this.body(this.queue.slice(0, count), true) }
      if (!beacon(this.endpoint, new Blob([body], { type: 'text/plain;charset=UTF-8' }))) { void this.flush(); return }
      this.queue.splice(0, count)
      this.counters.sent += count
    }
  }

  // ── hooks into the runtime ─────────────────────────────────────────────

  private install() {
    const { captureErrors = true, captureConsole = false } = this.options
    const node = nodeProcess()
    if (isBrowser()) {
      const onHide = () => { if (document.visibilityState === 'hidden') this.flushWithBeacon() }
      const onPageHide = () => this.flushWithBeacon()
      document.addEventListener('visibilitychange', onHide)
      window.addEventListener('pagehide', onPageHide)
      this.teardown.push(() => { document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', onPageHide) })
      if (captureErrors) {
        const onError = (event: ErrorEvent) => {
          const where = { 'error.source': 'window.onerror', ...(event.filename ? { 'code.filepath': event.filename, 'code.lineno': event.lineno, 'code.column': event.colno } : {}) }
          if (event.error !== undefined && event.error !== null) this.captureException(event.error, where)
          else this.log('error', event.message || 'Script error', where)
        }
        const onRejection = (event: PromiseRejectionEvent) => this.captureException(event.reason, { 'error.source': 'unhandledrejection' })
        window.addEventListener('error', onError)
        window.addEventListener('unhandledrejection', onRejection)
        this.teardown.push(() => { window.removeEventListener('error', onError); window.removeEventListener('unhandledrejection', onRejection) })
      }
    } else if (node) {
      // `beforeExit` fires when the event loop empties: send what is left.
      if (this.options.flushOnExit !== false) {
        const onBeforeExit = () => { this.reportAllRepeats(); if (this.queue.length) void this.flush() }
        node.on('beforeExit', onBeforeExit)
        this.teardown.push(() => node.off('beforeExit', onBeforeExit))
        // A stop signal: send what is queued. Listening replaces Node's own
        // "exit at once", so when the app has no handler of its own, the
        // signal is raised again afterwards and the process stops as before.
        for (const signal of ['SIGTERM', 'SIGINT'] as const) {
          const onSignal = () => {
            const appHandles = node.listenerCount(signal) > 1
            this.reportAllRepeats()
            void this.flushWithin(EXIT_FLUSH_MS).then(() => {
              if (appHandles) return
              node.off(signal, onSignal)
              if (typeof node.pid === 'number') node.kill(node.pid, signal)
              else node.exit(1)
            })
          }
          node.on(signal, onSignal)
          this.teardown.push(() => node.off(signal, onSignal))
        }
      }
      if (captureErrors) {
        // Unhandled rejections reach here too: Node turns them into uncaught
        // exceptions by default. Listening changes what a crash does, so when
        // nobody else listens, the SDK keeps Node's behaviour: print, exit 1.
        const onUncaught = (error: unknown, origin?: unknown) => {
          this.captureException(error, { 'error.source': origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException' }, 'fatal')
          if (node.listenerCount('uncaughtException') > 1) return
          const exit = () => { originalConsole.error(error); node.exit(1) }
          const timer = setTimeout(exit, EXIT_FLUSH_MS) as Timer
          void this.flush().then(() => { clearTimeout(timer); exit() })
        }
        node.on('uncaughtException', onUncaught as (...args: unknown[]) => void)
        this.teardown.push(() => node.off('uncaughtException', onUncaught as (...args: unknown[]) => void))
      }
    }
    if (captureConsole) this.wrapConsole(captureConsole === true ? (Object.keys(CONSOLE_LEVEL) as ConsoleMethod[]) : captureConsole)
  }

  private wrapConsole(methods: ConsoleMethod[]) {
    let inside = false
    for (const method of methods) {
      const original = console[method]
      if (typeof original !== 'function') continue
      const wrapped = (...args: unknown[]) => {
        original.apply(console, args)
        if (inside) return
        inside = true
        try {
          const { message, exception } = formatArguments(args)
          const prepared = prepareAttributes({ ...this.bound, 'log.origin': 'console' })
          this.enqueue({ timestamp: Date.now(), level: CONSOLE_LEVEL[method], message, attributes: prepared.attributes, ...(exception ? { exception } : {}) })
        } finally { inside = false }
      }
      console[method] = wrapped
      this.teardown.push(() => { if (console[method] === wrapped) console[method] = original })
    }
  }

  private warnOnce(key: string, message: string) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    originalConsole.warn(`[fixroom] ${message}`)
  }

  private debugLog(message: string, detail?: unknown) {
    if (this.options.debug) originalConsole.debug(`[fixroom] ${message}`, detail ?? '')
  }
}
