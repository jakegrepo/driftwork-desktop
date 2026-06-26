// Driftwork Desktop — entry point.
//
// A tray-only (menubar) app that supervises the Driftwork sync agent for every
// folder you've connected. No main window; the only window is the pairing form.
"use strict";

const path = require("node:path");
const { app, Notification } = require("electron");

const store = require("./store");
const logger = require("./logger");
const updater = require("./updater");
const { Supervisor } = require("./supervisor");
const { createTray } = require("./tray");
const { initIpc } = require("./ipc");
const { openPairWindow } = require("./windows");
const { deepLinkFromArgv, parseDeepLink } = require("./deeplink");
const { PROTOCOL } = require("../shared/constants");

const supervisor = new Supervisor();
let tray = null;
let refresh = () => {};

// Single instance: a second launch (e.g. a driftwork:// click on Windows) hands
// its argv to the running instance instead of starting a duplicate.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const link = deepLinkFromArgv(argv);
    openPairWindow(link || undefined);
  });

  // macOS delivers deep links via open-url.
  app.on("open-url", (e, url) => {
    e.preventDefault();
    const link = parseDeepLink(url);
    if (link) openPairWindow(link);
  });

  app.whenReady().then(onReady);

  // Tray app: closing the pairing window must NOT quit. Quit only via the menu.
  app.on("window-all-closed", () => {});
  app.on("before-quit", () => {
    app.isQuitting = true;
    supervisor.stopAll();
  });
}

function onReady() {
  logger.init();
  registerProtocol();

  // Menubar-only on macOS (no dock icon).
  if (process.platform === "darwin" && app.dock) app.dock.hide();

  let updateReady = false;
  const t = createTray({ store, supervisor, updater, isUpdateReady: () => updateReady });
  tray = t.tray;
  refresh = t.refresh;

  supervisor.on("change", () => refresh());
  supervisor.on("notify", ({ title, body }) => {
    try {
      if (Notification.isSupported()) new Notification({ title, body }).show();
    } catch {
      /* notifications best-effort */
    }
  });

  initIpc({ store, supervisor, refresh });

  // Auto-update (packaged builds only — no-ops in dev).
  updater.init({
    onStatus: (state, info) => {
      if (state !== "downloaded") return;
      updateReady = true;
      refresh();
      try {
        if (Notification.isSupported()) {
          new Notification({
            title: "Driftwork update ready",
            body: `Version ${info?.version || ""} installs when you quit — or choose “Restart to update”.`,
          }).show();
        }
      } catch {
        /* best effort */
      }
    },
  });

  // Start syncing every previously-connected folder.
  const s = store.load();
  for (const ws of s.workspaces) supervisor.start(ws);
  refresh();

  // Smoke test: init everything, confirm, and exit — for headless verification.
  if (process.env.DRIFTWORK_SMOKE === "1") {
    console.log("SMOKE_OK tray+supervisor initialized; workspaces=" + s.workspaces.length);
    setTimeout(() => {
      supervisor.stopAll();
      app.exit(0);
    }, 1200);
    return;
  }

  // A cold-start deep link (Windows), else first-run help.
  const link = deepLinkFromArgv(process.argv);
  if (link) openPairWindow(link);
  else if (!s.workspaces.length) openPairWindow();
}

function registerProtocol() {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      // Dev: point the scheme at `electron <project>` so clicks reach this code.
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL);
    }
  } catch (e) {
    console.error("[protocol] register failed:", e.message);
  }
}
