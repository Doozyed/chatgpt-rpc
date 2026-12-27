// Pure presence helpers for chatgpt-rpc: state → Discord activity, plus the
// write-pacing and reconnect helpers. No I/O here so everything is unit-testable.
// The pacing/reconnect helpers are adapted from rar-file/claude-rpc (MIT).

// --- formatting -------------------------------------------------------------

// "gpt-6.3-astra" → "GPT-6.3 Astra"; unknown shapes pass through unchanged.
export function prettyModel(model) {
  const s = String(model ?? '').trim();
  if (!s) return 'ChatGPT';
  const m = s.match(/^gpt[-_ ]?(\d[\w.]*)(?:[-_ ](.+))?$/i);
  if (!m) return s;
  const tail = m[2] ? ' ' + m[2].split(/[-_ ]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') : '';
  return `GPT-${m[1]}${tail}`;
}

// 812 → "812", 59320 → "59.3k", 424130880 → "424.1M"
export function fmtCompact(n) {
  if (n == null || !Number.isFinite(Number(n))) return null;
  const v = Number(n);
  if (v < 1000) return String(Math.round(v));
  if (v < 1e6) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  if (v < 1e9) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  return (v / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
}

// 8040000 → "2h 14m", 2700000 → "45m", negative → "<1m"
export function fmtDuration(ms) {
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return '<1m';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60), m = min % 60;
  if (h < 24) return m ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24), hh = h % 24;
  return hh ? `${d}d ${hh}h` : `${d}d`;
}

export function projectOf(cwd) {
  const s = String(cwd ?? '').replace(/[\\/]+$/, '');
  const base = s.split(/[\\/]/).filter(Boolean).pop();
  return base || null;
}

export function windowLabel(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return null;
  if (m === 300) return '5h';
  if (m === 10080) return 'week';
  if (m === 1440) return 'day';
  if (m >= 1440) return `${Math.round(m / 1440)}d`;
  if (m >= 60) return `${Math.round(m / 60)}h`;
  return `${m}m`;
}

// --- session state → status -------------------------------------------------

// What the turn is doing right now, from the last rollout event we applied.
export function statusOf(state) {
  if (!state || !state.active) return 'idle';
  const k = state.lastKind;
  if (k === 'task_started' || k === 'user' || k === 'reasoning') return 'thinking';
  return 'working';
}

export function toolLabel(state) {
  if (state && state.tool && state.tool.label) return state.tool.label;
  if (state && state.lastKind === 'final') return 'answering';
  if (state && state.lastKind === 'message') return 'responding';
  if (state && state.lastKind === 'compacting') return 'compacting context';
  return null;
}

const join = (parts) => parts.filter((p) => p != null && p !== '').join(' · ');

function contextPct(tokens) {
  if (!tokens || !(tokens.contextWindow > 0) || !(tokens.last > 0)) return null;
  return Math.min(100, Math.round((tokens.last / tokens.contextWindow) * 100));
}

function limitLeft(limit) {
  if (!limit || limit.usedPercent == null) return null;
  return Math.max(0, Math.min(100, Math.round(100 - limit.usedPercent)));
}

