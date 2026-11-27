// Prompting from a screen: one agent conversation per screen, one job per
// prompt, one job running at a time per repo (agents editing the same files
// in parallel would trip over each other).
//
// Persisted in the workspace (outside the repo) as conversations.json, so a
// screen's conversation and its undo history survive a restart.

import crypto from 'node:crypto'
import path from 'node:path'
import { runAgent, latestIdeSession, AGENTS } from './agents.mjs'
import { isGitRepo, snapshot, changedFiles, diffText, revert } from './snapshots.mjs'
import { readJson, writeJson } from './workspace.mjs'

const MAX_EVENTS = 300

export function createJobs({ projectDir, ws, getGraph, emit, onJobFinished = () => {}, onFileEdited = () => {}, log = () => {} }) {
  const file = path.join(ws.dir, 'conversations.json')
  const db = readJson(file, { conversations: {}, jobs: {} })
  // Jobs that were running when the server stopped did not finish.
  for (const j of Object.values(db.jobs)) {
    if (j.status === 'running' || j.status === 'queued') j.status = 'interrupted'
  }
  const queue = []
  let current = null // { job, run }
  const git = isGitRepo(projectDir)

  const save = () => writeJson(file, db)
  const publicJob = (j) => ({ ...j, before: undefined, after: undefined })
  const update = (job, patch) => {
    Object.assign(job, patch)
    save()
    emit({ type: 'job:update', job: publicJob(job) })
  }

  const ownSessionIds = () => new Set([
    ...Object.values(db.conversations).map((c) => c.sessionId).filter(Boolean),
    ...Object.values(db.jobs).map((j) => j.sessionId).filter(Boolean),
  ])

  function routeOf(routeId) {
    const r = getGraph()?.routes?.find((x) => x.id === routeId)
    if (!r) throw httpError(404, `Unknown screen ${routeId}`)
    return r
  }

  function buildPrompt(route, text) {
    const shot = path.join(ws.screensDir, `${route.slug}.png`)
    const lines = [
      'You are changing an Expo / React Native app in this repository. The developer is looking at one screen of the app in a screen map and asked for the change below.',
      '',
      `Screen: ${route.urlPath ?? route.id} (expo-router route "${route.id}")`,
      route.file ? `Source file: ${route.file}` : null,
      `Current screenshot: ${shot} (a picture of the running app, for reference only: never edit it)`,
      '',
      'Request:',
      text.trim(),
      '',
      'Make the change in the source code of this repository (the real app, which the simulator runs), keeping it focused on this request. Do not commit. When done, reply with one or two sentences saying what you changed.',
    ]
    return { prompt: lines.filter((l) => l !== null).join('\n'), image: shot }
  }

  function submit({ routeId, prompt, agent, start = 'continue' }) {
    if (!prompt?.trim()) throw httpError(400, 'Empty prompt')
    if (!AGENTS[agent]) throw httpError(400, `Unknown agent ${agent}`)
    routeOf(routeId)
    const conv = (db.conversations[routeId] ??= { agent, sessionId: null, messages: [] })
    // A session belongs to one agent: switching agents starts a new conversation.
    const switched = conv.agent !== agent && (conv.sessionId || conv.messages.length)
    if (start === 'new' || start === 'ide' || switched) {
      conv.agent = agent
      conv.sessionId = null
      conv.startedFrom = null
      if (start === 'new' || switched) {
        conv.messages.push({ role: 'system', text: switched ? `New conversation with ${AGENTS[agent].name}` : 'New conversation', at: now() })
      }
    }
    let forkFromId = null
    if (start === 'ide') {
      if (!AGENTS[agent].canForkIdeSession) throw httpError(400, `${AGENTS[agent].name} can't start from an IDE session headless`)
      const ide = latestIdeSession(projectDir, ownSessionIds())
      if (!ide) throw httpError(404, 'No Claude Code session found for this repo')
      forkFromId = ide.id
      conv.startedFrom = ide
      conv.messages.push({ role: 'system', text: `Started from your session: “${ide.preview}”`, at: now() })
    }
    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      routeId,
      agent,
      prompt: prompt.trim(),
      status: 'queued',
      createdAt: now(),
      forkFromId,
      events: [],
    }
    db.jobs[job.id] = job
    conv.messages.push({ role: 'user', text: job.prompt, at: job.createdAt, jobId: job.id })
    save()
    emit({ type: 'conversation:update', routeId, conversation: conv })
    emit({ type: 'job:update', job: publicJob(job) })
    queue.push(job)
    pump()
    return publicJob(job)
  }

  async function pump() {
    if (current || !queue.length) return
    const job = queue.shift()
    const conv = db.conversations[job.routeId]
    const route = routeOf(job.routeId)
    current = { job, run: null }
    let before = null
    try {
      if (git) before = snapshot(projectDir)
      update(job, { status: 'running', startedAt: now(), before })
      const { prompt, image } = buildPrompt(route, job.prompt)
      const run = runAgent({
        agent: job.agent,
        cwd: projectDir,
        prompt,
        image,
        resumeId: job.forkFromId ? null : conv.sessionId,
        forkFromId: job.forkFromId,
        onEvent: (e) => {
          if (e.kind === 'session') {
            conv.sessionId = e.id
            job.sessionId = e.id
          }
          if (e.kind === 'file') onFileEdited(job, e.path)
          job.events.push({ ...e, at: now() })
          if (job.events.length > MAX_EVENTS) job.events.splice(0, job.events.length - MAX_EVENTS)
          emit({ type: 'job:event', jobId: job.id, event: e })
        },
      })
      current.run = run
      const res = await run.done
      const after = git ? snapshot(projectDir) : null
      const files = git ? changedFiles(projectDir, before, after) : res.files.map((p) => ({ status: 'M', path: p }))
      update(job, {
        status: res.cancelled ? 'cancelled' : res.error ? 'failed' : 'done',
        endedAt: now(),
        after,
        files,
        summary: res.summary,
        cost: res.cost,
        error: res.error,
        sessionId: res.sessionId,
      })
      if (res.sessionId) conv.sessionId = res.sessionId
      conv.messages.push({
        role: 'agent',
        jobId: job.id,
        at: now(),
        text: res.cancelled ? 'Cancelled.' : res.error ? `Failed: ${res.error}` : res.summary ?? 'Done.',
      })
      save()
      emit({ type: 'conversation:update', routeId: job.routeId, conversation: conv })
      if (!res.cancelled && !res.error && files.length) onJobFinished(job)
    } catch (e) {
      log(`job ${job.id} failed: ${e.stack ?? e}`)
      update(job, { status: 'failed', endedAt: now(), error: String(e.message ?? e) })
    } finally {
      current = null
      pump()
    }
  }

  function cancel(jobId) {
    const job = db.jobs[jobId]
    if (!job) throw httpError(404, 'Unknown job')
    const qi = queue.indexOf(job)
    if (qi >= 0) {
      queue.splice(qi, 1)
      update(job, { status: 'cancelled', endedAt: now() })
    } else if (current?.job === job) current.run?.cancel()
    return publicJob(job)
  }

  function diff(jobId) {
    const job = db.jobs[jobId]
    if (!job) throw httpError(404, 'Unknown job')
    if (!job.before || !job.after) throw httpError(409, git ? 'No diff for this job' : 'Not a git repository: no diff available')
    return diffText(projectDir, job.before, job.after)
  }

  function undo(jobId, { force = false } = {}) {
    const job = db.jobs[jobId]
    if (!job) throw httpError(404, 'Unknown job')
    if (current) throw httpError(409, 'Wait for the running agent to finish first')
    if (!job.before || !job.after) throw httpError(409, 'Nothing to revert for this job')
    if (job.status === 'reverted') throw httpError(409, 'Already reverted')
    const res = revert(projectDir, { before: job.before, after: job.after, force })
    if (res.conflicts) {
      throw httpError(409, `These files changed after the agent finished: ${res.conflicts.join(', ')}. Revert anyway to overwrite them.`, { conflicts: res.conflicts })
    }
    update(job, { status: 'reverted', revertedAt: now() })
    const conv = db.conversations[job.routeId]
    conv?.messages.push({ role: 'system', text: `Reverted: ${res.reverted.length} file(s) restored`, at: now(), jobId })
    save()
    if (conv) emit({ type: 'conversation:update', routeId: job.routeId, conversation: conv })
    onJobFinished(job)
    return publicJob(job)
  }

  function resetConversation(routeId) {
    const conv = db.conversations[routeId]
    if (conv) {
      conv.sessionId = null
      conv.startedFrom = null
      conv.messages.push({ role: 'system', text: 'New conversation', at: now() })
      save()
      emit({ type: 'conversation:update', routeId, conversation: conv })
    }
    return conv ?? null
  }

  return {
    git,
    state: () => ({
      conversations: db.conversations,
      jobs: Object.fromEntries(Object.entries(db.jobs).map(([id, j]) => [id, publicJob(j)])),
      running: current?.job.id ?? null,
      queued: queue.map((j) => j.id),
    }),
    ideSession: () => latestIdeSession(projectDir, ownSessionIds()),
    submit,
    cancel,
    diff,
    undo,
    resetConversation,
    async close() {
      queue.length = 0
      current?.run?.cancel()
    },
  }
}

const now = () => new Date().toISOString()

export function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra })
}
