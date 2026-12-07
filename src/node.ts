/**
 * @fixroom/sdk/node: request context for Node servers.
 *
 * ```ts
 * import { withContext } from '@fixroom/sdk/node'
 *
 * withContext({ 'request.id': id, tenant: 'acme' }, () => handle(request))
 * // every fixroom.* call inside handle(), however deep, carries both attributes
 * ```
 *
 * Importing this module is what turns it on: it registers an
 * AsyncLocalStorage reader with the core. The Express and Fastify
 * integrations use it.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import { setContextProvider } from './context.js'
import { normalize } from './serialize.js'
import type { Attributes } from './types.js'

const storage = new AsyncLocalStorage<Record<string, unknown>>()
setContextProvider(() => storage.getStore())

/** Runs `fn` with these attributes on every record logged inside it, added to any context it is already in. */
export function withContext<Result>(attributes: Attributes, fn: () => Result): Result {
  const next = { ...storage.getStore(), ...(normalize(attributes) as Record<string, unknown>) }
  return storage.run(next, fn)
}

/** The attributes of the context this code runs in, if any. */
export function getContext(): Record<string, unknown> | undefined {
  return storage.getStore()
}

/** A request id from an incoming header when it is a sensible one, otherwise a new one. */
export function requestId(incoming: unknown): string {
  const value = Array.isArray(incoming) ? incoming[0] : incoming
  return typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? value : randomUUID()
}

/** The path of a URL without its query string, which may carry tokens or personal data. */
export function pathOf(url: string | undefined): string {
  if (!url) return '/'
  const end = url.search(/[?#]/)
  return end === -1 ? url : url.slice(0, end)
}
