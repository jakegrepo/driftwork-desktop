// File logging for production. Mirrors console output to a rolling log file in
// userData/logs so a packaged app (where stdout goes nowhere) still leaves a
// trail the user can open from the tray. init() wraps console.* once.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

let stream = null;
let logPath = null;
const MAX_BYTES = 2 * 1024 * 1024; // rotate at 2 MB

function file() {
  if (!logPath) logPath = path.join(app.getPath("userData"), "logs", "main.log");
  return logPath;
}

function rotateIfNeeded(f) {
  try {
    const st = fs.statSync(f);
    if (st.size > MAX_BYTES) fs.renameSync(f, f + ".1");
  } catch {
    /* no file yet */
  }
}

function write(level, args) {
  if (!stream) return;
  const msg = args
    .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.stack || a.message : safe(a)))
    .join(" ");
  try {
    stream.write(`[${new Date().toISOString()}] ${level} ${msg}\n`);
  } catch {
    /* best effort */
  }
}

function safe(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function init() {
  try {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    rotateIfNeeded(f);
    stream = fs.createWriteStream(f, { flags: "a" });
  } catch (e) {
    // Logging is best-effort — never let it crash the app.
    console.error("[logger] init failed:", e.message);
    return;
  }
  const wrap = (orig, level) => (...args) => {
    orig(...args);
    write(level, args);
  };
  console.log = wrap(console.log.bind(console), "INFO");
  console.warn = wrap(console.warn.bind(console), "WARN");
  console.error = wrap(console.error.bind(console), "ERROR");
  write("INFO", [`Driftwork ${app.getVersion()} starting (${process.platform})`]);
}

module.exports = { init, file };
