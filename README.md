# Screens Navigator

Every screen of your Expo / React Native app as a map in the browser, and
(coming in phase 2) a text box on each screen that sends your request to your
local coding agent. Built on [screenmap](https://github.com/aleqsio/screenmap)
(MIT), vendored unmodified in `vendor/screenmap`.

See [docs/PLAN.md](docs/PLAN.md) for the roadmap.

## Status

Phase 1 (skeleton) is done: CLI → local server → map in the browser, with
live reload when the map on disk changes.

## Setup (this repo)

```bash
npm install
npm run build        # builds the viewer into apps/viewer/dist
npm test
```

## Use it on an app

First capture a map once with screenmap, inside the app repo, in Claude Code:

```
claude plugin marketplace add aleqsio/screenmap
claude plugin install screenmap@screenmap
/screenmap
```

Then, from any terminal in the app repo:

```bash
node /path/to/UI_Screens_Navigator/packages/navigator/bin/screens-navigator.mjs
```

The browser opens on the map. When `.screenmap/out/` changes (for example
after re-running `/screenmap`), the page updates by itself.

Options: `--port`, `--map <file.scrmap>`, `--parse` (static map without
screenshots, no simulator needed), `--no-open`, `--verbose`. Run with `--help`
for details.

## Security

The server listens on `127.0.0.1` only, rejects foreign `Host` headers, and
needs the per-run token in the link printed in the terminal (kept in an
HttpOnly cookie afterwards). Don't share that link.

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
