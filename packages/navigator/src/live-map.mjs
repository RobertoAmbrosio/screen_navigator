// The map the viewer renders, built straight from the workspace (graph.json +
// screens/ + status.json) instead of a zipped .scrmap. Mirrors the node shape
// of screenmap's pack-map.mjs (single platform, iOS) so the viewer code that
// reads bundles works unchanged. Screenshots are served one by one from
// /api/screens/<file>, so a new capture is a small update, not a re-download.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { screenmapScript } from './paths.mjs'
import { readJson } from './workspace.mjs'

const run = promisify(execFile)

// Static parse of the app's routes (expo-router / react-navigation) with
// screenmap's parser, written into the workspace, not the repo.
export async function parseRoutes(projectDir, graphFile) {
  const { stdout } = await run(process.execPath, [screenmapScript('parse-routes.mjs'), projectDir, '--out', graphFile], {
    cwd: projectDir,
    maxBuffer: 32 * 1024 * 1024,
  })
  return { graph: readJson(graphFile, null), summary: stdout.trim() }
}

export function nodeFor(route, ws, status) {
  const file = `${route.slug}.png`
  const full = path.join(ws.screensDir, file)
  const stat = fs.statSync(full, { throwIfNoEntry: false })
  const cs = status[route.id] ?? {}
  const capture = {
    status: cs.status ?? (stat ? 'ok' : 'missing'),
    note: cs.note ?? null,
    needsNavigation: route.reach === 'navigation-only' || !route.urlPath,
    screenshot: stat ? `screens/${file}` : null,
    v: stat ? Math.round(stat.mtimeMs) : null, // cache-buster for the image URL
    states: [],
  }
  return {
    id: route.id,
    urlPath: route.urlPath ?? null,
    title: route.title ?? route.urlPath ?? route.id,
    reach: route.reach ?? (route.urlPath ? 'deep-link' : 'navigation-only'),
    file: route.file ?? null,
    slug: route.slug,
    group: route.layoutDir ?? '',
    navigator: route.navigator ?? null,
    params: route.params ?? [],
    presentation: route.presentation ?? null,
    stateHints: route.stateHints ?? [],
    capture,
  }
}

export function buildMap({ graph, ws, device = null }) {
  const status = readJson(ws.statusFile, {})
  const nodes = graph.routes.map((r) => nodeFor(r, ws, status))
  return {
    manifest: {
      formatVersion: 2,
      flowFormat: 'argent',
      generator: 'screens-navigator',
      app: {
        name: graph.appName ?? path.basename(graph.projectRoot ?? ''),
        scheme: graph.scheme ?? null,
        platform: 'ios-simulator',
        device,
        mode: graph.mode ?? null,
      },
      generatedAt: new Date().toISOString(),
    },
    map: { nodes, edges: graph.edges ?? [], flows: [] },
  }
}
