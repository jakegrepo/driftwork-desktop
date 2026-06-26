# Driftwork Desktop

The native menubar/tray app for [Driftwork](https://velra-driftwork-701179.vercel.app) — so connecting a folder is a **button**, not a terminal command.

It runs in your system tray and supervises the existing Driftwork sync agent
(`driftwork-agent.mjs`) for every folder you connect: one managed background
process per folder, auto-restarted on failure, started at login. No terminal,
no copy-paste, no `node …` to remember.

## What it does

- **Tray menu** with per-folder status (in sync / syncing / error), last-sync
  time, and one-click *Open folder*, *Open logs*, *Pause*, *Remove*.
- **Connect a folder** window: paste the connect command your dashboard shows
  (or just the token) and pick a folder — it extracts the token/workspace/server
  for you and validates the token against the backend before adding it.
- **`driftwork://` deep links** so the website's "Connect" button can hand off a
  prefilled pairing — zero copy-paste.
- **Start at login** (native login item) so sync is always on.
- **Desktop notifications** when a folder's token is revoked or sync errors.

## How it reuses the agent

The agent is the same zero-dependency Node script the website serves, vendored
at [`resources/agent/driftwork-agent.mjs`](resources/agent/driftwork-agent.mjs).
The app spawns it with Electron's bundled Node (`ELECTRON_RUN_AS_NODE`) in the
foreground and derives status from its output — **no rewrite, no second sync
engine**. To update the agent, drop in a newer copy of that file.

## Develop

```bash
npm install
npm start
```

A tray icon appears. On first run (no folders yet) the "Connect a folder" window
opens automatically.

Headless smoke check (inits the tray + supervisor, prints `SMOKE_OK`, exits):

```bash
DRIFTWORK_SMOKE=1 npm start
```

## Package (installers)

```bash
npm run dist     # build/icon.png is generated, then electron-builder runs
```

Targets: NSIS (Windows), DMG (macOS), AppImage (Linux). macOS/Windows installers
need code-signing certificates to install without OS warnings — see
`electron-builder.yml`.

## Layout

```
src/main/        Electron main process
  main.js          entry: lifecycle, single-instance, deep links
  supervisor.js    spawns + monitors one agent child per folder
  tray.js          the tray icon + context menu (the app's UI)
  windows.js       the "Connect a folder" window
  ipc.js           folder picker, token validation, commit pairing
  store.js         paired folders persisted in userData/config.json
  icons.js         dependency-free PNG status-ring icon factory
  deeplink.js      driftwork:// parsing
  agent-path.js    resolve + parse the connect command
  autolaunch.js    start-at-login
src/renderer/    the pairing window (preload + HTML/CSS/JS)
src/shared/      constants shared by main + preload
resources/agent/ the vendored sync agent
```
