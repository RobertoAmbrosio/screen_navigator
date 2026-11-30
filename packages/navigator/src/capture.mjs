// Captures every deep-linkable screen of an Expo app on the iOS simulator and
// reports each one as soon as it lands.
//
// Built for a developer's own machine, so it reuses what is already running
// instead of starting from scratch like screenmap's CI lane:
//   - the booted simulator (boots one only if none is);
//   - the app already installed on it, NOT reinstalled, so the developer's
//     logged-in session survives and screens behind login are captured;
//   - Metro if it is already up (starts it with the project's own start
//     script otherwise, and stops it again on exit).
// Expo Go projects (no expo-dev-client) are supported through exp:// links.
//
// Screens are captured by deep link. A screen is "done" once it differs from
// the previous screen's picture (the new screen has appeared) and then stays
// unchanged for a moment (transition and loading are over; the status bar is
// frozen so the clock does not count as a change), or after a timeout for
// screens that keep animating. No fixed wait: most screens are ready in about
// a second.

import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { SCREENMAP_DIR } from './paths.mjs'
import { readJson, writeJson } from './workspace.mjs'
import { nodeFor } from './live-map.mjs'

const execFileP = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lib = (name) => import(pathToFileURL(path.join(SCREENMAP_DIR, 'action', 'cli', 'lib', name)).href)

const EXPO_GO_ID = 'host.exp.Exponent'

