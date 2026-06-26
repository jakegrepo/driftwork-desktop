#!/usr/bin/env node
/**
 * Driftwork sync agent — bidirectional, with background-service mode.
 *
 * Keeps a local directory byte-identical with a Driftwork workspace across every
 * paired machine + cloud agent: uploads local changes AND downloads remote ones,
 * propagates deletes both ways, resolves conflicts last-write-wins (loser kept in
 * .driftwork/conflicts/). Honors a versioned .driftignore (gitignore syntax).
 * Zero dependencies — Node 18+ only.
 *
 * Pair a machine/cloud-agent in the workspace Machines tab to get a token, then:
 *
 *   node driftwork-agent.mjs --token dwk_xxx --server https://app --workspace <id> --path .
 *
 * Lifecycle (survives the terminal closing):
 *   start | --daemon      run in the background (logs → .driftwork/agent.log)
 *   stop  | --stop        stop the background agent
 *   status| --status      is it running? + last sync time
 *   restart               stop then start
 *   --install-hint        print a systemd/launchd/schtasks snippet for auto-start on boot
 *
 * Flags:
 *   --interval 15   seconds between passes      --once       sync once and exit
 *   --kind machine|cloud-agent|ci  peer identity (default machine)
 *   --hydrate       one-shot: pull the full working dir (incl. .env with --env) and exit
 *   --pull-only     download only, never upload (read-only / CI agents)
 *   --env           also sync a local .env (opt-in: pulls PLAINTEXT secrets)
 *
 * .env, .git, node_modules, build output, .driftwork/ and this agent file are
 * never uploaded as file content.
 */
import { readdir, stat, readFile, writeFile, mkdir, unlink, utimes, copyFile, appendFile, rename } from "node:fs/promises";
import { openSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, watch } from "node:fs";
import { join, relative, sep, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";

// ---- args ---------------------------------------------------------------
function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 ? process.argv[i + 1] : def;
}
const has = (f) => process.argv.includes(f);
const TOKEN = arg("token");
const SERVER = String(arg("server", "")).replace(/\/+$/, "");
const WORKSPACE = arg("workspace");
const ROOT = arg("path", ".");
const INTERVAL = Math.max(5, Number(arg("interval", "15"))) * 1000;
const ONCE = has("--once");
const ENV_SYNC = has("--env");
const KIND = arg("kind", "machine");               // machine | cloud-agent | ci
const HYDRATE = has("--hydrate");                   // one-shot full pull, then exit
const PULL_ONLY = has("--pull-only") || HYDRATE;    // download only, never upload
const NO_DELETE = has("--no-delete");               // additive sync — never delete anything
const FORCE_DELETE = has("--force-delete");          // bypass the mass-delete safety stop
// Mass-deletion circuit breaker: a single pass that would delete the WHOLE folder
// (or a large share) is a remote reset / wrong-workspace pairing / another peer's
// bad delete — NOT an intentional wipe. Refuse it. Deletes that DO proceed are moved
// to .driftwork/trash (recoverable), never hard-unlinked. (See SAFETY_STOP.txt.)
const MASS_DELETE_ABS = 20;
const MASS_DELETE_RATIO = 0.5;
const ALLOW_LARGE = has("--allow-large"); // bypass the huge-folder guard below
// Huge-folder circuit breaker: a folder with thousands of files / many GB to sync
// is almost always the wrong target (a whole dev root, build output, a cache).
// Refuse until the user narrows it (.driftignore / a subfolder) or opts in.
const MAX_SYNC_FILES = 5000;
const MAX_SYNC_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
const AGENT_VERSION = "3.4.0"; // skip >2GB files + huge-folder guard

// lifecycle command detection (positional subcommand OR flag)
const SUBCMD = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : null;
const WANT_DAEMON = SUBCMD === "start" || has("--daemon");
const WANT_STOP = SUBCMD === "stop" || has("--stop");
const WANT_STATUS = SUBCMD === "status" || has("--status");
const WANT_RESTART = SUBCMD === "restart" || has("--restart");
const WANT_HINT = has("--install-hint");
const IS_CHILD = has("--_child");                   // internal: the detached child
// When launched via the installed PATH launcher, install.sh/.ps1 export
// DRIFTWORK_LAUNCHER=driftwork so user-facing hints read `driftwork …` instead of
// the raw `node driftwork-agent.mjs …`. Direct node runs lack it → raw fallback.
const LAUNCH_CMD = process.env.DRIFTWORK_LAUNCHER || "node driftwork-agent.mjs";

