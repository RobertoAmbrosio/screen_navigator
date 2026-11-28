// Which repo files each screen is built from: its route file, the expo-router
// layouts around it, and everything those import (transitively), so the
// navigator knows
//   - which screens an edit to a shared file affects (re-capture all of them);
//   - which screenshots are out of date at startup (a file changed after the
//     screen was captured), instead of re-capturing every screen.
//
// A static scan of import/export/require/import() strings, resolved like
// Metro does for the cases apps use: relative paths, tsconfig `paths`
// aliases (e.g. "@/*"), platform extensions and index files. Packages in
// node_modules are not followed. A string that only looks like an import
// costs at most an extra capture, never a missed one.

import fs from 'node:fs'
import path from 'node:path'
import { readJson } from './workspace.mjs'

const EXTS = ['.ios.tsx', '.native.tsx', '.tsx', '.ios.ts', '.native.ts', '.ts', '.ios.jsx', '.native.jsx', '.jsx', '.ios.js', '.native.js', '.js', '.mjs', '.cjs', '.json']
const SOURCE = /\.(m?[jt]sx?|cjs)$/
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g

export function createDeps(projectDir) {
  const cache = new Map() // abs file -> { mtimeMs, imports: abs[] }
  const aliases = loadAliases(projectDir)

  const stat = (f) => fs.statSync(f, { throwIfNoEntry: false })
  const isFile = (f) => stat(f)?.isFile() ?? false

  function resolveFile(base) {
    if (isFile(base)) return base
    for (const e of EXTS) if (isFile(base + e)) return base + e
    for (const e of EXTS) if (isFile(path.join(base, 'index' + e))) return path.join(base, 'index' + e)
    return null
  }

  function resolve(spec, fromFile) {
    if (spec.startsWith('.')) return resolveFile(path.resolve(path.dirname(fromFile), spec))
    for (const { prefix, targets } of aliases) {
      if (!spec.startsWith(prefix)) continue
      for (const t of targets) {
        const hit = resolveFile(path.resolve(projectDir, t + spec.slice(prefix.length)))
        if (hit) return hit
      }
    }
    return null // a package
  }

  function importsOf(file) {
    const st = stat(file)
    if (!st) return []
    const hit = cache.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.imports
    let imports = []
    if (SOURCE.test(file)) {
      const src = fs.readFileSync(file, 'utf8')
      const out = new Set()
      for (const m of src.matchAll(IMPORT)) {
        const r = resolve(m[2], file)
        if (r && !r.includes(`${path.sep}node_modules${path.sep}`)) out.add(r)
      }
      imports = [...out]
    }
    cache.set(file, { mtimeMs: st.mtimeMs, imports })
    return imports
  }

  // Repo-relative files a route is built from (route file first).
  function filesOf(route, graph) {
    const roots = [route.file, ...layoutsOf(route, graph)].filter(Boolean).map((f) => path.resolve(projectDir, f))
    const seen = new Set()
    const stack = [...roots]
    while (stack.length) {
      const f = stack.pop()
      if (seen.has(f)) continue
      seen.add(f)
      stack.push(...importsOf(f))
    }
    return [...seen].map((f) => path.relative(projectDir, f))
  }

  return {
    filesOf,
    // Routes whose screen uses any of these repo-relative files.
    routesUsing(files, graph) {
      const want = new Set(files.map((f) => path.normalize(f)))
      return graph.routes.filter((r) => filesOf(r, graph).some((f) => want.has(f))).map((r) => r.id)
    },
    // Newest modification time (ms) among the files a route is built from.
    newestChange(route, graph) {
      let max = 0
      for (const f of filesOf(route, graph)) max = Math.max(max, stat(path.resolve(projectDir, f))?.mtimeMs ?? 0)
      return max
    },
  }
}

// expo-router: every _layout in the route's folder and the folders above it.
function layoutsOf(route, graph) {
  if (!route.file || !graph.layouts) return []
  const appDir = graph.appDir ?? 'app'
  const dir = path.relative(appDir, path.dirname(route.file)).split(path.sep).join('/')
  return graph.layouts
    .filter((l) => l.dir === '' || dir === l.dir || dir.startsWith(`${l.dir}/`))
    .map((l) => l.file)
}

// tsconfig/jsconfig compilerOptions.paths, longest prefix first.
function loadAliases(projectDir) {
  const out = []
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const cfg = readJsonc(path.join(projectDir, name))
    const opts = cfg?.compilerOptions
    if (!opts?.paths) continue
    const baseUrl = opts.baseUrl ?? '.'
    for (const [key, targets] of Object.entries(opts.paths)) {
      out.push({
        prefix: key.replace(/\*$/, ''),
        targets: [].concat(targets).map((t) => path.join(baseUrl, t.replace(/\*$/, ''))),
      })
    }
    break
  }
  return out.sort((a, b) => b.prefix.length - a.prefix.length)
}

// tsconfig allows comments and trailing commas.
function readJsonc(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {}
  try {
    return JSON.parse(text.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1'))
  } catch {
    return readJson(file, null)
  }
}