export function createCapturer({ projectDir, ws, getGraph, emit, log = () => {} }) {
  let state = { state: 'idle', message: null, done: 0, total: 0, current: null, device: null }
  let running = null
  let stopRequested = false
  // Screens to re-capture as soon as possible (an agent just edited them).
  // They jump ahead of a running full capture instead of being dropped.
  const urgent = []
  // The repo changed: reload the app's JavaScript from Metro before the next
  // screenshot. Hot reload alone is not reliable (it can miss an edit, or keep
  // stale state), and a capture must show the code as it is on disk now.
  let reloadPending = false
  let session = null // { udid, deviceName, appId, mode, port, scheme }
  let ownedMetro = null // Metro we started (stopped again on close), tracked from the moment it spawns
  let lastFrame = null // what the simulator showed after the last capture/reload
  let saving = Promise.resolve() // resize + write of finished screenshots, off the capture path

  const setState = (patch) => {
    state = { ...state, ...patch }
    emit({ type: 'capture:status', capture: state })
  }

  async function prepare(config) {
    const sim = await lib('sim.mjs')
    const graph = getGraph()
    const pkg = readJson(path.join(projectDir, 'package.json'), {})
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    if (!deps.expo) throw new Error('This does not look like an Expo app (no "expo" in package.json).')
    const mode = deps['expo-dev-client'] ? 'dev-client' : 'expo-go'
    let scheme = config.scheme ?? graph.scheme
    let devClientScheme = null

    setState({ message: 'Finding the app…' })
    let appId
    let built = null
    if (mode === 'expo-go') {
      appId = EXPO_GO_ID
    } else {
      built = config.ios?.appPath ?? config.appPath ?? sim.findBuiltApp(projectDir)
      appId = config.ios?.appId ?? config.bundleId ?? (built ? sim.appIdOf(built) : await expoBundleId(projectDir))
      if (!appId) throw new Error('Could not work out the iOS bundle id. Set ios.bundleIdentifier in the app config.')
    }

    setState({ message: 'Finding the simulator…' })
    // Only a device the developer configured counts as pinned. screenmap's
    // loadConfig fills in a default ("iPhone 16 Pro"), which must not win
    // over the simulator where the app is installed and logged in.
    const userConfig = readJson(path.join(projectDir, '.screenmap', 'config.json'), {})
    const pinned = userConfig.ios?.device ?? userConfig.device ?? null
    const { id: udid, name: deviceName } = pinned
      ? await sim.ensureBooted({ ...config, device: pinned })
      : await pickDevice(sim, appId, config)
    execFileP('open', ['-a', 'Simulator']).catch(() => {})
    setState({ device: deviceName })

    if (mode === 'expo-go') {
      if (!isInstalled(udid, appId)) {
        throw new Error('Expo Go is not installed on the simulator. Run `npx expo start` and press i once, then retry.')
      }
    } else {
      if (!isInstalled(udid, appId)) {
        if (!built) {
          throw new Error(`${appId} is not installed on ${deviceName}. Build and install it once with \`npx expo run:ios\`, then retry.`)
        }
        setState({ message: `Installing ${path.basename(built)}…` })
        sim.installApp(udid, built)
      }
      // Use a scheme the installed build really registers: dev variants often
      // swap app.config's scheme for their bundle id (and expo adds exp+<slug>).
      const registered = registeredSchemes(udid, appId)
      if (registered.length && !registered.includes(scheme)) {
        const pick = registered.find((s) => !s.startsWith('exp+') && !s.startsWith('com.googleusercontent.')) ?? registered[0]
        log(`scheme "${scheme}" is not registered by ${appId}; using "${pick}" (registered: ${registered.join(', ')})`)
        scheme = pick
      }
      if (!scheme) throw new Error('No URL scheme found. Set "scheme" in app.json / app.config, or in .screenmap/config.json.')
      devClientScheme = registered.find((s) => s.startsWith('exp+')) ?? scheme
      sim.muteDevMenu(udid, appId)
      // iOS 18.3+ asks "Open in …?" for every simctl openurl. Pre-approve each
      // scheme we use (the route scheme and the dev-client connect scheme).
      approveSchemes(udid, [...new Set([scheme, devClientScheme].filter(Boolean))], appId)
    }

    const port = Number(config.metroPort ?? 8081)
    const reused = await metroRunning(port)
    // A Metro started with CI set (by hand, or by an old navigator) does not
    // watch files: edits would never reach the app.
    setState({
      warning: reused && metroWatchOff(port)
        ? `Metro on port ${port} was started with CI set, so it ignores file changes and edits won't show. Stop it and restart the navigator.`
        : null,
    })
    if (!reused) {
      setState({ message: `Starting Metro on port ${port}…` })
      ownedMetro = startMetro(projectDir, pkg, port, mode, log)
      const deadline = Date.now() + 120000
      while (!(await metroRunning(port))) {
        if (ownedMetro.exited) throw new Error(`Metro exited:\n${ownedMetro.tail()}`)
        if (Date.now() > deadline) throw new Error(`Metro did not start within 2 minutes:\n${ownedMetro.tail()}`)
        if (stopRequested) throw new Error('Stopped')
        await sleep(1000)
      }
    }

    sim.freezeStatusBar(udid)
    const connectUrl = mode === 'expo-go'
      ? `exp://127.0.0.1:${port}`
      : `${devClientScheme ?? scheme}://expo-development-client/?url=${encodeURIComponent(`http://localhost:${port}`)}`
    session = { udid, deviceName, appId, mode, port, scheme, sim, connectUrl }

    setState({ message: 'Loading the app (the first JavaScript bundle can take a minute)…' })
    openUrl(udid, connectUrl)
    lastFrame = await settle(udid, { min: 6000, max: 90000 })
  }

  function deepLink(route, config) {
    const p = linkPath(route, config.params ?? {})
    if (p == null) return null
    return session.mode === 'expo-go' ? `exp://127.0.0.1:${session.port}/--/${p}` : `${session.scheme}://${p}`
  }

  async function settle(udid, { min, max }) {
    await sleep(min)
    const end = Date.now() + Math.max(0, max - min)
    let prev = shot(udid)
    while (Date.now() < end) {
      if (stopRequested) return prev
      await sleep(400)
      const cur = shot(udid)
      if (cur.equals(prev)) return cur
      prev = cur
    }
    return prev
  }

  const settleScreen = (udid, before, waits) => waitForScreen(() => shot(udid), before, { ...waits, stopped: () => stopRequested })

  function shot(udid) {
    fs.mkdirSync(ws.tmpDir, { recursive: true })
    const f = path.join(ws.tmpDir, 'probe.png')
    execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', f], { stdio: 'ignore' })
    return fs.readFileSync(f)
  }

  async function save(route, png) {
    fs.mkdirSync(ws.tmpDir, { recursive: true })
    const tmp = path.join(ws.tmpDir, `${route.slug}.png`)
    fs.writeFileSync(tmp, png)
    // 1200px tall is plenty for a map card and keeps each file ~10x smaller
    try { await execFileP('sips', ['-Z', '1200', tmp]) } catch {}
    fs.renameSync(tmp, path.join(ws.screensDir, `${route.slug}.png`))
  }

  function record(route, verdict) {
    const status = readJson(ws.statusFile, {})
    status[route.id] = { ...verdict, at: new Date().toISOString() }
    writeJson(ws.statusFile, status)
    emit({ type: 'screen:updated', node: nodeFor(route, ws, status) })
  }

  // upToDate: screens left out of `only` because their screenshot is current.
  async function captureAll({ only = null, upToDate = 0 } = {}) {
    const ut = await lib('util.mjs')
    const config = ut.loadConfig(projectDir)
    stopRequested = false
    setState({ state: 'preparing', message: 'Getting ready…', done: 0, total: 0, upToDate: 0, current: null })
    try {
      // The simulator may have been shut down since the last capture (Simulator
      // quit, Mac asleep overnight): start over and boot it again.
      if (session && !isBooted(session.udid)) {
        log('simulator is no longer booted; preparing again')
        session = null
      }
      if (!session) await prepare(config)
      const graph = getGraph()
      // Only waits the developer set themselves: screenmap's loadConfig fills
      // in a fixed 2.5 s transition, which is what made captures slow.
      const own = readJson(path.join(projectDir, '.screenmap', 'config.json'), {}).waits ?? {}
      const waits = { min: own.transition ?? 250, max: own.network ?? 6000 }
      let routes = [...graph.routes].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
      if (only) routes = routes.filter((r) => only.includes(r.id))
      setState({ state: 'capturing', total: routes.length, done: 0, upToDate, message: null })

      const pending = [...routes]
      while (!stopRequested) {
        if (reloadPending) {
          reloadPending = false
          setState({ message: 'Reloading the app with your latest code…' })
          // Dev client: re-open its connect URL, a full reload from Metro.
          // (Metro's reload message also reloads, but afterwards the dev
          // client's launcher catches deep links instead of the app.)
          // Expo Go: Metro's reload message.
          const reloaded = session.mode === 'expo-go'
            ? await reloadApp(session.port)
            : tryOpenUrl(session.udid, session.connectUrl)
          if (reloaded) lastFrame = await settle(session.udid, { min: 3000, max: 30000 })
          setState({ message: null })
        }
        const { route, jump } = nextRoute(urgent, pending, graph.routes)
        if (!route) break
        setState({ current: route.id })
        const url = deepLink(route, config)
        if (!url) {
          record(route, { status: 'missing', note: 'No deep link: only reachable by navigating inside the app.' })
        } else {
          try {
            // shut down mid-run: boot and reconnect, then take this screen
            if (!isBooted(session.udid)) {
              session = null
              await prepare(config)
              setState({ state: 'capturing', message: null })
            }
            openUrl(session.udid, url)
            const png = await settleScreen(session.udid, lastFrame, waits)
            lastFrame = png
            const verdict = { status: 'ok', note: null, url }
            saving = saving.then(() => save(route, png)).then(
              () => record(route, verdict),
              (e) => record(route, { status: 'error', note: `Could not save the screenshot: ${firstLine(e)}`, url }),
            )
          } catch (e) {
            record(route, { status: 'error', note: `Capture failed: ${firstLine(e)}`, url })
          }
        }
        if (!jump) setState({ done: state.done + 1 })
      }
      await saving
      setState({ state: stopRequested ? 'stopped' : 'done', current: null, message: null })
    } catch (e) {
      log(`capture failed: ${e.stack ?? e}`)
      setState({ state: 'error', current: null, message: String(e.message ?? e) })
    }
  }

  return {
    status: () => state,
    start(opts) {
      if (running) return false
      running = captureAll(opts).finally(() => {
        running = null
        // requests that arrived while the run was wrapping up
        if (urgent.length && !stopRequested) this.start({ only: urgent.splice(0) })
      })
      return true
    },
    // Re-capture these screens next: now if idle, else ahead of the running
    // capture. reload: the code changed, reload the app from Metro first.
    request(ids, { reload = false } = {}) {
      if (reload) reloadPending = true
      for (const id of ids) if (!urgent.includes(id)) urgent.push(id)
      if (!running) this.start({ only: urgent.splice(0) })
    },
    stop() {
      stopRequested = true
    },
    async close() {
      stopRequested = true
      ownedMetro?.stop()
      // the current step (a screenshot, a deep link) finishes within seconds
      await Promise.race([running, sleep(5000)])
      if (session) {
        try { execFileSync('xcrun', ['simctl', 'status_bar', session.udid, 'clear'], { stdio: 'ignore' }) } catch {}
      }
    },
  }
}

