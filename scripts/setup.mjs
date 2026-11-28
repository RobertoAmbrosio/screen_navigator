#!/usr/bin/env node
// One-time setup on a new machine (and safe to run again after a pull):
// installs dependencies, builds the page, and puts the `screens-navigator`
// command on your PATH (npm link, pointing at this clone).
//
//   npm run setup

import { execFileSync } from 'node:child_process'
import path from 'node:path'

const repo = path.resolve(import.meta.dirname, '..')
const run = (cmd, args, cwd = repo) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })

const [major] = process.versions.node.split('.').map(Number)
if (major < 22) {
  console.error(`Node 22 or newer is needed (this is ${process.version}).`)
  process.exit(1)
}

console.log('\n→ Installing dependencies')
run('npm', ['install', '--no-audit', '--no-fund'])
console.log('\n→ Building the page')
run('npm', ['run', 'build'])
console.log('\n→ Adding the screens-navigator command')
run('npm', ['link'], path.join(repo, 'packages', 'navigator'))

let where = null
try {
  where = execFileSync('which', ['screens-navigator'], { encoding: 'utf8' }).trim()
} catch {}

console.log(where
  ? `
Done. In any Expo app repo run:

    screens-navigator

The first run adds "npm run screens" to that app's package.json, so after
that \`npm run screens\` works too. Pull this repo to update; the page is
rebuilt automatically.
${process.env.NVM_BIN ? `
Note: the command is installed for this Node version (${process.version}, nvm).
If you switch Node versions with nvm, run \`npm run setup\` again.
` : ''}`
  : `
Linked, but screens-navigator is not on your PATH. Add npm's global bin
folder to PATH:

    export PATH="$(npm prefix -g)/bin:$PATH"
`)
