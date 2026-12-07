/**
 * @fixroom/sdk/express: request context, request logs and error reports for
 * Express (4 and 5), and for plain `node:http` handlers.
 *
 * ```ts
 * import { fixroom } from '@fixroom/sdk'
 * import { requestHandler, errorHandler } from '@fixroom/sdk/express'
 *
 * fixroom.init({ key: process.env.FIXROOM_KEY, host: 'https://fixroom.example.com', service: 'api' })
 * app.use(requestHandler())   // first: every log in a request carries its request.id
 * // … routes …
 * app.use(errorHandler())     // after the routes, before your own error handler
 * ```
 */

import { performance } from 'node:perf_hooks'

import { clientFrom, logRequest, statusOf, type HttpOptions } from './http.js'
import { pathOf, requestId, withContext } from './node.js'

type Headers = Record<string, string | string[] | undefined>
/** The parts of Express's request (or `http.IncomingMessage`) the integration reads. */
export type RequestLike = { method?: string; url?: string; originalUrl?: string; baseUrl?: string; headers: Headers; route?: { path?: unknown }; id?: unknown }
/** The parts of Express's response (or `http.ServerResponse`) it reads. */
export type ResponseLike = { statusCode: number; headersSent?: boolean; writableFinished?: boolean; setHeader(name: string, value: string): unknown; once(event: 'finish' | 'close', listener: () => void): unknown }

export type RequestHandlerOptions = HttpOptions & {
  /** The header a request id is taken from and answered with. Default `x-request-id`. */
  requestIdHeader?: string
  /** Answer with the request id, so a user's report can be matched to the logs. Default true. */
  setResponseHeader?: boolean
}

const requests = new WeakMap<object, Record<string, unknown>>()

const routeOf = (request: RequestLike) => typeof request.route?.path === 'string' ? `${request.baseUrl ?? ''}${request.route.path}` : undefined

/**
 * Gives each request an id (`x-request-id` when the caller sent a sensible
 * one), runs the rest of the request in its context, and logs it when it
 * finishes: 5xx as error, 4xx as warn, the rest as info. Query strings are
 * never recorded.
 */
export function requestHandler(options: RequestHandlerOptions = {}) {
  const client = clientFrom(options)
  const header = (options.requestIdHeader ?? 'x-request-id').toLowerCase()
  return function fixroomRequest(request: RequestLike, response: ResponseLike, next: (error?: unknown) => void) {
    const id = requestId(request.headers[header])
    if (options.setResponseHeader !== false && !response.headersSent) response.setHeader(header, id)
    if (request.id === undefined) request.id = id
    const method = request.method ?? 'GET'
    const path = pathOf(request.originalUrl ?? request.url)
    const attributes = { 'request.id': id, 'http.request.method': method, 'url.path': path }
    requests.set(request, attributes)
    if (options.logRequests !== false && !options.ignore?.({ method, path })) {
      const started = performance.now()
      let done = false
      const finish = (aborted: boolean) => {
        if (done) return
        done = true
        logRequest(client(), { method, path, route: routeOf(request), attributes }, response.statusCode, performance.now() - started, aborted)
      }
      response.once('finish', () => finish(false))
      response.once('close', () => finish(response.writableFinished === false))
    }
    withContext(attributes, () => next())
  }
}

/**
 * Reports an error a route passed on (or threw), with the request's
 * attributes, then hands it to the next error handler. Errors that answer
 * below 500 are left out unless `captureClientErrors` is set.
 */
export function errorHandler(options: HttpOptions = {}) {
  const client = clientFrom(options)
  // Four parameters: that is how Express recognises an error handler.
  return function fixroomError(error: unknown, request: RequestLike, _response: ResponseLike, next: (error?: unknown) => void) {
    const status = statusOf(error)
    if (status >= 500 || options.captureClientErrors) {
      const attributes = requests.get(request) ?? { 'http.request.method': request.method, 'url.path': pathOf(request.originalUrl ?? request.url) }
      client()?.captureException(error, { ...attributes, ...(routeOf(request) ? { 'http.route': routeOf(request) } : {}), 'http.response.status_code': status, 'error.source': 'express' })
    }
    next(error)
  }
}
