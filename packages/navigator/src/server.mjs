// The local server: serves the viewer, the app's screen map, screenshots, and
// a WebSocket of events.
//
// Two modes:
//   live   (default) parse the app's routes, capture screens on the simulator,
//          push each screenshot to the page as it lands.
//   bundle (--map)   serve an existing .scrmap file.
//
// It drives the simulator now and will run a coding agent later, so it is
// locked down:
//   - listens on 127.0.0.1 only;
//   - rejects any Host header other than 127.0.0.1/localhost on our port
//     (blocks DNS-rebinding pages from talking to us);
//   - every /api request and the WebSocket need a per-run random token, handed
//     over once in the URL the CLI opens and kept in an HttpOnly cookie;
//   - state-changing requests also need an `X-Navigator: 1` header (forces a
//     CORS preflight no other site can pass);
//   - the WebSocket also checks Origin.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'
import { createBundleSource } from './map-source.mjs'
import { buildMap, parseRoutes } from './live-map.mjs'
import { createCapturer } from './capture.mjs'
import { createJobs } from './jobs.mjs'
import { detectAgents } from './agents.mjs'
import { readJson, workspaceFor } from './workspace.mjs'
import { createDeps } from './deps.mjs'
import { VIEWER_DIST } from './paths.mjs'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.scrmap': 'application/zip',
}

