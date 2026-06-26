// Supervises one driftwork-agent.mjs child process per paired workspace.
//
// The agent is the SAME zero-dependency Node script the website serves; here we
// spawn it with Electron's bundled Node (ELECTRON_RUN_AS_NODE) in the FOREGROUND
// (never `start`/`--daemon`, so it stays attached and we can read its output),
// derive a status from what it prints, and restart it with backoff if it dies.
// Auth failures are terminal — we surface them instead of looping.
"use strict";

const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { agentPath } = require("./agent-path");
const { STATUS } = require("../shared/constants");

const MAX_BACKOFF_MS = 30000;

// "[sync] ↓2  ↑1  | …" → "↓2 ↑1"
function parseCounts(line) {
  const m = line.match(/\[sync\]\s+([^|]+)/);
  return m ? m[1].trim().replace(/\s+/g, " ") : "";
}

class Supervisor extends EventEmitter {
  constructor() {
    super();
    // id → { child, status, lastSync, counts, lastError, restarts, stopping, ws, timer }
    this.procs = new Map();
  }

  rec(id) {
    return this.procs.get(id);
  }

  _set(id, status, patch) {
    const r = this.procs.get(id);
    if (!r) return;
    r.status = status;
    if (patch) Object.assign(r, patch);
    this.emit("change");
  }

  start(ws) {
    // Reset any existing record/process for this workspace first.
    this._kill(ws.id);

    if (ws.paused) {
      this.procs.set(ws.id, { ws, status: STATUS.PAUSED, restarts: 0, stopping: false });
      this.emit("change");
      return;
    }

    const args = [
      agentPath(),
      "--token", ws.token,
      "--server", ws.server,
      "--workspace", ws.workspaceId,
      "--path", ws.folder,
      "--interval", "15",
    ];
    if (ws.env) args.push("--env");

    const child = spawn(process.execPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const r = this.procs.get(ws.id) || { ws, restarts: 0 };
    r.ws = ws;
    r.child = child;
    r.status = STATUS.STARTING;
    r.lastError = null;
    r.stopping = false;
    this.procs.set(ws.id, r);
    this.emit("change");

    let buf = "";
    const onChunk = (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this._onLine(ws.id, line);
      }
    };
    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);

    child.on("error", (e) => {
      this._set(ws.id, STATUS.ERROR, { lastError: e.message });
      this._scheduleRestart(ws.id);
    });
    child.on("exit", (code) => {
      const cur = this.procs.get(ws.id);
      if (!cur || cur.stopping) return; // intentional stop
      if (cur.status === STATUS.AUTH_ERROR) return; // terminal — don't loop
      this._set(ws.id, STATUS.ERROR, { lastError: `agent exited (code ${code})` });
      this._scheduleRestart(ws.id);
    });
  }

  _onLine(id, line) {
    const r = this.procs.get(id);
    if (!r) return;
    if (/Unauthorized/i.test(line)) {
      this._set(id, STATUS.AUTH_ERROR, { lastError: "Token invalid or revoked — re-pair this folder." });
      this.emit("notify", { title: `Driftwork — ${r.ws.name}`, body: "Sync stopped: token invalid or revoked." });
      return;
    }
    if (line.startsWith("[sync]")) {
      r.restarts = 0; // a successful pass clears backoff
      this._set(id, STATUS.OK, { lastSync: Date.now(), counts: parseCounts(line) });
      return;
    }
    if (/^\[env\]/.test(line)) {
      this._set(id, STATUS.OK, { lastSync: Date.now() });
      return;
    }
    if (/(error|failed)/i.test(line)) {
      // Transient (a single upload/download/heartbeat hiccup) — the next pass retries.
      this._set(id, STATUS.ERROR, { lastError: line.trim().slice(0, 140) });
      return;
    }
    // Startup banner / "Watching —" → we're up but haven't completed a pass yet.
    if (/^Driftwork agent v|^Watching —|^\[hydrate\]/.test(line) && r.status === STATUS.STARTING) {
      this._set(id, STATUS.SYNCING);
    }
  }

  _scheduleRestart(id) {
    const r = this.procs.get(id);
    if (!r || r.stopping) return;
    r.restarts = (r.restarts || 0) + 1;
    const delay = Math.min(MAX_BACKOFF_MS, 2000 * 2 ** (r.restarts - 1));
    clearTimeout(r.timer);
    r.timer = setTimeout(() => {
      const cur = this.procs.get(id);
      if (cur && !cur.stopping) this.start(cur.ws);
    }, delay);
  }

  // Tear down the child + timer without emitting a stop (internal).
  _kill(id) {
    const r = this.procs.get(id);
    if (!r) return;
    r.stopping = true;
    clearTimeout(r.timer);
    try {
      r.child?.kill();
    } catch {
      /* already gone */
    }
  }

  stop(id) {
    this._kill(id);
    this.procs.delete(id);
    this.emit("change");
  }

  stopAll() {
    for (const id of [...this.procs.keys()]) this._kill(id);
    this.procs.clear();
  }

  // Single status for the tray icon: error wins, then working, then paused/idle.
  overall() {
    const all = [...this.procs.values()];
    if (!all.length) return STATUS.PAUSED;
    if (all.some((r) => r.status === STATUS.AUTH_ERROR || r.status === STATUS.ERROR)) return STATUS.ERROR;
    if (all.some((r) => r.status === STATUS.STARTING || r.status === STATUS.SYNCING)) return STATUS.SYNCING;
    if (all.some((r) => r.status === STATUS.OK)) return STATUS.OK;
    return STATUS.PAUSED;
  }
}

module.exports = { Supervisor };
