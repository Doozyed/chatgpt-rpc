import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const assets = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');

test('idle icon is a 256x256 PNG', () => {
  const buf = fs.readFileSync(path.join(assets, 'chatgpt-idle.png'));
  assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(buf.readUInt32BE(16), 256);
  assert.equal(buf.readUInt32BE(20), 256);
});

test('app icon is a 512x512 PNG', () => {
  const buf = fs.readFileSync(path.join(assets, 'chatgpt-app-icon.png'));
  assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(buf.readUInt32BE(16), 512);
  assert.equal(buf.readUInt32BE(20), 512);
});

test('animated icons are 256x256 GIFs with the expected frame counts', () => {
  const cases = [['chatgpt-idle.gif', 12], ['chatgpt-thinking.gif', 6], ['chatgpt-working.gif', 12]];
  for (const [name, frames] of cases) {
    const buf = fs.readFileSync(path.join(assets, name));
    assert.equal(buf.toString('ascii', 0, 6), 'GIF89a', name);
    assert.equal(buf.readUInt16LE(6), 256, name);
    assert.equal(buf.readUInt16LE(8), 256, name);
    let count = 0;
    for (let i = 0; i < buf.length - 3; i++) {
      if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04) count++;
    }
    assert.equal(count, frames, name);
    assert.equal(buf[buf.length - 1], 0x3b, name + ' trailer');
  }
});
