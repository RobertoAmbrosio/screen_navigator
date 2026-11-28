import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDeps } from '../src/deps.mjs'

test('screens map to the files they are built from, layouts and aliases included', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-deps-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const w = (f, s) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    fs.writeFileSync(path.join(dir, f), s)
  }
  w('tsconfig.json', '{ // comments are allowed\n "compilerOptions": { "paths": { "@/*": ["./*"] } }, }')
  w('app/_layout.tsx', "import { Theme } from '@/theme'\n")
  w('app/labs/_layout.tsx', "import Header from '../../components/Header'\n")
  w('app/labs/journey.tsx', "import { Card } from '@/components/Card'\nimport x from 'react-native'\nconst img = require('@/assets/logo.png')\n")
  w('app/settings.tsx', "export { default } from '@/components/Settings.ios'\n")
  w('components/Card.tsx', "import('./Lazy')\n")
  w('components/Lazy.tsx', '')
  w('components/Header.tsx', '')
  w('components/Settings.ios.tsx', '')
  w('components/Unused.tsx', '')
  w('theme/index.ts', '')
  w('assets/logo.png', 'png')
  const graph = {
    appDir: 'app',
    layouts: [{ file: 'app/_layout.tsx', dir: '' }, { file: 'app/labs/_layout.tsx', dir: 'labs' }],
    routes: [{ id: 'labs/journey', file: 'app/labs/journey.tsx' }, { id: 'settings', file: 'app/settings.tsx' }],
  }
  const deps = createDeps(dir)
  assert.deepEqual(deps.filesOf(graph.routes[0], graph).sort(), [
    'app/_layout.tsx', 'app/labs/_layout.tsx', 'app/labs/journey.tsx', 'assets/logo.png',
    'components/Card.tsx', 'components/Header.tsx', 'components/Lazy.tsx', 'theme/index.ts',
  ])
  assert.deepEqual(deps.routesUsing(['components/Lazy.tsx'], graph), ['labs/journey'])
  assert.deepEqual(deps.routesUsing(['components/Settings.ios.tsx'], graph), ['settings'])
  assert.deepEqual(deps.routesUsing(['theme/index.ts'], graph), ['labs/journey', 'settings'], 'root layout wraps every screen')
  assert.deepEqual(deps.routesUsing(['components/Unused.tsx'], graph), [])

  // an edit that adds an import is picked up (cache keyed on mtime)
  const later = new Date(Date.now() + 5000)
  w('app/settings.tsx', "import '@/components/Unused'\n")
  fs.utimesSync(path.join(dir, 'app/settings.tsx'), later, later)
  assert.deepEqual(deps.routesUsing(['components/Unused.tsx'], graph), ['settings'])
  assert.ok(Math.abs(deps.newestChange(graph.routes[1], graph) - later.getTime()) < 1)
})
