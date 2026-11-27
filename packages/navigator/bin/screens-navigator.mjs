#!/usr/bin/env node
// screens-navigator: run from any terminal inside an Expo / React Native app
// repo. Starts the local server and opens the screen map in the browser.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { parseArgs } from 'node:util'
import { startServer } from '../src/server.mjs'
import { parseRoutes } from '../src/map-source.mjs'

const HELP = `Usage: screens-navigator [projectDir] [options]

Shows every screen of the app in projectDir (default: current directory) as a
map in your browser.

Options:
  --port <n>          Port to listen on (default 4873, next free one if taken)
  --map <file>        Serve this .scrmap bundle instead of .screenmap/out/
  --parse             Run screenmap's static route parse first (map without screenshots)
  --no-open           Don't open the browser
  --dev-viewer <url>  Send the browser to a Vite dev server (viewer development)
  --verbose           Log server activity
  -h, --help          Show this help
`

let args
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string', default: '4873' },
      map: { type: 'string' },
      parse: { type: 'boolean', default: false },
      open: { type: 'boolean', default: true },
      'dev-viewer': { type: 'string' },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowNegative: true,
  })
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`)
  process.exit(2)
}

const { values: opts, positionals } = args
if (opts.help) {
  console.log(HELP)
  process.exit(0)
}

const projectDir = path.resolve(positionals[0] ?? '.')
if (!fs.existsSync(projectDir)) {
  console.error(`No such directory: ${projectDir}`)
  process.exit(1)
}
if (!opts.map && !fs.existsSync(path.join(projectDir, 'package.json'))) {
  console.warn(`warning: ${projectDir} has no package.json; is this the app's root?`)
}

const log = opts.verbose ? (m) => console.log(`[navigator] ${m}`) : () => {}

if (opts.parse) {
  try {
    console.log(await parseRoutes(projectDir))
  } catch (e) {
    console.error(`Static parse failed: ${(e.stderr || e.message).trim()}`)
    process.exit(1)
  }
}

const server = await startServer({
  projectDir,
  mapFile: opts.map ? path.resolve(opts.map) : null,
  port: Number(opts.port),
  devViewerUrl: opts['dev-viewer'] ?? null,
  log,
})

console.log(`\n  Screens Navigator for ${path.basename(projectDir)}\n\n  ${server.url}\n\n  Ctrl+C to stop.\n`)

if (opts.open && process.platform === 'darwin') {
  execFile('open', [server.url], () => {})
} else if (opts.open && process.platform === 'linux') {
  execFile('xdg-open', [server.url], () => {})
}

const stop = async () => {
  await server.close()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
