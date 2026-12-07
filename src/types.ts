export type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'
export const LEVELS: readonly Level[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal']

export type Attributes = Record<string, unknown>

export type ExceptionInfo = { type: string; message: string; stacktrace?: string }

/** Who is using the app, for `setUser()`. Sent as `user.id`, `user.email`, `user.name` and `user.<key>`. */
export type User = { id?: string | number; email?: string; username?: string; [key: string]: unknown }

/** One record, as the SDK sends it. */
export type LogEvent = {
  /** Milliseconds since the epoch. */
  timestamp: number
  level: Level
  message: string
  attributes?: Record<string, unknown>
  traceId?: string
  spanId?: string
  /** A name for the kind of event, e.g. `checkout.completed`. `exception` for captured errors. */
  event?: string
  exception?: ExceptionInfo
}

/** What a user tells you from inside your app, for `fixroom.feedback()`. */
export type Feedback = {
  /** What they wrote. Required. */
  message: string
  /** A short title; the first line of the message when left out. */
  subject?: string
  /** Where to reach them; `setUser()`'s email when left out. */
  email?: string
  /** Their name; `setUser()`'s name when left out. */
  name?: string
}

/** Whether Fixroom took the feedback: the ticket's id, or why not. */
export type FeedbackResult = { ok: true; id: string } | { ok: false; status?: number; error: string }

export type FixroomOptions = {
  /** The project's SDK key from Fixroom (Project → Logs Monitoring → SDK keys). Starts with `fxk_`. */
  key: string
  /** Where Fixroom is, e.g. `https://fixroom.example.com`. */
  host: string
  /** The service name logs are grouped by. Defaults to the key's name in Fixroom. */
  service?: string
  /** Defaults to the key's environment in Fixroom. */
  environment?: string
  /** Your app's version or commit, recorded as `service.version`. */
  release?: string
  /** More resource attributes, sent once per batch. */
  resource?: Attributes
  /** Attributes added to every record. */
  attributes?: Attributes
  /** Records below this level are not sent. Default `debug`. */
  minLevel?: Level
  /** Report uncaught errors and unhandled rejections. Default true. */
  captureErrors?: boolean
  /**
   * In Node, send what is queued when the process is stopped (SIGTERM, SIGINT)
   * or runs out of work. With no handler of its own for the signal, the
   * process then stops as it would have. Default true.
   */
  flushOnExit?: boolean
  /**
   * The same error (level, message, type and top frame) is sent once per
   * window; repeats are counted and sent as one record with `log.repeated`
   * when the window ends, so an error in a loop cannot use up the key's rate
   * limit. Applies to `error` and `fatal` records. Default true, 60 s.
   */
  dedupe?: boolean | { windowMs?: number }
  /** In browsers, a `session.id` per tab, kept across reloads, so one visit's logs can be found together. Default true. */
  session?: boolean
  /** Also send `console.*` calls. `true` for all, or the console methods to take. Default false. */
  captureConsole?: boolean | Array<'debug' | 'log' | 'info' | 'warn' | 'error'>
  /** How long a record may wait before its batch is sent. Default 2000 ms. */
  flushIntervalMs?: number
  /** A batch is sent at once when it reaches this size. Default 50. */
  maxBatchSize?: number
  /** Records held while Fixroom is unreachable; the oldest are dropped past it. Default 1000. */
  maxQueueSize?: number
  /** Change or drop a record before it leaves the app, e.g. to redact. Return null to drop. */
  beforeSend?: (event: LogEvent) => LogEvent | null | undefined
  /** `false` turns the SDK into a no-op, e.g. in tests. Default true. */
  enabled?: boolean
  /** Print what the SDK is doing to the console. Default false. */
  debug?: boolean
  /** For tests, or runtimes without a global fetch. */
  fetch?: typeof fetch
}
