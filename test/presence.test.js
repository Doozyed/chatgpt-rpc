import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  prettyModel, fmtCompact, fmtDuration, projectOf, windowLabel, statusOf, toolLabel,
  idleFrames, buildActivity, sanitizeActivity, throttleDecision, reconnectPlan,
} from '../src/presence.js';

const CFG = {
  appName: 'ChatGPT',
  private: false,
  showElapsed: true,
  rotationMs: 12000,
  buttons: [{ label: 'Open ChatGPT →', url: 'https://chatgpt.com' }],
  images: { idle: 'https://x/idle.png', thinking: 'https://x/thinking.gif', working: 'https://x/working.gif' },
};

const T = Date.UTC(2026, 11, 27, 6, 20, 10);
const baseState = (over = {}) => ({
  project: 'ROBLOX', model: 'gpt-6.3-astra', effort: 'xhigh',
  active: true, lastKind: 'task_started', tool: null,
  turnStartedAt: T - 60_000, turnCompletedAt: null, lastEventAt: T, sessionStartedAt: T - 3_600_000,
  tokens: { total: 424130880, last: 59320, contextWindow: 258400 },
  limits: {
    primary: { usedPercent: 96, windowMinutes: 300, resetsAt: Math.floor((T + 2 * 3600_000) / 1000) },
    secondary: { usedPercent: 15, windowMinutes: 10080, resetsAt: Math.floor((T + 3 * 86400_000) / 1000) },
    planType: 'team',
  },
  ...over,
});

test('prettyModel humanizes gpt slugs', () => {
  assert.equal(prettyModel('gpt-6.3-astra'), 'GPT-6.3 Astra');
  assert.equal(prettyModel('gpt-5-codex'), 'GPT-5 Codex');
  assert.equal(prettyModel('o3'), 'o3');
  assert.equal(prettyModel(''), 'ChatGPT');
  assert.equal(prettyModel(null), 'ChatGPT');
});

test('fmtCompact and fmtDuration', () => {
  assert.equal(fmtCompact(812), '812');
  assert.equal(fmtCompact(59320), '59.3k');
  assert.equal(fmtCompact(424130880), '424.1M');
  assert.equal(fmtCompact(1500000000), '1.5B');
  assert.equal(fmtCompact(null), null);
  assert.equal(fmtDuration(0), '<1m');
  assert.equal(fmtDuration(45 * 60000), '45m');
  assert.equal(fmtDuration(134 * 60000), '2h 14m');
  assert.equal(fmtDuration(72 * 3600000), '3d');
});

test('projectOf handles windows and posix paths', () => {
  assert.equal(projectOf('C:\\Users\\x\\Documents\\ChatGPT\\ROBLOX'), 'ROBLOX');
  assert.equal(projectOf('C:\\Users\\x\\Documents\\ChatGPT\\ROBLOX\\'), 'ROBLOX');
  assert.equal(projectOf('/home/x/work/app'), 'app');
  assert.equal(projectOf(''), null);
  assert.equal(projectOf(null), null);
});

test('windowLabel names the common plan windows', () => {
  assert.equal(windowLabel(300), '5h');
  assert.equal(windowLabel(10080), 'week');
  assert.equal(windowLabel(1440), 'day');
  assert.equal(windowLabel(90), '2h');
  assert.equal(windowLabel(45), '45m');
  assert.equal(windowLabel(null), null);
});

test('statusOf maps rollout state to thinking / working / idle', () => {
  assert.equal(statusOf(null), 'idle');
  assert.equal(statusOf(baseState({ active: false })), 'idle');
  assert.equal(statusOf(baseState({ lastKind: 'task_started' })), 'thinking');
  assert.equal(statusOf(baseState({ lastKind: 'reasoning' })), 'thinking');
  assert.equal(statusOf(baseState({ lastKind: 'user' })), 'thinking');
  assert.equal(statusOf(baseState({ lastKind: 'tool', tool: { kind: 'mcp', label: 'Roblox_Studio · multi_edit' } })), 'working');
  assert.equal(statusOf(baseState({ lastKind: 'message' })), 'working');
  assert.equal(statusOf(baseState({ lastKind: 'final' })), 'working');
  assert.equal(toolLabel(baseState({ lastKind: 'final', tool: null })), 'answering');
  assert.equal(toolLabel(baseState({ lastKind: 'tool', tool: { label: 'running pwsh' } })), 'running pwsh');
});

test('buildActivity: thinking frame', () => {
  const a = buildActivity(baseState({ active: true, lastKind: 'reasoning' }), CFG, T);
  assert.equal(a.name, 'ChatGPT');
  assert.equal(a.details, 'Thinking in ROBLOX');
  assert.equal(a.state, 'GPT-6.3 Astra · xhigh reasoning');
  assert.equal(a.largeImageKey, 'https://x/thinking.gif');
  assert.equal(a.largeImageText, 'Reasoning with GPT-6.3 Astra');
  assert.equal(a.startTimestamp, T - 60_000);
  assert.deepEqual(a.buttons, CFG.buttons);
});

test('buildActivity: working frame shows the tool and context fill', () => {
  const s = baseState({ active: true, lastKind: 'tool', tool: { kind: 'mcp', label: 'Roblox_Studio · multi_edit' }, turnStartedAt: T + 5000 });
  const a = buildActivity(s, CFG, T + 10_000);
  assert.equal(a.details, 'Working in ROBLOX');
  assert.equal(a.state, 'GPT-6.3 Astra · Roblox_Studio · multi_edit');
  assert.equal(a.largeImageKey, 'https://x/working.gif');
  assert.equal(a.largeImageText, 'GPT-6.3 Astra · xhigh effort · 23% context');
  assert.equal(a.startTimestamp, T + 5000);
});

