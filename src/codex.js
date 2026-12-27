// Reads what ChatGPT (desktop app) and Codex CLI are doing, straight from the
// rollout files they already write under ~/.codex/sessions/YYYY/MM/DD/.
//
// A rollout is JSONL: session_meta once, then per turn a task_started, a stream
// of item_completed / token_count events, and a task_complete. There are no
// hooks to install — we tail the live file and read the last turn boundary.
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { projectOf } from './presence.js';

export const TAIL_BYTES = 256 * 1024; // first look at a file: last 256 KB
const ANCHOR_MAX_BYTES = 8 * 1024 * 1024; // ...growing back to the last turn boundary
const DELTA_MAX_BYTES = 2 * 1024 * 1024; // more than this appended between polls → re-anchor
const TASK_BOUNDARY = /"type":"(task_started|task_complete|turn_aborted)"/;

export function codexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

// Rollout files touched within maxAgeMs, newest first. Only the sessions/ tree.
export function listRollouts(home, { maxAgeMs = 15 * 60_000, now = Date.now() } = {}) {
  const root = path.join(home, 'sessions');
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) walk(p, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (now - st.mtimeMs <= maxAgeMs) out.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function readRange(file, start, end) {
  const len = Math.max(0, end - start);
  if (!len) return '';
  const buf = Buffer.alloc(len);
  const fh = await fsp.open(file, 'r');
  try { await fh.read(buf, 0, len, start); } finally { await fh.close(); }
  return buf.toString('utf8');
}

// First line of a rollout is session_meta (~20 KB). Returns the bits we show.
export async function readMeta(file) {
  try {
    const head = await readRange(file, 0, 128 * 1024);
    const nl = head.indexOf('\n');
    const o = JSON.parse(nl >= 0 ? head.slice(0, nl) : head);
    const p = o && typeof o.payload === 'object' && o.payload ? o.payload : {};
    const startedAt = Date.parse(p.timestamp || o.timestamp);
    return {
      sessionId: p.session_id || p.id || null,
      cwd: p.cwd || null,
      project: projectOf(p.cwd) || null,
      originator: p.originator || null,
      threadSource: p.thread_source ?? null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
    };
  } catch {
    return null;
  }
}

// Subagent and guardian-review threads are noise on a profile card.
export function isUserThread(meta) {
  const src = meta && meta.threadSource;
  return src !== 'subagent' && src !== 'guardian_review';
}

export function createState(meta = {}) {
  return {
    sessionId: meta.sessionId || null,
    cwd: meta.cwd || null,
    project: meta.project || projectOf(meta.cwd) || null,
    originator: meta.originator || null,
    sessionStartedAt: meta.startedAt || null,
    model: null,
    effort: null,
    active: false,
    turnStartedAt: null,
    turnCompletedAt: null,
    lastKind: null,
    tool: null,
    lastEventAt: meta.startedAt || null,
    lastMessage: null,
    tokens: { total: null, last: null, contextWindow: null },
    limits: null,
  };
}

function commandName(command) {
  const first = Array.isArray(command) ? command[0] : typeof command === 'string' ? command.trim().split(/\s+/)[0] : null;
  if (!first) return null;
  const base = String(first).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '');
  return base ? base.toLowerCase() : null;
}

function firstText(content) {
  if (!Array.isArray(content)) return null;
  for (const c of content) {
    if (c && typeof c === 'object') {
      const t = c.text ?? c.Text;
      if (typeof t === 'string' && t.trim()) return t.trim();
    }
  }
  return null;
}

function applyItem(state, item) {
  if (!item || typeof item !== 'object') return;
  switch (item.type) {
    case 'Reasoning':
      state.lastKind = 'reasoning'; state.tool = null;
      break;
    case 'UserMessage':
      state.lastKind = 'user'; state.tool = null;
      break;
    case 'AgentMessage': {
      state.lastKind = item.phase === 'final' ? 'final' : 'message';
      state.tool = null;
      const text = firstText(item.content);
      if (text) state.lastMessage = text.slice(0, 140);
      break;
    }
    case 'McpToolCall': {
      state.lastKind = 'tool';
      const label = [item.server, item.tool].filter(Boolean).join(' · ');
      state.tool = { kind: 'mcp', label: label || 'calling a tool' };
      break;
    }
    case 'CommandExecution': {
      state.lastKind = 'tool';
      const name = commandName(item.command);
      state.tool = { kind: 'command', label: name ? `running ${name}` : 'running a command' };
      break;
    }
    case 'FileChange':
      state.lastKind = 'tool'; state.tool = { kind: 'file', label: 'editing files' };
      break;
    case 'ImageView':
      state.lastKind = 'tool'; state.tool = { kind: 'image', label: 'looking at an image' };
      break;
    case 'Extension':
      state.lastKind = 'tool'; state.tool = { kind: 'extension', label: item.name ? `using ${item.name}` : 'using an extension' };
      break;
    case 'ContextCompaction':
      state.lastKind = 'compacting'; state.tool = null;
      break;
    default:
      if (item.type) { state.lastKind = 'tool'; state.tool = { kind: 'other', label: String(item.type) }; }
  }
}

