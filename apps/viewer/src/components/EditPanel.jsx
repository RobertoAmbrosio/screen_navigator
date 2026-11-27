import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, Copy, FileDiff, Loader2, RotateCcw, Square, Terminal, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import { api, apiGet } from '@/lib/navigator'

const AGENT_KEY = 'sn.agent'

// Right-hand panel for the selected screen: its conversation with the coding
// agent, live progress of the running job, diffs and undo, and the prompt box.
export default function EditPanel({ node, info, work, capture, onClose }) {
  const agents = (info?.agents ?? []).filter((a) => a.available)
  const conv = work.conversations[node.id]
  const [agent, setAgent] = useState(() => pickAgent(agents, conv))
  const [text, setText] = useState('')
  const [start, setStart] = useState('new') // for a screen without a session: 'new' | 'ide'
  const [ide, setIde] = useState(undefined) // latest IDE session, or null
  const [sending, setSending] = useState(false)
  const [diff, setDiff] = useState(null) // { job, text }
  const bottom = useRef(null)

  useEffect(() => setAgent(pickAgent(agents, conv)), [node.id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    apiGet('/api/ide-session').then((r) => setIde(r.session)).catch(() => setIde(null))
  }, [node.id, conv?.sessionId])

  const jobs = useMemo(
    () => Object.values(work.jobs).filter((j) => j.routeId === node.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [work.jobs, node.id]
  )
  const jobById = useMemo(() => Object.fromEntries(jobs.map((j) => [j.id, j])), [jobs])
  const active = jobs.find((j) => j.status === 'running' || j.status === 'queued')
  const busyElsewhere = work.running && work.jobs[work.running]?.routeId !== node.id
  const hasSession = !!conv?.sessionId && conv.agent === agent
  const agentInfo = agents.find((a) => a.id === agent)
  const lastRevertable = [...jobs].reverse().find((j) => j.status === 'done' && j.files?.length)

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [conv?.messages?.length, active?.events?.length])

  async function send() {
    if (!text.trim() || sending) return
    setSending(true)
    try {
      await api('/api/jobs', { routeId: node.id, prompt: text, agent, start: hasSession ? 'continue' : start })
      setText('')
      try { localStorage.setItem(AGENT_KEY, agent) } catch {}
    } catch (e) {
      toast.error(String(e.message ?? e))
    } finally {
      setSending(false)
    }
  }

  async function revert(job, force = false) {
    try {
      await api(`/api/jobs/${job.id}/revert`, { force })
      toast.success('Reverted')
    } catch (e) {
      const msg = String(e.message ?? e)
      if (!force && msg.includes('Revert anyway')) {
        toast.warning(msg, { action: { label: 'Revert anyway', onClick: () => revert(job, true) }, duration: 10000 })
      } else toast.error(msg)
    }
  }

  async function showDiff(job) {
    try {
      setDiff({ job, text: await apiGet(`/api/jobs/${job.id}/diff`) })
    } catch (e) {
      toast.error(String(e.message ?? e))
    }
  }

  function copyResume() {
    const cmd = `cd ${shellQuote(info.projectDir)} && ${conv.agent === 'codex' ? 'codex resume' : 'claude --resume'} ${conv.sessionId}`
    navigator.clipboard.writeText(cmd).then(() => toast.success('Command copied: paste it in your IDE terminal'))
  }

  return (
    <aside className="panel pointer-events-auto fixed bottom-4 right-4 top-[88px] z-20 flex w-[min(400px,calc(100vw-32px))] flex-col animate-in fade-in-0 slide-in-from-right-2 duration-200">
      <header className="flex items-start gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-[13px] font-semibold">{node.urlPath ?? node.id}</p>
          {node.file && <p className="truncate font-mono text-[11px] text-muted-foreground" title={node.file}>{node.file}</p>}
        </div>
        {conv?.sessionId && (
          <Button size="icon-xs" variant="ghost" title="Continue this conversation in your terminal" onClick={copyResume}>
            <Terminal aria-hidden="true" />
          </Button>
        )}
        <Button size="icon-xs" variant="ghost" title="Close" onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <Preview node={node} updating={capture?.current === node.id || (!!active && active.status === 'running')} capturing={capture?.current === node.id} />
        <div className="flex flex-col gap-2.5 px-4 py-3 text-[12.5px]">
          {!conv?.messages?.length && (
            <p className="text-muted-foreground">
              Describe a change to this screen. {agentInfo?.name ?? 'The agent'} gets your request, the screen’s route, its source file and the
              current screenshot, and edits your repo. The screen is re-captured when it’s done.
            </p>
          )}
          {conv?.messages?.map((m, i) => (
            <Message key={i} m={m} job={m.jobId ? jobById[m.jobId] : null} onDiff={showDiff} onRevert={revert} canRevert={m.jobId === lastRevertable?.id} />
          ))}
          {active && <Activity job={active} />}
          <div ref={bottom} />
        </div>
      </ScrollArea>

      <footer className="flex flex-col gap-2 border-t border-border px-3 py-3">
        {!info?.agents ? (
          // a server started before agent support existed: it serves the new page but not the API
          <p className="text-[12px] text-removed">This navigator was started with an older version. Stop it with Ctrl+C in its terminal and run it again.</p>
        ) : !agents.length ? (
          <p className="text-[12px] text-removed">
            Neither `claude` nor `codex` was found on the PATH of the terminal that started the navigator. Install one (or fix PATH) and restart it.
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
              {agents.length > 1 && (
                <Segmented value={agent} onChange={setAgent} options={agents.map((a) => ({ value: a.id, label: a.name }))} />
              )}
              {hasSession ? (
                <span className="text-muted-foreground">
                  Continues this screen’s conversation ·{' '}
                  <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => api('/api/conversations/reset', { routeId: node.id })}>
                    new
                  </button>
                </span>
              ) : (
                <Segmented
                  value={start}
                  onChange={setStart}
                  options={[
                    { value: 'new', label: 'New session' },
                    {
                      value: 'ide',
                      label: 'From my IDE session',
                      disabled: !agentInfo?.canForkIdeSession || !ide,
                      title: !agentInfo?.canForkIdeSession
                        ? `${agentInfo?.name} can’t fork a session headless`
                        : ide
                          ? `Forks your latest session (your session isn’t changed): “${ide.preview}”`
                          : 'No Claude Code session found for this repo',
                    },
                  ]}
                />
              )}
            </div>
            <div className="flex items-end gap-2">
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send() }
                }}
                rows={3}
                placeholder={`What should change on this screen?`}
                aria-label="Change request for this screen"
                className="min-h-[64px] flex-1 resize-none rounded-lg border border-border bg-background px-2.5 py-2 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              {active ? (
                <Button size="icon" variant="outline" title="Cancel" onClick={() => api(`/api/jobs/${active.id}/cancel`)}>
                  <Square aria-hidden="true" />
                </Button>
              ) : (
                <Button size="icon" title="Send (⌘↵)" disabled={!text.trim() || sending} onClick={send}>
                  {sending ? <Loader2 className="animate-spin" aria-hidden="true" /> : <ArrowUp aria-hidden="true" />}
                </Button>
              )}
            </div>
            {busyElsewhere && <p className="text-[11.5px] text-muted-foreground">Another screen’s agent is running; this request will wait for it.</p>}
            {info?.git === false && <p className="text-[11.5px] text-muted-foreground">Not a git repository: diffs and revert are unavailable.</p>}
          </>
        )}
      </footer>

      {diff && <DiffSheet diff={diff} onClose={() => setDiff(null)} />}
    </aside>
  )
}

