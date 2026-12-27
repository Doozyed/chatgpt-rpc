// Autostart entries and daemon process control (start / stop / running).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rpcHome } from './config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const daemonPath = path.join(here, 'daemon.js');
export const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;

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

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function plistPath() { return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`); }
function systemdPath() { return path.join(os.homedir(), '.config', 'systemd', 'user', 'chatgpt-rpc.service'); }

// → the path/key written, or throws with a readable message.
export function installAutostart() {
  if (process.platform === 'win32') {
    const cmd = `"${process.execPath}" "${daemonPath}"`;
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
  <key>ProgramArguments</key><array><string>${xmlEscape(process.execPath)}</string><string>${xmlEscape(daemonPath)}</string></array>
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
ExecStart="${process.execPath}" "${daemonPath}"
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

export async function startDaemon({ waitMs = 5000 } = {}) {
  const running = daemonRunning();
  if (running) return { started: false, pid: running };
  fs.mkdirSync(rpcHome(), { recursive: true });
  try { fs.unlinkSync(stopFile()); } catch { /* no stale stop request */ }
  try { fs.unlinkSync(pidFile()); } catch { /* no stale pid */ }
  const child = spawn(process.execPath, [daemonPath], { detached: true, stdio: 'ignore', windowsHide: true, cwd: rpcHome() });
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
