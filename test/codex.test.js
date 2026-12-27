import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createState, applyEvent, parseEvents, readRollout, readMeta, isUserThread, listRollouts, pickSession } from '../src/codex.js';
import { statusOf } from '../src/presence.js';

const T0 = Date.UTC(2026, 11, 27, 6, 0, 0);
let seq = 0;
const line = (type, payload, ts) => JSON.stringify({ timestamp: new Date(ts).toISOString(), ordinal: seq++, type, payload });
const evMsg = (p, ts) => ({ timestamp: new Date(ts).toISOString(), type: 'event_msg', payload: p });
const resp = (p, ts) => ({ timestamp: new Date(ts).toISOString(), type: 'response_item', payload: p });
const meta = { sessionId: 's1', cwd: 'C:\\work\\ROBLOX', project: 'ROBLOX', originator: 'Codex Desktop', startedAt: T0 };
const run = (events, m = meta) => {
  const s = createState(m);
  for (const e of events) applyEvent(s, e);
  return s;
};

test('turn lifecycle: task_started → reasoning → tool → task_complete', () => {
  let s = run([evMsg({ type: 'task_started', started_at: Math.floor((T0 + 1000) / 1000) }, T0 + 1000)]);
  assert.equal(statusOf(s), 'thinking');
  assert.equal(s.turnStartedAt, T0 + 1000);

  s = run([{ type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'xhigh', cwd: 'C:\\work\\ROBLOX' }, timestamp: new Date(T0 + 1001).toISOString() },
    evMsg({ type: 'task_started', started_at: Math.floor((T0 + 1000) / 1000) }, T0 + 1000)]);
  assert.equal(s.model, 'gpt-6.3-astra');
  assert.equal(s.effort, 'xhigh');

  s = run([
    evMsg({ type: 'task_started', started_at: Math.floor((T0 + 1000) / 1000) }, T0 + 1000),
    evMsg({ type: 'item_completed', item: { type: 'Reasoning', id: 'r1' } }, T0 + 1500),
  ]);
  assert.equal(statusOf(s), 'thinking');

  s = run([
    evMsg({ type: 'task_started', started_at: Math.floor((T0 + 1000) / 1000) }, T0 + 1000),
    evMsg({ type: 'item_completed', item: { type: 'Reasoning' } }, T0 + 1500),
    evMsg({ type: 'item_completed', item: { type: 'McpToolCall', server: 'Roblox_Studio', tool: 'multi_edit' } }, T0 + 1600),
  ]);
  assert.equal(statusOf(s), 'working');
  assert.equal(s.tool.label, 'Roblox_Studio · multi_edit');

  s = run([
    evMsg({ type: 'task_started', started_at: Math.floor((T0 + 1000) / 1000) }, T0 + 1000),
    evMsg({ type: 'item_completed', item: { type: 'McpToolCall', server: 'Roblox_Studio', tool: 'multi_edit' } }, T0 + 1600),
    evMsg({ type: 'item_completed', item: { type: 'AgentMessage', phase: 'final', content: [{ type: 'Text', text: 'Done.' }] } }, T0 + 2000),
    evMsg({ type: 'task_complete', duration_ms: 1000, last_agent_message: 'Done.' }, T0 + 2100),
  ]);
  assert.equal(statusOf(s), 'idle');
  assert.equal(s.turnCompletedAt, T0 + 2100);
  assert.equal(s.lastMessage, 'Done.');
  assert.equal(s.tool, null);
});

test('token_count fills totals, context window and plan limits', () => {
  const s = run([
    evMsg({ type: 'task_started' }, T0),
    evMsg({
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: 424249426 },
        last_token_usage: { total_tokens: 59320 },
        model_context_window: 258400,
      },
      rate_limits: {
        primary: { used_percent: 96, window_minutes: 300, resets_at: 1798367609 },
        secondary: { used_percent: 15, window_minutes: 10080, resets_at: 1798954409 },
        plan_type: 'team',
      },
    }, T0 + 500),
    evMsg({ type: 'item_completed', item: { type: 'McpToolCall', server: 's', tool: 't' } }, T0 + 600),
    evMsg({ type: 'token_count', info: { total_token_usage: { total_tokens: 424250000 }, last_token_usage: { total_tokens: 60000 }, model_context_window: 258400 }, rate_limits: null }, T0 + 700),
  ]);
  assert.equal(s.tokens.total, 424250000);
  assert.equal(s.tokens.last, 60000);
  assert.equal(s.tokens.contextWindow, 258400);
  assert.deepEqual(s.limits, {
    primary: { usedPercent: 96, windowMinutes: 300, resetsAt: 1798367609 },
    secondary: { usedPercent: 15, windowMinutes: 10080, resetsAt: 1798954409 },
    planType: 'team',
  });
  // token_count is not allowed to hide the running tool
  assert.equal(statusOf(s), 'working');
  assert.equal(s.tool.label, 's · t');
});