export async function startServer({
  projectDir,
  mapFile = null,
  port = 4873,
  viewerDir = VIEWER_DIST,
  devViewerUrl = null, // e.g. http://127.0.0.1:5173 when running the viewer under Vite
  autoCapture = true,
  cacheDir = undefined,
  token = crypto.randomBytes(24).toString('base64url'),
  log = () => {},
}) {
  const projectName = path.basename(projectDir)
  const mode = mapFile ? 'bundle' : 'live'
  const clients = new Set()

  const broadcast = (msg) => {
    const data = JSON.stringify(msg)
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data)
  }

  // --- map sources ---------------------------------------------------------
  let bundle = null
  let live = null
  if (mode === 'bundle') {
    bundle = createBundleSource({ mapFile, log, onChange: (map) => broadcast({ type: 'map:updated', map }) })
  } else {
    const ws = workspaceFor(projectDir, cacheDir)
    let graph = null
    let parseError = null
    try {
      const parsed = await parseRoutes(projectDir, ws.graphFile)
      graph = parsed.graph
      log(parsed.summary)
    } catch (e) {
      parseError = `Could not read the app's routes: ${(e.stderr || e.message || String(e)).trim().split('\n').slice(-3).join(' ')}`
    }
    if (graph && !graph.routes?.length) parseError = 'No screens found. Is this an expo-router or react-navigation app?'
    const capturer = graph && createCapturer({ projectDir, ws, getGraph: () => graph, emit: broadcast, log })
    const deps = createDeps(projectDir)
    // After the agent saves a file (and when it finishes or is reverted),
    // reload the app from Metro and re-capture the prompted screen plus every
    // other screen built from the files it changed (a shared component edit
    // shows everywhere it is used).
    const jobs = graph && createJobs({
      projectDir,
      ws,
      getGraph: () => graph,
      emit: broadcast,
      log,
      onFileEdited: (job, file) => recaptureSoon(job.routeId, [file], 2500),
      onJobFinished: (job) => recaptureSoon(job.routeId, (job.files ?? []).map((f) => f.path ?? f), 2000),
    })
    // Debounced so a burst of edits gives one reload + capture.
    let soon = null
    function recaptureSoon(routeId, files, ms) {
      soon ??= { ids: new Set() }
      soon.ids.add(routeId)
      try {
        for (const id of deps.routesUsing(files, graph)) soon.ids.add(id)
      } catch (e) {
        log(`could not work out the screens using ${files.join(', ')}: ${e.message}`)
      }
      clearTimeout(soon.timer)
      soon.timer = setTimeout(() => {
        const ids = [...soon.ids] // the prompted screen first
        soon = null
        capturer.request(ids, { reload: true })
      }, ms)
    }
    // At startup only screens whose screenshot is missing, failed, or older
    // than a file the screen is built from (changed while the navigator was
    // off: an edit, a pull, a branch switch) are captured.
    function staleRoutes() {
      const status = readJson(ws.statusFile, {})
      return graph.routes
        .filter((r) => {
          const s = status[r.id]
          if (s?.status !== 'ok' || !s.at || !fs.existsSync(path.join(ws.screensDir, `${r.slug}.png`))) return true
          try {
            return deps.newestChange(r, graph) > Date.parse(s.at)
          } catch {
            return true
          }
        })
        .map((r) => r.id)
    }
    live = { ws, graph: () => graph, parseError, capturer, jobs, staleRoutes, agents: detectAgents() }
  }

  // The navigator's own code changed on disk since this server started (it
  // was updated): the page says to restart it.
  const codeDir = path.dirname(new URL(import.meta.url).pathname)
  const codeStamp = () => {
    try {
      return Math.max(...fs.readdirSync(codeDir).filter((f) => f.endsWith('.mjs')).map((f) => fs.statSync(path.join(codeDir, f)).mtimeMs))
    } catch {
      return 0
    }
  }
  const startStamp = codeStamp()
  let outdated = false
  const outdatedTimer = setInterval(() => {
    if (!outdated && codeStamp() > startStamp) {
      outdated = true
      broadcast({ type: 'server:outdated' })
    }
  }, 5000)
  outdatedTimer.unref()

  const info = () => ({
    outdated,
    projectDir,
    projectName,
    mode,
    map: bundle?.status() ?? null,
    capture: live?.capturer?.status() ?? null,
    agents: live?.agents ?? [],
    git: live?.jobs?.git ?? null,
  })

  // --- auth ----------------------------------------------------------------
  let actualPort = port
  const cookieName = () => `sn_token_${actualPort}`
  const allowedHosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`])
  const allowedOrigins = () => {
    const o = new Set([...allowedHosts()].map((h) => `http://${h}`))
    if (devViewerUrl) o.add(new URL(devViewerUrl).origin)
    return o
  }
  const hasToken = (req) => {
    const cookies = Object.fromEntries(
      (req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((kv) => kv.length === 2)
    )
    return safeEqual(cookies[cookieName()], token)
  }

  const send = (res, status, body, type = 'text/plain; charset=utf-8', extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra })
    res.end(body)
  }
  const json = (res, status, data) => send(res, status, JSON.stringify(data), MIME['.json'])

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts().has(req.headers.host ?? '')) return send(res, 403, 'Forbidden host')
      const url = new URL(req.url, `http://${req.headers.host}`)

      // Token handoff: the CLI opens /?token=…; trade it for a cookie and drop
      // it from the address bar.
      if (url.searchParams.has('token')) {
        if (!safeEqual(url.searchParams.get('token'), token)) return send(res, 403, 'Invalid token')
        const target = `${devViewerUrl ?? ''}/${mode === 'live' ? '?live=1' : '?map=/api/map.scrmap'}`
        return send(res, 302, '', undefined, {
          'Set-Cookie': `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          Location: target,
        })
      }

      if (url.pathname.startsWith('/api/')) {
        if (!hasToken(req)) return send(res, 401, 'Open the link printed by screens-navigator in your terminal.')
        if (req.method !== 'GET' && req.headers['x-navigator'] !== '1') return send(res, 403, 'Missing X-Navigator header')
        return await handleApi(url, req, res)
      }

      return serveStatic(url, res)
    } catch (e) {
      log(`error: ${e.stack ?? e}`)
      if (!res.headersSent) send(res, 500, 'Internal error')
    }
  })

  async function handleApi(url, req, res) {
    const route = `${req.method} ${url.pathname}`
    if (route === 'GET /api/info') return json(res, 200, info())

    if (mode === 'bundle') {
      if (route === 'GET /api/map.scrmap') {
        try {
          return send(res, 200, fs.readFileSync(bundle.bundlePath()), MIME['.scrmap'])
        } catch (e) {
          return send(res, e.code === 'NO_MAP' ? 404 : 500, e.message)
        }
      }
      return send(res, 404, 'Not found')
    }

    // live mode
    if (route === 'GET /api/map') {
      if (live.parseError) return send(res, 422, live.parseError)
      return json(res, 200, buildMap({ graph: live.graph(), ws: live.ws, device: live.capturer.status().device }))
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/screens/')) {
      const name = path.basename(decodeURIComponent(url.pathname.slice('/api/screens/'.length)))
      const file = path.join(live.ws.screensDir, name)
      if (!/\.png$/i.test(name) || !fs.existsSync(file)) return send(res, 404, 'Not found')
      // URLs carry ?v=<mtime>, so a given URL never changes content
      res.writeHead(200, { 'Content-Type': MIME['.png'], 'Cache-Control': 'private, max-age=31536000, immutable' })
      return fs.createReadStream(file).pipe(res)
    }
    if (route === 'POST /api/capture') {
      if (!live.capturer) return send(res, 422, live.parseError ?? 'Nothing to capture')
      const body = await readBody(req)
      const only = Array.isArray(body?.only) ? body.only.map(String) : null
      return json(res, 202, { started: live.capturer.start({ only }) })
    }
    if (route === 'POST /api/capture/stop') {
      live.capturer?.stop()
      return json(res, 202, { stopping: true })
    }

    // prompting from a screen
    if (!live.jobs) return send(res, 422, live.parseError ?? 'Not available')
    try {
      if (route === 'GET /api/conversations') return json(res, 200, live.jobs.state())
      if (route === 'GET /api/ide-session') return json(res, 200, { session: live.jobs.ideSession() })
      if (route === 'POST /api/jobs') {
        const b = (await readBody(req)) ?? {}
        return json(res, 202, live.jobs.submit({ routeId: String(b.routeId ?? ''), prompt: String(b.prompt ?? ''), agent: String(b.agent ?? ''), start: String(b.start ?? 'continue') }))
      }
      const m = url.pathname.match(/^\/api\/jobs\/([0-9a-f]+)\/(cancel|diff|revert)$/)
      if (m && req.method === 'POST' && m[2] === 'cancel') return json(res, 202, live.jobs.cancel(m[1]))
      if (m && req.method === 'GET' && m[2] === 'diff') return send(res, 200, live.jobs.diff(m[1]))
      if (m && req.method === 'POST' && m[2] === 'revert') {
        const b = (await readBody(req)) ?? {}
        return json(res, 200, live.jobs.undo(m[1], { force: b.force === true }))
      }
      if (route === 'POST /api/conversations/reset') {
        const b = (await readBody(req)) ?? {}
        return json(res, 200, { conversation: live.jobs.resetConversation(String(b.routeId ?? '')) })
      }
    } catch (e) {
      if (e.status) return send(res, e.status, e.message)
      throw e
    }
    return send(res, 404, 'Not found')
  }

  function serveStatic(url, res) {
    if (!fs.existsSync(path.join(viewerDir, 'index.html'))) {
      return send(res, 503, `Viewer not built. Run \`npm run build\` in the screens-navigator repo (looked in ${viewerDir}).`)
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    let file = path.resolve(viewerDir, rel)
    if (file !== viewerDir && !file.startsWith(viewerDir + path.sep)) return send(res, 403, 'Forbidden')
    if (!rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(viewerDir, 'index.html') // SPA fallback
    const type = MIME[path.extname(file)] ?? 'application/octet-stream'
    const immutable = file.includes(`${path.sep}assets${path.sep}`)
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store' })
    fs.createReadStream(file).pipe(res)
  }

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x')
    const ok =
      url.pathname === '/api/events' &&
      allowedHosts().has(req.headers.host ?? '') &&
      allowedOrigins().has(req.headers.origin ?? '') &&
      hasToken(req)
    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      return socket.destroy()
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws)
      ws.on('close', () => clients.delete(ws))
      ws.send(JSON.stringify({ type: 'hello', info: info() }))
    })
  })

  actualPort = await listen(server, port)
  if (autoCapture && live?.capturer) {
    // Even with nothing to capture this gets the simulator, Metro and the
    // app ready, so the first edit is captured quickly.
    const stale = live.staleRoutes()
    log(`${stale.length} of ${live.graph().routes.length} screens to capture (the rest are up to date)`)
    live.capturer.start({ only: stale, upToDate: live.graph().routes.length - stale.length })
  }

  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}/?token=${token}`,
    parseError: live?.parseError ?? null,
    routeCount: live?.graph()?.routes?.length ?? null,
    workspace: live?.ws.dir ?? null,
    async close() {
      clearInterval(outdatedTimer)
      bundle?.close()
      await live?.jobs?.close()
      await live?.capturer?.close()
      for (const ws of clients) ws.terminate()
      wss.close()
      await new Promise((r) => server.close(r))
    },
  }
}

async function readBody(req, limit = 64 * 1024) {
  let size = 0
  const chunks = []
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new Error('body too large')
    chunks.push(c)
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
  } catch {
    return null
  }
}

// Try the requested port, then the next few, so two repos can run side by side.
async function listen(server, port, tries = 10) {
  for (let p = port; p < port + tries; p++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (e) => { server.off('listening', onListening); reject(e) }
        const onListening = () => { server.off('error', onError); resolve() }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(p, '127.0.0.1')
      })
      return server.address().port
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || port === 0) throw e
    }
  }
  throw new Error(`No free port in ${port}–${port + tries - 1}`)
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
