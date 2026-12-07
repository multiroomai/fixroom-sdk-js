/**
 * @fixroom/sdk: send an application's logs and errors to a Fixroom project.
 *
 * ```ts
 * import { fixroom } from '@fixroom/sdk'
 *
 * fixroom.init({ key: 'fxk_…', host: 'https://fixroom.example.com', service: 'checkout' })
 * fixroom.info('order placed', { orderId: 42 })
 * try { pay() } catch (error) { fixroom.captureException(error, { orderId: 42 }) }
 * ```
 *
 * No OpenTelemetry: records go as plain JSON to `/api/sdk/v1/logs`, batched,
 * retried with backoff while Fixroom is unreachable, and sent with a beacon
 * as a page closes. Uncaught errors and unhandled rejections are reported by
 * default; `console.*` capture is opt-in.
 *
 * Server frameworks and loggers have their own entry points, so the browser
 * bundle never sees `node:` imports: `@fixroom/sdk/node` (request context),
 * `/express`, `/fastify`, `/pino` and `/winston`.
 */

import { FixroomClient, Logger, lazyLogger, type EmitInput } from './client.js'
import type { Attributes, Feedback, FeedbackResult, FixroomOptions, Level, User } from './types.js'

export { FixroomClient, Logger, SDK_NAME, SDK_VERSION, type ClientStats, type EmitInput } from './client.js'
export { describeError } from './serialize.js'
export type { Attributes, ExceptionInfo, Feedback, FeedbackResult, FixroomOptions, Level, LogEvent, User } from './types.js'

let current: FixroomClient | undefined
// What the shortcuts were told before (or across) init(), e.g. a user
// restored from a session before the SDK started.
let savedUser: User | null = null
let savedAttributes: Attributes = {}

/** Starts the SDK and makes it the one the `fixroom.*` shortcuts use. Calling it again replaces the previous client. */
export function init(options: FixroomOptions): FixroomClient {
  const previous = current
  current = new FixroomClient(options)
  if (savedUser) current.setUser(savedUser)
  if (Object.keys(savedAttributes).length) current.setAttributes(savedAttributes)
  if (previous) void previous.shutdown()
  return current
}

/** The client `init()` made, if any. */
export function getClient() { return current }

/**
 * Wraps a serverless or edge handler (AWS Lambda, Vercel, Netlify, a Next.js
 * route) so what it logged is sent before it returns: such a runtime freezes
 * once the response is out, before the SDK's timer fires. An error the handler
 * throws is reported, then thrown on. On Cloudflare Workers, use
 * `ctx.waitUntil(fixroom.flush())` instead, so the response is not held up.
 */
export function withFlush<Args extends unknown[], Result>(handler: (...args: Args) => Result | Promise<Result>): (...args: Args) => Promise<Result> {
  return async (...args: Args) => {
    try {
      return await handler(...args)
    } catch (error) {
      current?.captureException(error, { 'error.source': 'handler' })
      throw error
    } finally {
      await (current?.flush() ?? Promise.resolve())
    }
  }
}

type Extra = Parameters<Logger['log']>[3]

/**
 * The shortcuts, for code that should not have to pass a client around. Before
 * `init()` they do nothing, so a library can log without knowing whether the
 * app set Fixroom up.
 */
export const fixroom = {
  init,
  getClient,
  trace: (message: string, attributes?: Attributes, extra?: Extra) => current?.trace(message, attributes, extra),
  debug: (message: string, attributes?: Attributes, extra?: Extra) => current?.debug(message, attributes, extra),
  info: (message: string, attributes?: Attributes, extra?: Extra) => current?.info(message, attributes, extra),
  warn: (message: string, attributes?: Attributes, extra?: Extra) => current?.warn(message, attributes, extra),
  error: (message: string | Error, attributes?: Attributes, extra?: Extra) => current?.error(message, attributes, extra),
  fatal: (message: string | Error, attributes?: Attributes, extra?: Extra) => current?.fatal(message, attributes, extra),
  log: (level: Level, message: string | Error, attributes?: Attributes, extra?: Extra) => current?.log(level, message, attributes, extra),
  captureException: (error: unknown, attributes?: Attributes, level?: Level) => current?.captureException(error, attributes, level),
  emit: (input: EmitInput) => current?.emit(input),
  /**
   * A logger bound to attributes. It finds the client when it logs, so one
   * made at the top of a module, before `init()` ran, still logs afterwards.
   */
  child: (attributes: Attributes): Logger => lazyLogger(() => current, attributes),
  /** Who is using the app, on every record from now on; `null` after sign-out. */
  setUser: (user: User | null) => { savedUser = user; current?.setUser(user) },
  /** Attributes on every record from now on; `undefined` removes one. */
  setAttributes: (attributes: Attributes) => { savedAttributes = { ...savedAttributes, ...attributes }; current?.setAttributes(attributes) },
  /**
   * Sends what a user wrote as a customer ticket, linked to this session's
   * logs. Before `init()` it answers `{ ok: false }`.
   */
  feedback: (input: Feedback): Promise<FeedbackResult> => current?.feedback(input) ?? Promise.resolve({ ok: false, error: 'Call fixroom.init() first.' }),
  withFlush,
  flush: () => current?.flush() ?? Promise.resolve(),
  shutdown: (timeoutMs?: number) => current?.shutdown(timeoutMs) ?? Promise.resolve(),
}

export default fixroom