// Screens an agent just edited go first; then the full capture's next one.
// Wait for a deep-linked screen: first for the picture to change from the
// previous screen's (the new one appeared), then for it to stay the same for
// `stable` ms. If it never changes (two screens that look alike, or a link
// that did not navigate), it is taken after `same` ms; a screen that keeps
// animating is taken at `max`.
export async function waitForScreen(shot, before, { min = 250, max = 6000, stable = 600, same = 2500, poll = 120, stopped = () => false, clock = Date.now, wait = sleep } = {}) {
  const start = clock()
  await wait(min)
  let prev = shot()
  let appeared = !before || !prev.equals(before)
  let stableSince = clock()
  while (clock() - start < max) {
    if (stopped()) return prev
    await wait(poll)
    const cur = shot()
    const now = clock()
    if (!appeared) {
      if (!cur.equals(before) || now - start >= same) {
        appeared = true
        stableSince = now
      }
    } else if (!cur.equals(prev)) {
      stableSince = now
    } else if (now - stableSince >= stable) {
      return cur
    }
    prev = cur
  }
  return prev
}

export function nextRoute(urgent, pending, routes) {
  while (urgent.length) {
    const id = urgent.shift()
    // still queued in this run: take it now instead of twice
    const i = pending.findIndex((x) => x.id === id)
    if (i >= 0) return { route: pending.splice(i, 1)[0], jump: false }
    const r = routes.find((x) => x.id === id)
    if (r) return { route: r, jump: true }
  }
  return { route: pending.shift() ?? null, jump: false }
}