function applyEventMsg(state, p, ts) {
  switch (p.type) {
    case 'task_started': {
      state.active = true;
      const started = Number(p.started_at);
      state.turnStartedAt = Number.isFinite(started) && started > 0 ? started * 1000 : ts;
      state.turnCompletedAt = null;
      state.lastKind = 'task_started';
      state.tool = null;
      break;
    }
    case 'task_complete': {
      state.active = false;
      state.turnCompletedAt = ts;
      state.lastKind = 'task_complete';
      state.tool = null;
      if (typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) state.lastMessage = p.last_agent_message.trim().slice(0, 140);
      break;
    }
    case 'turn_aborted': {
      state.active = false;
      state.turnCompletedAt = ts;
      state.lastKind = 'aborted';
      state.tool = null;
      break;
    }
    case 'item_completed':
      applyItem(state, p.item);
      break;
    case 'token_count': {
      const info = p.info || {};
      const total = info.total_token_usage, last = info.last_token_usage;
      if (total && Number.isFinite(Number(total.total_tokens))) state.tokens.total = Number(total.total_tokens);
      if (last && Number.isFinite(Number(last.total_tokens))) state.tokens.last = Number(last.total_tokens);
      if (Number.isFinite(Number(info.model_context_window)) && Number(info.model_context_window) > 0) state.tokens.contextWindow = Number(info.model_context_window);
      const rl = p.rate_limits;
      if (rl && typeof rl === 'object') {
        const norm = (w) => (w && w.used_percent != null
          ? { usedPercent: Number(w.used_percent), windowMinutes: Number(w.window_minutes) || null, resetsAt: Number(w.resets_at) || null }
          : null);
        const primary = norm(rl.primary), secondary = norm(rl.secondary);
        if (primary || secondary) state.limits = { primary, secondary, planType: rl.plan_type || null };
      }
      break;
    }
    default:
      break;
  }
}

function applyResponseItem(state, p) {
  switch (p.type) {
    case 'reasoning':
      state.lastKind = 'reasoning'; state.tool = null;
      break;
    case 'custom_tool_call': {
      state.lastKind = 'tool';
      const name = typeof p.name === 'string' ? p.name : '';
      state.tool = { kind: 'exec', label: !name || name === 'exec' ? 'running tools' : `running ${name}` };
      break;
    }
    case 'function_call': {
      state.lastKind = 'tool';
      const name = typeof p.name === 'string' ? p.name : '';
      state.tool = { kind: 'call', label: name === 'wait' ? 'waiting on tools' : name ? `calling ${name}` : 'calling a tool' };
      break;
    }
    case 'message': {
      if (p.role === 'assistant') {
        state.lastKind = p.phase === 'final' ? 'final' : 'message';
        state.tool = null;
        const text = firstText(p.content);
        if (text) state.lastMessage = text.slice(0, 140);
      }
      break;
    }
    default:
      break;
  }
}

// Apply one parsed rollout line to the state. Unknown/irrelevant lines are ignored.
export function applyEvent(state, o) {
  if (!o || typeof o !== 'object') return state;
  const p = o.payload && typeof o.payload === 'object' ? o.payload : {};
  const ts = Number.isFinite(Date.parse(o.timestamp)) ? Date.parse(o.timestamp) : state.lastEventAt || Date.now();
  switch (o.type) {
    case 'session_meta': {
      if (p.cwd) { state.cwd = p.cwd; state.project = projectOf(p.cwd) || state.project; }
      if (p.session_id || p.id) state.sessionId = p.session_id || p.id;
      if (p.originator) state.originator = p.originator;
      const st = Date.parse(p.timestamp || o.timestamp);
      if (Number.isFinite(st)) state.sessionStartedAt = st;
      break;
    }
    case 'turn_context': {
      if (typeof p.model === 'string' && p.model) state.model = p.model;
      if (typeof p.effort === 'string' && p.effort) state.effort = p.effort;
      if (p.cwd) { state.cwd = p.cwd; state.project = projectOf(p.cwd) || state.project; }
      break;
    }
    case 'token_usage_record':
      if (typeof p.model === 'string' && p.model) state.model = p.model;
      break;
    case 'event_msg':
      applyEventMsg(state, p, ts);
      break;
    case 'response_item':
      applyResponseItem(state, p);
      break;
    default:
      break;
  }
  state.lastEventAt = ts;
  return state;
}

