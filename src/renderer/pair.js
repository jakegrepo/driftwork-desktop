// Pairing window logic. Parses a pasted connect command into credentials, runs
// a folder picker + live token check, and submits — all via the preload bridge.
"use strict";

const $ = (id) => document.getElementById(id);
const els = {
  paste: $("paste"),
  parsed: $("parsed"),
  folder: $("folder"),
  browse: $("browse"),
  server: $("server"),
  workspace: $("workspace"),
  token: $("token"),
  env: $("env"),
  msg: $("msg"),
  cancel: $("cancel"),
  connect: $("connect"),
};

els.server.value = window.driftwork.defaultServer;

function parseCommand(text) {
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

function applyParsed(p) {
  if (p.token) els.token.value = p.token;
  if (p.workspaceId) els.workspace.value = p.workspaceId;
  if (p.server) els.server.value = p.server;
  if (p.env) els.env.checked = true;
  const bits = [];
  if (p.token) bits.push("token ✓");
  if (p.workspaceId) bits.push("workspace ✓");
  if (p.server) bits.push("server ✓");
  if (p.env) bits.push("--env ✓");
  els.parsed.textContent = bits.length ? "Found: " + bits.join("  ·  ") : "";
  validate();
}

function validate() {
  const ok = els.folder.value && els.token.value && els.server.value && els.workspace.value;
  els.connect.disabled = !ok;
  return ok;
}

function setMsg(text, kind) {
  els.msg.textContent = text || "";
  els.msg.className = "msg" + (kind ? " " + kind : "");
}

els.paste.addEventListener("input", () => applyParsed(parseCommand(els.paste.value)));
[els.server, els.workspace, els.token].forEach((el) => el.addEventListener("input", validate));

els.browse.addEventListener("click", async () => {
  const dir = await window.driftwork.pickFolder();
  if (dir) {
    els.folder.value = dir;
    validate();
  }
});

els.cancel.addEventListener("click", () => window.close());

els.connect.addEventListener("click", async () => {
  if (!validate()) return;
  const payload = {
    folder: els.folder.value,
    token: els.token.value.trim(),
    server: els.server.value.trim().replace(/\/+$/, ""),
    workspaceId: els.workspace.value.trim(),
    env: els.env.checked,
  };
  els.connect.disabled = true;
  setMsg("Checking token…");
  const test = await window.driftwork.test(payload);
  if (!test.ok) {
    setMsg(test.error || "Token check failed.", "err");
    els.connect.disabled = false;
    return;
  }
  setMsg("Connecting…", "ok");
  const res = await window.driftwork.submit(payload);
  if (!res.ok) {
    setMsg(res.error || "Could not connect.", "err");
    els.connect.disabled = false;
  }
  // On success the main process closes this window.
});

// Deep-link / second-instance prefill.
window.driftwork.onPrefill((data) => {
  if (!data) return;
  applyParsed(data);
  setMsg("Prefilled from your dashboard — choose a folder to finish.", "ok");
});