// root first, then shallow before deep, so the map fills in top-down
function rank(r) {
  if (r.urlPath === '/') return 0
  return 1 + (r.urlPath ?? '').split('/').length
}

// expo-router urlPath → link path, with route params filled from
// .screenmap/config.json "params" (same convention as screenmap).
export function linkPath(route, params) {
  if (route.urlPath == null) return null
  let p = route.urlPath
  for (const name of route.params ?? []) {
    const v = params[`${route.id}.${name}`] ?? params[name] ?? '1'
    p = p.replace(new RegExp(`:${name}\\??`, 'g'), encodeURIComponent(String(v))).replace(new RegExp(`\\[${name}\\]`, 'g'), encodeURIComponent(String(v)))
  }
  return p.replace(/^\//, '')
}

// Same as pressing "r" in the Metro terminal: every connected app reloads its
// JavaScript bundle, rebuilt from the files in the repo.
export function reloadApp(port, timeout = 5000) {
  return new Promise((resolve) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}/message`)
    const done = (ok) => { clearTimeout(t); try { sock.close() } catch {} resolve(ok) }
    const t = setTimeout(() => done(false), timeout)
    sock.on('open', () => sock.send(JSON.stringify({ version: 2, method: 'reload' }), (err) => done(!err)))
    sock.on('error', () => done(false))
  })
}

function tryOpenUrl(udid, url) {
  try { openUrl(udid, url); return true } catch { return false }
}

function openUrl(udid, url) {
  execFileSync('xcrun', ['simctl', 'openurl', udid, url], { stdio: 'ignore', timeout: 20000 })
}

// Which simulator to use, when .screenmap/config.json doesn't pin one:
//   1. a booted simulator that has the app installed;
//   2. the simulator where the app was installed most recently (booted for
//      us): that is where the developer is logged in;
//   3. any booted simulator, else screenmap's default pick (the app gets installed).
async function pickDevice(sim, appId, config) {
  const booted = sim.listBooted()
  const withApp = booted.find((d) => isInstalled(d.id, appId))
  if (withApp) return withApp
  const installed = simulatorsWithApp(appId)
  if (installed.length) {
    const { udid } = installed[0]
    const all = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' }))
    const dev = Object.values(all.devices).flat().find((d) => d.udid === udid)
    if (dev) {
      try { execFileSync('xcrun', ['simctl', 'boot', udid], { stdio: 'ignore' }) } catch {} // already booted is fine
      execFileSync('xcrun', ['simctl', 'bootstatus', udid, '-b'], { stdio: 'ignore', timeout: 180000 })
      return { id: udid, name: dev.name }
    }
  }
  return sim.ensureBooted({ ...config, device: null })
}

// Simulators (booted or not) with the app installed, most recent install first.
// Reads CoreSimulator's data directory, so it works without booting anything.
export function simulatorsWithApp(appId, root = path.join(process.env.HOME ?? '', 'Library', 'Developer', 'CoreSimulator', 'Devices')) {
  const found = []
  let udids = []
  try { udids = fs.readdirSync(root) } catch { return found }
  for (const udid of udids) {
    const appsDir = path.join(root, udid, 'data', 'Containers', 'Bundle', 'Application')
    let containers = []
    try { containers = fs.readdirSync(appsDir) } catch { continue }
    for (const c of containers) {
      let apps = []
      try { apps = fs.readdirSync(path.join(appsDir, c)).filter((f) => f.endsWith('.app')) } catch { continue }
      for (const a of apps) {
        const dir = path.join(appsDir, c, a)
        let id = null
        try {
          id = execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(dir, 'Info.plist')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
        } catch {}
        if (id === appId) found.push({ udid, mtime: fs.statSync(dir).mtimeMs })
      }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime)
}

function registeredSchemes(udid, appId) {
  try {
    const dir = execFileSync('xcrun', ['simctl', 'get_app_container', udid, appId], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const types = JSON.parse(execFileSync('plutil', ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', path.join(dir, 'Info.plist')], { encoding: 'utf8' }))
    return types.flatMap((t) => t.CFBundleURLSchemes ?? [])
  } catch {
    return []
  }
}

function isInstalled(udid, appId) {
  try {
    execFileSync('xcrun', ['simctl', 'get_app_container', udid, appId], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Same technique as screenmap's approveScheme (LaunchServices scheme approval,
// as Detox/Maestro do), for several schemes with a single SpringBoard restart.
function approveSchemes(udid, schemes, appId) {
  let approved = ''
  try {
    approved = execFileSync('xcrun', ['simctl', 'spawn', udid, 'defaults', 'read', 'com.apple.launchservices.schemeapproval'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {}
  const missing = schemes.filter((s) => !approved.includes(`-->${s}"`) && !approved.includes(`-->${s} `))
  if (!missing.length) return
  for (const s of missing) {
    execFileSync('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', 'com.apple.launchservices.schemeapproval',
      `com.apple.CoreSimulator.CoreSimulatorBridge-->${s}`, '-string', appId], { stdio: 'ignore' })
  }
  // SpringBoard caches approvals: restart it so they apply now
  try { execFileSync('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'kickstart', '-k', 'system/com.apple.SpringBoard'], { stdio: 'ignore' }) } catch {}
  execFileSync('sleep', ['3'])
}

export function isBooted(udid) {
  try {
    const out = execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 })
    return Object.values(JSON.parse(out).devices).flat().some((d) => d.udid === udid)
  } catch {
    return true // can't tell: let the capture itself report what's wrong
  }
}