const AUTH = { Authorization: "Bearer " + TOKEN };
// Direct-to-R2 presigned transfers have no serverless body cap, so the only
// reason to skip a file is a sane sanity ceiling (avoid syncing multi-GB blobs
// by accident). 2 GB matches R2's single-PUT limit; raise/remove as needed.
const MAX_UPLOAD = 2 * 1024 * 1024 * 1024; // 2 GB/file sanity ceiling
const STATE_DIR = join(ROOT, ".driftwork");
const STATE_FILE = join(STATE_DIR, "state.json");
const PID_FILE = join(STATE_DIR, "agent.pid");
const LOG_FILE = join(STATE_DIR, "agent.log");
const IS_WIN = process.platform === "win32";

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Retry network calls on transient failures (thrown errors + 5xx) with backoff.
// 4xx/2xx are returned as-is (callers handle 401/!ok); null means "gave up — the
// next sync pass retries anyway". Keeps a flaky link or a brief 5xx from dropping a file.
const RETRY_TRIES = 3;
async function withRetry(label, fn) {
  let lastErr;
  for (let i = 0; i < RETRY_TRIES; i++) {
    try {
      const r = await fn();
      if (r.status >= 500) lastErr = new Error(`${label} ${r.status}`);
      else return r;
    } catch (e) { lastErr = e; }
    if (i < RETRY_TRIES - 1) await new Promise((res) => setTimeout(res, 500 * 2 ** i + Math.floor(Math.random() * 250)));
  }
  console.error(`${label} failed after ${RETRY_TRIES} tries: ${lastErr?.message || lastErr}`);
  return null;
}

// ---- daemon lifecycle (synchronous fs — runs once, never in the hot loop) --
function readPid() {
  try { const n = parseInt(String(readFileSync(PID_FILE, "utf8")).trim(), 10); return Number.isInteger(n) ? n : null; }
  catch { return null; }
}
function writePid(pid) { try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(PID_FILE, String(pid)); } catch {} }
function clearPid() { try { unlinkSync(PID_FILE); } catch {} }
function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }   // signal 0 = existence probe only
  catch (e) { return e.code === "EPERM"; }      // alive but not ours
}
function livePid() { const p = readPid(); if (p && isAlive(p)) return p; if (p) clearPid(); return null; }

function startDaemon() {
  const existing = livePid();
  if (existing) {
    console.error(`Already running in the background (pid ${existing}). Use 'stop' or 'restart'.`);
    process.exit(1);
  }
  mkdirSync(STATE_DIR, { recursive: true });
  const out = openSync(LOG_FILE, "a");
  // Relaunch THIS script detached, carrying --_child so it runs the loop instead
  // of re-detaching. detached:true → new session (POSIX) / no parent console (Win),
  // so the terminal's SIGHUP on close never reaches it; unref() lets the parent exit.
  const passThrough = process.argv.slice(2).filter(
    (a) => !["start", "stop", "status", "restart", "--daemon", "--stop", "--status", "--restart", "--install-hint"].includes(a),
  );
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--_child", ...passThrough], {
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  writePid(child.pid);
  child.unref();
  console.log(`✓ Driftwork agent started in the background (pid ${child.pid}).`);
  console.log(`  logs:  ${LOG_FILE}   (${IS_WIN ? "Get-Content -Wait" : "tail -f"} it)`);
  console.log(`  stop:  ${LAUNCH_CMD} stop --path ${ROOT}`);
  console.log(`  boot:  ${LAUNCH_CMD} --install-hint ${argString()}   (auto-start on login)`);
  process.exit(0);
}
function stopDaemon() {
  const pid = livePid();
  if (!pid) { console.log("Not running."); return; }
  try {
    if (IS_WIN) {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, "SIGTERM");
      const start = Date.now();
      while (isAlive(pid) && Date.now() - start < 3000) sleepSync(100);
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
    console.log(`✓ Stopped (pid ${pid}).`);
  } catch (e) {
    console.error("stop error:", e.message);
  } finally {
    clearPid();
  }
}
function statusDaemon() {
  const pid = livePid();
  let lastSync = "never";
  try { const s = JSON.parse(String(readFileSync(STATE_FILE, "utf8"))); if (s.lastSyncAt) lastSync = s.lastSyncAt; } catch {}
  if (pid) {
    console.log(`● running (pid ${pid})`);
    console.log(`  last sync: ${lastSync}`);
    console.log(`  logs:      ${LOG_FILE}`);
    process.exit(0);
  }
  console.log("○ stopped");
  console.log(`  last sync: ${lastSync}`);
  process.exit(1);
}
function argString() {
  const abs = resolve(ROOT);
  return `--token ${TOKEN} --server ${SERVER} --workspace ${WORKSPACE} --path ${abs}`
    + (ENV_SYNC ? " --env" : "")
    + (KIND !== "machine" ? ` --kind ${KIND}` : "")
    + (INTERVAL !== 15000 ? ` --interval ${INTERVAL / 1000}` : "");
}
function printInstallHint() {
  const NODE = process.execPath;
  const SCRIPT = fileURLToPath(import.meta.url);
  const ABS = resolve(ROOT);
  const envArg = ENV_SYNC ? " --env" : "";
  const kindArg = KIND !== "machine" ? ` --kind ${KIND}` : "";
  const args = `--token ${TOKEN} --server ${SERVER} --workspace ${WORKSPACE} --path ${ABS}${envArg}${kindArg}`;
  if (process.platform === "darwin") {
    console.log(`# --- macOS launchd LaunchAgent (per-user, starts at login + auto-restarts) ---
# Save as: ~/Library/LaunchAgents/dev.driftwork.agent.plist
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.driftwork.agent</string>
  <key>ProgramArguments</key><array>
    <string>${NODE}</string><string>${SCRIPT}</string>
    <string>--token</string><string>${TOKEN}</string>
    <string>--server</string><string>${SERVER}</string>
    <string>--workspace</string><string>${WORKSPACE}</string>
    <string>--path</string><string>${ABS}</string>${ENV_SYNC ? "\n    <string>--env</string>" : ""}
  </array>
  <key>WorkingDirectory</key><string>${ABS}</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${ABS}/.driftwork/agent.log</string>
  <key>StandardErrorPath</key><string>${ABS}/.driftwork/agent.log</string>
</dict></plist>
# Load:    launchctl load -w ~/Library/LaunchAgents/dev.driftwork.agent.plist
# Unload:  launchctl unload -w ~/Library/LaunchAgents/dev.driftwork.agent.plist`);
  } else if (IS_WIN) {
    console.log(`:: --- Windows Task Scheduler (runs at logon, no admin) ---
schtasks /Create /TN "DriftworkAgent" /SC ONLOGON /RL LIMITED /F /TR "\\"${NODE}\\" \\"${SCRIPT}\\" ${args}"
:: start now:  schtasks /Run /TN "DriftworkAgent"
:: remove:     schtasks /Delete /TN "DriftworkAgent" /F`);
  } else {
    console.log(`# --- Linux systemd USER unit (no root, starts at boot with linger) ---
# Save as: ~/.config/systemd/user/driftwork.service
[Unit]
Description=Driftwork sync agent (${WORKSPACE})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${ABS}
ExecStart=${NODE} ${SCRIPT} ${args}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target

# Enable + start (linger = run at boot / survive logout):
#   systemctl --user daemon-reload && systemctl --user enable --now driftwork.service
#   loginctl enable-linger $USER
# logs: journalctl --user -u driftwork -f`);
  }
}

