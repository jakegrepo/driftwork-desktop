// Secure bridge: exposes a minimal, explicit API to the pairing window.
// contextIsolation is on, nodeIntegration off — the renderer never touches Node.
"use strict";

const { contextBridge, ipcRenderer } = require("electron");
const { DEFAULT_SERVER } = require("../shared/constants");

contextBridge.exposeInMainWorld("driftwork", {
  defaultServer: DEFAULT_SERVER,
  pickFolder: () => ipcRenderer.invoke("dialog:pickFolder"),
  test: (payload) => ipcRenderer.invoke("pairing:test", payload),
  submit: (payload) => ipcRenderer.invoke("pairing:submit", payload),
  onPrefill: (cb) => ipcRenderer.on("pairing:prefill", (_e, data) => cb(data)),
});
