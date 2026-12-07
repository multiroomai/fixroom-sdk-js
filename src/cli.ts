/**
 * fixroom-sourcemaps: upload a build's source maps to Fixroom, so the stack
 * traces of minified code are stored as original file, line and column.
 *
 *   FIXROOM_UPLOAD_TOKEN=fxs_… npx fixroom-sourcemaps upload --host https://fixroom.example.com --release "$GIT_SHA" ./dist
 *
 * Each `*.map` is sent with the path of the file it maps, relative to the
 * folder given (`assets/index-abc.js` for `dist/assets/index-abc.js.map`).
 * Fixroom matches that against the end of each stack frame's URL, so the
 * maps never need to be served publicly. Pass the same `release` to
 * `fixroom.init()`.
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'

const USAGE = `Usage: fixroom-sourcemaps upload [options] <dir>...

Options:
  --host <url>       Fixroom's URL (or FIXROOM_HOST)
  --token <fxs_…>    The SDK key's upload token (or FIXROOM_UPLOAD_TOKEN)
  --release <name>   The release the maps belong to, as given to fixroom.init() (or FIXROOM_RELEASE)
  --delete-after     Delete each map once it is uploaded, so it is not deployed
  --dry-run          List what would be uploaded
`

type Options = { host: string; token: string; release: string; deleteAfter: boolean; dryRun: boolean; dirs: string[] }

function parse(argv: string[]): Options | string {
  const [command, ...rest] = argv
  if (command !== 'upload') return USAGE
  const options: Options = { host: process.env.FIXROOM_HOST ?? '', token: process.env.FIXROOM_UPLOAD_TOKEN ?? '', release: process.env.FIXROOM_RELEASE ?? '', deleteAfter: false, dryRun: false, dirs: [] }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    const value = () => {
      const next = rest[index + 1]
      if (next === undefined) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    if (arg === '--host') options.host = value()
    else if (arg === '--token') options.token = value()
    else if (arg === '--release') options.release = value()
    else if (arg === '--delete-after') options.deleteAfter = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '-h' || arg === '--help') return USAGE
    else if (arg.startsWith('-')) return `Unknown option ${arg}\n\n${USAGE}`
    else options.dirs.push(arg)
  }
  if (!options.dirs.length) return `Give the build folder to upload from.\n\n${USAGE}`
  if (!options.dryRun && !options.host) return 'Set --host or FIXROOM_HOST.'
  if (!options.dryRun && !options.token.startsWith('fxs_')) return 'Set --token or FIXROOM_UPLOAD_TOKEN to the upload token (fxs_…) from Project → Logs Monitoring → Fixroom SDK → Source maps. The fxk_ key cannot upload.'
  return options
}

async function findMaps(root: string, dir = root): Promise<string[]> {
  const found: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await findMaps(root, full))
    else if (entry.isFile() && entry.name.endsWith('.map')) found.push(full)
  }
  return found
}

async function upload(options: Options, root: string, mapPath: string): Promise<string> {
  const file = path.relative(root, mapPath).slice(0, -'.map'.length).split(path.sep).join('/')
  if (options.dryRun) return `would upload ${file}`
  const body = await fs.readFile(mapPath)
  const url = new URL('/api/sdk/v1/sourcemaps', options.host)
  url.searchParams.set('file', file)
  if (options.release) url.searchParams.set('release', options.release)
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' }, body })
  if (!response.ok) {
    const detail = await response.json().then((value: { error?: string }) => value.error ?? '').catch(() => '')
    throw new Error(`${file}: ${response.status}${detail ? ` ${detail}` : ''}`)
  }
  if (options.deleteAfter) await fs.rm(mapPath)
  return `uploaded ${file} (${Math.round(body.length / 1024)} KB)`
}

export async function main(argv: string[]): Promise<number> {
  let options: Options | string
  try { options = parse(argv) } catch (error) { options = `${(error as Error).message}\n\n${USAGE}` }
  if (typeof options === 'string') {
    console.error(options)
    return options === USAGE ? 0 : 2
  }
  let failed = 0
  let count = 0
  for (const dir of options.dirs) {
    const root = path.resolve(dir)
    const maps = await findMaps(root)
    if (!maps.length) console.error(`No .map files in ${dir}. Build with source maps on (Vite: build.sourcemap: 'hidden').`)
    // A few at a time: a large app has hundreds of chunks.
    for (let start = 0; start < maps.length; start += 4) {
      const results = await Promise.allSettled(maps.slice(start, start + 4).map((map) => upload(options as Options, root, map)))
      for (const result of results) {
        if (result.status === 'fulfilled') { count += 1; console.log(result.value) }
        else { failed += 1; console.error(`failed ${(result.reason as Error).message}`) }
      }
    }
  }
  console.log(`${count} source map(s)${options.release ? ` for ${options.release}` : ''}${failed ? `, ${failed} failed` : ''}.`)
  return failed || !count ? 1 : 0
}