// Idle frames rotate every `rotationMs` so a resting card still has something to say.
export function idleFrames(state, cfg, now = Date.now()) {
  const privateMode = !!cfg.private;
  const project = privateMode ? 'ChatGPT' : (state.project || 'ChatGPT');
  const model = prettyModel(state.model);
  const effort = state.effort ? String(state.effort) : '';
  const tokens = state.tokens || {};
  const pct = contextPct(tokens);
  const frames = [];

  frames.push({
    details: `Idle in ${project}`,
    state: join([model, effort ? `${effort} effort` : null]),
    largeImageText: tokens.total ? `${fmtCompact(tokens.total)} tokens in this chat` : model,
  });

  const lim = state.limits;
  if (lim && (lim.primary || lim.secondary)) {
    const p = lim.primary, s = lim.secondary;
    const pLeft = limitLeft(p), sLeft = limitLeft(s);
    const pWin = p && windowLabel(p.windowMinutes), sWin = s && windowLabel(s.windowMinutes);
    const resetIn = (l) => (l && l.resetsAt ? fmtDuration(l.resetsAt * 1000 - now) : null);
    frames.push({
      details: pLeft != null ? `Usage · ${pLeft}% of ${pWin || '5h'} left` : 'Usage · plan limits',
      state: sLeft != null ? `${sWin || 'week'} ${sLeft}% left · resets ${resetIn(s) || '?'}` : `resets ${resetIn(p) || '?'}`,
      largeImageText: `Plan limits${lim.planType ? ` · ${lim.planType} plan` : ''}`,
    });
  }

  if (tokens.total) {
    frames.push({
      details: `This chat · ${fmtCompact(tokens.total)} tokens`,
      state: pct != null ? `${pct}% of ${fmtCompact(tokens.contextWindow)} context` : join([model, effort ? `${effort} effort` : null]),
      largeImageText: join([model, effort ? `${effort} effort` : null]),
    });
  }
  return frames;
}

// Build the Discord activity for the current state, or null when there is none.
export function buildActivity(state, cfg, now = Date.now()) {
  if (!state) return null;
  const status = statusOf(state);
  const privateMode = !!cfg.private;
  const project = privateMode ? 'ChatGPT' : (state.project || 'ChatGPT');
  const model = prettyModel(state.model);
  const effort = state.effort ? String(state.effort) : '';
  const images = cfg.images || {};
  const tokens = state.tokens || {};
  const pct = contextPct(tokens);

  const a = { name: cfg.appName || 'ChatGPT' };
  let largeText = '';

  if (status === 'working') {
    a.details = `Working in ${project}`;
    a.state = join([model, toolLabel(state) || 'working']);
    a.largeImageKey = images.working || images.idle;
    largeText = join([model, effort ? `${effort} effort` : null, pct != null ? `${pct}% context` : null]);
  } else if (status === 'thinking') {
    a.details = `Thinking in ${project}`;
    a.state = join([model, effort ? `${effort} reasoning` : null]);
    a.largeImageKey = images.thinking || images.idle;
    largeText = `Reasoning with ${model}`;
  } else {
    const frames = idleFrames(state, cfg, now);
    const rot = Math.max(1000, Number(cfg.rotationMs) || 12000);
    const since = state.turnCompletedAt || state.lastEventAt || now;
    const frame = frames.length > 1 ? frames[Math.floor(Math.max(0, now - since) / rot) % frames.length] : frames[0];
    a.details = frame.details;
    a.state = frame.state;
    a.largeImageKey = images.idle;
    largeText = frame.largeImageText;
  }
  if (largeText) a.largeImageText = largeText;

  const startedAt = state.turnStartedAt || state.sessionStartedAt;
  if (cfg.showElapsed !== false && Number.isFinite(startedAt) && startedAt > 0 && startedAt <= now) {
    a.startTimestamp = startedAt;
  }
  if (Array.isArray(cfg.buttons) && cfg.buttons.length) a.buttons = cfg.buttons.slice(0, 2);
  return a;
}

// --- Discord payload hygiene -------------------------------------------------

// Discord rejects a whole SET_ACTIVITY over one bad field (text under 2 chars,
// a button without an http(s) url, …). Clamp/drop field by field so one empty
// value can't blank the card. Lengths count code points so an emoji on the cut
// boundary isn't split into half a surrogate pair.
const TEXT_FIELDS = ['details', 'state', 'largeImageText', 'smallImageText'];
const IMAGE_FIELDS = ['largeImageKey', 'smallImageKey'];
const RPC_ACTIVITY_TYPES = new Set([0, 2, 3, 5]);
const clampCp = (s, n) => { const a = Array.from(String(s)); return a.length > n ? a.slice(0, n).join('') : String(s); };
const posInt = (n) => Number.isInteger(n) && n > 0;

