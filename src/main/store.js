// Persisted config (paired workspaces + prefs) as JSON in the app's userData
// dir. Dependency-free — small and predictable, matching the agent's ethos.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

function file() {
  return path.join(app.getPath("userData"), "config.json");
}

// Shape: { workspaces: Workspace[], openAtLogin: boolean }
// Workspace: { id, name, token, server, workspaceId, folder, env, paused }
function load() {
  try {
    const s = JSON.parse(fs.readFileSync(file(), "utf8"));
    return { workspaces: Array.isArray(s.workspaces) ? s.workspaces : [], openAtLogin: !!s.openAtLogin };
  } catch {
    return { workspaces: [], openAtLogin: false };
  }
}

function save(state) {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(state, null, 2));
  } catch (e) {
    console.error("[store] save failed:", e.message);
  }
}

module.exports = { load, save, file };
