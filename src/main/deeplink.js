// driftwork:// deep-link parsing. The website's "Connect" button can open
// driftwork://pair?token=…&workspace=…&server=…&env=1 to prefill the pairing
// window — no shell command, no copy-paste.
"use strict";

const { PROTOCOL } = require("../shared/constants");

function parseDeepLink(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== PROTOCOL + ":") return null;
    const p = u.searchParams;
    const env = p.get("env");
    return {
      token: p.get("token") || "",
      workspaceId: p.get("workspace") || p.get("workspaceId") || "",
      server: (p.get("server") || "").replace(/\/+$/, ""),
      env: env === "1" || env === "true",
    };
  } catch {
    return null;
  }
}

// On Windows a cold-start / second-instance deep link arrives as an argv entry.
function deepLinkFromArgv(argv) {
  const a = (argv || []).find((x) => typeof x === "string" && x.startsWith(PROTOCOL + "://"));
  return a ? parseDeepLink(a) : null;
}

module.exports = { parseDeepLink, deepLinkFromArgv };
