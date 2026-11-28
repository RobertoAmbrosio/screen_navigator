import { useEffect, useRef, useState } from 'react'

// Navigator mode: the viewer was opened by the local screens-navigator server.
//   ?live=1                  live map: routes + screenshots streamed as they are captured
//   ?map=/api/map.scrmap     a .scrmap bundle served by the server (--map)
// Outside that mode the viewer behaves exactly like upstream screenmap.
export const NAVIGATOR_MAP_URL = '/api/map.scrmap'

export function navigatorMode() {
  const params = new URLSearchParams(window.location.search)
  if (params.get('live') === '1') return 'live'
  if (params.get('map') === NAVIGATOR_MAP_URL) return 'bundle'
  return null
}

export const isNavigator = () => navigatorMode() !== null

// Live map JSON → the bundle shape the rest of the viewer reads
// ({ manifest, map, images: Map<screenshotPath, url> }).
export async function loadLive() {
  const res = await fetch('/api/map')
  if (!res.ok) throw new Error((await res.text()).slice(0, 400) || `Couldn't load the map (${res.status})`)
  const { manifest, map } = await res.json()
  const images = new Map()
  for (const n of map.nodes) addImage(images, n)
  return { manifest, map: { ...map, flows: map.flows ?? [] }, images }
}

function addImage(images, node) {
  const shot = node.capture?.screenshot
  if (shot) images.set(shot, `/api/${shot}?v=${node.capture.v ?? 0}`)
}

// One screen re-captured: swap its node and image URL in place.
export function patchNode(bundle, node) {
  if (!bundle) return bundle
  const images = new Map(bundle.images)
  addImage(images, node)
  const nodes = bundle.map.nodes.map((n) => (n.id === node.id ? { ...n, ...node } : n))
  return { ...bundle, images, map: { ...bundle.map, nodes } }
}

export async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Navigator': '1' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
  return res.json()
}

// Live connection to the server.
export function useNavigator({ onMapUpdated, onScreenUpdated }) {
  const [state, setState] = useState({ status: isNavigator() ? 'connecting' : 'off', info: null, capture: null })
  // agent work: { conversations: {routeId: conv}, jobs: {id: job}, running }
  const [work, setWork] = useState({ conversations: {}, jobs: {}, running: null })
  const cbs = useRef({ onMapUpdated, onScreenUpdated })
  cbs.current = { onMapUpdated, onScreenUpdated }

  useEffect(() => {
    if (!isNavigator()) return
    let ws
    let timer
    let closed = false
    let connectedBefore = false

    const connect = () => {
      ws = new WebSocket(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/api/events`)
      ws.onmessage = (e) => {
        let msg
        try {
          msg = JSON.parse(e.data)
        } catch {
          return
        }
        if (msg.type === 'hello') {
          setState({ status: 'connected', info: msg.info, capture: msg.info?.capture ?? null })
          if (msg.info?.mode === 'live') {
            fetch('/api/conversations').then((r) => (r.ok ? r.json() : null)).then((w) => w && setWork(w)).catch(() => {})
          }
          // reconnected (server restarted or we slept): resync everything
          if (connectedBefore) cbs.current.onMapUpdated?.()
          connectedBefore = true
        } else if (msg.type === 'map:updated') {
          cbs.current.onMapUpdated?.()
        } else if (msg.type === 'screen:updated') {
          cbs.current.onScreenUpdated?.(msg.node)
        } else if (msg.type === 'capture:status') {
          setState((s) => ({ ...s, capture: msg.capture }))
        } else if (msg.type === 'server:outdated') {
          setState((s) => ({ ...s, info: { ...s.info, outdated: true } }))
        } else if (msg.type === 'job:update') {
          setWork((w) => {
            const prev = w.jobs[msg.job.id]
            const job = { ...msg.job, events: msg.job.events ?? prev?.events ?? [] }
            const running = job.status === 'running' ? job.id : w.running === job.id ? null : w.running
            return { ...w, running, jobs: { ...w.jobs, [job.id]: job } }
          })
        } else if (msg.type === 'job:event') {
          setWork((w) => {
            const job = w.jobs[msg.jobId]
            if (!job) return w
            return { ...w, jobs: { ...w.jobs, [job.id]: { ...job, events: [...(job.events ?? []), msg.event] } } }
          })
        } else if (msg.type === 'conversation:update') {
          setWork((w) => ({ ...w, conversations: { ...w.conversations, [msg.routeId]: msg.conversation } }))
        }
      }
      ws.onclose = async () => {
        if (closed) return
        // A new server run has a new token: this tab's cookie is stale and
        // retrying can never succeed. Say so instead of spinning.
        try {
          const r = await fetch('/api/info')
          if (r.status === 401) {
            setState((s) => ({ ...s, status: 'expired' }))
            return
          }
        } catch {}
        setState((s) => ({ ...s, status: 'disconnected' }))
        timer = setTimeout(connect, 1500)
      }
    }
    connect()
    return () => {
      closed = true
      clearTimeout(timer)
      ws?.close()
    }
  }, [])

  return { ...state, work }
}

export async function apiGet(path) {
  const res = await fetch(path)
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
  return res.headers.get('content-type')?.includes('json') ? res.json() : res.text()
}
