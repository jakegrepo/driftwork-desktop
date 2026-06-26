// Start-at-login via Electron's native login-item API (registry Run key on
// Windows, LoginItems on macOS). No external dependency.
"use strict";

const { app } = require("electron");

function setOpenAtLogin(enabled) {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, openAsHidden: true });
  } catch (e) {
    console.error("[autolaunch] set failed:", e.message);
  }
}

function getOpenAtLogin() {
  try {
    return !!app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
}

module.exports = { setOpenAtLogin, getOpenAtLogin };