// ---- dev-aware ignore (gitignore syntax: !, /, trailing-/, *, ?, **) -------
function isHardExcluded(rel) {
  const parts = rel.split("/");
  const base = parts[parts.length - 1];
  if (parts.includes(".driftwork")) return true;            // state/pid/log/conflicts
  if (base === "driftwork-agent.mjs") return true;          // the agent itself
  if (base === ".env" || base.startsWith(".env.")) return true; // secrets never sync as files
  return false;
}
function globToRegExp(glob, anchored) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const prevSlash = i === 0 || glob[i - 1] === "/";
        const nextSlash = glob[i + 2] === "/" || i + 2 >= glob.length;
        i++;
        if (prevSlash && nextSlash) { if (glob[i + 1] === "/") i++; re += "(?:.*/)?"; }
        else re += ".*";
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const full = anchored ? "^" + re + "(?:/.*)?$" : "^(?:.*/)?" + re + "(?:/.*)?$";
  return new RegExp(full);
}
function compileRule(line) {
  let s = String(line).replace(/(?<!\\)\s+$/, "");
  if (s === "" || s.startsWith("#")) return null;
  let negate = false;
  if (s.startsWith("!")) { negate = true; s = s.slice(1); }
  if (s.startsWith("\\#") || s.startsWith("\\!")) s = s.slice(1);
  if (s === "") return null;
  let dirOnly = false;
  if (s.endsWith("/")) { dirOnly = true; s = s.slice(0, -1); }
  let anchored = false;
  if (s.startsWith("/")) { anchored = true; s = s.slice(1); }
  else if (s.includes("/")) anchored = true;
  return { negate, dirOnly, re: globToRegExp(s, anchored) };
}
let ignoreRules = [];
function buildIgnoreRules(serverPatterns, driftignoreText) {
  const rules = [];
  for (const name of DEFAULT_IGNORES) {
    const d = compileRule(name + "/"); if (d) rules.push(d);
    const f = compileRule(name); if (f) rules.push(f);
  }
  for (const p of serverPatterns || []) { const r = compileRule(p); if (r) rules.push(r); }
  for (const raw of String(driftignoreText || "").split(/\r?\n/)) { const r = compileRule(raw); if (r) rules.push(r); }
  ignoreRules = rules;
}
function matchesIgnore(rel, isDir) {
  let ignored = false;
  for (const rule of ignoreRules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.re.test(rel)) ignored = !rule.negate; // last match wins
  }
  return ignored;
}
function isExcluded(rel, isDir = false) {
  if (isHardExcluded(rel)) return true;
  return matchesIgnore(rel, isDir);
}
async function readDriftignore() {
  try { return await readFile(join(ROOT, ".driftignore"), "utf8"); } catch { return ""; }
}