// The screen as it is now on the simulator. Re-captured while the agent edits
// (Metro hot-reloads every saved file) and again when it finishes.
function Preview({ node, updating, capturing }) {
  const shot = node.capture?.screenshot
  const at = node.capture?.v ? new Date(node.capture.v) : null
  return (
    <div className="flex flex-col items-center gap-1.5 border-b border-border bg-muted/40 px-4 py-3">
      <div className="relative">
        {shot ? (
          <img
            key={node.capture.v}
            src={`/api/${shot}?v=${node.capture.v ?? 0}`}
            alt={`Current screenshot of ${node.urlPath ?? node.id}`}
            className="h-[260px] w-auto rounded-[14px] border border-border shadow-sm animate-in fade-in-0 duration-300"
          />
        ) : (
          <div className="grid h-[260px] w-[120px] place-items-center rounded-[14px] border border-dashed border-border text-center text-[11px] text-muted-foreground">
            Not captured yet
          </div>
        )}
        {updating && (
          <span className="absolute left-1/2 top-2 inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full bg-foreground px-2 py-0.5 text-[10.5px] text-background">
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            {capturing ? 'Capturing…' : 'Updating as the agent edits'}
          </span>
        )}
      </div>
      {at && <p className="text-[10.5px] text-muted-foreground">Captured {at.toLocaleTimeString()}</p>}
    </div>
  )
}

