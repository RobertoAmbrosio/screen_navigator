import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureAppScript } from '../src/app-script.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-script-'))
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const app = (name, text) => {
  const dir = path.join(tmp, name)
  fs.mkdirSync(dir)
  if (text != null) fs.writeFileSync(path.join(dir, 'package.json'), text)
  return dir
}
const read = (dir) => fs.readFileSync(path.join(dir, 'package.json'), 'utf8')

test('adds "screens" once, keeping the file\'s formatting', () => {
  const dir = app('a', '{\n    "name": "a",\n    "scripts": {\n        "start": "expo start"\n    }\n}\n')
  assert.deepEqual(ensureAppScript(dir), { status: 'added', name: 'screens' })
  assert.equal(read(dir), '{\n    "name": "a",\n    "scripts": {\n        "start": "expo start",\n        "screens": "screens-navigator"\n    }\n}\n')
  assert.deepEqual(ensureAppScript(dir), { status: 'exists', name: 'screens' })
})

test('uses a script that already runs it, under any name', () => {
  const text = '{"scripts":{"map":"screens-navigator --no-open"}}'
  const dir = app('b', text)
  assert.deepEqual(ensureAppScript(dir), { status: 'exists', name: 'map' })
  assert.equal(read(dir), text, 'untouched')
})

test('"screens" taken by something else: adds "screens-navigator"', () => {
  const dir = app('c', '{"scripts":{"screens":"node gen-screens.js"}}')
  assert.deepEqual(ensureAppScript(dir), { status: 'added', name: 'screens-navigator' })
  assert.equal(JSON.parse(read(dir)).scripts.screens, 'node gen-screens.js')
})

test('no scripts block, no package.json, broken JSON', () => {
  const d = app('d', '{"name":"d"}')
  assert.equal(ensureAppScript(d).status, 'added')
  assert.deepEqual(JSON.parse(read(d)).scripts, { screens: 'screens-navigator' })
  assert.equal(ensureAppScript(app('e')).status, 'none')
  const f = app('f', '{ broken')
  assert.equal(ensureAppScript(f).status, 'none')
  assert.equal(read(f), '{ broken')
})