const DEFAULT_IGNORES = new Set([
  ".git", "node_modules", ".next", "dist", "build", "out", ".turbo",
  ".cache", ".DS_Store", "coverage", ".venv", "__pycache__", ".idea", ".vscode",
  ".driftwork",
  // Java/JVM + heavy build artifacts — these used to be uploaded by default and
  // could choke the first sync on a large project. Negate in .driftignore if needed.
  "target", ".gradle", "cache", "*.jar", "*.class", "*.war",
]);
let exclusionPatterns = [];
buildIgnoreRules([], ""); // sensible defaults until the first config fetch

// walk() now prunes excluded DIRECTORIES (this is what actually stops the
// node_modules meltdown for glob/** rules, not just exact segment names).
async function* walk(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = relative(ROOT, full).split(sep).join("/");
    const isDir = e.isDirectory();
    if (isExcluded(rel, isDir)) continue;
    if (isDir) yield* walk(full);
    else if (e.isFile()) yield { full, rel };
  }
}

// ---- mime guess ---------------------------------------------------------
const TYPES = {
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript",
  ts: "text/plain", tsx: "text/plain", jsx: "text/javascript",
  json: "application/json", md: "text/markdown", txt: "text/plain",
  html: "text/html", css: "text/css", scss: "text/css", yml: "text/yaml",
  yaml: "text/yaml", toml: "text/plain", sh: "text/x-shellscript",
  py: "text/x-python", go: "text/x-go", rs: "text/x-rust", java: "text/x-java",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  svg: "image/svg+xml", webp: "image/webp", pdf: "application/pdf",
};
function guessType(rel) {
  const ext = rel.includes(".") ? rel.split(".").pop().toLowerCase() : "";
  return TYPES[ext] || "application/octet-stream";
}
const hashBuf = (buf) => createHash("sha256").update(buf).digest("hex");

// ---- per-machine sync state (3-way diff baseline) -----------------------
async function readState() {
  try {
    const s = JSON.parse(await readFile(STATE_FILE, "utf8"));
    return { files: s.files || {}, env: s.env || {}, lastSyncAt: s.lastSyncAt || null };
  } catch {
    return { files: {}, env: {}, lastSyncAt: null };
  }
}
async function writeState(s) {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    await writeFile(STATE_FILE, JSON.stringify(s));
  } catch {}
}

// ---- protocol -----------------------------------------------------------
async function heartbeat() {
  try {
    const r = await fetch(`${SERVER}/api/daemon/heartbeat`, {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ agentVersion: AGENT_VERSION, status: "online", kind: KIND }),
    });
    if (r.status === 401) {
      console.error("✗ Unauthorized — the daemon token is invalid or revoked. Re-pair the machine.");
      process.exit(1);
    }
    const j = await r.json().catch(() => ({}));
    return Number(j.pending ?? j.pendingJobs ?? 0);
  } catch (e) {
    console.error("heartbeat failed:", e.message);
    return 0;
  }
}

async function fetchConfig() {
  try {
    const r = await fetch(`${SERVER}/api/daemon/workspaces/${WORKSPACE}/config`, { headers: AUTH });
    if (!r.ok) { buildIgnoreRules(exclusionPatterns, await readDriftignore()); return { files: [], pendingPulls: [] }; }
    const j = await r.json();
    exclusionPatterns = (j.exclusionRules || []).map((x) => x.pattern).filter(Boolean);
    buildIgnoreRules(exclusionPatterns, await readDriftignore()); // defaults → server rules → .driftignore
    return { files: j.files || [], pendingPulls: j.pendingPulls || [] };
  } catch {
    buildIgnoreRules(exclusionPatterns, await readDriftignore());
    return { files: [], pendingPulls: [] };
  }
}

// Always presign + stream bytes DIRECTLY to R2 (never through the Vercel fn).
// 1) ask the server for a short-lived presigned PUT url + the deterministic key
// 2) PUT the raw bytes straight to R2 (Node => no browser CORS applies)
// 3) verify the PUT 2xx, then return { r2Key, hash } so the caller reports it
//    via the existing /files/state endpoint.
async function uploadFile(rel, full, size, contentType) {
  if (size > MAX_UPLOAD) return null;
  try {
    const buf = await readFile(full);

    const pres = await fetch(`${SERVER}/api/daemon/workspaces/${WORKSPACE}/files/presign-upload`, {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ path: rel, contentType }),
    });
    if (!pres.ok) return null;
    const { url, r2Key } = await pres.json();
    if (!url) return null;

    const put = await withRetry("upload-put", () => fetch(url, {
      method: "PUT",
      headers: { "Content-Type": contentType, "Content-Length": String(buf.byteLength) },
      body: buf,
    }));
    // Direct-to-R2 PUT must return 2xx; anything else (403 expired presign, 5xx)
    // means the bytes are NOT in R2 — fail so the file stays "pending" and retries.
    if (!put || !put.ok) {
      console.error(`upload PUT failed for ${rel}: ${put.status}`);
      return null;
    }

    return { r2Key: r2Key || null, hash: hashBuf(buf) };
  } catch (e) {
    console.error(`upload error for ${rel}: ${e.message}`);
    return null;
  }
}

