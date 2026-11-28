// `npm run screens` in the app repo: the short way for everyone on the team to
// open the navigator. The first run adds the script to the app's
// package.json; later runs find it and leave the file alone.

import fs from 'node:fs'
import path from 'node:path'

const CMD = 'screens-navigator'
const USES_US = /(^|[\s;&|(])screens-navigator(\s|$)/

// -> { status: 'exists' | 'added' | 'none', name }
//    none: no package.json, or it could not be read as JSON (left untouched).
export function ensureAppScript(projectDir) {
  const file = path.join(projectDir, 'package.json')
  let text
  let pkg
  try {
    text = fs.readFileSync(file, 'utf8')
    pkg = JSON.parse(text)
  } catch {
    return { status: 'none', name: null }
  }
  const scripts = pkg.scripts ?? {}
  const existing = Object.keys(scripts).find((k) => USES_US.test(String(scripts[k])))
  if (existing) return { status: 'exists', name: existing }

  const name = scripts.screens == null ? 'screens' : CMD
  pkg.scripts = { ...scripts, [name]: CMD }
  // keep the file's own indentation and final newline: a one-line diff
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? '  '
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let out = JSON.stringify(pkg, null, indent)
  if (eol !== '\n') out = out.replace(/\n/g, eol)
  if (/\r?\n$/.test(text)) out += eol
  fs.writeFileSync(file, out)
  return { status: 'added', name }
}