// Is the process listening on this port running with CI set? Expo turns
// Metro's file watching off in CI mode.
export function metroWatchOff(port) {
  try {
    const pids = execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')
    return pids.filter(Boolean).some((pid) => {
      const cmd = execFileSync('ps', ['eww', '-o', 'command=', '-p', pid], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      return /(^|\s)CI=(?!0\b|false\b)\S+/.test(cmd)
    })
  } catch {
    return false
  }
}

async function metroRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1500) })
    return (await res.text()).includes('packager-status:running')
  } catch {
    return false
  }
}

// Prefer the project's own start script (teams put PATH or env fixes there).
function startMetro(projectDir, pkg, port, mode, log) {
  const script = pkg.scripts?.start ?? ''
  const [cmd, args] = /\bexpo start\b/.test(script)
    ? ['npm', ['run', 'start', '--', '--port', String(port)]]
    : [process.execPath, [path.join(projectDir, 'node_modules', 'expo', 'bin', 'cli'), 'start', '--port', String(port), ...(mode === 'dev-client' ? ['--dev-client'] : [])]]
  log(`starting Metro: ${cmd} ${args.join(' ')}`)
  // No CI variable: in CI mode Expo turns off Metro's file watching, so the
  // app would keep running the old code after every edit. stdin is not a TTY,
  // which already keeps expo start from prompting.
  const env = { ...process.env, EXPO_NO_TELEMETRY: '1', BROWSER: 'none' }
  delete env.CI
  const proc = spawn(cmd, args, {
    cwd: projectDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // own process group, so stop() also ends the children npm spawns
  })
  let out = ''
  const onData = (d) => { out = (out + d).slice(-20000) }
  proc.stdout.on('data', onData)
  proc.stderr.on('data', onData)
  const m = { exited: false, tail: () => out.split('\n').slice(-15).join('\n') }
  proc.on('exit', () => { m.exited = true })
  m.stop = () => {
    try { process.kill(-proc.pid, 'SIGTERM') } catch {}
  }
  return m
}

async function expoBundleId(projectDir) {
  try {
    const { stdout } = await execFileP(process.execPath, [path.join(projectDir, 'node_modules', 'expo', 'bin', 'cli'), 'config', '--json', '--type', 'public'], {
      cwd: projectDir,
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return JSON.parse(stdout).ios?.bundleIdentifier ?? null
  } catch {
    return null
  }
}

function firstLine(e) {
  return String(e?.message ?? e).split('\n')[0]
}
