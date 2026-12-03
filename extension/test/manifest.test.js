import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('..', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));

test('the manifest is MV3 with only the permissions the design allows', () => {
  assert.equal(manifest.manifest_version, 3);
  // One host per line, in the same order as manifest.json; a new store adds its own lines.
  assert.deepEqual(manifest.host_permissions, [
    'https://www.safeway.com/*',
    'https://www.target.com/*',
    'https://api.target.com/*',
    'https://redsky.target.com/*',
    'https://appcard.com/*',
  ]);
  // webRequest observes (never blocks or changes) the page's own requests to safeway.com, to
  // read the site's fixed headers at runtime (lib/site-headers.js). No webRequestBlocking.
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'scripting', 'storage', 'webRequest']);
  // The server origin is requested at runtime from the options page, not granted up front.
  assert.ok(manifest.optional_host_permissions.length > 0);
});

test('every file the manifest names exists, and the worker is a module', () => {
  assert.equal(manifest.background.type, 'module');
  for (const path of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
  ]) {
    assert.ok(existsSync(new URL(path, root)), path);
  }
});

test('popup and options pages load only their own scripts, so the default extension CSP holds', () => {
  for (const page of [manifest.action.default_popup, manifest.options_ui.page]) {
    const html = readFileSync(new URL(page, root), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${page} has an inline script`);
    assert.doesNotMatch(html, /(src|href)=["']?https?:/i, `${page} loads something remote`);
  }
});

test('the extension never asks to sign in: no credential or login handling in the sources', () => {
  for (const file of ['background.js', 'lib/run.js', 'lib/steps.js', 'lib/site-headers.js', 'vendors/safeway.js', 'vendors/target.js', 'vendors/target-normalize.js']) {
    const text = readFileSync(new URL(file, root), 'utf8');
    assert.doesNotMatch(text, /\/login|signin\b|\.password|type=["']password/i, file);
  }
});
