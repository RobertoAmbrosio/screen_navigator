// Before/after snapshots of the working tree, for "what did the agent change"
// and "undo it".
//
// A snapshot is a git tree object holding the working tree exactly as it is
// (tracked and untracked files, .gitignore respected). It is built in a
// throwaway index, so the developer's index, branch, stash and history are
// never touched; nothing shows up in `git status` or `git log`.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const git = (cwd, args, env = {}) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })

export function isGitRepo(cwd) {
  try {
    return git(cwd, ['rev-parse', '--is-inside-work-tree']).trim() === 'true'
  } catch {
    return false
  }
}

// Paths are relative to the git top level; we work from there.
export function gitRoot(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim()
}

export function snapshot(cwd) {
  const root = gitRoot(cwd)
  const tmp = path.join(os.tmpdir(), `sn-index-${process.pid}-${Date.now()}`)
  try {
    // Start from a copy of the real index so `add -A` only rehashes files
    // that changed, instead of the whole repo.
    const real = path.resolve(root, git(root, ['rev-parse', '--git-path', 'index']).trim())
    if (fs.existsSync(real)) fs.copyFileSync(real, tmp)
    const env = { GIT_INDEX_FILE: tmp }
    git(root, ['add', '-A', '--', '.'], env)
    return git(root, ['write-tree'], env).trim()
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// [{ status: 'A'|'M'|'D', path }]
export function changedFiles(cwd, from, to) {
  const out = git(gitRoot(cwd), ['diff', '--no-renames', '--name-status', from, to])
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [status, ...p] = l.split('\t')
      return { status: status[0], path: p.join('\t') }
    })
}

export function diffText(cwd, from, to, maxBytes = 400 * 1024) {
  const out = git(gitRoot(cwd), ['diff', '--no-renames', '--no-color', from, to])
  return out.length > maxBytes ? `${out.slice(0, maxBytes)}\n… diff truncated …\n` : out
}

// Put the files a job changed back the way they were before it. Refuses when
// any of them was changed again since the job ended (by the developer or a
// later job), unless force is set.
export function revert(cwd, { before, after, force = false }) {
  const root = gitRoot(cwd)
  const files = changedFiles(cwd, before, after)
  if (!files.length) return { reverted: [] }
  if (!force) {
    const now = snapshot(cwd)
    const touched = new Set(files.map((f) => f.path))
    const conflicts = changedFiles(cwd, after, now).filter((f) => touched.has(f.path)).map((f) => f.path)
    if (conflicts.length) return { conflicts }
  }
  const restore = files.filter((f) => f.status !== 'A').map((f) => f.path)
  if (restore.length) git(root, ['restore', `--source=${before}`, '--worktree', '--', ...restore])
  for (const f of files.filter((x) => x.status === 'A')) fs.rmSync(path.join(root, f.path), { force: true })
  return { reverted: files.map((f) => f.path) }
}
