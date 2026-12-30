// Defaults and config file handling. Config lives in ~/.chatgpt-rpc/config.json
// (override the folder with CHATGPT_RPC_HOME). Everything is optional: missing
// keys fall back to DEFAULT_CONFIG.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// The ChatGPT icon art lives in the project repo; swap these for your own URLs
// (or Discord application asset keys) if you host your own copy.
export const ICONS_BASE = 'https://raw.githubusercontent.com/Doozyed/chatgpt-rpc/main/assets';

export const DEFAULT_CONFIG = {
  // Application ID used for the local Discord RPC handshake. This is the
  // chatgpt-rpc Discord application (icon: the ChatGPT blossom), so the badge
  // Discord shows next to your name in voice chats is a ChatGPT icon. The
  // activity's `name` (appName) is what Discord prints after "Playing".
  clientId: '1586851435625320598',
  appName: 'ChatGPT',
  // Hide project folder names on the card.
  private: false,
  showElapsed: true,
  pollMs: 2000,
  // Clear the card once no session has written anything for this many minutes.
  staleMin: 10,
  // Discord drops the whole presence if SET_ACTIVITY is pushed past ~5 writes
  // per 20s. Leave these alone unless you know why you are changing them.
  minWriteGapMs: 4000,
  maxWritesPerWindow: 4,
  writeWindowMs: 20000,
  // Re-send an unchanged card after this many seconds of write silence; 0 = off.
  keepaliveSec: 60,
  // Idle cards cycle through the info frames at this interval.
  rotationMs: 12000,
  buttons: [{ label: 'Open ChatGPT →', url: 'https://chatgpt.com' }],
  images: {
    idle: `${ICONS_BASE}/chatgpt-idle.gif`,
    thinking: `${ICONS_BASE}/chatgpt-thinking.gif`,
    working: `${ICONS_BASE}/chatgpt-working.gif`,
  },
};

export function rpcHome(env = process.env) {
  return env.CHATGPT_RPC_HOME || path.join(os.homedir(), '.chatgpt-rpc');
}
export function configPath(env = process.env) {
  return path.join(rpcHome(env), 'config.json');
}

export function mergeConfig(user = {}) {
  const u = user && typeof user === 'object' && !Array.isArray(user) ? user : {};
  return {
    ...DEFAULT_CONFIG,
    ...u,
    images: { ...DEFAULT_CONFIG.images, ...(u.images && typeof u.images === 'object' ? u.images : {}) },
    buttons: Array.isArray(u.buttons) ? u.buttons : DEFAULT_CONFIG.buttons,
  };
}

// → { config, error, exists }. A broken config file falls back to defaults and
// reports the parse error rather than taking the daemon down.
export function loadConfig(env = process.env) {
  const p = configPath(env);
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    return { config: mergeConfig({}), error: e.code === 'ENOENT' ? null : e.message, exists: e.code !== 'ENOENT' };
  }
  try {
    return { config: mergeConfig(JSON.parse(raw)), error: null, exists: true };
  } catch (e) {
    return { config: mergeConfig({}), error: e.message, exists: true };
  }
}

export function ensureConfigFile(env = process.env) {
  const p = configPath(env);
  if (fs.existsSync(p)) return { path: p, created: false };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
  return { path: p, created: true };
}

// Shallow-merge `patch` into the user's file (keeps any keys we don't know about).
export function updateConfig(patch, env = process.env) {
  const p = configPath(env);
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* missing or broken: start clean */ }
  const next = { ...raw, ...patch };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(next, null, 2) + '\n');
  return next;
}
