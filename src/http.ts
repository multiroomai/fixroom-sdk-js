/**
 * What the Express and Fastify integrations share: which client to use, the
 * attributes of a request, and one record per finished request.
 */

import type { FixroomClient } from './client.js'
import { getClient } from './index.js'
import type { Level } from './types.js'

export type HttpOptions = {
  /** The client to report to. Defaults to the one `init()` made, looked up per request. */
  client?: FixroomClient
  /** One record per finished request: method, path, status, duration. Default true. */
  logRequests?: boolean
  /** Requests to leave out of request logging, e.g. health checks. Errors are still reported. */
  ignore?: (request: { method?: string; path: string }) => boolean
  /** Report errors that answer with a status below 500 too (validation, not found). Default false. */
  captureClientErrors?: boolean
}

export const clientFrom = (options: HttpOptions) => () => options.client ?? getClient()

/** The status an error asks for (`status` / `statusCode`, as http-errors and Fastify set it), or 500. */
export function statusOf(error: unknown): number {
  const candidate = error && typeof error === 'object' ? ((error as { statusCode?: unknown }).statusCode ?? (error as { status?: unknown }).status) : undefined
  return typeof candidate === 'number' && candidate >= 400 && candidate <= 599 ? candidate : 500
}

const levelFor = (status: number, aborted: boolean): Level => aborted ? 'warn' : status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'

export function logRequest(client: FixroomClient | undefined, request: { method: string; path: string; route?: string; attributes: Record<string, unknown> }, status: number, durationMs: number, aborted = false) {
  if (!client) return
  const { method, path, route } = request
  client.log(levelFor(status, aborted), `${method} ${route ?? path} ${aborted ? 'aborted' : status}`, {
    ...request.attributes,
    'http.response.status_code': status,
    'http.server.request.duration_ms': Math.round(durationMs * 10) / 10,
    ...(route ? { 'http.route': route } : {}),
    ...(aborted ? { 'http.aborted': true } : {}),
  }, { event: 'http.request' })
}
