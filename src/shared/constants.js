// Shared constants for both the main process and the preload bridge (CommonJS).
"use strict";

// Default Driftwork backend. Paired workspaces override this with whatever
// server their connect command points at.
const DEFAULT_SERVER = "https://velra-driftwork-701179.vercel.app";

// Custom URL scheme registered by the app, so the website can deep-link a
// prefilled pairing (driftwork://pair?token=…&workspace=…&server=…&env=1).
const PROTOCOL = "driftwork";

// Per-workspace agent status the supervisor derives from the agent's output.
const STATUS = {
  STARTING: "starting",
  SYNCING: "syncing",
  OK: "ok",
  ERROR: "error",
  AUTH_ERROR: "auth-error",
  PAUSED: "paused",
};

module.exports = { DEFAULT_SERVER, PROTOCOL, STATUS };
