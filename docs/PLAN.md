# UI Screens Navigator: implementation plan

A local tool that shows every screen of an Expo / React Native app as a map
(based on [screenmap](https://github.com/aleqsio/screenmap), MIT). You can click a
screen, prompt a coding agent to change it, and see the affected screens update
on the map.

**How it's used:** from any IDE's terminal, inside the app repo, run
`npx screens-navigator`. A web page opens with the screen map. Select a screen,
type what you want changed into a text box, and the tool passes that text, plus
a reference to the screen (route, source file, screenshot) and the repo, to the
coding agent already installed on the machine (Claude Code first). The page
shows the agent's progress, then the updated screens.

**Scope for now:** Expo / React Native, iOS simulator, macOS. One internal app
first, with production use later.

---

## Architecture

```
┌──────────────────────── browser (localhost) ───────────────────────┐
│  Viewer (fork of screenmap apps/visualiser)                        │
│  map · screen panel · prompt box · agent log · diff · before/after │
└──────────────▲───────────────────────────────┬─────────────────────┘
               │ WebSocket events + REST        │ prompts, actions
┌──────────────┴───────────────────────────────▼─────────────────────┐
│  Local server (Node, `npx screens-navigator` in the app repo)       │
│                                                                     │
│  MapStore      reads .screenmap/out, serves map + screen PNGs       │
│  AgentRunner   spawns the locally installed agent CLI headless      │
│                (v1: `claude -p --output-format stream-json`)        │
│  Checkpoints   snapshot before each prompt; diff, revert            │
│  Recapture     changed files → suspect screens → deep link / flow   │
│                replay → screenshot → push to the page               │
│  LiveView      (phase 4) stream of the simulator for one screen     │
│  JobQueue      one agent job at a time (worktrees later)            │
└──────────────┬──────────────────────────────┬──────────────────────┘
               │ edits files                   │ simctl / argent
         app repo (git)  ──Metro fast refresh──▶  iOS simulator
```

### Repo layout

```
vendor/screenmap/     upstream screenmap as a git subtree, kept unmodified
apps/viewer/          fork of vendor/screenmap/apps/visualiser
packages/navigator/   the `screens-navigator` npm package: CLI (bin/) + local server (src/),
                      plain ESM JavaScript like screenmap, so it imports screenmap's
                      modules directly with no build step
docs/
```

Rule: **don't modify `vendor/`**. We import its capture modules
(`action/cli/lib/sim.mjs`, `replay.mjs`, `bundle.mjs`, …) and pull upstream
updates with `git subtree pull`. If a change is unavoidable, send it upstream
or wrap the module in `packages/server`.

### Key decisions

| Decision | Choice | Why |
| --- | --- | --- |
| How "live" works | Re-capture after the edit first, live simulator stream in phase 4 | Reuses screenmap's capture code; the output matches what users see |
| Agent | Spawn the user's installed agent CLI in headless mode, behind an `AgentRunner` interface. v1: `claude -p --output-format stream-json` (and `--resume` for follow-ups) | No API key and no separate billing: it uses the user's existing login, settings, CLAUDE.md and MCP servers. Adding another agent (Codex, Gemini CLI, …) means writing one adapter |
| Undo | Snapshot the working tree before each prompt (`git stash create`, saved as a ref); **no automatic commits** | Doesn't touch the user's branch or history; diff = changes since the snapshot; revert = restore the snapshot. The user commits from their IDE as usual |
| Editor | A plain text box scoped to the selected screen | The agent gets the screen reference + repo; it finds the code itself |
| Concurrency | One queue, one job at a time | Avoids conflicting edits; git worktrees later |
| Security | Listen on `127.0.0.1` only + random session token in the URL | The server can run code |

---

## Phases

### Phase 0: validate screenmap on our app (prerequisite)
- Install the plugin and run `/screenmap` on the internal app.
- Fill in `.screenmap/config.json` (scheme, `params` with real ids, device).
- Commit the recorded flows.
- **Done when:** the map opens in the stock viewer and most screens are real
  captures (not not-found / auth wall). Note which screens fail and why
  (login, params, …). Those failures will also break re-capture.

### Phase 1: skeleton (server + forked viewer)
- Monorepo setup (npm workspaces, Node 22+), subtree `vendor/screenmap`, copy
  the visualiser into `apps/viewer`.
- Server: `GET /api/map` (map.json from `.screenmap/out`), `GET /screens/*`,
  WebSocket `/events`, token check.
- Viewer: a new "live source" that loads from the server instead of a dropped
  zip. It plugs into `useBundles` / `loadBundle`.
- CLI: `npx screens-navigator` in the app repo starts the server and opens the
  browser.
- **Done when:** running the CLI in the app repo shows the map from phase 0.

### Phase 2: prompt a screen → agent edits
- Side panel on the selected screen: a text box plus **Send**.
- The server builds the agent prompt from: the user's text, the screen's route
  and params, its source `file`, related files from the static parse, the path
  to the current screenshot (Claude Code reads images from disk), and the repo
  root as `cwd`.
- `AgentRunner` spawns `claude -p … --output-format stream-json` in the repo
  and streams its events (text, tool calls, files edited) to the page. Later
  prompts on the same screen use `--resume <session>` so the agent keeps context.
- Before each job: snapshot the working tree. Afterwards: show the diff since
  the snapshot, with **Revert** (restore the snapshot) and **Cancel** (kill the
  process).
- Preflight: check the `claude` CLI is installed and logged in, and show a clear
  error on the page if it isn't.
- **Done when:** typing "make the header blue" on a screen changes the code, the
  page shows the agent's progress and the diff, and Revert undoes it.

### Phase 3: re-capture and push (the "live" part, v1)
- After the commit: run `git diff --name-only` → screenmap's suspects
  logic → list of affected screens.
- For each suspect: Metro has already fast-refreshed. Open the screen by deep
  link (`sim.openUrl`) or replay its flow (`replayFlow`), take a screenshot,
  check it landed on the right screen (`verifyLanding`), and save it as a new
  version.
- Push `screen:updated` events. The viewer swaps the image, marks the screen as
  changed, and offers a before/after toggle and visual diff (reuses
  `visualDiff.js`).
- Simulator management: boot it, install the dev client, keep Metro running
  (the server starts it or attaches to a running one).
- **Done when:** editing a shared component updates every screen that uses it
  within seconds of the agent finishing, with before/after available.

### Phase 4: live view of the screen being edited
- While a job runs, the selected screen shows a live simulator view
  (MVP: `simctl io screenshot` polled at ~3–5 fps over WS; upgrade: idb
  video stream).
- Optional: forward clicks as taps so you can use the app from the page.
- **Done when:** you watch the screen change during the agent run, not
  only at the end.

### Phase 5 (optional): click on a specific element (research spike first)
The text box with a screen reference is the core product. This phase only
makes prompts more precise ("this button" instead of describing it).
- Goal: a click maps to a component plus `file:line`, not just a screen.
- Options to evaluate: the accessibility tree (idb `ui describe-all`) matched
  with `testID`s; a dev-only Babel plugin that adds source locations to host
  components; React DevTools inspector data.
- Record the element tree when capturing, store it next to each screenshot, and
  highlight elements on hover in the viewer.
- **Done when:** hovering a screen highlights elements and the prompt names
  the exact component.

### Later (towards production use)
- Parallel jobs in git worktrees, each with its own simulator.
- More agents (ACP, Codex/other CLIs) through `AgentRunner`.
- Open a PR from a session; link with screenmap's CI comment.
- Android emulator, multiple devices / dark mode variants.
- Cost and token display per job, budgets.

---

## Risks / open questions
- **Auth-gated screens:** re-capture needs a logged-in simulator. Decide on a
  test account or a dev auth bypass in phase 0.
- **Capture reliability:** deep links that need real params, and flaky flows.
  Phase 3 is only as good as phase 0's capture rate.
- **Upstream changes:** screenmap is young and changing fast. Keep `vendor/`
  untouched so updates stay cheap.
- **Native changes:** edits that need a native rebuild (new native module,
  `app.json` changes) don't fast-refresh. Detect these and tell the user
  instead of capturing stale screens.
