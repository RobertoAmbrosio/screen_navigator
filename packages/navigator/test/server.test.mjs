import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { startServer } from '../src/server.mjs'
import { parseRoutes } from '../src/map-source.mjs'
import { SCREENMAP_DIR } from '../src/paths.mjs'

// A throwaway copy of screenmap's expo-router fixture app.
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-app-'))
fs.cpSync(path.join(SCREENMAP_DIR, 'fixtures', 'demo-app'), app, { recursive: true })

let server
let base
let cookie

before(async () => {
  server = await startServer({ projectDir: app, port: 0 })
  base = `http://127.0.0.1:${server.port}`
})
after(async () => {
  await server.close()
  fs.rmSync(app, { recursive: true, force: true })
})

test('rejects foreign Host headers (DNS rebinding)', async () => {
  // fetch() won't send a custom Host header, so use http.request.
  const status = await new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: server.port, path: '/api/info', headers: { Host: `evil.example:${server.port}` } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      .on('error', reject)
  })
  assert.equal(status, 403)
})

test('API needs the token', async () => {
  assert.equal((await fetch(`${base}/api/info`)).status, 401)
  assert.equal((await fetch(`${base}/?token=wrong`, { redirect: 'manual' })).status, 403)
})

test('token link sets a cookie and redirects to the map', async () => {
  const res = await fetch(server.url, { redirect: 'manual' })
  assert.equal(res.status, 302)
  assert.equal(res.headers.get('location'), '/?map=/api/map.scrmap')
  const setCookie = res.headers.get('set-cookie')
  assert.match(setCookie, /HttpOnly/)
  cookie = setCookie.split(';')[0]
  const info = await (await fetch(`${base}/api/info`, { headers: { cookie } })).json()
  assert.equal(info.projectDir, app)
  assert.equal(info.map.available, false)
})

test('missing map explains what to run', async () => {
  const res = await fetch(`${base}/api/map.scrmap`, { headers: { cookie } })
  assert.equal(res.status, 404)
  assert.match(await res.text(), /\/screenmap/)
})

test('websocket: rejected without token or with a foreign origin', async () => {
  const wsUrl = `ws://127.0.0.1:${server.port}/api/events`
  await assert.rejects(openWs(wsUrl, { origin: base }))
  await assert.rejects(openWs(wsUrl, { origin: 'http://evil.example', headers: { cookie } }))
})

test('packs .screenmap/out and pushes map:updated when it changes', async () => {
  const ws = await openWs(`ws://127.0.0.1:${server.port}/api/events`, { origin: base, headers: { cookie } })
  const messages = []
  ws.on('message', (d) => messages.push(JSON.parse(d)))

  await parseRoutes(app) // writes .screenmap/out/graph.json
  await waitFor(() => messages.some((m) => m.type === 'map:updated'))

  const res = await fetch(`${base}/api/map.scrmap`, { headers: { cookie } })
  assert.equal(res.status, 200)
  const buf = Buffer.from(await res.arrayBuffer())
  assert.equal(buf.subarray(0, 2).toString(), 'PK') // a zip
  assert.ok(fs.existsSync(path.join(app, '.screenmap', 'navigator', 'map.scrmap')))
  ws.close()
})

function openWs(url, opts) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, opts)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
  })
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('timed out')
}