// Always presign + stream bytes DIRECTLY from R2 (never through the Vercel fn).
async function downloadFile(rel, manifestEntry) {
  try {
    const pres = await fetch(`${SERVER}/api/daemon/workspaces/${WORKSPACE}/files/presign-download`, {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ path: rel }),
    });
    if (!pres.ok) return null;
    const { url } = await pres.json();
    if (!url) return null;

    const r = await withRetry("download-get", () => fetch(url, { headers: { Accept: "*/*" } }));
    if (!r || !r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());

    // Verify against the manifest hash before committing to disk, so a partial /
    // corrupt R2 read never overwrites a good local file.
    const got = hashBuf(buf);
    if (manifestEntry?.contentHash && got !== manifestEntry.contentHash) {
      console.error(`download hash mismatch for ${rel} — skipping write`);
      return null;
    }

    const full = join(ROOT, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, buf);
    if (manifestEntry?.lastModified) {
      const t = new Date(manifestEntry.lastModified);
      if (!Number.isNaN(t.getTime())) { try { await utimes(full, t, t); } catch {} }
    }
    return got;
  } catch (e) {
    console.error(`download error for ${rel}: ${e.message}`);
    return null;
  }
}

async function preserveConflict(rel, kind, sourceFull, manifestEntry) {
  const safe = rel.replace(/[\\/]/g, "__") + `.${kind}.${Date.now()}`;
  try {
    const dest = join(STATE_DIR, "conflicts", safe);
    await mkdir(dirname(dest), { recursive: true });
    if (sourceFull) {
      await copyFile(sourceFull, dest);
    } else if (manifestEntry) {
      // Preserve the remote loser by presigning + GETting it directly from R2.
      const pres = await fetch(
        `${SERVER}/api/daemon/workspaces/${WORKSPACE}/files/presign-download`,
        { method: "POST", headers: { ...AUTH, "Content-Type": "application/json" }, body: JSON.stringify({ path: rel }) },
      );
      if (pres.ok) {
        const { url } = await pres.json();
        if (url) {
          const r = await fetch(url, { headers: { Accept: "*/*" } });
          if (r.ok) await writeFile(dest, Buffer.from(await r.arrayBuffer()));
        }
      }
    }
  } catch {}
  return safe;
}
async function logConflict(rel, winner, loserName) {
  try {
    const dir = join(STATE_DIR, "conflicts");
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, "CONFLICTS.log"), `${new Date().toISOString()}  WIN=${winner}  ${rel}  (loser: ${loserName})\n`);
  } catch {}
}

// ---- delete safety ------------------------------------------------------
// A remote that suddenly lost most of its files (workspace reset, a folder paired
// to the WRONG workspace, or another peer's bad delete) must NEVER silently wipe
// this folder. wouldWipe() trips on "delete the whole folder" or a large share.
function wouldWipe(count, base) {
  if (count <= 0) return false;
  if (base >= 5 && count >= base) return true;                          // the ENTIRE folder
  return count >= MASS_DELETE_ABS && count >= base * MASS_DELETE_RATIO;  // a large share
}

// Honored deletes are MOVED to .driftwork/trash/<pass>/ — recoverable, never
// hard-unlinked. (Cross-volume safe: rename first, copy+unlink as fallback.)
let trashStamp = null;
async function trashFile(full, rel) {
  try {
    if (!trashStamp) trashStamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = join(STATE_DIR, "trash", trashStamp, rel);
    await mkdir(dirname(dest), { recursive: true });
    try { await rename(full, dest); }
    catch { await copyFile(full, dest); await unlink(full); }
    return true;
  } catch (e) {
    console.error(`[trash] could not move ${rel}: ${e.message}`);
    return false;
  }
}

async function safetyStop(count, kind, base) {
  const pct = Math.round((count / Math.max(base, 1)) * 100);
  const msg =
    `Driftwork SAFETY STOP @ ${new Date().toISOString()}\n` +
    `Refused to delete ${count} ${kind.toUpperCase()} files in one pass (${pct}% of ${base}).\n` +
    `This almost always means the remote was reset, this folder is paired to the WRONG\n` +
    `workspace, or another machine deleted them by mistake — NOT that you meant to wipe\n` +
    `everything. NOTHING was deleted. Fix the pairing (or re-run with --force-delete if this\n` +
    `really is intended), then re-sync.\n`;
  console.error("\n✗ " + msg);
  try { await mkdir(STATE_DIR, { recursive: true }); await writeFile(join(STATE_DIR, "SAFETY_STOP.txt"), msg); } catch {}
}

