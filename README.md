# @fixroom/sdk

Send logs and errors from browser and Node apps to a Fixroom project, the way
you would with PostHog or Sentry. No OpenTelemetry, no dependencies.

```ts
import { fixroom } from '@fixroom/sdk'

fixroom.init({
  key: process.env.FIXROOM_KEY,        // fxk_…, from Project → Logs Monitoring → Fixroom SDK
  host: 'https://fixroom.example.com',
  service: 'checkout-api',
  release: process.env.GIT_SHA,
})

fixroom.info('order placed', { orderId: 42 })
fixroom.error('payment failed', { err })          // an Error among the attributes becomes the exception
fixroom.captureException(error, { orderId: 42 }) // anything thrown, with its stack and cause chain

const log = fixroom.child({ module: 'billing' })  // bound attributes; fine before init()
log.warn('slow query', { ms: 1200 })

fixroom.setUser({ id: user.id, email: user.email }) // on every record from now on; null on sign-out
fixroom.setAttributes({ tenant: 'acme' })           // likewise; undefined removes one
```

## What it does

- Batches records (50, or every 2 s) and posts plain JSON to
  `<host>/api/sdk/v1/logs`.
- Retries with exponential backoff while Fixroom is unreachable or answers
  429/5xx, and holds at most `maxQueueSize` records (default 1000), dropping
  the oldest and counting them. A 400/401/413 is not retried.
- Reports uncaught errors and unhandled rejections (`captureErrors`, default
  on). In Node, when nothing else handles the crash, it keeps Node's
  behaviour: the error is sent, then printed, then the process exits 1.
- Sends the same error once a minute (`dedupe`). Repeats are counted and sent
  as one record with `log.repeated` when the minute ends, so an error in a
  render loop cannot use up the key's rate limit. The same thrown object is
  reported once, however many layers catch it.
- In browsers, adds `url.path` (never the query string) and a `session.id`
  per tab that lasts across reloads, sends the last batch with
  `navigator.sendBeacon` when the tab is hidden or closed, and posts
  `text/plain` so no CORS preflight is needed.
- In Node, sends what is queued on SIGTERM and SIGINT (`flushOnExit`). With no
  handler of its own for the signal, the process then stops exactly as it
  would have; with one, your handler decides when to exit.
- Captures `console.*` only when asked: `captureConsole: true` or
  `['warn', 'error']`.
- Never throws into your app: circular objects, BigInts, DOM nodes and getters
  that throw are all serialized safely.

## Options

| Option | Default | |
| --- | --- | --- |
| `key` | required | The project's SDK key (`fxk_…`). |
| `host` | required | Fixroom's URL. Must be `https://` for a page served over https. |
| `service` | key name | `service.name` for grouping. |
| `environment` | key's environment | `deployment.environment`. |
| `release` | | `service.version`. Also picks the source maps to apply. |
| `resource` | | More attributes sent once per batch. |
| `attributes` | | Attributes on every record. |
| `minLevel` | `debug` | `trace` … `fatal`. |
| `captureErrors` | `true` | Uncaught errors and rejections. |
| `captureConsole` | `false` | `true` or a list of console methods. |
| `flushOnExit` | `true` | Node: send the queue on SIGTERM, SIGINT and when the process runs out of work. |
| `dedupe` | `true` | `false`, or `{ windowMs }` (default 60 000) for `error` and `fatal` records. |
| `session` | `true` | Browser: a `session.id` per tab. |
| `flushIntervalMs` | `2000` | |
| `maxBatchSize` | `50` | |
| `maxQueueSize` | `1000` | |
| `beforeSend` | | `(event) => event \| null`, to redact or drop. |
| `enabled` | `true` | `false` makes every call a no-op. |
| `debug` | `false` | Print what the SDK is doing. |

## Browser

```ts
fixroom.init({ key: 'fxk_…', host: 'https://fixroom.example.com', service: 'web', release: import.meta.env.VITE_GIT_SHA })
```

