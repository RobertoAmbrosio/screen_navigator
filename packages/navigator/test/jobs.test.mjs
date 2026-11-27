import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENTS } from '../src/agents.mjs'
import { createJobs } from '../src/jobs.mjs'
import { snapshot, changedFiles, revert } from '../src/snapshots.mjs'
import { workspaceFor } from '../src/workspace.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-jobs-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })

function makeRepo(name) {
  const dir = path.join(tmp, name)
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'app', 'index.tsx'), 'export default function Home() {}\n')
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n')
  git(dir, 'init', '-q')
  git(dir, 'add', '.')
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
  return dir
}

describe('snapshots', () => {
  test('capture tracked + untracked changes without touching the index', () => {
    const repo = makeRepo('snap')
    fs.writeFileSync(path.join(repo, 'app', 'index.tsx'), 'changed by developer\n') // uncommitted, before the job
    git(repo, 'add', 'app/index.tsx') // and staged
    const stagedBefore = git(repo, 'diff', '--cached', '--name-only')
    const before = snapshot(repo)

    fs.appendFileSync(path.join(repo, 'app', 'index.tsx'), 'agent line\n')
    fs.writeFileSync(path.join(repo, 'app', 'added.tsx'), 'new\n')
    fs.mkdirSync(path.join(repo, 'node_modules'))
    fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), 'ignored\n')
    const after = snapshot(repo)

    assert.deepEqual(changedFiles(repo, before, after), [
      { status: 'A', path: 'app/added.tsx' },
      { status: 'M', path: 'app/index.tsx' },
    ])
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), stagedBefore, 'index untouched')
    assert.equal(git(repo, 'stash', 'list'), '', 'no stash entries')

    // undo restores the developer's uncommitted version, not HEAD
    assert.deepEqual(revert(repo, { before, after }).reverted.sort(), ['app/added.tsx', 'app/index.tsx'])
    assert.equal(fs.readFileSync(path.join(repo, 'app', 'index.tsx'), 'utf8'), 'changed by developer\n')
    assert.ok(!fs.existsSync(path.join(repo, 'app', 'added.tsx')))
  })

  test('refuses to revert files changed again since the job, unless forced', () => {
    const repo = makeRepo('conflict')
    const before = snapshot(repo)
    fs.appendFileSync(path.join(repo, 'app', 'index.tsx'), 'agent\n')
    const after = snapshot(repo)
    fs.appendFileSync(path.join(repo, 'app', 'index.tsx'), 'developer edits after\n')
    assert.deepEqual(revert(repo, { before, after }).conflicts, ['app/index.tsx'])
    assert.deepEqual(revert(repo, { before, after, force: true }).reverted, ['app/index.tsx'])
    assert.equal(fs.readFileSync(path.join(repo, 'app', 'index.tsx'), 'utf8'), 'export default function Home() {}\n')
  })
})

describe('jobs (fake agent)', () => {
  let repo, jobs, events, finished, edited
  before(() => {
    AGENTS.fake = {
      id: 'fake',
      name: 'Fake',
      bin: process.execPath,
      canForkIdeSession: false,
      args: ({ prompt, resumeId }) => [path.join(import.meta.dirname, 'fake-agent.mjs'), prompt, resumeId ?? ''],
      parse: AGENTS.claude.parse,
    }
    repo = makeRepo('jobs')
    const ws = workspaceFor(repo, path.join(tmp, 'cache'))
    const graph = { routes: [{ id: 'index', urlPath: '/', slug: 'index', file: 'app/index.tsx' }] }
    events = []
    finished = []
    edited = []
    jobs = createJobs({ projectDir: repo, ws, getGraph: () => graph, emit: (e) => events.push(e), onJobFinished: (j) => finished.push(j.id), onFileEdited: (j, p) => edited.push([j.routeId, p]) })
  })
  after(() => delete AGENTS.fake)

  const waitDone = async (id) => {
    for (let i = 0; i < 200; i++) {
      const j = jobs.state().jobs[id]
      if (!['queued', 'running'].includes(j.status)) return j
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('job did not finish')
  }

  test('a prompt runs the agent with the screen context and records the change', async () => {
    const job = jobs.submit({ routeId: 'index', prompt: 'CHANGE: make it blue', agent: 'fake', start: 'new' })
    const done = await waitDone(job.id)
    assert.equal(done.status, 'done')
    assert.equal(done.summary, 'Edited (resumed: no)')
    assert.deepEqual(done.files.map((f) => f.path).sort(), ['app/index.tsx', 'app/new-file.tsx'])
    assert.match(fs.readFileSync(path.join(repo, 'app', 'index.tsx'), 'utf8'), /CHANGE: make it blue/)
    assert.match(jobs.diff(job.id), /\+\/\/ CHANGE: make it blue/)
    assert.deepEqual(finished, [job.id], 'screen re-capture requested')
    assert.deepEqual(edited, [['index', 'app/index.tsx']], 're-capture requested while the agent edits')
    assert.equal(jobs.state().conversations.index.sessionId, 'fake-session-1')
    assert.ok(events.some((e) => e.type === 'job:event' && e.event.kind === 'tool'))
  })

  test('a follow-up on the same screen resumes its session', async () => {
    const job = jobs.submit({ routeId: 'index', prompt: 'CHANGE: bigger', agent: 'fake' })
    const done = await waitDone(job.id)
    assert.equal(done.summary, 'Edited (resumed: yes)')
  })

  test('revert undoes only the latest job', async () => {
    const last = Object.values(jobs.state().jobs).at(-1)
    jobs.undo(last.id)
    const src = fs.readFileSync(path.join(repo, 'app', 'index.tsx'), 'utf8')
    assert.match(src, /make it blue/)
    assert.doesNotMatch(src, /bigger/)
    assert.equal(jobs.state().jobs[last.id].status, 'reverted')
  })

  test('agent failures are reported, not thrown', async () => {
    const job = jobs.submit({ routeId: 'index', prompt: 'FAIL please', agent: 'fake' })
    const done = await waitDone(job.id)
    assert.equal(done.status, 'failed')
    assert.match(done.error, /boom/)
  })

  test('rejects unknown screens and empty prompts', () => {
    assert.throws(() => jobs.submit({ routeId: 'nope', prompt: 'x', agent: 'fake' }), /Unknown screen/)
    assert.throws(() => jobs.submit({ routeId: 'index', prompt: '  ', agent: 'fake' }), /Empty prompt/)
  })
})