function Message({ m, job, onDiff, onRevert, canRevert }) {
  if (m.role === 'system') {
    return <p className="text-center text-[11px] text-muted-foreground">— {m.text} —</p>
  }
  if (m.role === 'user') {
    return <p className="ml-6 whitespace-pre-wrap rounded-lg bg-secondary px-3 py-2">{m.text}</p>
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p className={cn('whitespace-pre-wrap', job?.status === 'failed' && 'text-removed')}>{m.text}</p>
      {job?.files?.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <span>
            {job.files.length} file{job.files.length === 1 ? '' : 's'} changed
            {job.cost != null && ` · $${job.cost.toFixed(2)}`}
            {job.status === 'reverted' && ' · reverted'}
          </span>
          <Button size="xs" variant="outline" onClick={() => onDiff(job)}>
            <FileDiff aria-hidden="true" /> Diff
          </Button>
          {canRevert && (
            <Button size="xs" variant="outline" onClick={() => onRevert(job)}>
              <RotateCcw aria-hidden="true" /> Revert
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

// What the agent is doing right now: the last few tool calls.
function Activity({ job }) {
  const steps = (job.events ?? []).filter((e) => e.kind === 'tool' || e.kind === 'text').slice(-6)
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-dashed border-border px-3 py-2 text-[11.5px]">
      <p className="flex items-center gap-1.5 font-medium">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        {job.status === 'queued' ? 'Waiting for the other agent to finish…' : `${job.agent === 'codex' ? 'Codex' : 'Claude'} is working…`}
      </p>
      {steps.map((e, i) => (
        <p key={i} className={cn('truncate', e.kind === 'tool' ? 'font-mono text-muted-foreground' : '')} title={e.label ?? e.text}>
          {e.kind === 'tool' ? `› ${e.label}` : e.text}
        </p>
      ))}
    </div>
  )
}

function DiffSheet({ diff, onClose }) {
  useEffect(() => {
    // Capture phase + stop: Escape closes only the diff, not the map's
    // selection (and with it this whole panel).
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      e.stopImmediatePropagation()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-background/60 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="panel flex max-h-[85vh] w-[min(900px,100%)] flex-col" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Diff">
        <header className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-[12.5px]">
          <span className="min-w-0 flex-1 truncate font-medium">{diff.job.prompt}</span>
          <Button size="xs" variant="ghost" onClick={() => navigator.clipboard.writeText(diff.text).then(() => toast.success('Diff copied'))}>
            <Copy aria-hidden="true" /> Copy
          </Button>
          <Button size="icon-xs" variant="ghost" title="Close" onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </header>
        <pre className="min-h-0 flex-1 overflow-auto px-4 py-3 font-mono text-[11.5px] leading-relaxed">
          {diff.text ? diff.text.split('\n').map((l, i) => (
            <div
              key={i}
              className={cn(
                l.startsWith('+') && !l.startsWith('+++') && 'bg-added/10 text-added',
                l.startsWith('-') && !l.startsWith('---') && 'bg-removed/10 text-removed',
                (l.startsWith('diff ') || l.startsWith('@@')) && 'text-muted-foreground'
              )}
            >
              {l || ' '}
            </div>
          )) : 'No changes.'}
        </pre>
      </div>
    </div>
  )
}

function Segmented({ value, onChange, options }) {
  return (
    <div className="inline-flex rounded-md border border-border p-0.5" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded px-2 py-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-40',
            value === o.value ? 'bg-foreground text-background' : 'hover:bg-muted'
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function pickAgent(agents, conv) {
  if (conv?.agent && agents.some((a) => a.id === conv.agent)) return conv.agent
  let saved = null
  try { saved = localStorage.getItem(AGENT_KEY) } catch {}
  if (saved && agents.some((a) => a.id === saved)) return saved
  return agents[0]?.id ?? 'claude'
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
