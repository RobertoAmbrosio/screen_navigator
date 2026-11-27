// Where the map comes from, and when it changes.
//
// Two modes:
//   - workdir: the app repo's `.screenmap/out/` (screenmap's working format).
//     We pack it into a .scrmap with screenmap's own pack-map.mjs, on demand,
//     and re-pack when anything in it changes.
//   - file:    an explicit .scrmap passed with --map, served as-is and watched.
//
// The packed bundle goes to `.screenmap/navigator/`, outside `.screenmap/out/`,
// so our own writes never trigger the watcher. pack-map.mjs stages its temp
// files as `.screenmap/out/.pack-*`, which the watcher ignores for the same reason.

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { screenmapScript } from './paths.mjs'

const run = promisify(execFile)

export function createMapSource({ projectDir, mapFile = null, onChange = () => {}, log = () => {} }) {
  const mode = mapFile ? 'file' : 'workdir'
  const workdir = path.join(projectDir, '.screenmap', 'out')
  const packed = path.join(projectDir, '.screenmap', 'navigator', 'map.scrmap')
  const watchTarget = mode === 'file' ? path.resolve(mapFile) : workdir

  let version = 1
  let dirty = true // workdir mode: needs a pack before the next serve
  let packing = null
  let lastError = null
  let watcher = null
  let pollTimer = null
  let debounce = null

  function available() {
    return mode === 'file' ? fs.existsSync(watchTarget) : fs.existsSync(path.join(workdir, 'graph.json'))
  }

  function status() {
    return {
      mode,
      source: watchTarget,
      available: available(),
      version,
      error: lastError,
    }
  }

  function changed(reason) {
    clearTimeout(debounce)
    debounce = setTimeout(() => {
      dirty = true
      version += 1
      log(`map changed (${reason}), version ${version}`)
      onChange(status())
    }, 400)
  }

  async function pack() {
    fs.mkdirSync(path.dirname(packed), { recursive: true })
    const tmp = `${packed}.tmp-${process.pid}`
    try {
      await run(process.execPath, [screenmapScript('pack-map.mjs'), projectDir, '--out', tmp], { cwd: projectDir })
      fs.renameSync(tmp, packed)
      dirty = false
      lastError = null
    } catch (e) {
      fs.rmSync(tmp, { force: true })
      lastError = `pack failed: ${(e.stderr || e.message || String(e)).trim().split('\n').slice(-3).join(' ')}`
      throw new Error(lastError)
    }
  }

  // Path to a ready-to-serve bundle, or throws with a message for the page.
  async function bundlePath() {
    if (!available()) {
      throw Object.assign(new Error(missingMessage()), { code: 'NO_MAP' })
    }
    if (mode === 'file') return watchTarget
    if (dirty) {
      packing ??= pack().finally(() => { packing = null })
      await packing
    }
    return packed
  }

  function missingMessage() {
    if (mode === 'file') return `Map file not found: ${watchTarget}`
    return (
      `No screen map in ${workdir}. ` +
      'Run /screenmap in Claude Code inside the app repo to capture one, ' +
      'or restart with --parse for a static map without screenshots.'
    )
  }

  function startWatching() {
    const ignored = (name) => !name || name.split(path.sep).some((p) => p.startsWith('.pack-'))
    try {
      if (mode === 'file') {
        watcher = fs.watch(watchTarget, () => changed('file'))
      } else {
        watcher = fs.watch(workdir, { recursive: true }, (_event, name) => {
          if (!ignored(String(name ?? ''))) changed(String(name))
        })
      }
      watcher.on('error', () => restartWatching())
    } catch {
      // Not there yet (no map captured so far): poll until it appears.
      pollTimer = setTimeout(() => {
        pollTimer = null
        if (fs.existsSync(watchTarget)) changed('created')
        startWatching()
      }, 2000)
    }
  }

  function restartWatching() {
    watcher?.close()
    watcher = null
    startWatching()
  }

  startWatching()

  return {
    status,
    bundlePath,
    close() {
      clearTimeout(debounce)
      clearTimeout(pollTimer)
      watcher?.close()
    },
  }
}

// Static map, no simulator: screenmap's route parser writes .screenmap/out/graph.json.
export async function parseRoutes(projectDir) {
  const { stdout } = await run(process.execPath, [screenmapScript('parse-routes.mjs'), projectDir], { cwd: projectDir })
  return stdout.trim()
}
