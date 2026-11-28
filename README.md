# Screens Navigator

Every screen of your Expo / React Native app as a map in the browser, captured
live from the iOS simulator, and a prompt box on each screen that sends your request to your
local coding agent (Claude Code or Codex). Built on [screenmap](https://github.com/aleqsio/screenmap)
(MIT), vendored unmodified in `vendor/screenmap`.

See [docs/PLAN.md](docs/PLAN.md) for the roadmap.

## Status

- Phase 1 done: CLI → local server → map in the browser.
- One-command capture done: run the CLI in an Expo app repo and the screens
  are captured on the iOS simulator and appear on the map as they land.
- Phase 2 done: prompt a screen, the agent edits the repo, see progress,
  diff, revert; the screen is re-captured afterwards.

## Editing a screen

Click a screen on the map. The panel on the right is that screen's
conversation with your coding agent:

- **Agent:** Claude Code or Codex, whichever are installed (your own login,
  settings and CLAUDE.md / AGENTS.md apply).
- **Sessions:** one per screen. The first prompt starts it, follow-ups resume
  it, "new" starts over. For a new conversation you can pick **From my IDE
  session** (Claude Code only): it forks your latest Claude Code session in
  this repo, so the agent knows what you discussed there, while your session
  stays untouched.
- **Context sent with the prompt:** the screen's route, its source file, and
  the path to its current screenshot (Codex also gets it attached as an image).
- **Permissions:** Claude runs with `--permission-mode acceptEdits` (file edits;
  other tools only if your settings already allow them). Codex runs in its
  `workspace-write` sandbox.
- **One agent at a time per repo;** prompts on other screens wait in a queue.
- **Diff and Revert:** the working tree is snapshotted before and after each
  run (as git tree objects; your index, branch, stash and history are not
  touched). Revert restores the files of the latest run, and refuses if you
  edited them since, unless you confirm.
- **Terminal icon:** copies `claude --resume <id>` / `codex resume <id>` so you
  can continue the same conversation in your IDE.
- **The agent edits your repo, the real app.** It runs in your project folder
  and changes its source files; the screenshots on the map are only pictures
  of the app. Each time it saves a file (and again when it finishes, or after
  a Revert), the navigator reloads the app on the simulator from Metro, which
  rebuilds it from your files, and re-captures the screen, plus every other
  screen built from a file it changed (a shared component edit shows
  everywhere it is used).
- **Only out-of-date screens are captured at startup:** a screen is
  re-captured when its screenshot is missing or failed, or when a file it is
  built from (its route file, the layouts around it and everything they
  import) changed after it was captured. **Recapture all** redoes every screen.

## Install (once per machine)

Needs Node 22+, Xcode with the iOS simulator, and Claude Code or Codex.

```bash
git clone <this repo> && cd UI_Screens_Navigator
npm run setup
```

`npm run setup` installs the dependencies, builds the page and adds the
`screens-navigator` command (an `npm link` to this clone). To update:
`git pull`; the page is rebuilt on the next start. Run `npm run setup` again
if the dependencies changed, or after switching Node version with nvm (the
command is installed per Node version).

## Use it on an app

In the Expo app's folder:

```bash
screens-navigator
```

The first run adds `"screens": "screens-navigator"` to the app's
`package.json` scripts (or `"screens-navigator"` if `screens` is taken;
`--no-script` to skip). After that `npm run screens` works too, and once that
line is committed, teammates who ran the install see it in every app repo. A
script that already runs `screens-navigator`, under any name, is used as-is.

What happens:

1. The app's routes are read from the code (expo-router / react-navigation)
   and the browser opens on the map right away.
2. Screens are captured on the iOS simulator, one by one, by deep link, and
   each screenshot shows up on the map as soon as it is taken.

It reuses what you already have, and changes as little as possible:

- **Simulator:** a booted one that has the app; else the simulator where the
  app was installed most recently (where you are logged in); else a new one.
- **App:** the one installed on that simulator is used as-is, not reinstalled,
  so your login is kept. If it isn't installed, the build in `ios/build` is
  installed (build it once with `npx expo run:ios`).
- **Metro:** reused if it is running on 8081; otherwise started with the
  project's own `npm start` and stopped again when you quit.
- **URL scheme:** read from the installed build (dev variants often register
  their bundle id instead of app.config's `scheme`).
- Nothing else is written to the app repo. Captures live in
  `~/Library/Caches/screens-navigator/<app>-<hash>/`.

The panel at the bottom left shows progress, and has **Stop** and
**Recapture**. Screens that need route params use values from
`.screenmap/config.json` → `params` if present (screenmap's format), else `1`.

Options: `--no-capture`, `--port`, `--map <file.scrmap>`, `--no-open`,
`--no-script`, `--verbose`. Run with `--help` for details.

## Security

The server listens on `127.0.0.1` only, rejects foreign `Host` headers, and
needs the per-run token in the link printed in the terminal (kept in an
HttpOnly cookie afterwards). Don't share that link.

## Developing

```bash
npm test
```

## Developing the viewer

```bash
node packages/navigator/bin/screens-navigator.mjs <app> --dev-viewer http://127.0.0.1:5173
npm run dev:viewer
```

## Layout

```
apps/viewer/          fork of screenmap's visualiser (+ navigator mode)
packages/navigator/   CLI + local server
vendor/screenmap/     upstream screenmap (git subtree; don't edit)
```

Update screenmap with:

```bash
git subtree pull --prefix vendor/screenmap https://github.com/aleqsio/screenmap main --squash
```
