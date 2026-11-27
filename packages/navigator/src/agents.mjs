// Coding agents, run headless with the developer's own install, login and
// settings. Each adapter turns the agent's JSON stream into the same small
// set of events:
//   { kind: 'session', id }            the agent's session id (for resume)
//   { kind: 'text', text }             something the agent said
//   { kind: 'tool', label }            a tool call, in a few words
//   { kind: 'file', path }             a file it edited
//   { kind: 'result', text, cost }     finished; final summary
//   { kind: 'error', text }
//
// Permissions:
//   claude  --permission-mode acceptEdits: may read and edit files; any other
//           tool (shell commands, …) only if the developer's own settings
//           already allow it. Nothing can prompt, so the rest is denied.
//   codex   sandbox_mode=workspace-write: edits and commands inside the repo,
//           sandboxed (no network by default).

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

export const AGENTS = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    bin: 'claude',
    canForkIdeSession: true,
    args({ prompt, resumeId, forkFromId }) {
      const a = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']
      if (resumeId) a.push('--resume', resumeId)
      else if (forkFromId) a.push('--resume', forkFromId, '--fork-session')
      return a
    },
    parse: parseClaude,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    bin: 'codex',
    canForkIdeSession: false, // `codex fork` is interactive only
    args({ prompt, resumeId, image }) {
      const common = ['--json', '-c', 'sandbox_mode="workspace-write"', ...(image ? ['-i', image] : [])]
      return resumeId
        ? ['exec', 'resume', ...common, resumeId, '--', prompt]
        : ['exec', ...common, '--', prompt]
    },
    parse: parseCodex,
  },
}

export function detectAgents() {
  return Object.values(AGENTS).map((a) => {
    let version = null
    try {
      version = execFileSync(a.bin, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim()
    } catch {}
    return { id: a.id, name: a.name, available: !!version, version, canForkIdeSession: a.canForkIdeSession }
  })
}

// Start an agent run. Returns { cancel, done }; done resolves to
// { sessionId, summary, cost, files, error, cancelled }.
export function runAgent({ agent, cwd, prompt, image, resumeId, forkFromId, onEvent = () => {} }) {
  const a = AGENTS[agent]
  if (!a) throw new Error(`Unknown agent "${agent}"`)
  const proc = spawn(a.bin, a.args({ prompt, resumeId, forkFromId, image }), {
    cwd,
    env: { ...process.env, CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // own process group: cancel() ends whatever the agent spawned too
  })
  const out = { sessionId: resumeId ?? null, summary: null, cost: null, files: new Set(), error: null, cancelled: false }
  let stderr = ''
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000) })

  const emit = (e) => {
    if (e.kind === 'session') out.sessionId = e.id
    if (e.kind === 'file') out.files.add(e.path)
    if (e.kind === 'result') { out.summary = e.text ?? out.summary; out.cost = e.cost ?? out.cost }
    if (e.kind === 'error') out.error = e.text
    onEvent(e)
  }
  const state = {}
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    for (const e of a.parse(msg, state, cwd)) emit(e)
  })

  const done = new Promise((resolve) => {
    proc.on('error', (e) => {
      out.error = `Could not start ${a.name}: ${e.message}`
      resolve(finish())
    })
    proc.on('close', (code) => {
      if (code !== 0 && !out.cancelled && !out.error) {
        const tail = stderr.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' ')
        out.error = `${a.name} exited with code ${code}${tail ? `: ${tail}` : ''}`
      }
      resolve(finish())
    })
  })
  const finish = () => ({ ...out, files: [...out.files] })

  return {
    done,
    cancel() {
      out.cancelled = true
      try { process.kill(-proc.pid, 'SIGTERM') } catch {}
    },
  }
}

// Repo-relative path. Both sides go through realpath: on macOS /var is a
// symlink to /private/var, and agents report whichever form they saw.
const real = (p) => {
  try { return fs.realpathSync(p) } catch { return p }
}
const rel = (cwd, p) => {
  if (!p || !path.isAbsolute(p)) return p
  const r = path.relative(real(cwd), real(p))
  return r.startsWith('..') ? path.relative(cwd, p) : r
}

