// chatgpt-rpc command line: setup / start / stop / restart / status / preview /
// private / doctor / uninstall. No dependencies.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { loadConfig, ensureConfigFile, updateConfig, configPath, rpcHome } from './config.js';
import { buildActivity, sanitizeActivity, prettyModel } from './presence.js';
import { codexHome, currentSession, listRollouts } from './codex.js';
import { candidatePaths } from './discord-ipc.js';
import {
  installAutostart, removeAutostart, autostartInstalled, startDaemon, stopDaemon, daemonRunning, VERSION,
  IS_NPX, promoteNpxToGlobal, installMcp, removeMcp, mcpInstalled, binScript,
} from './install.js';

const HELP = `chatgpt-rpc ${VERSION} — Discord Rich Presence for ChatGPT (desktop app) and Codex CLI

Usage: chatgpt-rpc <command>

  setup            Install (globally when run via npx), write config, add autostart,
                   register the MCP server with Codex, start the daemon
  start            Start the daemon
  stop             Stop the daemon and clear the Discord card
  restart          Stop, then start
  status           Show daemon, Discord and live session state
  preview          Print the card that would be sent right now
  private [on|off] Hide project names on the card
  mcp              Run the chatgpt-rpc MCP server on stdio (Codex starts this for you)
  doctor           Check everything the daemon needs
  uninstall        Stop the daemon, remove autostart and the Codex MCP entry
                   (--purge deletes config/logs too)
  version          Print the version
  help             Show this help
`;

const ok = (s) => `[ok]   ${s}`;
const warn = (s) => `[warn] ${s}`;
const fail = (s) => `[fail] ${s}`;

function statePath() { return path.join(rpcHome(), 'state.json'); }

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function probeDiscord(timeoutMs = 400) {
  return Promise.all(candidatePaths().map((p) => new Promise((resolve) => {
    const s = net.createConnection(p);
    const t = setTimeout(() => { s.destroy(); resolve(false); }, timeoutMs);
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.once('error', () => { clearTimeout(t); resolve(false); });
  }))).then((r) => r.some(Boolean));
}

// --- commands ---------------------------------------------------------------

async function cmdSetup(args) {
  const noAutostart = args.includes('--no-autostart');
  // Under `npx` the code we're running from lives in npm's evictable cache —
  // promote to a real global install first so autostart and the MCP entry survive.
  if (IS_NPX) {
    const promo = promoteNpxToGlobal();
    if (!promo.ok) {
      console.log(fail(`could not install globally${promo.error ? ` (${promo.error})` : ''}`));
      console.log('       run this once, then you are set: npm install -g chatgpt-rpc && chatgpt-rpc setup');
      process.exitCode = 1;
      return;
    }
    console.log(`installed  chatgpt-rpc@${VERSION} (npm global)${promo.installed ? '' : ' — already present'}`);
  }
  const cfgFile = ensureConfigFile();
  console.log(`config     ${cfgFile.path}${cfgFile.created ? ' (created)' : ''}`);
  console.log(`codex dir  ${codexHome()}`);
  if (noAutostart) {
    console.log('autostart  skipped (--no-autostart)');
  } else {
    try {
      console.log(`autostart  ${installAutostart()}`);
    } catch (e) {
      console.log(`autostart  could not be installed (${e.message}); run "chatgpt-rpc start" yourself`);
    }
  }
  const mcp = installMcp();
  if (mcp.ok) {
    console.log('mcp        chatgpt-rpc registered with Codex (check: codex mcp list)');
  } else if (mcp.reason === 'no-codex') {
    console.log('mcp        skipped — codex CLI not found on PATH');
  } else {
    console.log('mcp        could not register with Codex; add it by hand:');
    console.log(`           codex mcp add chatgpt-rpc -- "${process.execPath}" "${binScript()}" mcp`);
  }
  if (daemonRunning()) await stopDaemon(); // restart so it runs from the install we just settled on
  const res = await startDaemon();
  console.log(res.pid ? `daemon     ${res.started ? 'started' : 'already running'} (pid ${res.pid})` : 'daemon     failed to start — check ~/.chatgpt-rpc/daemon.log');
  console.log('');
  console.log('Open the ChatGPT desktop app (or run codex). While a chat is working, thinking');
  console.log('or idle, your Discord profile shows "Playing ChatGPT". Codex can now call the');
  console.log('chatgpt-rpc MCP tools (plan limits, current session, recent threads, lifetime stats).');
  console.log('');
  console.log('  chatgpt-rpc status    what the card says right now');
  console.log('  chatgpt-rpc private   hide project names');
  console.log('  chatgpt-rpc doctor    if something looks off');
}

