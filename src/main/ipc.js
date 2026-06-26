// IPC handlers for the pairing window: folder picker, token validation, and
// committing a new paired folder (persist + start the agent).
"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { ipcMain, dialog, BrowserWindow } = require("electron");

function basename(p) {
  return path.basename(String(p || "").replace(/[\\/]+$/, "")) || "workspace";
}

function initIpc({ store, supervisor, refresh }) {
  ipcMain.handle("dialog:pickFolder", async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(win, {
      title: "Choose a folder to sync",
      properties: ["openDirectory", "createDirectory"],
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });

  // Validate the token against the live backend before we add the folder, so a
  // bad/expired token fails fast with a clear message instead of silently.
  ipcMain.handle("pairing:test", async (_e, payload) => {
    const server = String(payload.server || "").replace(/\/+$/, "");
    if (!server || !payload.token) return { ok: false, error: "Server and token are required." };
    try {
      const res = await fetch(`${server}/api/daemon/heartbeat`, {
        method: "POST",
        headers: { Authorization: "Bearer " + payload.token, "Content-Type": "application/json" },
        body: JSON.stringify({ agentVersion: "desktop", status: "online", kind: "machine" }),
      });
      if (res.status === 401) return { ok: false, error: "Token rejected (401) — invalid or revoked." };
      if (!res.ok) return { ok: false, error: `Server returned ${res.status}.` };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Could not reach ${server} — ${err.message}` };
    }
  });

  ipcMain.handle("pairing:submit", async (e, payload) => {
    const folder = String(payload.folder || "").trim();
    const token = String(payload.token || "").trim();
    const server = String(payload.server || "").replace(/\/+$/, "");
    const workspaceId = String(payload.workspaceId || "").trim();
    if (!folder || !token || !server || !workspaceId) {
      return { ok: false, error: "Folder, server, workspace, and token are all required." };
    }

    const ws = {
      id: crypto.randomUUID(),
      name: payload.name?.trim() || basename(folder),
      token,
      server,
      workspaceId,
      folder,
      env: !!payload.env,
      paused: false,
    };

    const s = store.load();
    s.workspaces.push(ws);
    store.save(s);

    supervisor.start(ws);
    refresh();

    const win = BrowserWindow.fromWebContents(e.sender);
    if (win && !win.isDestroyed()) win.close();
    return { ok: true };
  });
}

module.exports = { initIpc };
