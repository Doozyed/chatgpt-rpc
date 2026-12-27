import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHandler, runMcpServer, toolList, fmtAgo, MCP_VERSION } from '../src/mcp.js';

const T = Date.UTC(2026, 11, 27, 6, 20, 10);
const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const call = (handle, name, args = {}) => handle(req(1, 'tools/call', { name, arguments: args }));
const textOf = (res) => res.result.content[0].text;

test('fmtAgo', () => {
  assert.equal(fmtAgo(null), 'unknown');
  assert.equal(fmtAgo(T, T + 5000), 'just now');
  assert.equal(fmtAgo(T, T + 60_000), '1m ago');
  assert.equal(fmtAgo(T, T + 134 * 60_000), '2h 14m ago');
});

test('initialize, tools/list, ping, and JSON-RPC errors', async () => {
  const handle = createHandler({ deps: {} });
  const init = await handle(req(1, 'initialize', { protocolVersion: '2025-03-26' }));
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'chatgpt-rpc');
  assert.equal(init.result.serverInfo.version, MCP_VERSION);
  assert.deepEqual(init.result.capabilities, { tools: {} });

  const fallback = await handle(req(1, 'initialize', { protocolVersion: '1999-01-01' }));
  assert.equal(fallback.result.protocolVersion, '2024-11-05');

  const list = await handle(req(2, 'tools/list'));
  assert.deepEqual(list.result.tools.map((t) => t.name), ['get_current_session', 'get_plan_usage', 'get_recent_threads', 'get_lifetime_stats']);
  assert.equal(toolList().length, 4);

  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual((await handle(req(3, 'ping'))).result, {});
  assert.equal((await handle(req(4, 'bogus'))).error.code, -32601);
  assert.equal((await call(handle, 'nope')).error.code, -32602);
  assert.equal((await handle(req(5, 'tools/call', { arguments: {} }))).error.code, -32602);
});

test('get_current_session formats a working turn', async () => {
  const state = {
    project: 'ROBLOX', model: 'gpt-6.3-astra', effort: 'xhigh', originator: 'Codex Desktop',
    active: true, lastKind: 'tool', tool: { kind: 'mcp', label: 'Roblox_Studio · multi_edit' },
    lastEventAt: T, tokens: { total: 424130880, last: 59320, contextWindow: 258400 },
    limits: {
      primary: { usedPercent: 96, windowMinutes: 300, resetsAt: Math.floor((T + 7200_000) / 1000) },
      secondary: { usedPercent: 15, windowMinutes: 10080, resetsAt: Math.floor((T + 3 * 86400_000) / 1000) },
      planType: 'team',
    },
  };
  const handle = createHandler({ deps: { now: () => T + 60_000, currentSession: async () => ({ state }) } });
  const res = await call(handle, 'get_current_session');
  assert.equal(res.result.isError, false);
  const text = textOf(res);
  assert.match(text, /Status:\s+working — Roblox_Studio · multi_edit/);
  assert.match(text, /Model:\s+GPT-6.3 Astra · xhigh effort/);
  assert.match(text, /Project: ROBLOX \(Codex Desktop\)/);
  assert.match(text, /Chat:\s+424\.1M tokens, 23% of 258\.4k context/);
  assert.match(text, /Limits:\s+5h 4% left · week 85% left/);
  assert.match(text, /Updated: 1m ago/);
});

test('get_current_session says so when nothing is live', async () => {
  const handle = createHandler({ deps: { currentSession: async () => null, now: () => T } });
  assert.match(textOf(await call(handle, 'get_current_session')), /No ChatGPT\/Codex session activity/);
});

test('get_plan_usage renders both windows and freshness', async () => {
  const snap = {
    at: T - 12 * 60_000, project: 'ROBLOX',
    limits: {
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: Math.floor((T + 3 * 3600_000) / 1000) },
      secondary: { usedPercent: 16, windowMinutes: 10080, resetsAt: Math.floor((T + 6 * 86400_000) / 1000) },
      planType: 'team',
    },
  };
  const handle = createHandler({ deps: { now: () => T, planSnapshot: async () => snap } });
  const text = textOf(await call(handle, 'get_plan_usage'));
  assert.match(text, /Plan: team/);
  assert.match(text, /5h: 100% used, 0% left — resets .* \(in 3h\)/);
  assert.match(text, /Weekly window: 16% used, 84% left — resets .* \(in 6d\)/);
  assert.match(text, /Recorded: 12m ago · project ROBLOX/);

  const none = createHandler({ deps: { planSnapshot: async () => null, now: () => T } });
  assert.match(textOf(await call(none, 'get_plan_usage')), /No plan usage recorded/);
});

