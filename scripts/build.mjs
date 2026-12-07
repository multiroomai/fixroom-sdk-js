// Builds ESM and CommonJS from one source, so `import` and `require` both work.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const dist = path.join(root, 'dist')
const require = (await import('node:module')).createRequire(import.meta.url)
const tsc = (...args) => execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), ...args], { cwd: root, stdio: 'inherit' })

fs.rmSync(dist, { recursive: true, force: true })
tsc('-p', 'tsconfig.json', '--outDir', 'dist/esm', '--module', 'ES2020', '--moduleResolution', 'Bundler')
tsc('-p', 'tsconfig.json', '--outDir', 'dist/cjs', '--module', 'CommonJS', '--moduleResolution', 'Node')
fs.writeFileSync(path.join(dist, 'cjs', 'package.json'), '{ "type": "commonjs" }\n')
// The test runs under Node against the CommonJS build.
tsc('-p', 'tsconfig.test.json')
fs.writeFileSync(path.join(dist, 'test', 'package.json'), '{ "type": "commonjs" }\n')
