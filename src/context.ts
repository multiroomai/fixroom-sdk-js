/**
 * Where per-request attributes come from. The core cannot import
 * `node:async_hooks` (it runs in browsers), so `@fixroom/sdk/node` registers
 * an AsyncLocalStorage reader here, and every record picks up the attributes
 * of the request it was logged in.
 */

type Provider = () => Record<string, unknown> | undefined

let provider: Provider | undefined

/** @internal Set by `@fixroom/sdk/node`. */
export function setContextProvider(next: Provider | undefined) {
  provider = next
}

/** The current request's attributes, already normalized; empty outside one. */
export function currentContext(): Record<string, unknown> | undefined {
  if (!provider) return undefined
  try { return provider() } catch { return undefined }
}
