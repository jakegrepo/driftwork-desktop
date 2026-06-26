// The tray icon + context menu. This IS the app's UI: per-folder status, last
// sync, and actions (open folder/logs, pause, remove), plus connect-a-folder,
// start-at-login, and quit. Rebuilt from live state on every change.
"use strict";

const path = require("node:path");
const { Tray, Menu, shell, dialog, app } = require("electron");
const { trayIcon } = require("./icons");
const { STATUS, DEFAULT_SERVER } = require("../shared/constants");
const { openPairWindow } = require("./windows");
const { setOpenAtLogin, getOpenAtLogin } = require("./autolaunch");
const logger = require("./logger");

const DOT = {
  [STATUS.OK]: "🟢",
  [STATUS.SYNCING]: "🔵",
  [STATUS.STARTING]: "🔵",
  [STATUS.ERROR]: "🔴",
  [STATUS.AUTH_ERROR]: "🔴",
  [STATUS.PAUSED]: "⚪",
};
const LABEL = {
  [STATUS.OK]: "In sync",
  [STATUS.SYNCING]: "Syncing…",
  [STATUS.STARTING]: "Starting…",
  [STATUS.ERROR]: "Error",
  [STATUS.AUTH_ERROR]: "Auth error",
  [STATUS.PAUSED]: "Paused",
};

function fmtAgo(ts) {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function createTray({ store, supervisor, updater, isUpdateReady }) {
  const tray = new Tray(trayIcon(STATUS.PAUSED));

  function togglePause(id) {
    const s = store.load();
    const ws = s.workspaces.find((w) => w.id === id);
    if (!ws) return;
    ws.paused = !ws.paused;
    store.save(s);
    if (ws.paused) supervisor.stop(id);
    supervisor.start(ws); // start() handles the paused case (marks PAUSED, no child)
    rebuild();
  }

  function removeWorkspace(id) {
    const s = store.load();
    const ws = s.workspaces.find((w) => w.id === id);
    if (!ws) return;
    const choice = dialog.showMessageBoxSync({
      type: "warning",
      buttons: ["Remove", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Remove folder",
      message: `Stop syncing “${ws.name}”?`,
      detail: `${ws.folder}\n\nThis only stops syncing on this computer. Your files and the workspace are untouched.`,
    });
    if (choice !== 0) return;
    supervisor.stop(id);
    store.save({ ...s, workspaces: s.workspaces.filter((w) => w.id !== id) });
    rebuild();
  }

  function rebuild() {
    const s = store.load();
    const items = [];
    items.push({ label: `Driftwork v${app.getVersion()}`, enabled: false });
    items.push({ type: "separator" });

    if (!s.workspaces.length) {
      items.push({ label: "No folders connected yet", enabled: false });
    } else {
      for (const ws of s.workspaces) {
        const r = supervisor.rec(ws.id);
        const st = ws.paused ? STATUS.PAUSED : r?.status || STATUS.STARTING;
        const sub = [
          { label: ws.folder, enabled: false },
          { label: `Status: ${LABEL[st] || st}${r?.counts ? `  (${r.counts})` : ""}`, enabled: false },
          { label: `Last sync: ${fmtAgo(r?.lastSync)}`, enabled: false },
        ];
        if ((st === STATUS.ERROR || st === STATUS.AUTH_ERROR) && r?.lastError) {
          sub.push({ label: `⚠ ${r.lastError.slice(0, 56)}`, enabled: false });
        }
        sub.push(
          { type: "separator" },
          { label: "Open folder", click: () => shell.openPath(ws.folder) },
          { label: "Open logs", click: () => shell.openPath(path.join(ws.folder, ".driftwork", "agent.log")) },
          { label: ws.paused ? "Resume sync" : "Pause sync", click: () => togglePause(ws.id) },
          { label: "Remove…", click: () => removeWorkspace(ws.id) },
        );
        items.push({ label: `${DOT[st] || "⚪"}  ${ws.name}`, submenu: sub });
      }
    }

    const server = s.workspaces[0]?.server || DEFAULT_SERVER;
    items.push({ type: "separator" });
    items.push({ label: "Connect a folder…", click: () => openPairWindow() });
    items.push({ label: "Open Driftwork on the web", click: () => shell.openExternal(`${server}/app`) });
    items.push({ type: "separator" });
    if (isUpdateReady && isUpdateReady()) {
      items.push({ label: "↻ Restart to update", click: () => updater.quitAndInstall() });
    }
    items.push({ label: "Check for updates…", click: () => updater.checkInteractive() });
    items.push({ label: "Open app logs", click: () => shell.openPath(logger.file()) });
    items.push({
      label: "Start at login",
      type: "checkbox",
      checked: getOpenAtLogin(),
      click: (mi) => {
        setOpenAtLogin(mi.checked);
        const cur = store.load();
        store.save({ ...cur, openAtLogin: mi.checked });
      },
    });
    items.push({
      label: "Quit Driftwork",
      click: () => {
        app.isQuitting = true;
        supervisor.stopAll();
        app.quit();
      },
    });

    tray.setContextMenu(Menu.buildFromTemplate(items));
    const overall = supervisor.overall();
    tray.setImage(trayIcon(overall));
    tray.setToolTip(`Driftwork — ${LABEL[overall] || "idle"}`);
  }

  tray.on("click", () => tray.popUpContextMenu());
  rebuild();
  return { tray, refresh: rebuild };
}

module.exports = { createTray };
