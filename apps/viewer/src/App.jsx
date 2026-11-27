import { ReactFlowProvider } from '@xyflow/react'
import { useBundles } from './lib/useBundles'
import Landing from './components/Landing'
import Graph from './components/Graph'
import NavigatorStatus from './components/NavigatorStatus'
import EditPanel from './components/EditPanel'
import { useNavigator, isNavigator } from './lib/navigator'

export default function App() {
  const b = useBundles()
  const nav = useNavigator({ onMapUpdated: b.reloadMap, onScreenUpdated: b.applyScreen })
  return (
    <>
      <Screens
        b={b}
        renderSelected={
          nav.info?.mode === 'live' && nav.status === 'connected'
            ? (node, close) => <EditPanel key={node.id} node={node} info={nav.info} work={nav.work} capture={nav.capture} onClose={close} />
            : null
        }
      />
      <NavigatorStatus status={nav.status} info={nav.info} capture={nav.capture} />
    </>
  )
}

function Screens({ b, renderSelected }) {
  if (!b.bundle && isNavigator()) {
    // Opened by the local server: no drop zone, just what is happening.
    return (
      <main className="grid h-dvh place-items-center p-4">
        <div className="panel max-w-[420px] px-5 py-4 text-[13px]">
          <p className="font-medium">Screens Navigator</p>
          <p className={b.error ? 'mt-1 whitespace-pre-wrap text-removed' : 'mt-1 text-muted-foreground'}>
            {b.error ?? 'Reading the app’s screens…'}
          </p>
        </div>
      </main>
    )
  }
  if (!b.bundle) {
    return <Landing onOpenBuffer={b.open} onLoadDemo={b.loadDemo} demoAvailable={b.demoAvailable} busy={b.busy} error={b.error} />
  }
  // remount on bundle load or mode switch: clean selection, fresh layout
  return (
    <ReactFlowProvider key={`${b.gen}-${b.mode}`}>
      <Graph
        bundle={b.bundle}
        mode={b.mode}
        setMode={b.setMode}
        hasChanges={b.hasChanges}
        overlaid={b.overlaid}
        platforms={b.platforms}
        platform={b.platform}
        setPlatform={b.setPlatform}
        onOpenBuffer={b.open}
        onCloseChanges={b.closeChanges}
        renderSelected={renderSelected}
      />
    </ReactFlowProvider>
  )
}