Use a separate key for the frontend and the backend: each key has its own
rate limit and shows as its own service. A browser key is public by design
(see Keys).

### Source maps

A production bundle is minified, so its stack traces point at
`index-abc.js:1:48213`. Upload the build's source maps and Fixroom rewrites
each frame to the original file, line and column as the error arrives:

1. Build with source maps that are not referenced from the bundle
   (Vite: `build: { sourcemap: 'hidden' }`; webpack: `devtool: 'hidden-source-map'`).
2. Create an upload token on the key (Logs Monitoring → Fixroom SDK → Source
   maps). It starts with `fxs_` and belongs in CI, never in the bundle.
3. After the build, before deploying:

   ```sh
   FIXROOM_UPLOAD_TOKEN=fxs_… npx fixroom-sourcemaps upload --host https://fixroom.example.com --release "$GIT_SHA" --delete-after ./dist
   ```

4. Pass the same `release` to `fixroom.init()`.

`--delete-after` removes each map once it is uploaded, so the maps are never
deployed. Fixroom keeps the ten newest releases per key, and stores the
minified stack too (`exception.minified_stacktrace`). The same works for a
bundled Node service: upload its maps the same way.

### Feedback

Let users report a problem from inside the app, and it arrives in Fixroom as a
customer ticket already linked to the logs and errors of their session:

```ts
const result = await fixroom.feedback({ message: form.message, email: form.email })
if (!result.ok) showError(result.error)
```

What is queued is sent first, so the ticket finds this session's latest
logs. The ticket carries the tab's `session.id`, the `release`, the page path
(never the query string) and the user from `setUser()`; `email` and `name`
default to that user's. Build the form however suits your app: `feedback()`
only sends. It never throws, and answers `{ ok: true, id }` or
`{ ok: false, status?, error }`.

The project must accept in-app feedback first (Customer Tickets → Sources →
In-app feedback), because a browser key is public. Each key may open 30
tickets an hour (`FIXROOM_FEEDBACK_MAX_PER_HOUR` on the Fixroom host); past
that, the answer is 429.

## Node

Uncaught errors, unhandled rejections and stop signals need nothing more than
`init()`.

### Request context

```ts
import { withContext } from '@fixroom/sdk/node'

withContext({ jobId: job.id }, () => runJob(job)) // every record inside, however deep, carries jobId
```

### Express

```ts
import { requestHandler, errorHandler } from '@fixroom/sdk/express'

app.use(requestHandler({ ignore: ({ path }) => path === '/health' }))
// … routes …
app.use(errorHandler())   // before your own error handler
```

`requestHandler` gives each request a `request.id` (the caller's
`x-request-id` when it is a sensible one, and answered in the same header),
puts it on every record logged during the request, and logs each request
when it finishes: 5xx as `error`, 4xx as `warn`, the rest as `info`, with the
route, status and duration. `errorHandler` reports errors that answer 5xx
(`captureClientErrors: true` for 4xx too). Both also work with a plain
`node:http` server: `requestHandler()(req, res, () => handle(req, res))`.

### Fastify

```ts
import { fixroomFastify } from '@fixroom/sdk/fastify'

await app.register(fixroomFastify, { ignore: ({ path }) => path === '/health' })
```

The same as Express, using Fastify's own `request.id`.

### pino

```ts
// As a transport: pino runs it in a worker thread, so it takes its own key.
const logger = pino({ transport: { target: '@fixroom/sdk/pino', options: { key: process.env.FIXROOM_KEY, host: 'https://fixroom.example.com', service: 'api' } } })

// Or in the same process, through the client init() made:
import fixroomPino from '@fixroom/sdk/pino'
const logger = pino(pino.multistream([{ stream: process.stdout }, { stream: fixroomPino() }]))
```

`err` becomes the record's exception; other fields become attributes.

### winston

```ts
import { FixroomTransport } from '@fixroom/sdk/winston'

const logger = winston.createLogger({
  format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.json()),
  transports: [new winston.transports.Console(), new FixroomTransport({ level: 'info' })],
})
```

### Other loggers

