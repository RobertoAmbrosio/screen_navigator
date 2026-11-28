import { useState } from 'react'
import { Camera, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { api } from '@/lib/navigator'

// Bottom-left panel: which repo this map belongs to, whether the local server
// is still there, and (live mode) the simulator capture's progress + controls.
export default function NavigatorStatus({ status, info, capture }) {
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState(null)
  if (status === 'off') return null

  const call = async (path) => {
    setPending(true)
    setActionError(null)
    try {
      await api(path)
    } catch (e) {
      setActionError(String(e.message ?? e))
    } finally {
      setPending(false)
    }
  }

  const live = info?.mode === 'live'
  const c = capture ?? { state: 'idle' }
  const busy = c.state === 'preparing' || c.state === 'capturing'
  const pct = c.total ? Math.round((c.done / c.total) * 100) : 0

  return (
    <div
      className="panel pointer-events-auto fixed bottom-[18px] left-16 z-20 flex w-[min(360px,calc(100vw-80px))] flex-col gap-2 px-3 py-2 text-[12px]"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-center gap-2" title={info?.projectDir}>
        <span
          className={cn(
            'size-2 shrink-0 rounded-full',
            status === 'connected' ? 'bg-added' : status === 'disconnected' || status === 'expired' ? 'bg-removed' : 'bg-muted-foreground'
          )}
          aria-hidden="true"
        />
        {info?.projectName && <span className="truncate font-medium">{info.projectName}</span>}
        {c.device && <span className="truncate text-muted-foreground">· {c.device}</span>}
        <span className="ml-auto shrink-0 text-muted-foreground">
          {status === 'connected' ? 'live' : status === 'disconnected' ? 'server stopped' : status === 'expired' ? 'old link' : 'connecting…'}
        </span>
      </div>

      {status === 'expired' && (
        <p className="text-muted-foreground">
          The navigator was restarted. Open the new link printed in your terminal.
        </p>
      )}

      {info?.outdated && status === 'connected' && (
        <p className="font-medium text-removed">
          The navigator was updated. Restart it to use the new version: Ctrl+C in its terminal, run it again, and open the new link.
        </p>
      )}

      {live && status === 'connected' && (
        <>
          {c.warning && <p className="text-removed">{c.warning}</p>}
          <div className="flex items-center gap-2">
            <p className={cn('max-h-32 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-words', c.state === 'error' ? 'text-removed' : 'text-muted-foreground')}>
              {captureLine(c)}
            </p>
            {busy ? (
              <Button size="xs" variant="outline" disabled={pending} onClick={() => call('/api/capture/stop')}>
                <Square aria-hidden="true" /> Stop
              </Button>
            ) : (
              <Button size="xs" variant="outline" disabled={pending} onClick={() => call('/api/capture')}>
                <Camera aria-hidden="true" /> {c.state === 'idle' ? 'Capture' : c.state === 'error' ? 'Retry' : 'Recapture all'}
              </Button>
            )}
          </div>
          {c.state === 'capturing' && (
            <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
              <div className="h-full bg-foreground transition-[width] duration-300" style={{ width: `${pct}%` }} />
            </div>
          )}
          {actionError && <p className="text-removed">{actionError}</p>}
        </>
      )}
    </div>
  )
}

function captureLine(c) {
  switch (c.state) {
    case 'preparing':
      return c.message ?? 'Getting ready…'
    case 'capturing':
      return `Capturing ${c.done + 1 > c.total ? c.total : c.done + 1}/${c.total}${c.current ? ` · ${c.current}` : ''}`
    case 'done':
      if (!c.upToDate) return `${c.done} screens captured`
      return c.done
        ? `${c.done} captured · ${c.upToDate} already up to date`
        : `All ${c.upToDate} screens up to date`
    case 'stopped':
      return `Stopped after ${c.done}/${c.total}`
    case 'error':
      return c.message ?? 'Capture failed'
    default:
      return 'Screens not captured yet'
  }
}
