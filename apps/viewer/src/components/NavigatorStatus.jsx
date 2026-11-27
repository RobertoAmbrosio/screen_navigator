import { cn } from '@/lib/utils'

const LABELS = {
  connecting: 'connecting…',
  connected: 'live',
  disconnected: 'server stopped, reconnecting…',
}

// Bottom-left pill: which repo this map belongs to and whether the local
// server is still there.
export default function NavigatorStatus({ status, info }) {
  if (status === 'off') return null
  return (
    <div
      className="panel pointer-events-none fixed bottom-[18px] left-16 z-20 flex max-w-[calc(100vw-32px)] items-center gap-2 px-3 py-1.5 text-[12px]"
      role="status"
      aria-live="polite"
      title={info?.projectDir}
    >
      <span
        className={cn(
          'size-2 shrink-0 rounded-full',
          status === 'connected' ? 'bg-added' : status === 'disconnected' ? 'bg-removed' : 'bg-muted-foreground'
        )}
        aria-hidden="true"
      />
      {info?.projectName && <span className="truncate font-medium">{info.projectName}</span>}
      <span className="text-muted-foreground">{LABELS[status]}</span>
    </div>
  )
}