test('get_recent_threads clamps the limit and formats rows', async () => {
  let asked = null;
  const deps = {
    now: () => T,
    recentThreads: async (limit) => { asked = limit; return [{ id: 'a', name: 'connect to roblox mcp', updatedAt: T - 5 * 60_000 }, { id: 'b', name: 'Install this skill', updatedAt: T - 2 * 3600_000 }]; },
  };
  const text = textOf(await call(createHandler({ deps }), 'get_recent_threads', { limit: 500 }));
  assert.equal(asked, 50);
  assert.equal(text, '1. connect to roblox mcp — 5m ago\n2. Install this skill — 2h ago');
  const empty = createHandler({ deps: { now: () => T, recentThreads: async () => [] } });
  assert.match(textOf(await call(empty, 'get_recent_threads')), /No threads recorded yet/);
});

test('get_lifetime_stats formats totals, projects and models', async () => {
  const stats = {
    total: { threads: 38, tokens: 5_000_000_000, days: 12, first: Math.floor(T / 1000) - 30 * 86400 },
    today: { threads: 2, tokens: 424_000_000 },
    week: { threads: 9, tokens: 1_200_000_000 },
    projects: [
      { cwd: 'C:\\work\\ROBLOX', threads: 3, tokens: 400_000_000 },
      { cwd: '/home/x/app', threads: 5, tokens: 100_000_000 },
    ],
    models: [{ model: 'gpt-6.3-astra', threads: 30, tokens: 4_900_000_000 }],
  };
  const handle = createHandler({ deps: { lifetimeStats: async () => stats } });
  const text = textOf(await call(handle, 'get_lifetime_stats'));
  assert.match(text, /Threads:\s+38 across 12 active day\(s\) since /);
  assert.match(text, /Tokens:\s+5B all-time \(includes cached input\)/);
  assert.match(text, /Today:\s+2 thread\(s\), 424M tokens/);
  assert.match(text, /Last 7 days:\s+9 thread\(s\), 1\.2B tokens/);
  assert.match(text, /Top projects: ROBLOX 400M \(3\), app 100M \(5\)/);
  assert.match(text, /Models:\s+GPT-6.3 Astra 4\.9B \(30\)/);

  assert.match(textOf(await call(createHandler({ deps: { lifetimeStats: async () => ({ unavailable: 'node:sqlite' }) } }), 'get_lifetime_stats')), /Node\.js 22\.5/);
  assert.match(textOf(await call(createHandler({ deps: { lifetimeStats: async () => null } }), 'get_lifetime_stats')), /No lifetime stats available/);
});

test('runMcpServer speaks newline-delimited JSON-RPC over the streams', async () => {
  const lines = [
    JSON.stringify(req(1, 'initialize', { protocolVersion: '2024-11-05' })),
    JSON.stringify(req(2, 'tools/call', { name: 'get_recent_threads', arguments: {} })),
    'not json',
    JSON.stringify(req(3, 'ping')),
  ].join('\n') + '\n';
  const writes = [];
  runMcpServer({
    input: Readable.from([lines.slice(0, 40), lines.slice(40)]),
    output: { write: (s) => writes.push(s) },
    deps: { now: () => T, recentThreads: async () => [{ id: 'a', name: 'hello', updatedAt: T - 60_000 }] },
  });
  await new Promise((r) => setTimeout(r, 50));
  const msgs = writes.map((s) => JSON.parse(s));
  assert.equal(msgs.length, 3);
  const byId = new Map(msgs.map((m) => [m.id, m])); // replies may interleave: JSON-RPC matches by id
  assert.equal(byId.get(1).result.serverInfo.name, 'chatgpt-rpc');
  assert.equal(byId.get(2).result.content[0].text, '1. hello — 1m ago');
  assert.deepEqual(byId.get(3).result, {});
});
