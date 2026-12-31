// Regenerates assets/chatgpt-*.{png,gif}: the ChatGPT icons the Discord card uses.
// Dev-only; run `node scripts/make-icons.mjs`. Needs a Chromium-family browser
// (Edge ships with Windows 10/11) to rasterize SVG frames and nothing else.
// The blossom glyph is the OpenAI mark from Simple Icons (assets/openai.svg).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, '..', 'assets');
const GLYPH = readFileSync(join(assets, 'openai.svg'), 'utf8').match(/\sd="([^"]+)"/)[1];

const SIZE = 256;
const TILE = { x: 0, y: 0, w: 256, h: 256, rx: 0 }; // full-bleed: Discord and the site round the corners
const BG_DARK = '#1f2023';
const BG_GREEN = '#10a37f';

// The blossom centred on (cx, cy), `size` px wide (the glyph's viewBox is 24×24).
function blossom(cx, cy, size, fill, opacity = 1) {
  const s = size / 24;
  return `<path transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${s})" fill="${fill}" fill-opacity="${opacity}" d="${GLYPH}"/>`;
}
const tile = (bg) => `<rect x="${TILE.x}" y="${TILE.y}" width="${TILE.w}" height="${TILE.h}" rx="${TILE.rx}" fill="${bg}"/>`;
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${body}</svg>`;

// --- the state tiles (256 px) -----------------------------------------------
// Idle: the blossom breathes slowly while three "z" letters drift up and out.
const IDLE_FRAMES = 12;
const idle = Array.from({ length: IDLE_FRAMES }, (_, i) => {
  const size = 132 * (0.95 + 0.05 * Math.cos((2 * Math.PI * i) / IDLE_FRAMES));
  const zs = [0, 1].map((n) => {
    const t = (((i + n * (IDLE_FRAMES / 2)) % IDLE_FRAMES) / IDLE_FRAMES) / 0.75;
    if (t >= 1) return '';
    const opacity = t < 0.25 ? 0.6 : t < 0.7 ? 0.95 : 0.72;
    const x = (186 + 30 * t).toFixed(1), y = (92 - 46 * t).toFixed(1), fs = (16 + 11 * t).toFixed(1);
    return `<text x="${x}" y="${y}" font-family="Arial, Helvetica, sans-serif" font-size="${fs}" font-weight="700" text-anchor="middle" fill="#d9dade" fill-opacity="${opacity}">z</text>`;
  }).join('');
  return svg(`${tile(BG_DARK)}${blossom(128, 128, size, '#94959b')}${zs}`);
});

const THINK_FRAMES = 6;
const thinking = Array.from({ length: THINK_FRAMES }, (_, i) => {
  const dots = [0, 1, 2].map((d) => {
    const phase = (i + d * 2) % THINK_FRAMES; // one dot leads, the others follow
    const opacity = phase === 0 ? 1 : phase === 1 ? 0.72 : phase === 2 ? 0.48 : 0.3;
    return `<circle cx="${128 + (d - 1) * 46}" cy="197" r="13" fill="#ffffff" fill-opacity="${opacity}"/>`;
  }).join('');
  return svg(`${tile(BG_DARK)}${blossom(128, 102, 108, '#ffffff')}${dots}`);
});

const WORK_FRAMES = 12;
const working = Array.from({ length: WORK_FRAMES }, (_, i) => {
  const size = 136 * (0.955 + 0.045 * Math.sin((2 * Math.PI * i) / WORK_FRAMES));
  return svg(`${tile(BG_GREEN)}${blossom(128, 128, size, '#ffffff')}`);
});

// --- rasterize every frame in one headless browser shot -------------------
function findBrowser() {
  const env = process.env;
  const list = [
    env.CHATGPT_RPC_BROWSER,
    join(env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    join(env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
    join(env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    join(env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    join(env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
  ].filter(Boolean);
  const hit = list.find((p) => existsSync(p));
  if (!hit) throw new Error('No Chrome/Edge found; set CHATGPT_RPC_BROWSER to one.');
  return hit;
}

function shoot(svgs, size = SIZE) {
  const dir = mkdtempSync(join(tmpdir(), 'chatgpt-rpc-icons-'));
  try {
    const width = size * svgs.length;
    const html = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}.f{position:absolute;top:0;left:0}</style>` +
      svgs.map((s, i) => `<div class="f" style="transform:translateX(${i * size}px)">${s}</div>`).join('');
    writeFileSync(join(dir, 'sheet.html'), html);
    const out = join(dir, 'sheet.png');
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
      '--default-background-color=00000000', '--force-device-scale-factor=1', `--user-data-dir=${join(dir, 'profile')}`,
      `--window-size=${width},${size}`, `--screenshot=${out}`, 'file:///' + join(dir, 'sheet.html').replace(/\\/g, '/')];
    const errFile = join(dir, 'err.log');
    const fd = openSync(errFile, 'w');
    const res = spawnSync(findBrowser(), args, { stdio: ['ignore', fd, fd], timeout: 60_000, windowsHide: true });
    closeSync(fd);
    if (!existsSync(out)) throw new Error('browser produced no screenshot: ' + (readFileSync(errFile, 'utf8').slice(-300) || res.error?.message));
    const img = decodePng(readFileSync(out));
    if (img.width !== width || img.height !== size) throw new Error(`sheet is ${img.width}x${img.height}, wanted ${width}x${size}`);
    return svgs.map((_, i) => crop(img, i * size, 0, size, size));
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

