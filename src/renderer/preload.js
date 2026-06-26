// Secure bridge: exposes a minimal, explicit API to the pairing window.
// contextIsolation is on, nodeIntegration off, sandbox on (Electron default) —
// so this preload can ONLY require "electron" + a few builtins, NOT local
// modules. That's why DEFAULT_SERVER is inlined here rather than required from
// ../shared/constants (keep the two in sync if the default server changes).
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const DEFAULT_SERVER = "https://velra-driftwork-701179.vercel.app";

contextBridge.exposeInMainWorld("driftwork", {
  defaultServer: DEFAULT_SERVER,
  pickFolder: () => ipcRenderer.invoke("dialog:pickFolder"),
  test: (payload) => ipcRenderer.invoke("pairing:test", payload),
  submit: (payload) => ipcRenderer.invoke("pairing:submit", payload),
  onPrefill: (cb) => ipcRenderer.on("pairing:prefill", (_e, data) => cb(data)),
});
