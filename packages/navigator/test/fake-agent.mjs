#!/usr/bin/env node
// Stands in for `claude -p … --output-format stream-json` in tests: edits a
// file in the cwd, adds a new one, and prints Claude-shaped JSON lines.
import fs from 'node:fs'

const [prompt, resumeId] = process.argv.slice(2)
const session = resumeId || 'fake-session-1'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')

out({ type: 'system', subtype: 'init', session_id: session })
if (prompt.includes('FAIL')) {
  out({ type: 'result', subtype: 'error', is_error: true, result: 'boom', session_id: session })
  process.exit(1)
}
fs.appendFileSync('app/index.tsx', `// ${prompt.split('\n').find((l) => l.startsWith('CHANGE:'))}\n`)
fs.writeFileSync('app/new-file.tsx', 'export {}\n')
out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: `${process.cwd()}/app/index.tsx` } }] } })
out({ type: 'result', subtype: 'success', is_error: false, result: `Edited (resumed: ${resumeId ? 'yes' : 'no'})`, total_cost_usd: 0.01, session_id: session })