// --- PNG in/out -------------------------------------------------------------
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, width = 0, height = 0, depth = 0, type = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), name = buf.toString('ascii', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (name === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; type = data[9]; if (data[12]) throw new Error('interlaced PNG'); }
    else if (name === 'IDAT') idat.push(data);
    else if (name === 'IEND') break;
    off += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  if (depth !== 8 || !channels) throw new Error(`unsupported PNG (depth ${depth}, type ${type})`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0, b = prev[x], c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      row[x] = v & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4, i = x * channels;
      if (channels === 4) { out[o] = row[i]; out[o + 1] = row[i + 1]; out[o + 2] = row[i + 2]; out[o + 3] = row[i + 3]; }
      else if (channels === 3) { out[o] = row[i]; out[o + 1] = row[i + 1]; out[o + 2] = row[i + 2]; out[o + 3] = 255; }
      else if (channels === 2) { out[o] = out[o + 1] = out[o + 2] = row[i]; out[o + 3] = row[i + 1]; }
      else { out[o] = out[o + 1] = out[o + 2] = row[i]; out[o + 3] = 255; }
    }
    prev = row;
  }
  return { width, height, data: out };
}
function crop(img, x0, y0, w, h) {
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) img.data.copy(data, y * w * 4, ((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4);
  return { width: w, height: h, data };
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, 'ascii'); data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodePng({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// --- GIF out (two-colour ramp + 1-bit transparency) -------------------------
function toIndices(img, bg) {
  // index 0 = transparent, indices 1..64 = 64-step ramp from bg to white
  const [br, bgc, bb] = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
  const span = (255 - br) + (255 - bgc) + (255 - bb);
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) {
    const o = i * 4;
    if (img.data[o + 3] < 128) { out[i] = 0; continue; }
    const t = ((img.data[o] - br) + (img.data[o + 1] - bgc) + (img.data[o + 2] - bb)) / span;
    out[i] = 1 + Math.max(0, Math.min(63, Math.round(t * 63)));
  }
  return out;
}
function rampPalette(bg) {
  const c = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
  return Array.from({ length: 64 }, (_, i) => c.map((v) => Math.round(v + ((255 - v) * i) / 63)));
}
function lzw(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize, eoiCode = clearCode + 1;
  const bytes = [];
  let acc = 0, accBits = 0, codeSize = minCodeSize + 1, next = eoiCode + 1;
  const dict = new Map();
  const emit = (code, size) => {
    acc |= code << accBits; accBits += size;
    while (accBits >= 8) { bytes.push(acc & 255); acc >>= 8; accBits -= 8; }
  };
  emit(clearCode, codeSize);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i], key = (prefix << 8) | k, hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix, codeSize);
    if (next === 4096) {
      emit(clearCode, codeSize); dict.clear(); next = eoiCode + 1; codeSize = minCodeSize + 1;
    } else {
      dict.set(key, next++);
      // The decoder is one code behind the encoder, so the wider code word only
      // starts once the slot just assigned no longer fits the old width.
      if (next > (1 << codeSize) && codeSize < 12) codeSize++;
    }
    prefix = k;
  }
  emit(prefix, codeSize); emit(eoiCode, codeSize);
  if (accBits > 0) bytes.push(acc & 255);
  const blocks = [];
  for (let i = 0; i < bytes.length; i += 255) { const part = bytes.slice(i, i + 255); blocks.push(part.length, ...part); }
  blocks.push(0);
  return Buffer.from(blocks);
}
function encodeGif({ width, height, palette, frames, delayCs }) {
  // index 0 is the transparent colour; the ramp palette starts at index 1.
  let bits = 1; while ((1 << bits) < palette.length + 1) bits++;
  const sizeN = bits - 1;
  const table = Array.from({ length: 1 << bits }, (_, i) => (i === 0 ? [0, 0, 0] : palette[i - 1] || [0, 0, 0]));
  const minCodeSize = Math.max(2, bits);
  const out = [Buffer.from('GIF89a', 'ascii')];
  const lsd = Buffer.alloc(7); lsd.writeUInt16LE(width, 0); lsd.writeUInt16LE(height, 2); lsd[4] = 0xf0 | sizeN; out.push(lsd);
  out.push(Buffer.from(table.flat()));
  out.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00]));
  for (const px of frames) {
    const gce = Buffer.alloc(8); gce[0] = 0x21; gce[1] = 0xf9; gce[2] = 4; gce[3] = 0x05; gce.writeUInt16LE(delayCs, 4); gce[6] = 0; out.push(gce);
    const desc = Buffer.alloc(10); desc[0] = 0x2c; desc.writeUInt16LE(0, 1); desc.writeUInt16LE(0, 3); desc.writeUInt16LE(width, 5); desc.writeUInt16LE(height, 7); out.push(desc);
    out.push(Buffer.from([minCodeSize]), lzw(px, minCodeSize));
  }
  out.push(Buffer.from([0x3b]));
  return Buffer.concat(out);
}