export function sanitizeActivity(activity) {
  const a = { ...activity };
  if (a.name != null) {
    const n = clampCp(String(a.name).trim(), 128);
    if (Array.from(n).length < 2) delete a.name; else a.name = n;
  }
  for (const k of IMAGE_FIELDS) {
    if (a[k] == null) continue;
    const v = String(a[k]).trim();
    if (!v || v.length > 256) delete a[k]; else a[k] = v;
  }
  if (!a.smallImageKey) delete a.smallImageText;
  if (a.type != null && !RPC_ACTIVITY_TYPES.has(a.type)) delete a.type;
  if (a.startTimestamp != null && !posInt(a.startTimestamp)) delete a.startTimestamp;
  for (const k of TEXT_FIELDS) {
    if (a[k] == null) continue;
    const v = clampCp(String(a[k]).trim(), 128);
    if (Array.from(v).length < 2) delete a[k]; else a[k] = v;
  }
  if (Array.isArray(a.buttons)) {
    const b = a.buttons
      .map((x) => ({ label: clampCp(String(x?.label ?? '').trim(), 32), url: String(x?.url ?? '').trim() }))
      .filter((x) => x.label && /^https?:\/\/\S+$/i.test(x.url) && x.url.length <= 512)
      .slice(0, 2);
    if (b.length) a.buttons = b; else delete a.buttons;
  }
  return a;
}

// --- write pacing / reconnect ------------------------------------------------

// Discord hard-limits activity writes (~5 per 20s) and empties the presence if
// you push past it. 'skip' = identical to what's already on the wire, 'send' =
// write now, 'defer' = inside the gap or window cap, try again in waitMs.
export function throttleDecision({ hash, lastSentHash, lastSentAt, now, gapMs, flushPending = false, recentSends, windowMs, maxPerWindow, keepaliveMs = 0 }) {
  if (hash === lastSentHash) {
    const due = keepaliveMs > 0 && lastSentAt > 0 && now - lastSentAt >= keepaliveMs;
    if (!due) return { action: 'skip', waitMs: 0 };
  }
  let waitMs = Math.max(0, (lastSentAt || 0) + gapMs - now);
  if (maxPerWindow && windowMs && Array.isArray(recentSends)) {
    const inWindow = recentSends.filter((t) => t > now - windowMs);
    if (inWindow.length >= maxPerWindow) {
      const oldest = inWindow[inWindow.length - maxPerWindow];
      waitMs = Math.max(waitMs, oldest + windowMs - now);
    }
  }
  if (waitMs === 0 && !flushPending) return { action: 'send', waitMs: 0 };
  return { action: 'defer', waitMs };
}

// No socket at all (Discord closed) retries fast — a probe is cheap and people
// open Discord after the tool. A socket that answered then failed backs off.
export const RECONNECT_BASE_MS = 5_000;
export const RECONNECT_CAP_MS = 60_000;
export const RECONNECT_ABSENT_CAP_MS = 15_000;
export function reconnectPlan({ delayMs, absent, rand = Math.random() }) {
  const cap = absent ? RECONNECT_ABSENT_CAP_MS : RECONNECT_CAP_MS;
  const step = Math.min(cap, Math.max(RECONNECT_BASE_MS, delayMs || 0));
  return {
    waitMs: Math.round(step * (0.7 + rand * 0.6)),
    nextDelayMs: Math.min(cap, step * 2),
  };
}

export function activityErrorKind(e) {
  const code = e && e.code;
  if (code === 'ETIMEDOUT') return 'timeout';
  if (typeof code === 'number' && Number.isInteger(code)) return `discord:${code}`;
  if (typeof code === 'string' && /^E[A-Z_]{2,20}$/.test(code)) return code.toLowerCase();
  return 'other';
}
