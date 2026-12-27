// `chatgpt-rpc mcp` — a tiny stdio MCP server (newline-delimited JSON-RPC, no
// SDK) so ChatGPT/Codex can answer questions about your own usage mid-chat:
// "how much of my 5h limit is left?", "what am I working on?".
// `setup` registers it with Codex:
//   codex mcp add chatgpt-rpc -- <node> <path>/src/mcp.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexHome, listRollouts, readRollout, currentSession } from './codex.js';
import { prettyModel, fmtCompact, fmtDuration, windowLabel, statusOf, toolLabel, projectOf } from './presence.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MCP_VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;

export function fmtAgo(ms, now = Date.now()) {
  if (!ms) return 'unknown';
  const d = Math.max(0, now - ms);
  return d < 60_000 ? 'just now' : `${fmtDuration(d)} ago`;
}

function limitSummary(limits) {
  const part = (w) => {
    if (!w || w.usedPercent == null) return null;
    const left = Math.max(0, Math.min(100, Math.round(100 - w.usedPercent)));
    return `${windowLabel(w.windowMinutes) || 'window'} ${left}% left`;
  };
  return [part(limits.primary), part(limits.secondary)].filter(Boolean).join(' · ');
}

function windowDetail(label, w, now) {
  if (!w || w.usedPercent == null) return null;
  const used = Math.round(w.usedPercent), left = Math.max(0, 100 - used);
  let resets = 'reset time unknown';
  if (w.resetsAt) {
    const at = new Date(w.resetsAt * 1000);
    const rel = w.resetsAt * 1000 - now;
    resets = `resets ${at.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${rel > 0 ? ` (in ${fmtDuration(rel)})` : ' (passed — refreshes on next use)'}`;
  }
  return `${label}: ${used}% used, ${left}% left — ${resets}`;
}

// --- default data sources (injectable for tests) ----------------------------

// Latest plan limits found in any recent rollout (they are stamped on token_count events).
export async function planSnapshot({ home = codexHome(), now = Date.now() } = {}) {
  const files = listRollouts(home, { maxAgeMs: 60 * 86400_000, now });
  for (const f of files.slice(0, 5)) {
    let rec;
    try { rec = await readRollout(f.path, undefined); } catch { continue; }
    if (rec && rec.state && rec.state.limits) {
      return { limits: rec.state.limits, at: rec.state.lastEventAt, project: rec.state.project };
    }
  }
  return null;
}

// Thread titles + timestamps from ~/.codex/session_index.jsonl (cheap, no rollout reads).
export function recentThreads({ home = codexHome(), limit = 10 } = {}) {
  let raw;
  try { raw = fs.readFileSync(path.join(home, 'session_index.jsonl'), 'utf8'); } catch { return []; }
  const byId = new Map();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || !o.id) continue;
    const at = Date.parse(o.updated_at) || 0;
    const prev = byId.get(o.id);
    if (!prev || at > prev.updatedAt) byId.set(o.id, { id: o.id, name: String(o.thread_name || o.name || '(untitled)'), updatedAt: at });
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

// All-time totals from ~/.codex/state_5.sqlite's threads table (needs Node >= 22.5 for node:sqlite).
export async function lifetimeStats({ home = codexHome(), now = Date.now() } = {}) {
  const dbPath = path.join(home, 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return { unavailable: 'node:sqlite' }; }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const total = db.prepare("select count(*) threads, coalesce(sum(tokens_used),0) tokens, count(distinct date(updated_at, 'unixepoch', 'localtime')) days, min(created_at) first from threads").get();
    const d = new Date(now);
    const dayStart = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000);
    const today = db.prepare('select count(*) threads, coalesce(sum(tokens_used),0) tokens from threads where updated_at >= ?').get(dayStart);
    const week = db.prepare('select count(*) threads, coalesce(sum(tokens_used),0) tokens from threads where updated_at >= ?').get(dayStart - 6 * 86400);
    const projects = db.prepare("select coalesce(cwd,'') cwd, count(*) threads, coalesce(sum(tokens_used),0) tokens from threads group by cwd order by tokens desc limit 6").all();
    const models = db.prepare("select coalesce(model,'unknown') model, count(*) threads, coalesce(sum(tokens_used),0) tokens from threads group by model order by tokens desc limit 6").all();
    return { total, today, week, projects, models };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

