// The local server: serves the viewer, the map, and a WebSocket of events.
//
// It will run a coding agent against the user's repo (phase 2), so it is
// locked down from the start:
//   - listens on 127.0.0.1 only;
//   - rejects any Host header other than 127.0.0.1/localhost on our port
//     (blocks DNS-rebinding pages from talking to us);
//   - every /api request and the WebSocket need a per-run random token, handed
//     over once in the URL the CLI opens and kept in an HttpOnly cookie;
//   - the WebSocket also checks Origin.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'
import { createMapSource } from './map-source.mjs'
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
  token = crypto.randomBytes(24).toString('base64url'),
  log = () => {},
}) {
  const projectName = path.basename(projectDir)
  const clients = new Set()

  const broadcast = (msg) => {
    const data = JSON.stringify(msg)
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data)
  }

  const source = createMapSource({
    projectDir,
    mapFile,
    log,
    onChange: (status) => broadcast({ type: 'map:updated', map: status }),
  })

  const info = () => ({ projectDir, projectName, map: source.status() })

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

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts().has(req.headers.host ?? '')) return send(res, 403, 'Forbidden host')
      const url = new URL(req.url, `http://${req.headers.host}`)

      // Token handoff: the CLI opens /?token=…; trade it for a cookie and drop
      // it from the address bar.
      if (url.searchParams.has('token')) {
        if (!safeEqual(url.searchParams.get('token'), token)) return send(res, 403, 'Invalid token')
        const target = `${devViewerUrl ?? ''}/?map=/api/map.scrmap`
        return send(res, 302, '', undefined, {
          'Set-Cookie': `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          Location: target,
        })
      }

      if (url.pathname.startsWith('/api/')) {
        if (!hasToken(req)) return send(res, 401, 'Open the link printed by screens-navigator in your terminal.')
        return await handleApi(url, req, res)
      }

      return serveStatic(url, res)
    } catch (e) {
      log(`error: ${e.stack ?? e}`)
      if (!res.headersSent) send(res, 500, 'Internal error')
    }
  })

  async function handleApi(url, req, res) {
    if (req.method === 'GET' && url.pathname === '/api/info') {
      return send(res, 200, JSON.stringify(info()), MIME['.json'])
    }
    if (req.method === 'GET' && url.pathname === '/api/map.scrmap') {
      let file
      try {
        file = await source.bundlePath()
      } catch (e) {
        return send(res, e.code === 'NO_MAP' ? 404 : 500, e.message)
      }
      const data = fs.readFileSync(file)
      return send(res, 200, data, MIME['.scrmap'])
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
    const cache = file.includes(`${path.sep}assets${path.sep}`) ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {}
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', ...cache })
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

  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}/?token=${token}`,
    async close() {
      source.close()
      for (const ws of clients) ws.terminate()
      wss.close()
      await new Promise((r) => server.close(r))
    },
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