async function report(files, deleted) {
  if (!files.length && !deleted.length) return;
  await withRetry("report", () =>
    fetch(`${SERVER}/api/daemon/workspaces/${WORKSPACE}/files/state`, {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ files, deleted }),
    }),
  );
}

// ---- the sync pass ------------------------------------------------------
async function syncOnce() {
  const config = await fetchConfig();
  const manifest = new Map((config.files || []).map((f) => [f.path, f]));
  const state = await readState();
  const stateFiles = state.files || {};

  const local = new Map();
  const skippedBig = [];
  let localBytes = 0;
  for await (const { full, rel } of walk(ROOT)) {
    let s;
    try { s = await stat(full); } catch { continue; }
    // (a) Files over the per-file cap can't be uploaded — skip them with a clear
    // warning instead of registering un-syncable "lazy" rows the user can't act on.
    if (s.size > MAX_UPLOAD) { skippedBig.push({ rel, size: s.size }); continue; }
    local.set(rel, { full, size: s.size, mtime: s.mtime });
    localBytes += s.size;
  }
  if (skippedBig.length) {
    const gb = (n) => (n / 1073741824).toFixed(1);
    const sample = skippedBig.slice(0, 5).map((f) => `${f.rel} (${gb(f.size)}GB)`).join(", ");
    console.error(
      `⚠ Skipping ${skippedBig.length} file(s) over the ${(MAX_UPLOAD / 1073741824).toFixed(0)}GB limit — too large to sync: ` +
      sample + (skippedBig.length > 5 ? ` … +${skippedBig.length - 5} more` : "") +
      `. Exclude them in .driftignore to silence this.`,
    );
  }

  // (b) Huge-folder circuit breaker — refuse a folder that's almost certainly the
  // wrong target (a whole dev root / build output / cache) so it can't silently
  // try to push tens of thousands of files. Honor an explicit --allow-large.
  if (!ALLOW_LARGE && (local.size > MAX_SYNC_FILES || localBytes > MAX_SYNC_BYTES)) {
    const msg =
      `Driftwork: this folder has ${local.size.toLocaleString()} files / ${(localBytes / 1073741824).toFixed(1)}GB to\n` +
      `sync — almost certainly more than you meant (a whole dev root, build output, caches…).\n` +
      `Refusing to sync it. Add a .driftignore to exclude the heavy stuff, or point the agent at a\n` +
      `specific subfolder, then re-run. To sync it anyway, add --allow-large.\n`;
    console.error("\n✗ " + msg);
    try { await mkdir(STATE_DIR, { recursive: true }); await writeFile(join(STATE_DIR, "TOO_LARGE.txt"), msg); } catch {}
    return; // skip the whole pass — no hashing, uploads, or deletes
  }

  const allPaths = new Set([...manifest.keys(), ...local.keys(), ...Object.keys(stateFiles)]);
  const newState = { files: {}, env: state.env || {} };
  const toUpload = [];
  const deletedRemote = [];
  const toDeleteLocal = [];
  let downloaded = 0, deletedLocal = 0, conflicts = 0;

  for (const path of allPaths) {
    const m = manifest.get(path);
    const loc = local.get(path);
    const st = stateFiles[path];
    const remoteHash = m?.contentHash || null;
    const remoteHasContent = !!m?.hasContent;
    let localHash = null;
    if (loc) { try { localHash = hashBuf(await readFile(loc.full)); } catch { localHash = null; } }

    if (!m && !loc) continue;

    if (!m && loc) {
      // Gone from remote but present + unchanged locally: a DELETE candidate.
      // Collected, NOT applied here — the mass-delete breaker decides below.
      if (st && st.hash === localHash) toDeleteLocal.push({ path, full: loc.full });
      else toUpload.push(path);
      continue;
    }

    if (m && !loc) {
      if (!remoteHasContent) continue;
      if (st && st.hash === remoteHash) { deletedRemote.push(path); }
      else { const h = await downloadFile(path, m); if (h) { downloaded++; newState.files[path] = { hash: h, mtime: m.lastModified }; } }
      continue;
    }

    if (remoteHash && localHash && remoteHash === localHash) {
      newState.files[path] = { hash: localHash, mtime: loc.mtime.toISOString() };
      continue;
    }
    const localChanged = !st || st.hash !== localHash;
    const remoteChanged = !st || st.hash !== remoteHash;
    if (remoteChanged && !localChanged && remoteHasContent) {
      const h = await downloadFile(path, m);
      if (h) { downloaded++; newState.files[path] = { hash: h, mtime: m.lastModified }; }
    } else if (localChanged && !remoteChanged) {
      toUpload.push(path);
    } else if (!remoteHasContent) {
      toUpload.push(path);
    } else {
      conflicts++;
      const remoteMtime = m.lastModified ? Date.parse(m.lastModified) : 0;
      if (loc.mtime.getTime() >= remoteMtime) {
        const loser = await preserveConflict(path, "remote", null, m); // local wins
        await logConflict(path, "local", loser);
        toUpload.push(path);
      } else {
        const loser = await preserveConflict(path, "local", loc.full, null); // remote wins
        await logConflict(path, "remote", loser);
        const h = await downloadFile(path, m);
        if (h) { downloaded++; newState.files[path] = { hash: h, mtime: m.lastModified }; }
      }
    }
  }

  for (const path of Object.keys(stateFiles)) {
    if (!local.has(path) && manifest.has(path) && !deletedRemote.includes(path) && !newState.files[path]) {
      deletedRemote.push(path);
    }
  }

  // ── delete safety: gate deletes through the circuit breaker + trash ──────
  if (NO_DELETE) { toDeleteLocal.length = 0; deletedRemote.length = 0; }
  const wipeLocal = wouldWipe(toDeleteLocal.length, local.size);
  const wipeRemote = wouldWipe(deletedRemote.length, manifest.size);
  if (!FORCE_DELETE && (wipeLocal || wipeRemote)) {
    await safetyStop(
      wipeLocal ? toDeleteLocal.length : deletedRemote.length,
      wipeLocal ? "local" : "remote",
      wipeLocal ? local.size : manifest.size,
    );
    // Keep everything. The kept local files now have no baseline entry, so the
    // NEXT pass re-uploads them and RESTORES the remote instead of wiping local.
    toDeleteLocal.length = 0;
    deletedRemote.length = 0;
  } else {
    for (const d of toDeleteLocal) { if (await trashFile(d.full, d.path)) deletedLocal++; }
  }

  // uploads (suppressed for pull-only / hydrate agents)
  let uploaded = 0;
  const reportRows = [];
  if (!PULL_ONLY) {
    for (const path of toUpload) {
      const loc = local.get(path);
      if (!loc) continue;
      const ct = guessType(path);
      const up = await uploadFile(path, loc.full, loc.size, ct);
      if (up) { uploaded++; newState.files[path] = { hash: up.hash, mtime: loc.mtime.toISOString() }; }
      reportRows.push({
        path,
        sizeBytes: String(loc.size),
        contentType: ct,
        lastModified: loc.mtime.toISOString(),
        syncState: up ? "synced" : loc.size > MAX_UPLOAD ? "lazy" : "pending",
        ...(up?.r2Key ? { r2Key: up.r2Key } : {}),
        ...(up?.hash ? { contentHash: up.hash } : {}),
      });
    }
    await report(reportRows, deletedRemote);
  }

  if (ENV_SYNC) await syncEnv(newState);
  newState.lastSyncAt = new Date().toISOString();
  await writeState(newState);

  const bits = [`↓${downloaded}`, `↑${uploaded}`];
  if (deletedLocal) bits.push(`deleted-local ${deletedLocal}`);
  if (deletedRemote.length && !PULL_ONLY) bits.push(`deleted-remote ${deletedRemote.length}`);
  if (conflicts) bits.push(`⚠ ${conflicts} conflict${conflicts > 1 ? "s" : ""}`);
  console.log(`[sync] ${bits.join("  ")}  |  ${local.size} local / ${manifest.size} remote`);
}

