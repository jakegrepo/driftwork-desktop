// Writes build/icon.png (used by electron-builder when packaging). Runs under
// plain Node — appIconPNG only needs zlib, not Electron's nativeImage.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { appIconPNG } = require("../src/main/icons");

const out = path.join(__dirname, "..", "build", "icon.png");
fs.mkdirSync(path.dirname(out), { recursive: true }); // build/ is gitignored → absent on a fresh CI checkout
fs.writeFileSync(out, appIconPNG(512));
console.log("wrote " + out);
