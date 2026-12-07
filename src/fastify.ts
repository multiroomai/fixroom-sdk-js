/**
 * @fixroom/sdk/fastify: request context, request logs and error reports for
 * Fastify (4 and 5).
 *
 * ```ts
 * import { fixroom } from '@fixroom/sdk'
 * import { fixroomFastify } from '@fixroom/sdk/fastify'
 *
 * fixroom.init({ key: process.env.FIXROOM_KEY, host: 'https://fixroom.example.com', service: 'api' })
 * await app.register(fixroomFastify, { ignore: ({ path }) => path === '/health' })
 * ```
 *
 * The request id is Fastify's own `request.id`, so Fixroom's records and
 * Fastify's pino logs can be matched.
 */

import { performance } from 'node:perf_hooks'

import { clientFrom, logRequest, statusOf, type HttpOptions } from './http.js'
import { pathOf, withContext } from './node.js'

/** The parts of a Fastify request the plugin reads. */
export type FastifyRequestLike = { id?: unknown; method: string; url: string; routeOptions?: { url?: string }; routerPath?: string }
export type FastifyReplyLike = { statusCode: number }
type Done = (error?: Error) => void
/** The parts of a Fastify instance the plugin uses. */
export type FastifyLike = {
  addHook(name: 'onRequest' | 'onResponse', hook: (request: FastifyRequestLike, reply: FastifyReplyLike, done: Done) => void): unknown
  addHook(name: 'onError', hook: (request: FastifyRequestLike, reply: FastifyReplyLike, error: Error, done: Done) => void): unknown
}

type Seen = { started: number; attributes: Record<string, unknown>; method: string; path: string; logged: boolean }

const routeOf = (request: FastifyRequestLike) => request.routeOptions?.url ?? request.routerPath

export function fixroomFastify(instance: FastifyLike, options: HttpOptions, done: Done) {
  const client = clientFrom(options ?? {})
  const seen = new WeakMap<object, Seen>()
  instance.addHook('onRequest', (request, _reply, next) => {
    const path = pathOf(request.url)
    const attributes = { ...(request.id !== undefined ? { 'request.id': String(request.id) } : {}), 'http.request.method': request.method, 'url.path': path }
    seen.set(request, { started: performance.now(), attributes, method: request.method, path, logged: options?.logRequests !== false && !options?.ignore?.({ method: request.method, path }) })
    // The rest of the request runs inside the context: that is how
    // @fastify/request-context does it too.
    withContext(attributes, () => next())
  })
  instance.addHook('onResponse', (request, reply, next) => {
    const entry = seen.get(request)
    if (entry?.logged) logRequest(client(), { method: entry.method, path: entry.path, route: routeOf(request), attributes: entry.attributes }, reply.statusCode, performance.now() - entry.started)
    next()
  })
  instance.addHook('onError', (request, _reply, error, next) => {
    const status = statusOf(error)
    if (status >= 500 || options?.captureClientErrors) {
      const attributes = seen.get(request)?.attributes ?? { 'http.request.method': request.method, 'url.path': pathOf(request.url) }
      const route = routeOf(request)
      client()?.captureException(error, { ...attributes, ...(route ? { 'http.route': route } : {}), 'http.response.status_code': status, 'error.source': 'fastify' })
    }
    next()
  })
  done()
}

// What fastify-plugin sets: the hooks apply to the whole app, not only to an
// encapsulated child context.
Object.assign(fixroomFastify, { [Symbol.for('skip-override')]: true, [Symbol.for('fastify.display-name')]: '@fixroom/sdk' })

export default fixroomFastify
