// Resolves the vendored agent (driftwork-agent.mjs) for dev vs packaged runs,
// and parses a pasted "connect command" into its credentials so the user can
// paste what the dashboard shows instead of filling fields by hand.
"use strict";

const path = require("node:path");
const { app } = require("electron");

function agentPath() {
  // Packaged: resources ship via electron-builder extraResources →
  // <resourcesPath>/resources/agent/…. Dev: repo-relative.
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "resources", "agent", "driftwork-agent.mjs");
  }
  return path.join(__dirname, "..", "..", "resources", "agent", "driftwork-agent.mjs");
}

// Accepts either a full command ("… --token dwk_x --server https://… --workspace <id> … --env")
// or a bare token. Returns { token, workspaceId, server, env } with blanks for
// anything it couldn't find.
function parseConnectCommand(text) {
  const s = String(text || "");
  const grab = (re) => {
    const m = s.match(re);
    return m ? m[1].trim() : "";
  };
  let token = grab(/--token\s+(\S+)/);
  if (!token) {
    const bare = s.match(/\b(dwk_[A-Za-z0-9_-]+)\b/);
    if (bare) token = bare[1];
  }
  return {
    token,
    workspaceId: grab(/--workspace\s+(\S+)/),
    server: grab(/--server\s+(\S+)/).replace(/\/+$/, ""),
    env: /--env\b/.test(s),
  };
}

module.exports = { agentPath, parseConnectCommand };
