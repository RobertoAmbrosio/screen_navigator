import { ReactFlowProvider } from '@xyflow/react'
import { useBundles } from './lib/useBundles'
import Landing from './components/Landing'
import Graph from './components/Graph'
import NavigatorStatus from './components/NavigatorStatus'
import { useNavigator, NAVIGATOR_MAP_URL } from './lib/navigator'

export default function App() {
  const b = useBundles()
  const nav = useNavigator({ onMapUpdated: () => b.reloadMap(NAVIGATOR_MAP_URL) })
  return (
    <>
      <Screens b={b} />
      <NavigatorStatus status={nav.status} info={nav.info} />
    </>
  )
}

function Screens({ b }) {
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
      />
    </ReactFlowProvider>
  )
}
