import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, mergeConfig, loadConfig, ensureConfigFile, updateConfig, rpcHome, configPath } from '../src/config.js';

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-rpc-cfg-'));
  return { env: { ...process.env, CHATGPT_RPC_HOME: dir }, dir };
}

test('mergeConfig keeps nested images while letting the user override single keys', () => {
  const merged = mergeConfig({ private: true, unknownKey: 1, images: { idle: 'https://me/idle.png' } });
  assert.equal(merged.private, true);
  assert.equal(merged.images.idle, 'https://me/idle.png');
  assert.equal(merged.images.thinking, DEFAULT_CONFIG.images.thinking);
  assert.equal(merged.appName, 'ChatGPT');
  assert.equal(merged.clientId, DEFAULT_CONFIG.clientId);
  assert.equal(merged.unknownKey, 1);
  assert.deepEqual(mergeConfig({ buttons: [] }).buttons, []);
  assert.deepEqual(mergeConfig({ buttons: 'nope' }).buttons, DEFAULT_CONFIG.buttons);
  assert.equal(rpcHome({ CHATGPT_RPC_HOME: '/x/y' }), '/x/y');
  assert.ok(rpcHome({}).endsWith('.chatgpt-rpc'));
});

test('ensureConfigFile + loadConfig round-trip', () => {
  const { env, dir } = tempEnv();
  try {
    assert.equal(loadConfig(env).exists, false);
    assert.equal(loadConfig(env).config.appName, 'ChatGPT');
    const first = ensureConfigFile(env);
    assert.equal(first.created, true);
    assert.equal(first.path, path.join(dir, 'config.json'));
    assert.equal(ensureConfigFile(env).created, false);
    const loaded = loadConfig(env);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.error, null);
    assert.equal(loaded.config.images.working, DEFAULT_CONFIG.images.working);

    const next = updateConfig({ private: true }, env);
    assert.equal(next.private, true);
    assert.equal(loadConfig(env).config.private, true);
    assert.equal(loadConfig(env).config.appName, 'ChatGPT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken config file falls back to defaults and reports the error', () => {
  const { env, dir } = tempEnv();
  try {
    fs.writeFileSync(configPath(env), '{ not json');
    const res = loadConfig(env);
    assert.equal(res.exists, true);
    assert.ok(res.error);
    assert.equal(res.config.appName, 'ChatGPT');
    assert.equal(configPath(env), path.join(dir, 'config.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