// ---- env-var sync (opt-in) ---------------------------------------------
function parseEnv(text) {
  const out = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (key.startsWith("export ")) key = key.slice(7).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (key) out.push({ key, value: val });
  }
  return out;
}
async function syncEnv(state) {
  const full = join(ROOT, ".env");
  let localContent = null;
  try { localContent = await readFile(full, "utf8"); } catch {}
  const localHash = localContent != null ? hashBuf(Buffer.from(localContent)) : null;
  const localChanged = localContent != null && state.env?.hash !== localHash;

  if (localChanged && !PULL_ONLY) {
    const parsed = parseEnv(localContent);
    if (parsed.length) {
      try {
        const r = await fetch(`${SERVER}/api/daemon/workspaces/${WORKSPACE}/env`, {
          method: "POST",
          headers: { ...AUTH, "Content-Type": "application/json" },
          body: JSON.stringify({ env: parsed }),
        });
        if (r.ok) { state.env = { hash: localHash }; console.log(`[env] pushed ${parsed.length} vars`); }
      } catch {}
    }
    return;
  }

  try {
    const r = await fetch(`${SERVER}/api/daemon/workspaces/${WORKSPACE}/env`, { headers: AUTH });
    if (!r.ok) return;
    const { env } = await r.json();
    if (!Array.isArray(env) || !env.length) return;
    const lines = env.map((e) => `${e.key}=${e.value}`).join("\n") + "\n";
    const newHash = hashBuf(Buffer.from(lines));
    if (localHash !== newHash) { await writeFile(full, lines); console.log(`[env] pulled ${env.length} vars → .env`); }
    state.env = { hash: newHash };
  } catch {}
}

