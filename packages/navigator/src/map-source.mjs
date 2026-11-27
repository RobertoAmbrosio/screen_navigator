// --map mode: serve an existing .scrmap bundle as-is, and tell the page when
// the file changes on disk.

import fs from 'node:fs'
import path from 'node:path'

export function createBundleSource({ mapFile, onChange = () => {}, log = () => {} }) {
  const file = path.resolve(mapFile)
  let version = 1
  let debounce = null
  let watcher = null
  let pollTimer = null

  const status = () => ({ mode: 'bundle', source: file, available: fs.existsSync(file), version })

  function watch() {
    try {
      watcher = fs.watch(file, () => {
        clearTimeout(debounce)
        debounce = setTimeout(() => {
          version += 1
          log(`map file changed, version ${version}`)
          onChange(status())
        }, 400)
      })
      watcher.on('error', () => { watcher?.close(); watch() })
    } catch {
      pollTimer = setTimeout(watch, 2000) // not there yet
    }
  }
  watch()

  return {
    status,
    bundlePath() {
      if (!fs.existsSync(file)) throw Object.assign(new Error(`Map file not found: ${file}`), { code: 'NO_MAP' })
      return file
    },
    close() {
      clearTimeout(debounce)
      clearTimeout(pollTimer)
      watcher?.close()
    },
  }
}
