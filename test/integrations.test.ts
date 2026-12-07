import assert from 'assert/strict'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import type { AddressInfo } from 'net'
import { FixroomClient } from '../src/index.js'
import { withContext } from '../src/node.js'
import { errorHandler, requestHandler } from '../src/express.js'
import { fixroomFastify } from '../src/fastify.js'
import fixroomPino from '../src/pino.js'
import { FixroomTransport } from '../src/winston.js'
import { main as sourcemaps } from '../src/cli.js'
import type { LogEvent } from '../src/types.js'

/** The server integrations against the real frameworks and loggers, and the source map CLI against a stand-in Fixroom. */

// No type packages for these: the integrations are typed structurally.
/* eslint-disable @typescript-eslint/no-require-imports */
const express = require('express')
const fastify = require('fastify')
const pino = require('pino')
const winston = require('winston')

function recorder() {
  const logs: LogEvent[] = []
  const impl = (async (_url: string, init: RequestInit) => {
    logs.push(...(JSON.parse(String(init.body)).logs as LogEvent[]))
    return new Response('{"accepted":1}', { status: 200 })
  }) as unknown as typeof fetch
  const client = new FixroomClient({ key: 'fxk_test', host: 'https://fixroom.example.com', captureErrors: false, flushOnExit: false, flushIntervalMs: 60_000, dedupe: false, fetch: impl })
  return { logs, client }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function main() {
  // ── context follows async work ───────────────────────────────────────
  {
    const { logs, client } = recorder()
    await withContext({ 'request.id': 'a' }, async () => {
      await sleep(1)
      await withContext({ step: 'inner' }, async () => { client.info('deep') })
    })
    client.info('outside')
    await client.flush()
    assert.deepEqual(logs.map((log) => log.attributes), [{ 'request.id': 'a', step: 'inner' }, undefined])
    await client.shutdown()
  }

  // ── Express ──────────────────────────────────────────────────────────
  {
    const { logs, client } = recorder()
    const app = express()
    app.use(requestHandler({ client, ignore: ({ path }) => path === '/health' }))
    app.get('/health', (_req: unknown, res: { send(body: string): void }) => res.send('ok'))
    app.get('/orders/:id', async (_req: unknown, res: { json(body: unknown): void }) => {
      await sleep(1)
      client.info('loading order')
      res.json({ ok: true })
    })
    app.get('/broken', () => { throw new Error('database down') })
    app.get('/missing', (_req: unknown, _res: unknown, next: (error: unknown) => void) => next(Object.assign(new Error('no such order'), { status: 404 })))
    app.use(errorHandler({ client }))
    app.use((error: { status?: number }, _req: unknown, res: { status(code: number): { end(): void } }, _next: unknown) => res.status(error.status ?? 500).end())
    const server = http.createServer(app)
    const base = await listen(server)
    const ok = await fetch(`${base}/orders/42?token=secret`, { headers: { 'x-request-id': 'req-from-proxy' } })
    assert.equal(ok.headers.get('x-request-id'), 'req-from-proxy', 'a sensible incoming id is kept and answered')
    const broken = await fetch(`${base}/broken`)
    assert.equal(broken.status, 500)
    const generated = broken.headers.get('x-request-id')!
    await fetch(`${base}/missing`)
    await fetch(`${base}/health`)
    await sleep(20)
    server.close()
    await client.flush()
    const byMessage = (message: string) => logs.find((log) => log.message === message)!
    assert.deepEqual(byMessage('loading order').attributes, { 'request.id': 'req-from-proxy', 'http.request.method': 'GET', 'url.path': '/orders/42' }, 'a log inside a route carries the request, never its query string')
    const request = byMessage('GET /orders/:id 200')
    assert.deepEqual([request.level, request.event, request.attributes?.['http.route'], request.attributes?.['url.path']], ['info', 'http.request', '/orders/:id', '/orders/42'])
    assert.equal(typeof request.attributes?.['http.server.request.duration_ms'], 'number')
    const crash = byMessage('Error: database down')
    assert.deepEqual([crash.level, crash.attributes?.['request.id'], crash.attributes?.['http.response.status_code'], crash.attributes?.['error.source']], ['error', generated, 500, 'express'])
    assert.match(crash.exception!.stacktrace!, /database down/)
    assert.equal(byMessage('GET /broken 500').level, 'error')
    assert.equal(logs.some((log) => log.message === 'Error: no such order'), false, 'a 404 error is not reported by default')
    assert.equal(byMessage('GET /missing 404').level, 'warn')
    assert.equal(logs.some((log) => String(log.attributes?.['url.path']).includes('health')), false, 'ignored paths are not logged')
    await client.shutdown()
  }

  // ── Fastify ──────────────────────────────────────────────────────────
  {
    const { logs, client } = recorder()
    const app = fastify()
    await app.register(fixroomFastify, { client })
    app.get('/users/:id', async () => { await sleep(1); client.info('loading user'); return { ok: true } })
    app.get('/broken', async () => { throw new Error('cache down') })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    await fetch(`${base}/users/7?x=1`)
    assert.equal((await fetch(`${base}/broken`)).status, 500)
    await app.close()
    await client.flush()
    const byMessage = (message: string) => logs.find((log) => log.message === message)!
    const inside = byMessage('loading user')
    assert.deepEqual([inside.attributes?.['url.path'], inside.attributes?.['http.request.method'], typeof inside.attributes?.['request.id']], ['/users/7', 'GET', 'string'], "a log inside a route carries the request, with Fastify's id")
    assert.equal(byMessage('GET /users/:id 200').attributes?.['http.route'], '/users/:id')
    const crash = byMessage('Error: cache down')
    assert.deepEqual([crash.attributes?.['error.source'], crash.attributes?.['http.route']], ['fastify', '/broken'])
    assert.equal(byMessage('GET /broken 500').level, 'error')
    await client.shutdown()
  }

  // ── pino, in the same process ────────────────────────────────────────
  {
    const { logs, client } = recorder()
    const stream = fixroomPino({ client })
    const logger = pino({ level: 'debug' }, stream)
    logger.debug({ cart: 3 }, 'cart opened')
    logger.error({ err: new TypeError('card declined'), orderId: 9 }, 'payment failed')
    logger.child({ requestId: 'r-2' }).warn('slow')
    await new Promise((resolve) => stream.end(resolve))
    assert.deepEqual(logs.map((log) => [log.level, log.message]), [['debug', 'cart opened'], ['error', 'payment failed'], ['warn', 'slow']])
    assert.deepEqual([logs[0].attributes?.cart, typeof logs[0].attributes?.['host.name'], typeof logs[0].timestamp], [3, 'string', 'number'])
    assert.deepEqual([logs[1].exception?.type, logs[1].exception?.message, logs[1].attributes?.orderId], ['TypeError', 'card declined', 9])
    assert.match(logs[1].exception!.stacktrace!, /card declined/)
    assert.equal(logs[2].attributes?.requestId, 'r-2')
    await client.shutdown()
  }

  // ── pino, as a transport in a worker thread ──────────────────────────
  {
    const received: LogEvent[] = []
    const server = http.createServer((request, response) => {
      let data = ''
      request.on('data', (chunk) => { data += chunk })
      request.on('end', () => { received.push(...JSON.parse(data).logs); response.setHeader('content-type', 'application/json'); response.end('{"accepted":1}') })
    })
    const host = await listen(server)
    const target = path.join(__dirname, '..', '..', 'esm', 'pino.js')
    const transport = pino.transport({ target, options: { key: 'fxk_worker', host, service: 'worker' } })
    const logger = pino(transport)
    logger.info({ job: 'sync' }, 'from the worker')
    await new Promise((resolve) => { transport.on('close', resolve); logger.flush(); transport.end() })
    // pino's end() blocks this thread until the worker is done, and this
    // stand-in Fixroom shares the thread, so it may handle the request only
    // after 'close'. The worker itself exits only once the batch is sent.
    for (let waited = 0; !received.length && waited < 3_000; waited += 20) await sleep(20)
    server.close()
    assert.deepEqual(received.map((log) => [log.level, log.message, log.attributes?.job]), [['info', 'from the worker', 'sync']], 'the transport sends, and flushes when pino closes it')
  }

  // ── winston ──────────────────────────────────────────────────────────
  {
    const { logs, client } = recorder()
    const logger = winston.createLogger({
      level: 'debug',
      format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.timestamp(), winston.format.json()),
      transports: [new FixroomTransport({ client, level: 'http' })],
    })
    logger.debug('below the transport level')
    logger.info('user signed in', { userId: 5 })
    logger.http('GET /')
    logger.error(new Error('queue stalled'))
    await sleep(10)
    await client.flush()
    assert.deepEqual(logs.map((log) => [log.level, log.message]), [['info', 'user signed in'], ['info', 'GET /'], ['error', 'queue stalled']])
    assert.equal(logs[0].attributes?.userId, 5)
    assert.equal(typeof logs[0].timestamp, 'number')
    assert.deepEqual([logs[2].exception?.message, /queue stalled/.test(logs[2].exception?.stacktrace ?? '')], ['queue stalled', true])
    logger.close()
    await client.shutdown()
  }

  // ── fixroom-sourcemaps upload ────────────────────────────────────────
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixroom-maps-'))
    fs.mkdirSync(path.join(dir, 'assets'))
    fs.mkdirSync(path.join(dir, 'node_modules'))
    fs.writeFileSync(path.join(dir, 'assets', 'index-abc.js.map'), '{"version":3,"sources":["src/main.ts"],"names":[],"mappings":"AAAA"}')
    fs.writeFileSync(path.join(dir, 'assets', 'index-abc.js'), 'console.log(1)')
    fs.writeFileSync(path.join(dir, 'node_modules', 'skip.js.map'), '{}')
    const uploads: Array<{ url: string; auth: string | undefined; body: string }> = []
    const server = http.createServer((request, response) => {
      let data = ''
      request.on('data', (chunk) => { data += chunk })
      request.on('end', () => { uploads.push({ url: request.url!, auth: request.headers.authorization, body: data }); response.setHeader('content-type', 'application/json'); response.end('{"bytes":1}') })
    })
    const host = await listen(server)
    const quiet = [console.log, console.error]
    console.log = () => {}
    console.error = () => {}
    let code: number
    let refused: number
    try {
      code = await sourcemaps(['upload', '--host', host, '--token', 'fxs_secret', '--release', 'v1.2', '--delete-after', dir])
      refused = await sourcemaps(['upload', '--host', host, '--token', 'fxk_public', dir])
    } finally { [console.log, console.error] = quiet }
    server.close()
    assert.equal(code, 0)
    assert.equal(refused, 2, 'the public fxk_ key is refused before anything is sent')
    assert.deepEqual(uploads.map((upload) => [upload.url, upload.auth]), [['/api/sdk/v1/sourcemaps?file=assets%2Findex-abc.js&release=v1.2', 'Bearer fxs_secret']], 'one map, named by the file it maps, node_modules skipped')
    assert.match(uploads[0].body, /"mappings":"AAAA"/)
    assert.equal(fs.existsSync(path.join(dir, 'assets', 'index-abc.js.map')), false, '--delete-after removes the uploaded map')
    fs.rmSync(dir, { recursive: true, force: true })
  }

  console.log('the integrations carry request context through async work, log Express and Fastify requests and report their 5xx errors, forward pino (in process and as a transport) and winston, and the CLI uploads source maps with the upload token')
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1 })