async function cmdStart() {
  const res = await startDaemon();
  if (!res.pid) {
    console.log(fail('daemon did not start; see ' + path.join(rpcHome(), 'daemon.log')));
    process.exitCode = 1;
    return;
  }
  console.log(res.started ? ok(`daemon started (pid ${res.pid})`) : ok(`daemon already running (pid ${res.pid})`));
}

async function cmdStop() {
  const res = await stopDaemon();
  if (!res.pid) { console.log(ok('daemon was not running')); return; }
  if (res.stopped) console.log(ok(`daemon stopped (pid ${res.pid})${res.forced ? ' — forced, card may need a moment to clear' : ', Discord card cleared'}`));
  else { console.log(fail(`could not stop pid ${res.pid}`)); process.exitCode = 1; }
}

async function cmdRestart() {
  await stopDaemon();
  await cmdStart();
}

function cmdStatus() {
  const pid = daemonRunning();
  console.log(`daemon     ${pid ? `running (pid ${pid})` : 'not running'}`);
  const snap = pid ? readJson(statePath()) : null;
  if (!pid) return;
  if (!snap || snap.pid !== pid) { console.log('state      no snapshot yet (daemon just started?)'); return; }
  console.log(`discord    ${snap.connected ? `connected as ${snap.discordUser || '?'}` : 'not connected (is Discord desktop running?)'}`);
  if (snap.session) {
    const s = snap.session;
    const bits = [s.active ? 'active' : 'idle', s.project && `project ${s.project}`, s.model && prettyModel(s.model), s.effort && `${s.effort} effort`, s.tool].filter(Boolean);
    console.log(`session    ${bits.join(' · ')}`);
  } else {
    console.log('session    no active ChatGPT/Codex session in the last window');
  }
  if (snap.activity) {
    console.log(`card       ${snap.activity.details || ''} — ${snap.activity.state || ''}`);
    console.log(`image      ${snap.activity.largeImageKey || '-'}`);
  } else {
    console.log('card       (cleared)');
  }
  console.log(`updated    ${new Date(snap.updatedAt).toLocaleTimeString()}`);
}

async function cmdPreview() {
  const { config, error } = loadConfig();
  if (error) console.log(warn(`config.json: ${error}`));
  const pick = await currentSession({ staleMin: config.staleMin });
  if (!pick) { console.log('No active ChatGPT/Codex session in the last ' + (config.staleMin || 10) + ' minutes.'); return; }
  const activity = sanitizeActivity(buildActivity(pick.state, config, Date.now()));
  console.log(JSON.stringify(activity, null, 2));
}

function cmdPrivate(args) {
  const arg = (args[0] || '').toLowerCase();
  const { config } = loadConfig();
  if (!arg) {
    console.log(`private is ${config.private ? 'on — project names hidden' : 'off — project names shown'}`);
    return;
  }
  if (arg !== 'on' && arg !== 'off') { console.log('usage: chatgpt-rpc private [on|off]'); process.exitCode = 1; return; }
  updateConfig({ private: arg === 'on' });
  console.log(arg === 'on' ? ok('private on — project names hidden from the card') : ok('private off — project names shown again'));
}

