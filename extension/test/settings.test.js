import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  missingSettings,
  normalizeServerUrl,
  saveSettings,
  serverOriginPattern,
  validateSettings,
} from '../lib/settings.js';
import { createStore } from '../lib/store.js';
import { memoryArea } from './helpers.js';

test('server URLs are normalized and checked', () => {
  assert.deepEqual(normalizeServerUrl('https://app.example.com/'), { ok: true, value: 'https://app.example.com' });
  assert.deepEqual(normalizeServerUrl(' http://192.0.2.10:8080 '), { ok: true, value: 'http://192.0.2.10:8080' });
  assert.deepEqual(normalizeServerUrl(''), { ok: true, value: '' });
  assert.equal(normalizeServerUrl('ftp://example.com').ok, false);
  assert.equal(normalizeServerUrl('https://user:pw@example.com').ok, false);
  assert.equal(normalizeServerUrl('https://example.com/?a=1').ok, false);
  assert.equal(normalizeServerUrl('example.com').ok, false);
  assert.equal(serverOriginPattern('https://app.example.com/base'), 'https://app.example.com/*');
});

test('the machine label follows the server pattern', () => {
  assert.equal(validateSettings({ machine: 'my laptop' }).ok, true);
  assert.equal(validateSettings({ machine: 'bad/label' }).ok, false);
  assert.equal(validateSettings({ machine: 'x'.repeat(65) }).ok, false);
});

test('the Access token needs both halves or neither', () => {
  assert.equal(validateSettings({ accessClientId: 'a' }).ok, false);
  assert.equal(validateSettings({ accessClientId: 'a', accessClientSecret: 'b' }).ok, true);
});

test('settings round-trip through storage with defaults filled in', async () => {
  const store = createStore(memoryArea());
  assert.deepEqual(await loadSettings(store), DEFAULT_SETTINGS);
  await saveSettings(store, { ...DEFAULT_SETTINGS, serverUrl: 'https://app.example.com', machine: 'laptop' });
  const loaded = await loadSettings(store);
  assert.equal(loaded.machine, 'laptop');
  assert.equal(loaded.enabled, true);
  assert.deepEqual(missingSettings(loaded), []);
  assert.deepEqual(missingSettings(DEFAULT_SETTINGS), ['server URL', 'machine label']);
});

function jsFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'test') return [];
    if (statSync(path).isDirectory()) return jsFiles(path);
    return /\.(js|html|json)$/.test(name) && name !== 'package.json' ? [path] : [];
  });
}

test('nothing in the extension touches chrome.storage.sync', () => {
  const root = new URL('..', import.meta.url).pathname;
  for (const file of jsFiles(root)) {
    const code = readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /storage\.sync|"sync"/, file);
  }
});
