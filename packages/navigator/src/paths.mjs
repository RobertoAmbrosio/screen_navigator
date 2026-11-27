// Locations of the pieces we ship with: screenmap (vendored, unmodified) and
// the built viewer. In the monorepo they live next to this package; a
// published package will carry copies under its own directory.

import fs from 'node:fs'
import path from 'node:path'

const pkgDir = path.resolve(import.meta.dirname, '..')
const repoDir = path.resolve(pkgDir, '..', '..')

function firstExisting(candidates) {
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0]
}

export const SCREENMAP_DIR = firstExisting([
  path.join(pkgDir, 'vendor', 'screenmap'),
  path.join(repoDir, 'vendor', 'screenmap'),
])

export const VIEWER_DIST = firstExisting([
  path.join(pkgDir, 'viewer'),
  path.join(repoDir, 'apps', 'viewer', 'dist'),
])

export function screenmapScript(name) {
  return path.join(SCREENMAP_DIR, 'plugins', 'screenmap', 'skills', 'screenmap', 'scripts', name)
}