test('a stray item after task_complete does not resurrect the turn', () => {
  const s = run([
    evMsg({ type: 'task_started' }, T0),
    evMsg({ type: 'task_complete' }, T0 + 1000),
    evMsg({ type: 'item_completed', item: { type: 'McpToolCall', server: 'Roblox_Studio', tool: 'start_stop_play' } }, T0 + 1500),
  ]);
  assert.equal(s.active, false);
  assert.equal(statusOf(s), 'idle');
});

test('tool labels for commands, files and response items', () => {
  const tool = (item) => {
    const s = run([evMsg({ type: 'task_started' }, T0), evMsg({ type: 'item_completed', item }, T0 + 1)]);
    return s.tool ? s.tool.label : null;
  };
  assert.equal(tool({ type: 'CommandExecution', command: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\pwsh.exe', '-Command', 'x'] }), 'running pwsh');
  assert.equal(tool({ type: 'FileChange' }), 'editing files');
  assert.equal(tool({ type: 'ImageView' }), 'looking at an image');
  assert.equal(tool({ type: 'Extension', name: 'browser' }), 'using browser');
  assert.equal(tool({ type: 'ContextCompaction' }), null);

  let s = run([evMsg({ type: 'task_started' }, T0), resp({ type: 'custom_tool_call', name: 'exec' }, T0 + 1)]);
  assert.equal(s.tool.label, 'running tools');
  s = run([evMsg({ type: 'task_started' }, T0), resp({ type: 'function_call', name: 'wait' }, T0 + 1)]);
  assert.equal(s.tool.label, 'waiting on tools');
  s = run([evMsg({ type: 'task_started' }, T0), resp({ type: 'reasoning' }, T0 + 1)]);
  assert.equal(statusOf(s), 'thinking');
  s = run([evMsg({ type: 'task_started' }, T0), resp({ type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Working on it' }] }, T0 + 1)]);
  assert.equal(statusOf(s), 'working');
  assert.equal(s.lastMessage, 'Working on it');
});

test('turn_aborted ends the turn', () => {
  const s = run([evMsg({ type: 'task_started' }, T0), evMsg({ type: 'turn_aborted' }, T0 + 100)]);
  assert.equal(s.active, false);
  assert.equal(s.lastKind, 'aborted');
  assert.equal(statusOf(s), 'idle');
});

test('parseEvents skips partial and corrupt lines', () => {
  const good = line('event_msg', { type: 'task_started' }, T0);
  const out = parseEvents(`{"timestamp":"2026-12-27T06:00:00.000Z","type":"event_` + '\n' + good + '\nnot json\n' + good.slice(0, 20));
  assert.equal(out.length, 1);
  assert.equal(out[0].payload.type, 'task_started');
});

test('isUserThread filters subagents and guardian reviews only', () => {
  assert.equal(isUserThread({ threadSource: 'user' }), true);
  assert.equal(isUserThread({ threadSource: null }), true);
  assert.equal(isUserThread({}), true);
  assert.equal(isUserThread({ threadSource: 'subagent' }), false);
  assert.equal(isUserThread({ threadSource: 'guardian_review' }), false);
});

test('readRollout: tail anchor, incremental appends and half-written lines', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-rpc-test-'));
  try {
    const file = path.join(dir, 'rollout-2026-12-27T06-00-00-s1.jsonl');
    const metaLine = JSON.stringify({
      timestamp: new Date(T0).toISOString(), type: 'session_meta',
      payload: { session_id: 's1', id: 's1', timestamp: new Date(T0).toISOString(), cwd: 'C:\\work\\ROBLOX', originator: 'Codex Desktop', thread_source: 'user', base_instructions: 'x'.repeat(200) },
    });
    // The live turn starts >256 KB before EOF, so the first 256 KB tail window
    // holds no turn boundary and the reader has to walk further back for it.
    const early = Array.from({ length: 300 }, (_, i) => line('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: i } } }, T0 + i));
    const late = Array.from({ length: 3700 }, (_, i) => line('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 300 + i } } }, T0 + 300 + i));
    const head = [metaLine, ...early, line('event_msg', { type: 'task_complete' }, T0 + 3000), line('event_msg', { type: 'task_started', started_at: Math.floor((T0 + 4000) / 1000) }, T0 + 4000), ...late];
    fs.writeFileSync(file, head.join('\n') + '\n');
    assert.ok(fs.statSync(file).size > 256 * 1024);

    const m = await readMeta(file);
    assert.equal(m.sessionId, 's1');
    assert.equal(m.project, 'ROBLOX');
    assert.equal(isUserThread(m), true);

    const rec1 = await readRollout(file, undefined);
    assert.equal(rec1.state.active, true);
    assert.equal(rec1.state.lastKind, 'task_started');
    assert.equal(statusOf(rec1.state), 'thinking');
    assert.equal(rec1.state.tokens.total, 3999);

    // append a completed tool call
    fs.appendFileSync(file, line('event_msg', { type: 'item_completed', item: { type: 'McpToolCall', server: 'Roblox_Studio', tool: 'execute_luau' } }, T0 + 4500) + '\n');
    const rec2 = await readRollout(file, rec1);
    assert.equal(rec2.state.active, true);
    assert.equal(statusOf(rec2.state), 'working');
    assert.equal(rec2.state.tool.label, 'Roblox_Studio · execute_luau');

    // a half-written line must not advance the offset or break the state
    const part = line('event_msg', { type: 'task_complete' }, T0 + 5000).slice(0, 30);
    fs.appendFileSync(file, part);
    const rec3 = await readRollout(file, rec2);
    assert.equal(rec3.size, rec2.size);
    assert.equal(rec3.state.active, true);

    // once the rest of the line lands, the turn closes
    fs.appendFileSync(file, line('event_msg', { type: 'task_complete' }, T0 + 5000).slice(30) + '\n');
    const rec4 = await readRollout(file, rec3);
    assert.equal(rec4.state.active, false);
    assert.equal(statusOf(rec4.state), 'idle');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listRollouts returns only fresh .jsonl files under sessions/, newest first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-rpc-test-'));
  try {
    const day = path.join(dir, 'sessions', '2026', '12', '27');
    fs.mkdirSync(day, { recursive: true });
    const old = path.join(day, 'old.jsonl');
    const fresh = path.join(day, 'fresh.jsonl');
    const other = path.join(day, 'skip.zst');
    fs.writeFileSync(old, '{}\n'); fs.writeFileSync(fresh, '{}\n'); fs.writeFileSync(other, '{}\n');
    const past = (Date.now() - 3600_000) / 1000;
    fs.utimesSync(old, past, past);
    const list = listRollouts(dir, { maxAgeMs: 10 * 60_000 });
    assert.deepEqual(list.map((f) => path.basename(f.path)), ['fresh.jsonl']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pickSession prefers the freshest busy thread, ignores stale ones', () => {
  const now = T0 + 1000;
  const mk = (id, mtime, active, lastEventAt) => ({ path: id, mtimeMs: mtime, state: { active, lastEventAt } });
  assert.equal(pickSession([], { now, staleMs: 60_000 }), null);
  assert.equal(pickSession([mk('old', now - 120_000, true, now - 120_000)], { now, staleMs: 60_000 }), null);

  const idleNewest = mk('idle', now - 1000, false, now - 1000);
  const busyOlder = mk('busy', now - 5000, true, now - 5000);
  assert.equal(pickSession([idleNewest, busyOlder], { now, staleMs: 60_000 }).path, 'busy');

  const busyA = mk('a', now - 5000, true, now - 5000);
  const busyB = mk('b', now - 3000, true, now - 8000);
  assert.equal(pickSession([busyA, busyB], { now, staleMs: 60_000 }).path, 'a');

  const idleA = mk('a', now - 5000, false, now - 5000);
  const idleB = mk('b', now - 3000, false, now - 3000);
  assert.equal(pickSession([idleA, idleB], { now, staleMs: 60_000 }).path, 'b');
});
