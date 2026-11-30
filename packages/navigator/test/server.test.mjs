import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket, { WebSocketServer } from 'ws'
import { startServer } from '../src/server.mjs'
import { linkPath, nextRoute, reloadApp, waitForScreen } from '../src/capture.mjs'
import { SCREENMAP_DIR } from '../src/paths.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

// A throwaway copy of screenmap's expo-router fixture app.
const app = path.join(tmp, 'demo-app')
fs.cpSync(path.join(SCREENMAP_DIR, 'fixtures', 'demo-app'), app, { recursive: true })

async function login(server) {
  const res = await fetch(server.url, { redirect: 'manual' })
  return { res, cookie: res.headers.get('set-cookie')?.split(';')[0] }
}

describe('live mode (default)', () => {
  let server, base, cookie
  before(async () => {
    server = await startServer({ projectDir: app, port: 0, autoCapture: false, cacheDir: path.join(tmp, 'cache') })
    base = `http://127.0.0.1:${server.port}`
  })
  after(() => server.close())

  test('parses routes at startup, outside the repo', () => {
    assert.equal(server.parseError, null)
    assert.equal(server.routeCount, 7)
    assert.ok(server.workspace.startsWith(path.join(tmp, 'cache')))
    assert.ok(!fs.existsSync(path.join(app, '.screenmap')), 'nothing written into the app repo')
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

  test('token link sets an HttpOnly cookie and redirects to the live map', async () => {
    const r = await login(server)
    assert.equal(r.res.status, 302)
    assert.equal(r.res.headers.get('location'), '/?live=1')
    assert.match(r.res.headers.get('set-cookie'), /HttpOnly/)
    cookie = r.cookie
    const info = await (await fetch(`${base}/api/info`, { headers: { cookie } })).json()
    assert.equal(info.mode, 'live')
    assert.equal(info.capture.state, 'idle')
  })

  test('serves the map as JSON with every route, no screenshots yet', async () => {
    const { manifest, map } = await (await fetch(`${base}/api/map`, { headers: { cookie } })).json()
    assert.equal(manifest.app.scheme, 'demoapp')
    assert.equal(map.nodes.length, 7)
    assert.ok(map.nodes.every((n) => n.capture.screenshot === null && n.capture.status === 'missing'))
    assert.ok(map.nodes.find((n) => n.urlPath === '/'))
  })

  test('screens endpoint only serves PNGs from the workspace', async () => {
    assert.equal((await fetch(`${base}/api/screens/..%2F..%2Fetc%2Fpasswd`, { headers: { cookie } })).status, 404)
    fs.writeFileSync(path.join(server.workspace, 'screens', 'index.png'), Buffer.from('fakepng'))
    const res = await fetch(`${base}/api/screens/index.png?v=1`, { headers: { cookie } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/png')
    const { map } = await (await fetch(`${base}/api/map`, { headers: { cookie } })).json()
    assert.equal(map.nodes.find((n) => n.slug === 'index').capture.screenshot, 'screens/index.png')
  })

  test('state-changing requests need the X-Navigator header', async () => {
    const res = await fetch(`${base}/api/capture/stop`, { method: 'POST', headers: { cookie } })
    assert.equal(res.status, 403)
    const ok = await fetch(`${base}/api/capture/stop`, { method: 'POST', headers: { cookie, 'X-Navigator': '1' } })
    assert.equal(ok.status, 202)
  })

  test('websocket: rejected without token or with a foreign origin; hello with capture state', async () => {
    const wsUrl = `ws://127.0.0.1:${server.port}/api/events`
    await assert.rejects(openWs(wsUrl, { origin: base }))
    await assert.rejects(openWs(wsUrl, { origin: 'http://evil.example', headers: { cookie } }))
    const ws = await openWs(wsUrl, { origin: base, headers: { cookie } })
    const hello = await ws.firstMessage
    assert.equal(hello.type, 'hello')
    assert.equal(hello.info.capture.state, 'idle')
    ws.close()
  })
})

describe('bundle mode (--map)', () => {
  let server
  before(async () => {
    server = await startServer({
      projectDir: app,
      mapFile: path.resolve(SCREENMAP_DIR, 'apps', 'visualiser', 'public', 'demo.scrmap'),
      port: 0,
    })
  })
  after(() => server.close())

  test('redirects to the bundle and serves it', async () => {
    const { res, cookie } = await login(server)
    assert.equal(res.headers.get('location'), '/?map=/api/map.scrmap')
    const map = await fetch(`http://127.0.0.1:${server.port}/api/map.scrmap`, { headers: { cookie } })
    assert.equal(map.status, 200)
    assert.equal(Buffer.from(await map.arrayBuffer()).subarray(0, 2).toString(), 'PK')
  })
})

test('linkPath fills route params from config', () => {
  assert.equal(linkPath({ id: 'about', urlPath: '/about' }, {}), 'about')
  assert.equal(linkPath({ id: 'index', urlPath: '/' }, {}), '')
  assert.equal(linkPath({ id: 'user/[id]', urlPath: '/user/[id]', params: ['id'] }, { id: 'v60' }), 'user/v60')
  assert.equal(linkPath({ id: 'user/[id]', urlPath: '/user/[id]', params: ['id'] }, { 'user/[id].id': 'me' }), 'user/me')
  assert.equal(linkPath({ id: 'x', urlPath: null }, {}), null)
})

test('reloadApp asks Metro to reload every connected app', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/message' })
  await new Promise((r) => wss.once('listening', r))
  const port = wss.address().port
  const got = new Promise((r) => wss.once('connection', (s) => s.once('message', (d) => r(JSON.parse(d)))))
  assert.equal(await reloadApp(port), true)
  assert.deepEqual(await got, { version: 2, method: 'reload' })
  await new Promise((r) => wss.close(r))
  assert.equal(await reloadApp(port, 1000), false, 'no Metro: false, not a throw')
})

test('an edited screen jumps ahead of the running capture, wherever it is in the list', () => {
  const routes = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
  const pending = [routes[0], routes[2]] // b and d were captured already
  const urgent = ['d', 'gone', 'c']
  assert.deepEqual(nextRoute(urgent, pending, routes), { route: routes[3], jump: true })
  assert.deepEqual(nextRoute(urgent, pending, routes), { route: routes[2], jump: false }, 'unknown ids skipped; a queued one is taken now, not twice')
  assert.deepEqual(pending, [routes[0]])
  assert.deepEqual(nextRoute(urgent, pending, routes), { route: routes[0], jump: false })
  assert.equal(pending.length, 0)
})

describe('waitForScreen', () => {
  // A fake simulator: frames[i] is what a screenshot shows at t = i*100 ms.
  const run = (frames, before, opts = {}) => {
    let t = 0
    const shots = []
    const shot = () => {
      const f = frames[Math.min(Math.floor(t / 100), frames.length - 1)]
      shots.push(t)
      return Buffer.from(f)
    }
    const res = waitForScreen(shot, before && Buffer.from(before), {
      min: 0, poll: 100, clock: () => t, wait: async (ms) => { t += ms }, ...opts,
    })
    return res.then((png) => ({ png: png.toString(), at: t }))
  }

  test('waits for the new screen, then for it to stop changing', async () => {
    // old screen for 300 ms, transition 300 ms, then the new screen
    const r = await run(['old', 'old', 'old', 'a1', 'a2', 'a3', 'new'], 'old')
    assert.equal(r.png, 'new')
    assert.ok(r.at >= 600 + 600 && r.at <= 1400, `done at ${r.at} ms`)
  })

  test('a screen that never changes from the previous one is taken after `same`', async () => {
    const r = await run(['same'], 'same', { same: 1000 })
    assert.equal(r.png, 'same')
    assert.ok(r.at >= 1000 + 600 && r.at <= 1800, `done at ${r.at} ms`)
  })

  test('a screen that keeps animating is taken at `max`', async () => {
    const frames = Array.from({ length: 100 }, (_, i) => `f${i}`)
    const r = await run(frames, 'old', { max: 2000 })
    assert.equal(r.at, 2000)
  })
})

function openWs(url, opts) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, opts)
    // listen before 'open': the server's hello can arrive in the same tick
    ws.firstMessage = new Promise((r) => ws.once('message', (d) => r(JSON.parse(d))))
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
  })
}