export const defaultDeps = {
  now: () => Date.now(),
  currentSession: (opts) => currentSession(opts),
  planSnapshot: () => planSnapshot(),
  recentThreads: (limit) => recentThreads({ limit }),
  lifetimeStats: () => lifetimeStats(),
};

// --- tools -------------------------------------------------------------------

export const TOOLS = {
  get_current_session: {
    description: 'What ChatGPT / Codex is doing on this computer right now: status (thinking, working or idle), model, reasoning effort, project, current tool, tokens in the chat, context fill, plan limits and when it last changed. Reads the same local session files as the Discord card.',
    async handler(_args, deps) {
      const now = deps.now();
      const pick = await deps.currentSession({ staleMin: 10, now });
      if (!pick) return 'No ChatGPT/Codex session activity in the last 10 minutes (no live card). Check get_plan_usage or get_recent_threads instead.';
      const s = pick.state;
      const status = statusOf(s);
      const tool = status === 'working' ? toolLabel(s) : null;
      const t = s.tokens || {};
      const pct = t.contextWindow > 0 && t.last > 0 ? Math.min(100, Math.round((t.last / t.contextWindow) * 100)) : null;
      const lines = [
        `Status:  ${status}${tool ? ` — ${tool}` : ''}`,
        `Model:   ${prettyModel(s.model)}${s.effort ? ` · ${s.effort} effort` : ''}`,
        `Project: ${s.project || 'unknown'}${s.originator ? ` (${s.originator})` : ''}`,
      ];
      if (t.total != null) lines.push(`Chat:    ${fmtCompact(t.total)} tokens${pct != null ? `, ${pct}% of ${fmtCompact(t.contextWindow)} context` : ''}`);
      if (s.limits) lines.push(`Limits:  ${limitSummary(s.limits)}`);
      lines.push(`Updated: ${fmtAgo(s.lastEventAt, now)}`);
      return lines.join('\n');
    },
  },

  get_plan_usage: {
    description: 'Latest ChatGPT plan limits seen on this computer: 5-hour and weekly usage percentages, reset times, plan type, and how fresh the numbers are. Answers "how much of my limit is left?".',
    async handler(_args, deps) {
      const snap = await deps.planSnapshot();
      if (!snap) return 'No plan usage recorded in your local ChatGPT/Codex session files yet. Open the ChatGPT desktop app or run codex, send one message, then ask again.';
      const now = deps.now();
      const lines = [];
      if (snap.limits.planType) lines.push(`Plan: ${snap.limits.planType}`);
      const a = windowDetail(windowLabel(snap.limits.primary && snap.limits.primary.windowMinutes) || '5-hour window', snap.limits.primary, now);
      const b = windowDetail('Weekly window', snap.limits.secondary, now);
      if (a) lines.push(a);
      if (b) lines.push(b);
      lines.push(`Recorded: ${fmtAgo(snap.at, now)}${snap.project ? ` · project ${snap.project}` : ''}`);
      return lines.join('\n');
    },
  },

  get_recent_threads: {
    description: 'The most recent ChatGPT/Codex threads on this computer: name and how long ago each was updated.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many threads to return (default 10).' } },
      additionalProperties: false,
    },
    async handler(args, deps) {
      const limit = Math.min(50, Math.max(1, Number(args && args.limit) || 10));
      const rows = await deps.recentThreads(limit);
      if (!rows.length) return 'No threads recorded yet (~/.codex/session_index.jsonl is empty or missing).';
      const now = deps.now();
      return rows.map((r, i) => `${i + 1}. ${r.name} — ${fmtAgo(r.updatedAt, now)}`).join('\n');
    },
  },

  get_lifetime_stats: {
    description: 'All-time ChatGPT/Codex totals from local state: threads, tokens (including cached input), active days, today and last-7-days activity, top projects and model split.',
    async handler(_args, deps) {
      const s = await deps.lifetimeStats();
      if (!s) return 'No lifetime stats available (state_5.sqlite not found, unreadable, or an older Codex schema without a threads table).';
      if (s.unavailable) return 'Lifetime stats need Node.js 22.5 or newer (node:sqlite) to read ~/.codex/state_5.sqlite.';
      const projects = s.projects
        .map((p) => ({ name: projectOf(p.cwd) || '(no project)', tokens: p.tokens, threads: p.threads }))
        .filter((p, i, all) => all.findIndex((q) => q.name === p.name) === i)
        .slice(0, 5)
        .map((p) => `${p.name} ${fmtCompact(p.tokens)} (${p.threads})`);
      const models = s.models.map((m) => `${prettyModel(m.model)} ${fmtCompact(m.tokens)} (${m.threads})`);
      const lines = [
        `Threads:     ${s.total.threads} across ${s.total.days} active day(s)${s.total.first ? ` since ${new Date(s.total.first * 1000).toLocaleDateString()}` : ''}`,
        `Tokens:      ${fmtCompact(s.total.tokens)} all-time (includes cached input)`,
        `Today:       ${s.today.threads} thread(s), ${fmtCompact(s.today.tokens)} tokens`,
        `Last 7 days: ${s.week.threads} thread(s), ${fmtCompact(s.week.tokens)} tokens`,
      ];
      if (projects.length) lines.push(`Top projects: ${projects.join(', ')}`);
      if (models.length) lines.push(`Models:      ${models.join(', ')}`);
      return lines.join('\n');
    },
  },
};

