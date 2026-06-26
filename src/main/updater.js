// Auto-update via electron-updater (GitHub Releases feed, configured in
// electron-builder.yml `publish`). Only active in a packaged build — in dev /
// smoke there is no update feed, so we no-op instead of throwing.
"use strict";

const { app, dialog } = require("electron");

let autoUpdater = null;
let onStatus = () => {};
let lastResult = "unknown";

const SIX_HOURS = 6 * 60 * 60 * 1000;

function init(opts = {}) {
  onStatus = opts.onStatus || (() => {});
  if (!app.isPackaged) return; // no feed in dev

  try {
    autoUpdater = require("electron-updater").autoUpdater;
  } catch (e) {
    console.error("[updater] electron-updater unavailable:", e.message);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => (lastResult = "checking"));
  autoUpdater.on("update-not-available", () => {
    lastResult = "up-to-date";
    onStatus("up-to-date");
  });
  autoUpdater.on("update-available", (info) => {
    lastResult = "downloading";
    console.log("[updater] update available:", info.version);
    onStatus("available", info);
  });
  autoUpdater.on("update-downloaded", (info) => {
    lastResult = "ready";
    console.log("[updater] downloaded:", info.version);
    onStatus("downloaded", info);
  });
  autoUpdater.on("error", (e) => {
    lastResult = "error";
    console.error("[updater] error:", e?.message || e);
  });

  check();
  setInterval(check, SIX_HOURS);
}

function check() {
  if (!autoUpdater) return;
  try {
    autoUpdater.checkForUpdates();
  } catch (e) {
    console.error("[updater] check failed:", e.message);
  }
}

// "Check for updates…" menu item — gives explicit feedback in a dev build too.
function checkInteractive() {
  if (!autoUpdater) {
    dialog.showMessageBox({
      type: "info",
      message: "Updates run in the installed app",
      detail: "This is a development build — auto-update is active only in a packaged, signed release.",
    });
    return;
  }
  check();
  dialog.showMessageBox({
    type: "info",
    message: "Checking for updates…",
    detail: "You'll be notified if a new version is available; it installs the next time you quit.",
  });
}

function quitAndInstall() {
  try {
    autoUpdater?.quitAndInstall();
  } catch (e) {
    console.error("[updater] quitAndInstall failed:", e.message);
  }
}

module.exports = { init, check, checkInteractive, quitAndInstall, status: () => lastResult };