// ---- drain pull jobs ----------------------------------------------------
async function drainJobs() {
  try {
    const r = await fetch(`${SERVER}/api/daemon/jobs?status=pending`, { headers: AUTH });
    if (!r.ok) return;
    const { jobs } = await r.json();
    for (const job of jobs || []) {
      const paths = Array.isArray(job?.payload?.paths) ? job.payload.paths : [];
      await fetch(`${SERVER}/api/daemon/jobs/${job.id}/ack`, {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "completed", completedFiles: paths }),
      });
    }
  } catch {}
}

async function loop() {
  const pending = await heartbeat();
  await syncOnce();
  if (pending > 0 && !PULL_ONLY) await drainJobs();
}

// Serialize sync passes: a trigger during an in-flight pass coalesces into a
// SINGLE trailing pass (syncOnce reconciles the whole tree, so one more catches
// everything). Both the poll timer and the fs.watch debounce call runSync().
let syncing = false, rerun = false;
async function runSync(reason) {
  if (syncing) { rerun = true; return; }
  syncing = true;
  try { await loop(); } catch (e) { console.error(`[sync] pass error (${reason}):`, e?.message || e); }
  finally { syncing = false; }
  if (rerun) { rerun = false; await runSync("coalesced"); }
}

// Real-time local→remote propagation. fs.watch only sees LOCAL events (never a
// remote edit), so the poll timer remains the sole mechanism for remote→local.
// recursive fs.watch works on macOS + Windows, not Linux — there we lean on a
// shorter poll floor instead (no per-dir watchers / inotify-limit risk).
const recursiveWatch = process.platform === "darwin" || process.platform === "win32";
function startWatcher() {
  let timer = null, watcher = null;
  const trigger = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { timer = null; runSync("watch"); }, 800); };
  try {
    watcher = watch(ROOT, { recursive: recursiveWatch, persistent: true }, (_t, filename) => {
      if (!filename) return trigger();
      const rel = String(filename).split(sep).join("/");
      if (isExcluded(rel, false) && isExcluded(rel, true)) return; // ignore node_modules/.next churn
      trigger();
    });
    watcher.on("error", (e) => console.error("[watch] error:", e?.message || e));
  } catch (e) {
    console.error(`[watch] could not start (${e?.message || e}); polling only.`);
    return () => {};
  }
  return () => { try { watcher?.close(); } catch {} if (timer) clearTimeout(timer); };
}

// ---- dispatch / main ----------------------------------------------------
// Lifecycle commands that don't need credentials:
if (WANT_STOP && !WANT_RESTART) { stopDaemon(); process.exit(0); }
if (WANT_STATUS) { statusDaemon(); /* exits */ }

if (!TOKEN || !SERVER || !WORKSPACE) {
  console.error(
    "Usage: node driftwork-agent.mjs --token dwk_xxx --server https://app --workspace <id> --path <dir>\n" +
    "  lifecycle: start | stop | status | restart | --install-hint\n" +
    "  flags: --once --interval <s> --env --kind machine|cloud-agent|ci --hydrate --pull-only",
  );
  process.exit(1);
}

if (WANT_HINT) { printInstallHint(); process.exit(0); }
if (WANT_RESTART) stopDaemon();
if ((WANT_DAEMON || WANT_RESTART) && !IS_CHILD) startDaemon(); // detaches + exits

// Foreground run (also the detached child's path).
console.log(
  `Driftwork agent v${AGENT_VERSION} on ${os.hostname()} [${KIND}]\n  → ${SERVER}\n  workspace ${WORKSPACE}\n  ${HYDRATE ? "hydrating" : PULL_ONLY ? "pull-only syncing" : "syncing"} ${ROOT}${ENV_SYNC ? "  (+ env vars)" : ""}\n`,
);
let closeWatcher = () => {};
process.on("SIGTERM", () => { closeWatcher(); process.exit(0); });
await runSync("startup");
if (HYDRATE) {
  console.log(`[hydrate] working dir materialized at ${ROOT} — exiting (no continuous sync).`);
  process.exit(0);
}
if (!ONCE) {
  // Poll floor: relaxed when fs.watch handles local latency; snappy on Linux
  // (where recursive watch is unavailable, so the poll is the local mechanism too).
  const pollMs = recursiveWatch ? Math.max(INTERVAL, 15000) : Math.min(INTERVAL, 5000);
  setInterval(() => runSync("poll"), pollMs); // catches REMOTE changes (+ safety floor)
  if (recursiveWatch && !PULL_ONLY) closeWatcher = startWatcher(); // instant local→remote
  const mode = recursiveWatch
    ? `fs.watch (local ~1s) + poll ${pollMs / 1000}s (remote)`
    : `poll every ${pollMs / 1000}s`;
  console.log(`Watching — ${mode}${PULL_ONLY ? " (pull-only)" : ""}. Ctrl-C to stop.`);
}
