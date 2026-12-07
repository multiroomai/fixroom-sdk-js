import assert from 'assert/strict'
import { spawn } from 'child_process'
import http from 'http'
import path from 'path'
import type { AddressInfo } from 'net'
import { FixroomClient, fixroom, init, withFlush } from '../src/index.js'
import type { LogEvent } from '../src/types.js'

/** The SDK: batched, retried, bounded, never throwing into the app, and reporting a crash before Node exits. */

type Sent = { url: string; headers: Record<string, string>; body: { key?: string; sdk: { name: string }; resource: Record<string, unknown>; logs: LogEvent[] } }

function fakeFetch(statuses: number[] = []) {
  const sent: Sent[] = []
  const impl = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    const status = statuses.shift() ?? 200
    const logs = JSON.parse(String(init.body)).logs as unknown[]
    return new Response(JSON.stringify(status === 200 ? { accepted: logs.length, dropped: 0 } : { error: 'nope' }), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { sent, impl }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const base = { key: 'fxk_test', host: 'https://fixroom.example.com/', captureErrors: false, flushIntervalMs: 60_000 }

async function main() {
  // ── batching and shape ───────────────────────────────────────────────
  {
    const { sent, impl } = fakeFetch()
    const client = new FixroomClient({ ...base, fetch: impl, service: 'checkout', release: '1.4.2', environment: 'staging', attributes: { region: 'eu' } })
    client.info('order placed', { order: { id: 42 } })
    const request = client.child({ requestId: 'r-1' })
    request.warn('slow', { ms: 1200 }, { traceId: '5b8efff798038103d269b633813fc60c' })
    request.error('payment failed', { err: new TypeError('card declined') })
    client.debug('kept at the default level')
    assert.equal(sent.length, 0, 'nothing is sent before the batch is due')
    await client.flush()
    assert.equal(sent.length, 1, 'one request for the batch')
    const [{ url, headers, body }] = sent
    assert.equal(url, 'https://fixroom.example.com/api/sdk/v1/logs')
    assert.equal(headers.authorization, 'Bearer fxk_test', 'on a server the key is a header')
    assert.equal(body.key, undefined)
    assert.deepEqual([body.resource['service.name'], body.resource['service.version'], body.resource['deployment.environment'], body.resource['process.runtime.name']], ['checkout', '1.4.2', 'staging', 'nodejs'])
    assert.equal(body.sdk.name, 'fixroom-js')
    assert.deepEqual(body.logs.map((log) => [log.level, log.message]), [['info', 'order placed'], ['warn', 'slow'], ['error', 'payment failed'], ['debug', 'kept at the default level']])
    assert.deepEqual(body.logs[0].attributes, { region: 'eu', order: { id: 42 } })
    assert.deepEqual(body.logs[1].attributes, { region: 'eu', requestId: 'r-1', ms: 1200 }, 'a child adds its attributes')
    assert.equal(body.logs[1].traceId, '5b8efff798038103d269b633813fc60c')
    assert.deepEqual([body.logs[2].exception?.type, body.logs[2].exception?.message], ['TypeError', 'card declined'], 'an error among the attributes becomes the exception')
    assert.equal(body.logs[2].attributes?.err, 'TypeError: card declined')
    assert.deepEqual(client.stats, { queued: 0, sent: 4, dropped: 0, failed: 0, repeated: 0 })
    await client.shutdown()
    client.info('after shutdown')
    assert.equal(client.stats.queued, 0, 'a stopped client ignores logs')
  }

  // ── errors, levels, redaction, and awkward values ────────────────────
  {
    const { sent, impl } = fakeFetch()
    const client = new FixroomClient({
      ...base, fetch: impl, minLevel: 'info',
      beforeSend: (event) => event.message.includes('secret') ? null : { ...event, attributes: { ...event.attributes, ...(event.attributes?.password ? { password: '[redacted]' } : {}) } },
    })
    const root = new Error('connection reset')
    client.captureException(new Error('could not charge', { cause: root }), { orderId: 7 })
    client.captureException('a thrown string')
    client.error(new RangeError('out of range'))
    client.debug('below the minimum level')
    client.info('login', { password: 'hunter2' })
    client.info('the secret is 42')
    const circular: Record<string, unknown> = { name: 'loop', big: 10n, when: new Date(0) }
    circular.self = circular
    client.info('circular', { circular })
    await client.flush()
    const logs = sent[0].body.logs
    assert.deepEqual(logs.map((log) => log.message), ['Error: could not charge', 'Error: a thrown string', 'RangeError: out of range', 'login', 'circular'])
    assert.equal(logs[0].event, 'exception')
    assert.match(logs[0].exception!.stacktrace!, /Caused by: Error: connection reset/, 'the cause chain is kept')
    assert.equal(logs[2].level, 'error')
    assert.equal(logs[3].attributes?.password, '[redacted]', 'beforeSend can redact')
    assert.deepEqual(logs[4].attributes?.circular, { name: 'loop', big: '10', when: '1970-01-01T00:00:00.000Z', self: '[Circular]' }, 'nothing an app logs can throw')
    await client.shutdown()
  }

  // ── a full batch goes at once ────────────────────────────────────────
  {
    const { sent, impl } = fakeFetch()
    const client = new FixroomClient({ ...base, fetch: impl, maxBatchSize: 3 })
    for (let index = 0; index < 7; index += 1) client.info(`line ${index}`)
    await sleep(10)
    assert.deepEqual(sent.map((request) => request.body.logs.length), [3, 3, 1], 'a full batch starts sending without waiting for the timer, and the send drains the rest')
    await client.shutdown()
  }

  // ── retry with backoff, give up on a refusal ─────────────────────────
  {
    const { sent, impl } = fakeFetch([503, 200, 401])
    const client = new FixroomClient({ ...base, fetch: impl })
    client.info('first')
    await client.flush()
    assert.deepEqual([sent.length, client.stats.queued], [1, 1], 'a 503 keeps the batch')
    await client.flush()
    assert.equal(sent.length, 1, 'and waits out the backoff before trying again')
    await sleep(1_050)
    await client.flush()
    assert.deepEqual([sent.length, client.stats.sent, client.stats.queued], [2, 1, 0])
    client.info('refused')
    await client.flush()
    assert.deepEqual([client.stats.failed, client.stats.queued], [1, 0], 'a 401 is not retried: it would fail the same way')
    await client.shutdown()
  }

  // ── the queue is bounded while Fixroom is away ───────────────────────
  {
    const impl = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    const client = new FixroomClient({ ...base, fetch: impl, maxQueueSize: 5 })
    for (let index = 0; index < 8; index += 1) client.info(`line ${index}`)
    await client.flush()
    assert.deepEqual([client.stats.queued, client.stats.dropped], [5, 3], 'the oldest are dropped, and counted')
    await client.shutdown(50)
  }

  // ── console capture, restored on shutdown ────────────────────────────
  {
    const { sent, impl } = fakeFetch()
    const before = console.warn
    const silenced = console.warn
    const client = new FixroomClient({ ...base, fetch: impl, captureConsole: ['warn'] })
    assert.notEqual(console.warn, silenced)
    const printed: unknown[][] = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown) => { printed.push([chunk]); return true }) as typeof process.stderr.write
    try { console.warn('disk at', 91, '%', { mount: '/' }) } finally { process.stderr.write = originalWrite }
    assert.equal(printed.length, 1, 'the console still prints')
    await client.flush()
    assert.equal(sent[0].body.logs[0].message, 'disk at 91 % {"mount":"/"}')
    assert.deepEqual([sent[0].body.logs[0].level, sent[0].body.logs[0].attributes?.['log.origin']], ['warn', 'console'])
    await client.shutdown()
    assert.equal(console.warn, before, 'shutdown puts the console back')
  }

  // ── no key, no network; shortcuts before init do nothing ────────────
  {
    const { sent, impl } = fakeFetch()
    const quiet = console.warn
    console.warn = () => {}
    let client: FixroomClient
    try { client = new FixroomClient({ key: '', host: '', fetch: impl, captureErrors: false }) } finally { console.warn = quiet }
    client.info('nowhere')
    await client.flush()
    assert.equal(sent.length, 0)
    assert.equal(fixroom.info('before init'), undefined)
    fixroom.child({ a: 1 }).info('also nowhere')
    const made = init({ ...base, fetch: impl })
    fixroom.info('through the shortcut')
    await fixroom.flush()
    assert.equal(sent[0].body.logs[0].message, 'through the shortcut')
    assert.equal(fixroom.getClient(), made)
    await fixroom.shutdown()
  }

  // ── context: init attributes, setAttributes, setUser, and loggers made before init ──
  {
    const { sent, impl } = fakeFetch()
    const early = fixroom.child({ module: 'billing' })
    fixroom.setUser({ id: 7, email: 'ana@example.com', username: 'ana', plan: 'pro' })
    init({ ...base, fetch: impl, attributes: { region: 'eu', tenant: 'acme' } })
    early.info('made before init', { tenant: 'override' })
    fixroom.setAttributes({ tenant: undefined, build: 12 })
    fixroom.info('after setAttributes')
    fixroom.setUser(null)
    fixroom.info('signed out')
    await fixroom.flush()
    const [first, second, third] = sent[0].body.logs
    assert.deepEqual(first.attributes, { 'user.id': '7', 'user.email': 'ana@example.com', 'user.name': 'ana', 'user.plan': 'pro', region: 'eu', tenant: 'override', module: 'billing' }, 'a logger made before init logs once init ran, with the user and the init attributes; its own attributes win')
    assert.deepEqual(second.attributes, { 'user.id': '7', 'user.email': 'ana@example.com', 'user.name': 'ana', 'user.plan': 'pro', region: 'eu', build: 12 }, 'setAttributes adds, and undefined removes')
    assert.deepEqual(third.attributes, { region: 'eu', build: 12 }, 'setUser(null) forgets the user')
    await fixroom.shutdown()
  }

  // ── the same error is sent once per window, then counted ─────────────
  {
    const { sent, impl } = fakeFetch()
    const client = new FixroomClient({ ...base, fetch: impl })
    const boom = () => { try { throw new Error('render failed') } catch (error) { return error } }
    for (let index = 0; index < 5; index += 1) client.captureException(boom())
    client.error('different error')
    client.info('info is never deduped')
    client.info('info is never deduped')
    await client.flush()
    assert.deepEqual(sent[0].body.logs.map((log) => log.message), ['Error: render failed', 'different error', 'info is never deduped', 'info is never deduped'])
    assert.equal(client.stats.repeated, 4)
    await client.shutdown()
    const summary = sent.at(-1)!.body.logs.at(-1)!
    assert.deepEqual([summary.message, summary.attributes?.['log.repeated'], summary.exception?.type], ['Error: render failed', 4, 'Error'], 'the repeats are sent as one record when the client stops')

    const timed = fakeFetch()
    const quick = new FixroomClient({ ...base, fetch: timed.impl, dedupe: { windowMs: 40 } })
    quick.error('flapping'); quick.error('flapping'); quick.error('flapping')
    await sleep(80)
    await quick.flush()
    assert.deepEqual(timed.sent[0].body.logs.map((log) => [log.message, log.attributes?.['log.repeated']]), [['flapping', undefined], ['flapping', 2]], 'and when the window ends')
    quick.error('flapping')
    await quick.flush()
    assert.equal(timed.sent.at(-1)!.body.logs.at(-1)!.attributes?.['log.repeated'], undefined, 'a new window sends the next one again')
    await quick.shutdown()

    const off = fakeFetch()
    const all = new FixroomClient({ ...base, fetch: off.impl, dedupe: false })
    all.error('again'); all.error('again')
    await all.flush()
    assert.equal(off.sent[0].body.logs.length, 2, 'dedupe: false sends every one')
    await all.shutdown()
  }

  // ── feedback: logs first, then the ticket, never a throw ───────────
  {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const statuses = [200, 201, 403]
    const impl = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      calls.push({ url, headers: init.headers as Record<string, string>, body })
      const status = url.endsWith('/logs') ? 200 : statuses.splice(1, 1)[0] ?? 500
      const answer = url.endsWith('/logs') ? { accepted: (body.logs as unknown[]).length, dropped: 0 } : status === 201 ? { id: 'ticket-1' } : { error: 'This project does not accept in-app feedback.' }
      return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const client = new FixroomClient({ ...base, fetch: impl, service: 'web', release: '2.0.0' })
    client.setUser({ id: 7, email: 'ana@example.com' })
    client.error('checkout crashed')
    assert.deepEqual(await client.feedback({ message: '  ' }), { ok: false, error: 'Feedback needs a message.' })
    const sent = await client.feedback({ message: 'Pay does nothing', subject: 'Checkout' })
    assert.deepEqual(sent, { ok: true, id: 'ticket-1' })
    assert.deepEqual(calls.map((call) => call.url), ['https://fixroom.example.com/api/sdk/v1/logs', 'https://fixroom.example.com/api/sdk/v1/feedback'], 'queued logs go first, so the ticket finds them')
    const feedback = calls[1]
    assert.equal(feedback.headers.authorization, 'Bearer fxk_test')
    assert.equal(feedback.body.message, 'Pay does nothing')
    assert.equal(feedback.body.subject, 'Checkout')
    assert.equal((feedback.body.resource as Record<string, unknown>)['service.version'], '2.0.0')
    assert.deepEqual(feedback.body.user, { 'user.id': '7', 'user.email': 'ana@example.com' })
    const refused = await client.feedback({ message: 'again' })
    assert.deepEqual(refused, { ok: false, status: 403, error: 'This project does not accept in-app feedback.' })
    await client.shutdown()
    const offline = new FixroomClient({ ...base, fetch: (async () => { throw new Error('offline') }) as unknown as typeof fetch })
    assert.deepEqual(await offline.feedback({ message: 'hello' }), { ok: false, error: 'Fixroom is unreachable.' })
    await offline.shutdown()
    assert.deepEqual(await fixroom.feedback({ message: 'before init' }).then((result) => result.ok), false)
  }

  // ── one thrown object is reported once; emit() for adapters ──────────
  {
    const { sent, impl } = fakeFetch()
    const client = new FixroomClient({ ...base, fetch: impl, dedupe: false })
    const error = new TypeError('once')
    client.captureException(error)
    client.child({ layer: 'outer' }).captureException(error)
    client.emit({ level: 'warn', message: 'from pino', timestamp: 1_700_000_000_000, attributes: { a: 1 }, exception: { type: 'X', message: 'y' }, traceId: 't' })
    await client.flush()
    assert.deepEqual(sent[0].body.logs.map((log) => [log.level, log.message]), [['error', 'TypeError: once'], ['warn', 'from pino']])
    assert.deepEqual([sent[0].body.logs[1].timestamp, sent[0].body.logs[1].exception, sent[0].body.logs[1].traceId], [1_700_000_000_000, { type: 'X', message: 'y' }, 't'])
    await client.shutdown()
  }

  // ── withFlush: a serverless handler's logs are sent before it returns ──
  {
    const { sent, impl } = fakeFetch()
    init({ ...base, fetch: impl })
    const handler = withFlush(async (event: { ok: boolean }) => {
      fixroom.info('handling', { ok: event.ok })
      if (!event.ok) throw new RangeError('bad event')
      return 'done'
    })
    assert.equal(await handler({ ok: true }), 'done')
    assert.equal(sent.length, 1, 'sent before the handler resolved, not two seconds later')
    await assert.rejects(handler({ ok: false }), /bad event/, 'the error is thrown on')
    assert.deepEqual(sent[1].body.logs.map((log) => [log.level, log.message, log.attributes?.['error.source']]), [['info', 'handling', undefined], ['error', 'RangeError: bad event', 'handler']])
    await fixroom.shutdown()
  }

  // ── a crash is reported before Node exits, and still exits 1 ─────────
  {
    const received: Sent['body'][] = []
    const server = http.createServer((request, response) => {
      let data = ''
      request.on('data', (chunk) => { data += chunk })
      request.on('end', () => { received.push(JSON.parse(data)); response.setHeader('content-type', 'application/json'); response.end('{"accepted":1,"dropped":0}') })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const entry = path.join(__dirname, '..', '..', 'cjs', 'index.js')
    const script = `const { fixroom } = require(${JSON.stringify(entry)});
      fixroom.init({ key: 'fxk_crash', host: ${JSON.stringify(host)}, service: 'worker' });
      fixroom.info('starting');
      setTimeout(() => { throw new Error('worker exploded') }, 10);`
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve))
    server.close()
    assert.equal(code, 1, 'an uncaught error still ends the process with 1')
    assert.match(stderr, /worker exploded/, 'and still prints')
    const logs = received.flatMap((body) => body.logs)
    assert.deepEqual(logs.map((log) => [log.level, log.message]), [['info', 'starting'], ['fatal', 'Error: worker exploded']])
    assert.equal(logs[1].attributes?.['error.source'], 'uncaughtException')
  }

  // ── a stop signal sends what is queued, then stops as Node would ─────
  {
    const received: Sent['body'][] = []
    const server = http.createServer((request, response) => {
      let data = ''
      request.on('data', (chunk) => { data += chunk })
      request.on('end', () => { received.push(JSON.parse(data)); response.setHeader('content-type', 'application/json'); response.end('{"accepted":1,"dropped":0}') })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const entry = path.join(__dirname, '..', '..', 'cjs', 'index.js')
    const run = async (extra: string) => {
      const script = `const { fixroom } = require(${JSON.stringify(entry)});
        fixroom.init({ key: 'fxk_signal', host: ${JSON.stringify(host)}, flushIntervalMs: 60000 });
        setInterval(() => {}, 1000);
        ${extra}
        fixroom.info('queued when stopped');
        setTimeout(() => process.kill(process.pid, 'SIGTERM'), 20);`
      const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' })
      return new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.on('exit', (code, signal) => resolve([code, signal])))
    }
    assert.deepEqual(await run(''), [null, 'SIGTERM'], 'with no handler of its own, the process still dies of the signal')
    assert.deepEqual(await run(`process.on('SIGTERM', () => setTimeout(() => process.exit(3), 300));`), [3, null], "with one, the app's handler decides")
    server.close()
    assert.deepEqual(received.flatMap((body) => body.logs.map((log) => log.message)), ['queued when stopped', 'queued when stopped'], 'and the queued record was sent both times')
  }

  // ── in a browser: session id, page path, beacon on hide ──────────────
  {
    const entry = path.join(__dirname, '..', '..', 'cjs', 'index.js')
    const script = `
      const storage = new Map();
      const listeners = {};
      globalThis.sessionStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
      globalThis.window = { addEventListener: (n, f) => { listeners[n] = f }, removeEventListener() {} };
      globalThis.document = { visibilityState: 'visible', addEventListener: (n, f) => { listeners[n] = f }, removeEventListener() {} };
      globalThis.location = { pathname: '/checkout' };
      const beacons = [];
      Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'TestBrowser/1', sendBeacon: (url, blob) => { beacons.push(blob); return true } } });
      const sent = [];
      const fetch = async (url, init) => { sent.push({ headers: init.headers, body: JSON.parse(init.body) }); return new Response('{"accepted":1}', { status: 200 }) };
      const { FixroomClient } = require(${JSON.stringify(entry)});
      (async () => {
        const first = new FixroomClient({ key: 'fxk_web', host: 'https://f.example', fetch, captureErrors: false });
        first.info('opened');
        await first.flush();
        first.info('closing');
        document.visibilityState = 'hidden';
        listeners.visibilitychange();
        const again = new FixroomClient({ key: 'fxk_web', host: 'https://f.example', fetch, captureErrors: false });
        const beacon = JSON.parse(await beacons[0].text());
        console.log(JSON.stringify({ sent, beacon, sameSession: again['resource']['session.id'] === first['resource']['session.id'] }));
      })();`
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    await new Promise((resolve) => child.on('exit', resolve))
    const { sent, beacon, sameSession } = JSON.parse(out) as { sent: Sent[]; beacon: Sent['body']; sameSession: boolean }
    assert.equal(sent[0].headers['content-type'], 'text/plain;charset=UTF-8', 'no preflight')
    assert.equal(sent[0].body.key, 'fxk_web', 'the key rides in the body')
    assert.match(String(sent[0].body.resource['session.id']), /^[0-9a-f-]{32,36}$/)
    assert.equal(sent[0].body.resource['user_agent.original'], 'TestBrowser/1')
    assert.equal(sent[0].body.logs[0].attributes?.['url.path'], '/checkout')
    assert.deepEqual(beacon.logs.map((log) => log.message), ['closing'], 'a hidden tab sends the rest with a beacon')
    assert.equal(sameSession, true, 'the session id lasts across a reload of the tab')
  }

  console.log('the SDK batches and sends plain JSON with the key, retries with backoff and gives up on refusals, bounds its queue, redacts through beforeSend, captures the console only when asked, never throws on odd values, carries the user and context, sends a repeated error once per window, flushes serverless handlers and stop signals, keeps a browser session, sends feedback after the logs it should find, and reports a crash before Node exits 1')
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
