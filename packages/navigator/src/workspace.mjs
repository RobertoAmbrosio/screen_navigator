// Per-project working directory for captures. It lives outside the app repo
// (in the user's cache dir), so running the navigator never adds files to
// the repo or shows up in git status.
//
//   <cache>/screens-navigator/<name>-<hash>/
//     graph.json     routes + edges from screenmap's static parse
//     screens/       one PNG per route slug
//     status.json    per-route capture verdicts

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function workspaceFor(projectDir, base = defaultCacheDir()) {
  const hash = crypto.createHash('sha1').update(projectDir).digest('hex').slice(0, 8)
  const safe = path.basename(projectDir).replace(/[^A-Za-z0-9._-]+/g, '_')
  const dir = path.join(base, `${safe}-${hash}`)
  fs.mkdirSync(path.join(dir, 'screens'), { recursive: true })
  return {
    dir,
    graphFile: path.join(dir, 'graph.json'),
    screensDir: path.join(dir, 'screens'),
    statusFile: path.join(dir, 'status.json'),
    tmpDir: path.join(dir, 'tmp'),
  }
}

function defaultCacheDir() {
  if (process.env.SCREENS_NAVIGATOR_CACHE) return process.env.SCREENS_NAVIGATOR_CACHE
  const root = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Caches')
    : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(root, 'screens-navigator')
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, data) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file)
}