export function parseEvents(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line || line[0] !== '{') continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object') out.push(o);
    } catch { /* partial line or corrupt record: skip */ }
  }
  return out;
}

// Text from (at most) the last turn boundary in the file to EOF, plus the byte
// offset just past its last complete line. Reads backwards in TAIL_BYTES steps
// so a 1 GB rollout costs one small read when the boundary is nearby.
async function readTurnTail(file, size) {
  let want = TAIL_BYTES;
  for (;;) {
    const start = Math.max(0, size - want);
    const raw = await readRange(file, start, size);
    let skip = 0;
    if (start > 0) {
      const nl = raw.indexOf('\n');
      if (nl < 0) {
        // This chunk is a single partial line; widen to catch real lines.
        if (start === 0 || want >= ANCHOR_MAX_BYTES) return { text: '', consumedTo: start };
        want = Math.min(want * 4, ANCHOR_MAX_BYTES);
        continue;
      }
      skip = nl + 1;
    }
    const text = raw.slice(skip);
    const base = start + Buffer.byteLength(raw.slice(0, skip), 'utf8');
    const lastNl = text.lastIndexOf('\n');
    // Never advance past a half-written trailing line: the rest of it is read next poll.
    const consumedTo = lastNl >= 0 ? base + Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8') : base;
    if (TASK_BOUNDARY.test(text) || start === 0 || want >= ANCHOR_MAX_BYTES) return { text, consumedTo };
    want = Math.min(want * 4, ANCHOR_MAX_BYTES);
  }
}

// Read (or incrementally update) the state of one rollout file.
// `cached` is the previous return value for the same path, or undefined.
export async function readRollout(file, cached) {
  let st;
  try { st = await fsp.stat(file); } catch { return null; }
  const size = st.size;
  if (cached && cached.state && cached.size === size) return { ...cached, mtimeMs: st.mtimeMs };

  let state, consumedTo, meta = cached?.meta;
  if (cached && cached.state && size > cached.size) {
    state = structuredClone(cached.state);
    const delta = size - cached.size;
    if (delta <= DELTA_MAX_BYTES) {
      const text = await readRange(file, cached.size, size);
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) return { ...cached, mtimeMs: st.mtimeMs }; // only a half-written line so far
      const complete = text.slice(0, lastNl + 1);
      for (const ev of parseEvents(complete)) applyEvent(state, ev);
      consumedTo = cached.size + Buffer.byteLength(complete, 'utf8');
    } else {
      meta = (await readMeta(file)) || meta;
      state = createState(meta || {});
      const tail = await readTurnTail(file, size);
      for (const ev of parseEvents(tail.text)) applyEvent(state, ev);
      consumedTo = tail.consumedTo;
    }
  } else {
    meta = (await readMeta(file)) || meta;
    state = createState(meta || {});
    const tail = await readTurnTail(file, size);
    for (const ev of parseEvents(tail.text)) applyEvent(state, ev);
    consumedTo = tail.consumedTo;
  }
  return { size: consumedTo, state, meta, mtimeMs: st.mtimeMs };
}

// Choose the card to show: the freshest busy (mid-turn) user thread wins,
// otherwise whichever fresh thread was touched last. Stale → null.
export function pickSession(entries, { now = Date.now(), staleMs = 10 * 60_000 } = {}) {
  const fresh = (entries || []).filter((e) => e && e.state && now - e.mtimeMs <= staleMs);
  if (!fresh.length) return null;
  const busy = fresh
    .filter((e) => e.state.active)
    .sort((a, b) => (b.state.lastEventAt || 0) - (a.state.lastEventAt || 0) || b.mtimeMs - a.mtimeMs);
  if (busy.length) return busy[0];
  return [...fresh].sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
}

// One-shot discovery for `status`, `preview` and the MCP server: the thread the
// Discord card would show right now, or null when nothing is fresh.
export async function currentSession({ staleMin = 10, now = Date.now(), home = codexHome() } = {}) {
  const staleMs = Math.max(1, Number(staleMin) || 10) * 60_000;
  const files = listRollouts(home, { maxAgeMs: staleMs, now });
  const entries = [];
  for (const f of files) {
    let rec;
    try { rec = await readRollout(f.path, undefined); } catch { continue; }
    if (!rec) continue;
    if (rec.meta && !isUserThread(rec.meta)) continue;
    entries.push({ path: f.path, mtimeMs: rec.mtimeMs, state: rec.state });
  }
  return pickSession(entries, { now, staleMs });
}
