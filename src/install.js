// Autostart entries, daemon process control (start / stop / running), npx →
// global promotion, and Codex MCP registration.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rpcHome } from './config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// `npx chatgpt-rpc setup` runs from npm's throwaway `_npx/<hash>/node_modules`
// cache, which npm can evict at any time. Everything that outlives the process
// (autostart entry, MCP registration) must point at a real install, so setup
// promotes an npx run to a global install first and repoints `activeRoot` there.
export const IS_NPX = /[\\/]_npx[\\/]/i.test(ROOT);
let activeRoot = ROOT;
export function activeInstallRoot() { return activeRoot; }
export function daemonScript() { return path.join(activeRoot, 'src', 'daemon.js'); }
export function binScript() { return path.join(activeRoot, 'bin', 'chatgpt-rpc.js'); }

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'ChatGPTRPC';
const LABEL = 'com.chatgpt-rpc.daemon';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function pidFile() { return path.join(rpcHome(), 'daemon.pid'); }
export function stopFile() { return path.join(rpcHome(), 'stop'); }

export function readPid() {
  try { return Number(fs.readFileSync(pidFile(), 'utf8').trim()) || null; } catch { return null; }
}
export function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export function daemonRunning() {
  const pid = readPid();
  return pid && alive(pid) ? pid : null;
}

// --- npx → global -----------------------------------------------------------

function npmSync(args, opts = {}) {
  // npm is npm.cmd on Windows, so it runs through the shell there. With
  // shell:true Node wants a single command line — an args array would trigger
  // DEP0190. Every caller passes plain tokens (no spaces), quoted anyway.
  const line = ['npm', ...args.map((a) => (process.platform === 'win32' ? winQuote(a) : a))].join(' ');
  return spawnSync(line, { encoding: 'utf8', windowsHide: true, shell: true, timeout: 120000, ...opts });
}

function globalNodeModules() {
  const r = npmSync(['root', '-g'], { timeout: 15000 });
  return r.status === 0 ? (r.stdout || '').trim() || null : null;
}

function globalInstalledVersion() {
  try {
    const root = globalNodeModules();
    if (!root) return null;
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'chatgpt-rpc', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch { return null; }
}

// Called by `setup` when running under npx: make sure the same version is
// installed globally and point activeRoot at that copy. No-op otherwise.
export function promoteNpxToGlobal() {
  if (!IS_NPX) return { ok: true, installed: false, root: activeRoot };
  const root = globalNodeModules();
  if (root && globalInstalledVersion() === VERSION) {
    activeRoot = path.join(root, 'chatgpt-rpc');
    return { ok: true, installed: false, root: activeRoot };
  }
  const r = npmSync(['install', '-g', `chatgpt-rpc@${VERSION}`]);
  const gRoot = globalNodeModules();
  const dir = gRoot ? path.join(gRoot, 'chatgpt-rpc') : null;
  const error = ((r.stderr || r.stdout || (r.error && r.error.message) || '') + '').trim().split('\n').slice(-2).join(' | ').slice(0, 240);
  if (r.error || r.status !== 0 || !dir || !fs.existsSync(path.join(dir, 'src', 'daemon.js'))) {
    return { ok: false, installed: false, root: activeRoot, error };
  }
  activeRoot = dir;
  return { ok: true, installed: true, root: activeRoot };
}

// --- Codex MCP registration ---------------------------------------------------

function winQuote(a) {
  return /[\s"&|<>^]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : String(a);
}

function runCodex(args) {
  const res = spawnSync('codex', args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (!(res.error && res.error.code === 'ENOENT' && process.platform === 'win32')) return res;
  // An npm-installed codex is a .cmd shim, which CreateProcess cannot run directly.
  const line = ['codex', ...args].map(winQuote).join(' ');
  return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
}

export function mcpInstalled() {
  const r = runCodex(['mcp', 'get', 'chatgpt-rpc']);
  return !r.error && r.status === 0;
}

// `codex mcp add chatgpt-rpc -- <node> <bin>/chatgpt-rpc.js mcp` (replaces any old entry).
// The entrypoint is the CLI bin + `mcp` subcommand — pointing Codex at src/mcp.js
// directly only loads the module and exits.
export function installMcp() {
  const probe = runCodex(['--version']);
  if (probe.error || probe.status !== 0) return { ok: false, reason: 'no-codex' };
  runCodex(['mcp', 'remove', 'chatgpt-rpc']);
  const command = process.execPath, args = [binScript(), 'mcp'];
  const r = runCodex(['mcp', 'add', 'chatgpt-rpc', '--', command, ...args]);
  if (r.error || r.status !== 0) {
    const detail = ((r.stderr || r.stdout || (r.error && r.error.message) || '') + '').trim().slice(-200);
    return { ok: false, reason: 'add-failed', detail, command, args };
  }
  return { ok: true, command, args };
}

export function removeMcp() {
  const r = runCodex(['mcp', 'remove', 'chatgpt-rpc']);
  return !r.error && r.status === 0;
}

// --- login autostart ------------------------------------------------------------

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function plistPath() { return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`); }
function systemdPath() { return path.join(os.homedir(), '.config', 'systemd', 'user', 'chatgpt-rpc.service'); }

// → the path/key written, or throws with a readable message.
export function installAutostart() {
  if (process.platform === 'win32') {
    const cmd = `"${process.execPath}" "${daemonScript()}"`;
    execFileSync('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', cmd, '/f'], { stdio: 'ignore' });
    return `${RUN_KEY}\\${RUN_VALUE}`;
  }
  if (process.platform === 'darwin') {
    const p = plistPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xmlEscape(process.execPath)}</string><string>${xmlEscape(daemonScript())}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
</dict></plist>
`);
    try { execFileSync('launchctl', ['unload', p], { stdio: 'ignore' }); } catch { /* not loaded yet */ }
    execFileSync('launchctl', ['load', '-w', p], { stdio: 'ignore' });
    return p;
  }
  const p = systemdPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `[Unit]
Description=chatgpt-rpc Discord Rich Presence
After=graphical-session.target

[Service]
Type=simple
ExecStart="${process.execPath}" "${daemonScript()}"
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`);
  try {
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    execFileSync('systemctl', ['--user', 'enable', '--now', 'chatgpt-rpc.service'], { stdio: 'ignore' });
  } catch { /* systemd may be absent; the unit file is still in place */ }
  return p;
}