function parseClaude(msg, _state, cwd) {
  const events = []
  if (msg.type === 'system' && msg.subtype === 'init') events.push({ kind: 'session', id: msg.session_id })
  if (msg.type === 'assistant') {
    for (const c of msg.message?.content ?? []) {
      if (c.type === 'text' && c.text?.trim()) events.push({ kind: 'text', text: c.text.trim() })
      if (c.type === 'tool_use') {
        const i = c.input ?? {}
        const file = rel(cwd, i.file_path ?? i.notebook_path)
        if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(c.name)) {
          events.push({ kind: 'tool', label: `Edit ${file}` })
          if (file) events.push({ kind: 'file', path: file })
        } else if (c.name === 'Read') events.push({ kind: 'tool', label: `Read ${file}` })
        else if (c.name === 'Bash') events.push({ kind: 'tool', label: `Run ${String(i.command ?? '').slice(0, 120)}` })
        else if (c.name === 'Grep' || c.name === 'Glob') events.push({ kind: 'tool', label: `Search ${i.pattern ?? ''}` })
        else events.push({ kind: 'tool', label: c.name })
      }
    }
  }
  if (msg.type === 'result') {
    if (msg.is_error) events.push({ kind: 'error', text: String(msg.result ?? msg.subtype ?? 'failed') })
    else events.push({ kind: 'result', text: msg.result ?? null, cost: msg.total_cost_usd ?? null })
  }
  return events
}

function parseCodex(msg, state, cwd) {
  const events = []
  const item = msg.item ?? {}
  if (msg.type === 'thread.started') events.push({ kind: 'session', id: msg.thread_id })
  if (msg.type === 'item.started' && item.type === 'command_execution') {
    const cmd = String(item.command ?? '').replace(/^\/bin\/\w+ -lc ["']?|["']$/g, '')
    events.push({ kind: 'tool', label: `Run ${cmd.slice(0, 120)}` })
  }
  if (msg.type === 'item.completed' && item.type === 'file_change') {
    for (const ch of item.changes ?? []) {
      const p = rel(cwd, ch.path)
      events.push({ kind: 'tool', label: `Edit ${p}` }, { kind: 'file', path: p })
    }
  }
  if (msg.type === 'item.completed' && item.type === 'agent_message' && item.text?.trim()) {
    state.last = item.text.trim()
    events.push({ kind: 'text', text: state.last })
  }
  if (msg.type === 'turn.completed') events.push({ kind: 'result', text: state.last ?? null, cost: null })
  if (msg.type === 'turn.failed' || msg.type === 'error') {
    events.push({ kind: 'error', text: String(msg.error?.message ?? msg.message ?? 'Codex failed') })
  }
  return events
}

// The developer's most recent Claude Code session in this repo that the
// navigator did not create itself: what "start from my IDE session" forks.
export function latestIdeSession(cwd, ownIds = new Set()) {
  const dir = path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
  let files = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return null
  }
  const sessions = files
    .map((f) => ({ id: f.slice(0, -'.jsonl'.length), file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .filter((s) => !ownIds.has(s.id))
    .sort((a, b) => b.mtime - a.mtime)
  for (const s of sessions) {
    const preview = firstUserMessage(s.file)
    if (preview) return { id: s.id, at: new Date(s.mtime).toISOString(), preview }
  }
  return null
}

function firstUserMessage(file) {
  let text = ''
  try {
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(256 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    fs.closeSync(fd)
    text = buf.subarray(0, n).toString('utf8')
  } catch {
    return null
  }
  for (const line of text.split('\n')) {
    try {
      const m = JSON.parse(line)
      if (m.type !== 'user' || m.isMeta) continue
      const c = m.message?.content
      const s = typeof c === 'string' ? c : Array.isArray(c) ? c.find((x) => x.type === 'text')?.text : null
      if (s && !s.startsWith('<')) return s.trim().slice(0, 160)
    } catch {}
  }
  return null
}
