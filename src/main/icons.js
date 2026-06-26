// Dependency-free icon factory. Draws the Driftwork status "ring" and the app
// tile as RGBA, then encodes a real PNG with Node's built-in zlib — so the app
// ships zero binary image assets and the tray icon is always present and
// status-colored. Matches the agent's zero-dependency ethos.
"use strict";

const zlib = require("node:zlib");
const { STATUS } = require("../shared/constants");

// nativeImage is required lazily (only the tray/app icons need it) so the pure
// PNG encoder below also runs under plain Node — e.g. scripts/gen-build-icon.js.
let _nativeImage = null;
function nativeImage() {
  if (!_nativeImage) _nativeImage = require("electron").nativeImage;
  return _nativeImage;
}

// Status → color (Driftwork green for healthy; cyan while working; red on error).
const COLOR = {
  [STATUS.OK]: "#3FB950",
  [STATUS.SYNCING]: "#7DD3FC",
  [STATUS.STARTING]: "#7DD3FC",
  [STATUS.ERROR]: "#F85149",
  [STATUS.AUTH_ERROR]: "#F85149",
  [STATUS.PAUSED]: "#8B99A6",
};

function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

// ── PNG encoder (8-bit RGBA, single IDAT) ──────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodePNG(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ── drawing ────────────────────────────────────────────────────────────────
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// A ring (annulus) with a 1px anti-aliased edge — the Driftwork "sync loop".
function ringRGBA(size, hex) {
  const { r, g, b } = hexToRgb(hex);
  const out = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const outer = size * 0.46;
  const inner = size * 0.24;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const a = clamp01(outer - d + 0.5) * clamp01(d - inner + 0.5);
      const i = (y * size + x) * 4;
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = Math.round(a * 255);
    }
  }
  return out;
}

// Rounded-square tile (dark) with the green ring — the app / window icon.
function tileRGBA(size, ringHex) {
  const bg = hexToRgb("#0C0F12");
  const ring = ringRGBA(size, ringHex);
  const out = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // rounded-rect coverage
      const dx = Math.max(radius - x, x - (size - 1 - radius), 0);
      const dy = Math.max(radius - y, y - (size - 1 - radius), 0);
      const dist = Math.hypot(dx, dy);
      const cov = clamp01(radius - dist + 0.5);
      const i = (y * size + x) * 4;
      // base tile
      out[i] = bg.r;
      out[i + 1] = bg.g;
      out[i + 2] = bg.b;
      out[i + 3] = Math.round(cov * 255);
      // composite the ring on top
      const ra = ring[i + 3] / 255;
      if (ra > 0) {
        out[i] = Math.round(out[i] * (1 - ra) + ring[i] * ra);
        out[i + 1] = Math.round(out[i + 1] * (1 - ra) + ring[i + 1] * ra);
        out[i + 2] = Math.round(out[i + 2] * (1 - ra) + ring[i + 2] * ra);
        out[i + 3] = Math.max(out[i + 3], ring[i + 3]);
      }
    }
  }
  return out;
}

// ── public API ───────────────────────────────────────────────────────────
function trayIcon(status) {
  const hex = COLOR[status] || COLOR[STATUS.OK];
  const img = nativeImage().createFromBuffer(encodePNG(16, 16, ringRGBA(16, hex)), { scaleFactor: 1 });
  img.addRepresentation({ scaleFactor: 2, buffer: encodePNG(32, 32, ringRGBA(32, hex)) });
  return img;
}

function appIcon(size = 256, status = STATUS.OK) {
  const hex = COLOR[status] || COLOR[STATUS.OK];
  return nativeImage().createFromBuffer(encodePNG(size, size, tileRGBA(size, hex)));
}

// Raw PNG buffer for the packaged build icon (scripts/gen-build-icon.js).
function appIconPNG(size = 256) {
  return encodePNG(size, size, tileRGBA(size, COLOR[STATUS.OK]));
}

module.exports = { trayIcon, appIcon, appIconPNG };