export function removeAutostart() {
  if (process.platform === 'win32') {
    try {
      execFileSync('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], { stdio: 'ignore' });
      return true;
    } catch { return false; }
  }
  if (process.platform === 'darwin') {
    const p = plistPath();
    let had = false;
    try { execFileSync('launchctl', ['unload', '-w', p], { stdio: 'ignore' }); had = true; } catch { /* not loaded */ }
    try { fs.unlinkSync(p); had = true; } catch { /* absent */ }
    return had;
  }
  const p = systemdPath();
  let had = false;
  try { execFileSync('systemctl', ['--user', 'disable', '--now', 'chatgpt-rpc.service'], { stdio: 'ignore' }); had = true; } catch { /* not enabled */ }
  try { fs.unlinkSync(p); had = true; } catch { /* absent */ }
  try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch { /* no systemd */ }
  return had;
}

export function autostartInstalled() {
  if (process.platform === 'win32') {
    try { execFileSync('reg', ['query', RUN_KEY, '/v', RUN_VALUE], { stdio: 'ignore' }); return true; } catch { return false; }
  }
  if (process.platform === 'darwin') return fs.existsSync(plistPath());
  return fs.existsSync(systemdPath());
}

// --- daemon process -----------------------------------------------------------

export async function startDaemon({ waitMs = 5000 } = {}) {
  const running = daemonRunning();
  if (running) return { started: false, pid: running };
  fs.mkdirSync(rpcHome(), { recursive: true });
  try { fs.unlinkSync(stopFile()); } catch { /* no stale stop request */ }
  try { fs.unlinkSync(pidFile()); } catch { /* no stale pid */ }
  const child = spawn(process.execPath, [daemonScript()], { detached: true, stdio: 'ignore', windowsHide: true, cwd: rpcHome() });
  child.unref();
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(120);
    const pid = daemonRunning();
    if (pid && pid !== process.pid) return { started: true, pid };
  }
  return { started: false, pid: null };
}

async function waitForExit(pid, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await sleep(100);
  }
  return !alive(pid);
}

// Ask nicely (stop-file → daemon clears the Discord card and exits); force-kill
// only if it doesn't answer in time.
export async function stopDaemon({ waitMs = 7000 } = {}) {
  const pid = daemonRunning();
  if (!pid) {
    try { fs.unlinkSync(pidFile()); } catch { /* nothing to clean */ }
    return { stopped: false, pid: null };
  }
  try { fs.writeFileSync(stopFile(), String(process.pid)); } catch { /* fall through to kill */ }
  if (await waitForExit(pid, waitMs)) return { stopped: true, pid };
  try { process.kill(pid); } catch { /* already gone */ }
  if (await waitForExit(pid, 1500)) return { stopped: true, pid, forced: true };
  return { stopped: false, pid };
}