`fixroom.emit({ level, message, timestamp, attributes, exception })` takes a
record built elsewhere, with its own time and exception.

## Serverless and edge

A function runtime freezes once the response is sent, before the SDK's timer
fires. Wrap the handler so what it logged goes first:

```ts
import { fixroom, withFlush } from '@fixroom/sdk'

fixroom.init({ … })
export const handler = withFlush(async (event) => { … })  // Lambda, Vercel, Netlify, Next.js route handlers
```

An error the handler throws is reported, then thrown on. On Cloudflare
Workers, don't hold up the response: `ctx.waitUntil(fixroom.flush())`.

## Keys

A key belongs to one Fixroom project, and it alone decides where records are
stored. It can only add logs to that project, under its rate limit, so it is
safe to ship in a browser bundle, like a PostHog project key. Rotate it from
the project's Logs Monitoring tab if it is abused; the old key stops at once.
Uploading source maps needs the key's separate upload token (`fxs_`).

## Install

From npm:

```sh
npm install @fixroom/sdk
pnpm add @fixroom/sdk
yarn add @fixroom/sdk
bun add @fixroom/sdk
```

Or from your own Fixroom host, which serves the SDK it was built with at
`<FIXROOM_PUBLIC_URL>/sdk/fixroom-sdk-<version>.tgz` (the project's Logs
Monitoring tab → Setup guide shows these with the address filled in):

```sh
npm install --allow-remote=root @fixroom/sdk@https://fixroom.example.com/sdk/fixroom-sdk-<version>.tgz
pnpm add https://fixroom.example.com/sdk/fixroom-sdk-<version>.tgz
yarn add @fixroom/sdk@https://fixroom.example.com/sdk/fixroom-sdk-<version>.tgz
bun add https://fixroom.example.com/sdk/fixroom-sdk-<version>.tgz
```

With npm, also commit this line in the `.npmrc` beside your `package.json`
(in a monorepo, the one at the root):

```ini
allow-remote=root
```

npm 12 refuses packages from a URL by default: the flag allows that one
install, and `npm ci` or `npm install` in a fresh checkout reads the line.
pnpm, yarn and bun need neither.

moon has no install command of its own: in the project's folder, add the
dependency and moon installs it with the workspace's package manager before
the project's next task. If that is npm, the workspace root's `.npmrc` needs
the `allow-remote=root` line too.

```sh
npm pkg set "dependencies.@fixroom/sdk=https://fixroom.example.com/sdk/fixroom-sdk-<version>.tgz"
```

`GET /api/sdk/v1/package` says which version a host serves, its address and
its sha512. The lockfile records the address and that hash, so CI installs
exactly this build; a newer SDK gets a new address, and the old one keeps
working.

### Releasing a version

Bump `version` in `package.json` and `SDK_VERSION` in `src/client.ts`
together, then push a `v<version>` tag: the release workflow tests the
package and publishes it to npm with provenance. A version never changes
once released, since apps that installed it would fail their integrity
check. `npm test` builds and runs the tests. The other languages' SDKs
follow the same contract, [PROTOCOL.md](PROTOCOL.md).

## Wire format

Other languages can post the same body:

```sh
curl -X POST https://fixroom.example.com/api/sdk/v1/logs \
  -H 'Authorization: Bearer fxk_…' -H 'Content-Type: application/json' \
  -d '{"resource":{"service.name":"worker"},"logs":[{"level":"error","message":"job failed","attributes":{"job":"sync"},"exception":{"type":"Error","message":"timeout","stacktrace":"…"}}]}'
```

`timestamp` is milliseconds (or an ISO string); `level` is a name or an
OpenTelemetry severity number; `key` may go in the body instead of the header.

Feedback is one object to `POST /api/sdk/v1/feedback`:
`{"message": "…", "subject": "…", "email": "…", "name": "…", "resource": {"session.id": "…", "service.version": "…"}, "user": {"user.id": "…"}, "page": {"url.path": "/checkout"}}`.
Fixroom answers 201 with `{"id": "…"}`.
