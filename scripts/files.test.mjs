/** `marp files setup` and `check`, on made-up workspaces. No file server is installed or started. */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { check, chooseKey, connection, places, readSetting, setup, writeSetting } from './files.mjs';

let root;
let at;
let said;
const log = console.log;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'marp-files-setup-'));
  at = places(root);
  for (const dir of [at.server, at.api]) { mkdirSync(dir); writeFileSync(join(dir, 'package.json'), '{}'); }
  writeFileSync(join(at.server, '.env.example'), '# Where MARP is.\nMARP_URL=\nMARP_FILES_KEY=\nMARP_FILES_DATA=./data\n# MARP_FILES_PORT=3100\n');
  writeFileSync(at.apiEnv, 'PORT=3010\nDB_PASSWORD=secret\n');
  said = [];
  console.log = (...text) => said.push(text.join(' '));
});
afterEach(() => { console.log = log; rmSync(root, { recursive: true, force: true }); });

const read = (path) => readFileSync(path, 'utf8');
const run = (options) => setup(at, options, { install: false });

test('it connects the two with one key, and says nothing of what it is', () => {
  assert.equal(run(), 0);
  const key = readSetting(read(at.serverEnv), 'MARP_FILES_KEY');
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(readSetting(read(at.apiEnv), 'MARP_FILES_KEY'), key);
  assert.equal(readSetting(read(at.apiEnv), 'MARP_FILES_URL'), 'http://127.0.0.1:3100');
  assert.equal(readSetting(read(at.serverEnv), 'MARP_URL'), 'http://127.0.0.1:3010');
  assert.match(read(at.apiEnv), /DB_PASSWORD=secret/);
  assert.doesNotMatch(said.join('\n'), new RegExp(key));
});

test('running it again changes nothing, not even settings somebody chose', () => {
  run();
  writeFileSync(at.serverEnv, writeSetting(read(at.serverEnv), 'MARP_FILES_DATA', '/big/disk'));
  writeFileSync(at.apiEnv, writeSetting(read(at.apiEnv), 'MARP_FILES_URL', 'https://files.example.org:3100'));
  const before = [read(at.serverEnv), read(at.apiEnv)];
  assert.equal(run(), 0);
  assert.deepEqual([read(at.serverEnv), read(at.apiEnv)], before);
});

test('a key only one side has is given to the other', () => {
  writeFileSync(at.apiEnv, 'MARP_FILES_KEY=from-marp\n');
  run();
  assert.equal(readSetting(read(at.serverEnv), 'MARP_FILES_KEY'), 'from-marp');
});

test('two different keys are left for a person to sort out', () => {
  writeFileSync(at.apiEnv, 'MARP_FILES_KEY=one-key\n');
  writeFileSync(at.serverEnv, 'MARP_FILES_KEY=another-key\n');
  assert.equal(run(), 1);
  assert.equal(read(at.serverEnv), 'MARP_FILES_KEY=another-key\n');
  assert.doesNotMatch(said.join('\n'), /one-key|another-key/);
});

test('on a machine of its own it needs only the address of MARP, and joins by itself', () => {
  rmSync(at.api, { recursive: true });
  assert.equal(run({ 'marp-url': 'https://marp.example.org', host: '0.0.0.0', copies: '/other/disk' }), 0);
  const now = connection(at);
  assert.deepEqual([now.marpUrl, now.secure, now.reach, now.copies], ['https://marp.example.org', true, '127.0.0.1', '/other/disk']);
  assert.match(said.join('\n'), /will join https:\/\/marp\.example\.org/);
  assert.doesNotMatch(said.join('\n'), /this computer only/);
  assert.doesNotMatch(said.join('\n'), new RegExp(now.key));
});

test('another port gets engine ports of its own', () => {
  run({ port: '3120' });
  assert.equal(readSetting(read(at.serverEnv), 'MARP_FILES_ENGINE_PORT'), '22530');
  run({ port: '3130' });
  assert.equal(readSetting(read(at.apiEnv), 'MARP_FILES_URL'), 'http://127.0.0.1:3130');
  run({ port: '3120' });
  assert.equal(readSetting(read(at.apiEnv), 'MARP_FILES_URL'), 'http://127.0.0.1:3120');
});

test('settings are read and written as the programs themselves would', () => {
  assert.equal(readSetting('# A=1\nA=2\nA = "3 4"\n', 'A'), '3 4');
  assert.equal(readSetting('AB=1\nA=\n', 'A'), null);
  assert.equal(writeSetting('# A=1\nB=2', 'A', '$&'), '# A=1\nB=2\nA=$&\n');
  assert.deepEqual(chooseKey('a', null), { key: 'a', made: false });
});

test('the check passes when unused, and fails when half set up', async () => {
  assert.equal(await check(at), 0);
  writeFileSync(at.apiEnv, 'MARP_FILES_URL=http://127.0.0.1:9\n');
  assert.equal(await check(at), 1);
  mkdirSync(join(at.server, 'engine'));
  writeFileSync(at.apiEnv, 'MARP_FILES_URL=http://127.0.0.1:9\nMARP_FILES_KEY=a\n');
  writeFileSync(at.serverEnv, 'MARP_FILES_KEY=b\nMARP_FILES_PORT=9\n');
  assert.equal(await check(at), 1);
  writeFileSync(at.serverEnv, 'MARP_FILES_KEY=a\nMARP_FILES_PORT=9\n');
  assert.equal(await check(at), 0);
});
