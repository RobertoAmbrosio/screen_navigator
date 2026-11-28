#!/usr/bin/env node
// screens-navigator: run from any terminal inside an Expo / React Native app
// repo. Starts the local server and opens the screen map in the browser.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { parseArgs } from 'node:util'
import { startServer } from '../src/server.mjs'
import { ensureAppScript } from '../src/app-script.mjs'
import { ensureViewerBuilt } from '../src/viewer-build.mjs'

const HELP = `Usage: screens-navigator [projectDir] [options]

Shows every screen of the Expo app in projectDir (default: current directory)
as a map in your browser. Screens are captured on the iOS simulator and appear
on the page as they land. Uses the booted simulator, the app already installed
on it (your login is kept) and Metro if it is running.

Options:
  --port <n>          Port to listen on (default 4873, next free one if taken)
  --no-capture        Only show the routes; capture later from the page
  --map <file>        Serve an existing .scrmap bundle instead
  --no-open           Don't open the browser
  --no-script         Don't add "npm run screens" to the app's package.json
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
      capture: { type: 'boolean', default: true },
      open: { type: 'boolean', default: true },
      script: { type: 'boolean', default: true },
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

if (!opts['dev-viewer']) {
  const err = ensureViewerBuilt()
  if (err) {
    console.error(`\n  ${err}\n`)
    process.exit(1)
  }
}

// First run in this app: add "npm run screens" for next time (and for the
// rest of the team, once committed). Already there: nothing changes.
let scriptNote = ''
if (opts.script && !opts.map) {
  const s = ensureAppScript(projectDir)
  if (s.status === 'added') scriptNote = `  Added "npm run ${s.name}" to package.json: next time just run it.\n`
}

const log = opts.verbose ? (m) => console.log(`[navigator] ${m}`) : () => {}

const server = await startServer({
  projectDir,
  mapFile: opts.map ? path.resolve(opts.map) : null,
  port: Number(opts.port),
  devViewerUrl: opts['dev-viewer'] ?? null,
  autoCapture: opts.capture,
  log,
})

const what = server.parseError
  ? `  ! ${server.parseError}\n`
  : server.routeCount != null
    ? `  ${server.routeCount} screens found${opts.capture ? ', capturing on the simulator' : ''}\n`
    : ''
console.log(`\n  Screens Navigator for ${path.basename(projectDir)}\n${what}${scriptNote}\n  ${server.url}\n\n  Ctrl+C to stop.\n`)

if (opts.open && process.platform === 'darwin') {
  execFile('open', [server.url], () => {})
} else if (opts.open && process.platform === 'linux') {
  execFile('xdg-open', [server.url], () => {})
}

let stopping = false
const stop = async (signal) => {
  if (stopping) {
    if (signal === 'SIGINT') process.exit(130) // second Ctrl+C: don't wait
    return
  }
  stopping = true
  console.log('\n  Stopping…')
  try {
    await server.close()
  } catch (e) {
    console.error(e)
  }
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