// --- build ------------------------------------------------------------------
const idleFrames = shoot(idle);
const sheet = shoot([...thinking, ...working]);
const thinkFrames = sheet.slice(0, THINK_FRAMES);
const workFrames = sheet.slice(THINK_FRAMES, THINK_FRAMES + WORK_FRAMES);

writeFileSync(join(assets, 'chatgpt-idle.png'), encodePng(idleFrames[0]));
writeFileSync(join(assets, 'chatgpt-idle.gif'), encodeGif({
  width: SIZE, height: SIZE, palette: rampPalette(BG_DARK),
  frames: idleFrames.map((f) => toIndices(f, BG_DARK)), delayCs: 16,
}));
writeFileSync(join(assets, 'chatgpt-thinking.gif'), encodeGif({
  width: SIZE, height: SIZE, palette: rampPalette(BG_DARK),
  frames: thinkFrames.map((f) => toIndices(f, BG_DARK)), delayCs: 15,
}));
writeFileSync(join(assets, 'chatgpt-working.gif'), encodeGif({
  width: SIZE, height: SIZE, palette: rampPalette(BG_GREEN),
  frames: workFrames.map((f) => toIndices(f, BG_GREEN)), delayCs: 11,
}));
for (const f of ['chatgpt-idle.png', 'chatgpt-idle.gif', 'chatgpt-thinking.gif', 'chatgpt-working.gif']) console.log(f, readFileSync(join(assets, f)).length, 'bytes');

// --- Discord application icon (512 px, full-bleed) ----------------------------
// This is the icon next to your name in Discord voice chats and anywhere Discord
// shows the app behind the activity. It comes from the Discord application (the
// clientId in config.json), not from the card's images.* URLs.
const APP_SIZE = 512;
const APP_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="${APP_SIZE}" height="${APP_SIZE}" viewBox="0 0 ${APP_SIZE} ${APP_SIZE}"><rect width="${APP_SIZE}" height="${APP_SIZE}" fill="${BG_GREEN}"/>${blossom(256, 256, 292, '#ffffff')}</svg>`;
const appIcon = shoot([APP_ICON], APP_SIZE)[0];
writeFileSync(join(assets, 'chatgpt-app-icon.png'), encodePng(appIcon));
console.log('chatgpt-app-icon.png', readFileSync(join(assets, 'chatgpt-app-icon.png')).length, 'bytes');
