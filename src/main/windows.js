// The single GUI window: "Connect a folder". Tray-only app otherwise.
"use strict";

const path = require("node:path");
const { BrowserWindow } = require("electron");
const { appIcon } = require("./icons");

let pairWin = null;

function openPairWindow(prefill) {
  if (pairWin && !pairWin.isDestroyed()) {
    pairWin.show();
    pairWin.focus();
    if (prefill) pairWin.webContents.send("pairing:prefill", prefill);
    return pairWin;
  }

  pairWin = new BrowserWindow({
    width: 500,
    height: 660,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    title: "Connect a folder — Driftwork",
    icon: appIcon(256),
    backgroundColor: "#0C0F12",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "..", "renderer", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  pairWin.setMenuBarVisibility(false);
  pairWin.loadFile(path.join(__dirname, "..", "renderer", "pair.html"));
  pairWin.once("ready-to-show", () => {
    pairWin.show();
    if (prefill) pairWin.webContents.send("pairing:prefill", prefill);
  });
  pairWin.on("closed", () => {
    pairWin = null;
  });
  return pairWin;
}

module.exports = { openPairWindow };
