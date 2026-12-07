#!/usr/bin/env node
// The CLI lives in src/cli.ts; this only runs it.
import { main } from '../dist/esm/cli.js'

process.exitCode = await main(process.argv.slice(2))
