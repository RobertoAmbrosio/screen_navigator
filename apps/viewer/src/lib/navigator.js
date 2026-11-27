import { useEffect, useRef, useState } from 'react'

// Navigator mode: the viewer was opened by the local screens-navigator server
// (it redirects to /?map=/api/map.scrmap). Outside that mode the viewer behaves
// exactly like upstream screenmap: drop a bundle, nothing else.
export const NAVIGATOR_MAP_URL = '/api/map.scrmap'

export function isNavigator() {
  return new URLSearchParams(window.location.search).get('map') === NAVIGATOR_MAP_URL
}

// Live connection to the server. Calls onMapUpdated when the map on disk
// changes, and after reconnecting to a server whose map moved on meanwhile.
export function useNavigator({ onMapUpdated }) {
  const [state, setState] = useState({ status: isNavigator() ? 'connecting' : 'off', info: null })
  const cb = useRef(onMapUpdated)
  cb.current = onMapUpdated

  useEffect(() => {
    if (!isNavigator()) return
    let ws
    let timer
    let closed = false
    let seenVersion = null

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
          setState({ status: 'connected', info: msg.info })
          const v = msg.info?.map?.version
          if (seenVersion != null && v !== seenVersion) cb.current?.()
          seenVersion = v
        } else if (msg.type === 'map:updated') {
          seenVersion = msg.map?.version
          setState((s) => ({ ...s, info: s.info && { ...s.info, map: msg.map } }))
          cb.current?.()
        }
      }
      ws.onclose = () => {
        if (closed) return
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

  return state
}