test('buildActivity: private mode hides the project name', () => {
  const a = buildActivity(baseState({ lastKind: 'task_started' }), { ...CFG, private: true }, T);
  assert.equal(a.details, 'Thinking in ChatGPT');
  assert.ok(!JSON.stringify(a).includes('ROBLOX'));
});

test('buildActivity: idle rotates base → usage → chat tokens', () => {
  const s = baseState({ active: false, lastKind: 'task_complete', turnCompletedAt: T, turnStartedAt: T - 300_000 });
  const f0 = buildActivity(s, CFG, T + 100);
  assert.equal(f0.details, 'Idle in ROBLOX');
  assert.equal(f0.state, 'GPT-6.3 Astra · xhigh effort');
  assert.equal(f0.largeImageText, '424.1M tokens in this chat');
  assert.equal(f0.largeImageKey, 'https://x/idle.png');
  assert.equal(f0.startTimestamp, T - 300_000);

  const f1 = buildActivity(s, CFG, T + 12_100);
  assert.equal(f1.details, 'Usage · 4% of 5h left');
  assert.equal(f1.state, 'week 85% left · resets 2d 23h');
  assert.equal(f1.largeImageText, 'Plan limits · team plan');

  const f2 = buildActivity(s, CFG, T + 24_100);
  assert.equal(f2.details, 'This chat · 424.1M tokens');
  assert.equal(f2.state, '23% of 258.4k context');
  assert.equal(f2.largeImageText, 'GPT-6.3 Astra · xhigh effort');

  const back = buildActivity(s, CFG, T + 36_100);
  assert.equal(back.details, 'Idle in ROBLOX');
});

test('buildActivity: idle without limits or tokens still yields one frame', () => {
  const s = baseState({ active: false, tokens: { total: null, last: null, contextWindow: null }, limits: null, lastKind: 'task_complete', turnCompletedAt: T });
  assert.equal(idleFrames(s, CFG, T).length, 1);
  const a = buildActivity(s, CFG, T + 50_000);
  assert.equal(a.details, 'Idle in ROBLOX');
  assert.equal(a.state, 'GPT-6.3 Astra · xhigh effort');
  assert.equal(a.largeImageText, 'GPT-6.3 Astra');
});

test('buildActivity: showElapsed false drops the timer; null state yields null', () => {
  const a = buildActivity(baseState(), { ...CFG, showElapsed: false }, T);
  assert.equal(a.startTimestamp, undefined);
  assert.equal(buildActivity(null, CFG, T), null);
});

test('sanitizeActivity clamps text and drops junk', () => {
  const a = sanitizeActivity({
    name: 'ChatGPT',
    details: 'x'.repeat(300),
    state: 'a',
    largeImageKey: 'https://x/y.png',
    largeImageText: 'hello',
    smallImageText: 'no image so dropped',
    startTimestamp: -5,
    buttons: [{ label: 'ok', url: 'https://a.b' }, { label: 'bad', url: 'javascript:alert(1)' }, { label: 'third', url: 'https://c.d' }],
  });
  assert.equal(a.details.length, 128);
  assert.equal('state' in a, false);
  assert.equal('smallImageText' in a, false);
  assert.equal('startTimestamp' in a, false);
  assert.equal(a.buttons.length, 2);
  assert.equal(a.buttons[0].url, 'https://a.b');
});

test('throttleDecision: skip / send / defer / window cap / keepalive', () => {
  const base = { gapMs: 4000, windowMs: 20000, maxPerWindow: 4, flushPending: false };
  assert.equal(throttleDecision({ ...base, hash: 'a', lastSentHash: 'a', lastSentAt: 1000, now: 5000 }).action, 'skip');
  assert.equal(throttleDecision({ ...base, hash: 'b', lastSentHash: 'a', lastSentAt: 1000, now: 5000 }).action, 'send');
  assert.deepEqual(throttleDecision({ ...base, hash: 'b', lastSentHash: 'a', lastSentAt: 4000, now: 5000 }), { action: 'defer', waitMs: 3000 });
  const d = throttleDecision({ ...base, hash: 'c', lastSentHash: 'b', lastSentAt: 9000, now: 10000, recentSends: [1000, 5000, 7000, 9000] });
  assert.equal(d.action, 'defer');
  assert.equal(d.waitMs, 11000); // oldest in-window write (1000) + 20000 - now
  const k = throttleDecision({ ...base, hash: 'a', lastSentHash: 'a', lastSentAt: 1000, now: 62000, keepaliveMs: 60000 });
  assert.equal(k.action, 'send');
});

test('reconnectPlan backs off and caps', () => {
  const p1 = reconnectPlan({ delayMs: 0, absent: true, rand: 0.5 });
  assert.equal(p1.waitMs, 5000);
  assert.equal(p1.nextDelayMs, 10000);
  const p2 = reconnectPlan({ delayMs: 60000, absent: true, rand: 0 });
  assert.equal(p2.waitMs, Math.round(15000 * 0.7));
  const p3 = reconnectPlan({ delayMs: 60000, absent: false, rand: 1 });
  assert.equal(p3.waitMs, Math.round(60000 * 1.3));
});
