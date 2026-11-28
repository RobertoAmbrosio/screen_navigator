// Running from a clone of this repo: the page is built on demand, so after a
// `git pull` nobody has to remember `npm run build`. (A published package
// ships the built page and skips this.)

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { VIEWER_DIST } from './paths.mjs'

const repoDir = path.resolve(import.meta.dirname, '..', '..', '..')
const viewerDir = path.join(repoDir, 'apps', 'viewer')

function newest(p) {
  const st = fs.statSync(p, { throwIfNoEntry: false })
  if (!st) return 0
  if (!st.isDirectory()) return st.mtimeMs
  let max = 0
  for (const e of fs.readdirSync(p)) max = Math.max(max, newest(path.join(p, e)))
  return max
}

// -> null when the page is ready, else an error message.
export function ensureViewerBuilt({ log = console.log } = {}) {
  if (path.resolve(VIEWER_DIST) !== path.join(viewerDir, 'dist')) return null // published package
  if (!fs.existsSync(path.join(repoDir, 'node_modules'))) {
    return `The navigator's dependencies are not installed. Run \`npm run setup\` in ${repoDir}.`
  }
  const built = newest(path.join(viewerDir, 'dist', 'index.html'))
  const sources = Math.max(
    newest(path.join(viewerDir, 'src')),
    newest(path.join(viewerDir, 'index.html')),
    newest(path.join(viewerDir, 'public')),
    ...fs.readdirSync(viewerDir).filter((f) => /^(vite|tailwind|postcss)\.config\.|^package\.json$/.test(f)).map((f) => newest(path.join(viewerDir, f))),
  )
  if (built && built >= sources) return null
  log(built ? '  Updating the page (the navigator was updated)…' : '  Building the page (first run)…')
  try {
    execFileSync('npm', ['run', 'build', '-w', '@screens-navigator/viewer'], { cwd: repoDir, stdio: ['ignore', 'ignore', 'pipe'] })
    return null
  } catch (e) {
    const tail = String(e.stderr ?? e.message).trim().split('\n').slice(-5).join('\n')
    return `Could not build the page. Run \`npm run setup\` in ${repoDir}.\n${tail}`
  }
}