export function toolList() {
  return Object.entries(TOOLS).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: t.inputSchema || { type: 'object', properties: {}, additionalProperties: false },
  }));
}

// --- JSON-RPC ------------------------------------------------------------------

const DEFAULT_PROTOCOL = '2024-11-05';
const SUPPORTED_PROTOCOLS = new Set([DEFAULT_PROTOCOL, '2025-03-26', '2025-06-18']);
const SERVER_INSTRUCTIONS = 'Tools for the user\'s own ChatGPT/Codex activity on this computer: live session, plan limits, recent threads and lifetime totals. All data is read locally.';

// Returns a function (msg → response | null). Pure apart from the handlers.
export function createHandler({ deps = {} } = {}) {
  const d = { ...defaultDeps, ...deps };
  return async function handle(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const replyErr = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (method === 'initialize') {
      const requested = params && params.protocolVersion;
      return reply({
        protocolVersion: SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'chatgpt-rpc', version: MCP_VERSION },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    if (method === 'tools/list') return reply({ tools: toolList() });
    if (method === 'tools/call') {
      const name = params && params.name;
      if (!name) return replyErr(-32602, 'missing tool name');
      if (!TOOLS[name]) return replyErr(-32602, `unknown tool: ${name}`);
      try {
        const text = await TOOLS[name].handler((params && params.arguments) || {}, d);
        return reply({ content: [{ type: 'text', text }], isError: false });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    if (method === 'ping') return reply({});
    if (id !== undefined) return replyErr(-32601, `method not found: ${method}`);
    return null;
  };
}

export function runMcpServer({ input = process.stdin, output = process.stdout, deps } = {}) {
  const live = input === process.stdin;
  const handle = createHandler({ deps });
  const send = (msg) => output.write(JSON.stringify(msg) + '\n');
  let buf = '';
  const MAX_BUF = 4 * 1024 * 1024;
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      Promise.resolve(handle(msg))
        .then((res) => { if (res) send(res); })
        .catch((e) => process.stderr.write(`chatgpt-rpc mcp handler error: ${e.message}\n`));
    }
    if (buf.length > MAX_BUF) { process.stderr.write(`chatgpt-rpc mcp: dropping oversized line\n`); buf = ''; }
  });
  input.on('end', () => { if (live) process.exit(0); });
  input.on('error', () => { if (live) process.exit(0); });
  if (live) process.stderr.write(`chatgpt-rpc MCP server v${MCP_VERSION} ready (stdio)\n`);
}

// `node src/mcp.js` works on its own too (the CLI's `mcp` command and `bin/chatgpt-rpc.js mcp` go through runMcpServer directly).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runMcpServer();