async function cmdDoctor() {
  const { config, error, exists } = loadConfig();
  let bad = 0;
  const report = (line) => { console.log(line); if (line.startsWith('[fail]')) bad++; };

  const major = Number(process.versions.node.split('.')[0]);
  report(major >= 18 ? ok(`node ${process.version}`) : fail(`node ${process.version} (need 18 or newer)`));

  const autostartHow = process.platform === 'win32' ? 'Registry Run key' : process.platform === 'darwin' ? 'LaunchAgent' : 'systemd user unit';
  report(ok(`platform ${process.platform} ${process.arch} (autostart: ${autostartHow})`));

  if (!exists) report(warn(`config: ${configPath()} does not exist yet (defaults are in use; run setup)`));
  else if (error) report(fail(`config: ${configPath()} is not valid JSON (${error}) — defaults are in use`));
  else report(ok(`config: ${configPath()}`));

  const home = codexHome();
  const recent = fs.existsSync(home) ? listRollouts(home, { maxAgeMs: 24 * 3600_000 }) : [];
  if (!fs.existsSync(home)) report(fail(`codex dir: ${home} not found (is the ChatGPT desktop app or Codex CLI installed?)`));
  else if (!recent.length) report(warn(`codex dir: ${home} — no sessions written in the last 24h (start a chat to test)`));
  else report(ok(`codex dir: ${home} — ${recent.length} session file(s) in the last 24h, newest ${path.basename(recent[0].path)} (${Math.round((Date.now() - recent[0].mtimeMs) / 60000)}m ago)`));

  const discord = await probeDiscord();
  report(discord ? ok('discord: desktop client IPC reachable') : warn('discord: desktop client not reachable (open Discord desktop; the browser version cannot show Rich Presence)'));

  const pid = daemonRunning();
  report(pid ? ok(`daemon: running (pid ${pid})`) : warn('daemon: not running (run "chatgpt-rpc start")'));

  let auto = false;
  try { auto = autostartInstalled(); } catch { auto = false; }
  report(auto ? ok('autostart: installed') : warn('autostart: not installed (run "chatgpt-rpc setup")'));

  let mcp = false;
  try { mcp = mcpInstalled(); } catch { mcp = false; }
  report(mcp ? ok('mcp: chatgpt-rpc registered with Codex (codex mcp get chatgpt-rpc)') : warn('mcp: not registered with Codex (run "chatgpt-rpc setup")'));

  report(ok(`client id: ${config.clientId} (app name shown: "${config.appName}")`));
  report(ok(`images: idle=${config.images.idle}`));
  report(ok(`        thinking=${config.images.thinking}`));
  report(ok(`        working=${config.images.working}`));

  if (bad) process.exitCode = 1;
}

async function cmdUninstall(args) {
  const res = await stopDaemon();
  console.log(res.pid ? ok(`daemon stopped (pid ${res.pid})`) : ok('daemon was not running'));
  let removed = false;
  try { removed = removeAutostart(); } catch { removed = false; }
  console.log(removed ? ok('autostart removed') : ok('autostart was not installed'));
  let mcpRemoved = false;
  try { mcpRemoved = removeMcp(); } catch { mcpRemoved = false; }
  console.log(mcpRemoved ? ok('mcp entry removed from Codex') : ok('mcp entry not present (or codex not installed)'));
  if (args.includes('--purge')) {
    try { fs.rmSync(rpcHome(), { recursive: true, force: true }); console.log(ok(`deleted ${rpcHome()}`)); } catch (e) { console.log(warn(`could not delete ${rpcHome()}: ${e.message}`)); }
  } else {
    console.log(`kept ${rpcHome()} (config, logs, state) — pass --purge to delete it`);
  }
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'setup': return cmdSetup(rest);
    case 'start': return cmdStart();
    case 'stop': return cmdStop();
    case 'restart': return cmdRestart();
    case 'status': return cmdStatus();
    case 'preview': return cmdPreview();
    case 'private': return cmdPrivate(rest);
    case 'mcp': {
      const { runMcpServer } = await import('./mcp.js');
      runMcpServer();
      return;
    }
    case 'doctor': return cmdDoctor();
    case 'uninstall': return cmdUninstall(rest);
    case 'version': case '--version': case '-v': console.log(VERSION); return;
    case 'help': case '--help': case '-h': console.log(HELP); return;
    default:
      console.log(`unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
