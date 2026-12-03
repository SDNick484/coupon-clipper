// The vendor registry and everything built from it: the manifest, the Safeway entry, per-store
// settings, the popup and options views, the badge, and the vendor-driven site headers and
// session tab. All data is synthetic.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CLIP_ALLOWLIST, DEFAULT_PACING } from '../lib/constants.js';
import { withVendorTab } from '../lib/session-tab.js';
import { DEFAULT_SETTINGS, validateAccountLabel, validateSettings, vendorSettings } from '../lib/settings.js';
import { createSiteHeaderCapture } from '../lib/site-headers.js';
import { badgeView, emptyState, needsOwnerOf, stateKeyFor } from '../lib/state.js';
import { clipTargets } from '../lib/steps.js';
import { createStore } from '../lib/store.js';
import { VENDORS, findVendor } from '../vendors/index.js';
import { SafewayChallengeError, isChallenge, safeway } from '../vendors/safeway.js';
import { popupView } from '../popup/popup-view.js';
import { readVendorFields, vendorErrorTargets, vendorFields } from '../options/options-view.js';
import { memoryArea } from './helpers.js';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const read_ = read;

const mart = Object.freeze({
  id: 'examplemart',
  name: 'ExampleMart',
  origin: 'https://shop.example.com',
  sessionUrl: 'https://shop.example.com/coupons',
  clipAllowlist: Object.freeze(['coupon']),
  pacing: DEFAULT_PACING,
  isChallenge: () => false,
  hasAccountId: true,
  createAdapter: () => ({}),
});

test('the registry lists Safeway first, and every entry has the adapter interface', () => {
  assert.equal(VENDORS[0].id, 'safeway');
  assert.equal(new Set(VENDORS.map((v) => v.id)).size, VENDORS.length);
  for (const vendor of VENDORS) {
    assert.match(vendor.id, /^[a-z0-9_-]{1,32}$/);
    assert.equal(typeof vendor.name, 'string');
    assert.equal(new URL(vendor.origin).origin, vendor.origin);
    assert.equal(new URL(vendor.sessionUrl).origin, vendor.origin);
    assert.ok(Array.isArray(vendor.clipAllowlist) && Object.isFrozen(vendor.clipAllowlist));
    assert.equal(typeof vendor.isChallenge, 'function');
    assert.equal(typeof vendor.createAdapter, 'function');
    assert.equal(typeof vendor.hasAccountId, 'boolean');
    for (const key of Object.keys(DEFAULT_PACING)) assert.ok(key in vendor.pacing, `${vendor.id} pacing.${key}`);
    // The adapter for a run carries the same members, and has accountId() exactly when the
    // entry says so.
    const adapter = vendor.createAdapter({ exec: async () => null });
    for (const key of ['id', 'name', 'origin', 'sessionUrl', 'clipAllowlist', 'pacing', 'isChallenge']) {
      assert.equal(adapter[key], vendor[key], `${vendor.id}.${key}`);
    }
    assert.equal(typeof adapter.accountId === 'function', vendor.hasAccountId, vendor.id);
    for (const method of ['checkSession', 'listReceipts', 'getReceipt', 'listOffers', 'clip']) {
      assert.equal(typeof adapter[method], 'function', `${vendor.id}.${method}`);
    }
  }
  assert.equal(findVendor('safeway'), safeway);
  assert.equal(findVendor('nope'), null);
});

test('the registry and host_permissions are one entry per line, so a store is one added line in each', () => {
  const source = read('vendors/index.js');
  const list = source.match(/export const VENDORS = Object\.freeze\(\[\n([\s\S]*?)\n\]\);/);
  assert.ok(list, 'VENDORS is a one-entry-per-line array');
  const lines = list[1].split('\n');
  assert.equal(lines.length, VENDORS.length);
  for (const line of lines) assert.match(line, /^ {2}[A-Za-z_$][\w$]*,$/);

  const manifest = read('manifest.json');
  const block = manifest.match(/"host_permissions": \[\n([\s\S]*?)\n {2}\]/);
  assert.ok(block, 'host_permissions is a one-entry-per-line array');
  for (const line of block[1].split('\n')) assert.match(line, /^ {4}"[^"]+",?$/);
  const permissions = JSON.parse(manifest).host_permissions;
  for (const vendor of VENDORS) assert.ok(permissions.includes(`${vendor.origin}/*`), vendor.id);
});

test('Safeway\'s entry: its v1 values, no account fingerprint, and on by default', () => {
  assert.equal(safeway.name, 'Safeway');
  assert.equal(safeway.clipAllowlist, CLIP_ALLOWLIST.safeway);
  assert.deepEqual([...safeway.clipAllowlist], ['SC', 'MF', 'PD']);
  assert.equal(safeway.pacing, DEFAULT_PACING);
  assert.equal(safeway.hasAccountId, false);
  assert.equal(safeway.enabledByDefault, true);
  assert.equal(isChallenge({ ok: false, status: 403, html: true }), true);
  assert.equal(isChallenge({ ok: true, status: 200, notJson: true }), true);
  assert.equal(isChallenge({ ok: true, status: 200, json: {} }), false);
  assert.equal(new SafewayChallengeError(403).challenge, true);
});

test('the clip allowlist is the adapter\'s own', () => {
  const offers = [
    { offer_id: '1', program: 'coupon', status: 'unclipped' },
    { offer_id: '2', program: 'MF', status: 'unclipped' },
  ];
  const now = Date.parse('2026-12-02T18:00:00Z');
  assert.deepEqual(clipTargets(offers, mart.clipAllowlist, now).map((o) => o.offer_id), ['1']);
  assert.deepEqual(clipTargets(offers, 'safeway', now).map((o) => o.offer_id), ['2']);
  assert.deepEqual(clipTargets(offers, [], now), []);
});

test('a new store starts disabled; Safeway starts enabled; saved choices win', () => {
  assert.deepEqual(vendorSettings(DEFAULT_SETTINGS, mart), { enabled: false, accountLabel: '' });
  assert.deepEqual(vendorSettings(DEFAULT_SETTINGS, safeway), { enabled: true, accountLabel: '' });
  const saved = { vendors: { examplemart: { enabled: true, accountLabel: 'main account' }, safeway: { enabled: false } } };
  assert.deepEqual(vendorSettings(saved, mart), { enabled: true, accountLabel: 'main account' });
  assert.equal(vendorSettings(saved, safeway).enabled, false);
});

test('the account label refuses what looks like a phone number or email, and is at most 60 characters', () => {
  assert.deepEqual(validateAccountLabel('  Circle   account '), { ok: true, value: 'Circle account' });
  assert.deepEqual(validateAccountLabel(''), { ok: true, value: '' });
  assert.equal(validateAccountLabel('x'.repeat(60)).ok, true);
  assert.equal(validateAccountLabel('x'.repeat(61)).ok, false);
  assert.equal(validateAccountLabel('(555) 010-0000').ok, false);
  assert.equal(validateAccountLabel('5550100000').ok, false);
  assert.equal(validateAccountLabel('someone@example.com').ok, false);
  assert.equal(validateAccountLabel('tab\there').ok, true); // whitespace is collapsed first
  assert.equal(validateAccountLabel('bell\u0007').ok, false);
  assert.equal(validateAccountLabel('account 2').ok, true);

  const result = validateSettings({ vendors: { examplemart: { enabled: true, accountLabel: '555 010 0000' } } });
  assert.equal(result.ok, false);
  assert.deepEqual(vendorErrorTargets(result.errors), [
    { id: 'vendor-examplemart-error', message: 'Do not put a phone number or account number in the label' },
  ]);
  const ok = validateSettings({ vendors: { examplemart: { enabled: true, accountLabel: 'main account' } } });
  assert.deepEqual(ok.settings.vendors, { examplemart: { enabled: true, accountLabel: 'main account' } });
});

test('the options view has a switch and a label for every registered store', () => {
  const settings = { ...DEFAULT_SETTINGS, vendors: { examplemart: { enabled: true, accountLabel: 'main account' } } };
  const fields = vendorFields([safeway, mart], settings);
  assert.deepEqual(fields.map((f) => [f.id, f.name, f.enabled, f.accountLabel]), [
    ['safeway', 'Safeway', true, ''],
    ['examplemart', 'ExampleMart', true, 'main account'],
  ]);
  assert.match(fields[1].switchText, /ExampleMart.*shop\.example\.com/);
  const dom = {
    'vendor-safeway-enabled': { checked: false },
    'vendor-safeway-label': { value: '' },
    'vendor-examplemart-enabled': { checked: true },
    'vendor-examplemart-label': { value: 'Circle account' },
  };
  assert.deepEqual(readVendorFields([safeway, mart], (id) => dom[id]), {
    safeway: { enabled: false, accountLabel: '' },
    examplemart: { enabled: true, accountLabel: 'Circle account' },
  });
  // The options page says the label is never a name or phone number, and one machine per store.
  const page = read('options/options-view.js');
  assert.match(page, /Never put a name or phone number in it/);
  assert.match(page, /one browser only/);
});

test('the popup has one row per enabled store, built from the registry', () => {
  const settings = { ...DEFAULT_SETTINGS, vendors: { examplemart: { enabled: true, accountLabel: 'main account' } } };
  const signedOut = {
    ...emptyState(),
    signedIn: false,
    needsOwner: 'signed_out',
    server: { reachable: true, message: null, checkedAt: '2026-12-02T18:05:00.000Z', queued: 0 },
  };
  const view = popupView({ settings, vendors: [safeway, mart], states: { examplemart: signedOut }, queued: 0 });
  assert.deepEqual(view.rows.map((r) => r.title), ['Safeway', 'ExampleMart (main account)']);
  const row = view.rows[1];
  assert.deepEqual(row.notes, [{ text: 'Needs you: signed out of ExampleMart', warn: true }]);
  assert.deepEqual(row.facts.find((f) => f.label === 'Session'), {
    label: 'Session',
    value: 'signed out: sign in on shop.example.com',
    warn: true,
  });
  assert.deepEqual(view.facts[0], { label: 'Server', value: 'reachable', warn: false });
  assert.equal(view.running, false);

  const off = popupView({ settings: { ...DEFAULT_SETTINGS, vendors: { safeway: { enabled: false } } }, vendors: [safeway, mart], states: {} });
  assert.deepEqual(off.rows, []);
  assert.equal(off.banners[0].text, 'No store is turned on (Options).');
});

test('the badge: "!" naming every store that needs the owner, else ERR for errors', () => {
  const run = (status) => ({ ...emptyState(), lastRun: { status } });
  assert.deepEqual(badgeView([{ name: 'Safeway', state: run('ok') }]), { text: '', title: 'Coupon Clipper' });
  assert.deepEqual(badgeView([{ name: 'Safeway', state: run('clip_errors') }]), {
    text: 'ERR',
    title: 'Coupon Clipper: the last Safeway run had errors',
  });
  assert.deepEqual(
    badgeView([
      { name: 'Safeway', state: run('signed_out') }, // a state written by v1: no needsOwner field
      { name: 'ExampleMart', state: { ...run('ok'), needsOwner: 'account_mismatch' } },
    ]),
    { text: '!', title: 'Coupon Clipper: signed out of Safeway; a different account is signed in at ExampleMart' },
  );
  assert.equal(needsOwnerOf({ ...run('signed_out'), needsOwner: null }), 'signed_out');
  assert.equal(needsOwnerOf(run('failed')), null);
});

test('state keys: Safeway keeps v1\'s, other stores have their own', () => {
  assert.equal(stateKeyFor('safeway'), 'state');
  assert.equal(stateKeyFor('examplemart'), 'state:examplemart');
});

test('site headers follow the adapter\'s spec: only its names, under its key', async () => {
  const spec = { key: 'martSiteHeaders', urls: ['https://shop.example.com/api/*'], names: ['X-Site-Key'], required: ['X-Site-Key'] };
  const area = memoryArea();
  const capture = createSiteHeaderCapture({ store: createStore(area), spec });
  assert.deepEqual(capture.urls, spec.urls);
  capture.observe({ requestHeaders: [{ name: 'x-site-key', value: 'k0000' }, { name: 'Authorization', value: 'Bearer t0000' }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(area.data.martSiteHeaders, { 'X-Site-Key': 'k0000' });
  assert.deepEqual(await capture.get(), { 'X-Site-Key': 'k0000' });
  assert.equal(JSON.stringify(area.data).includes('t0000'), false);
});

test('the session tab opens on the adapter\'s own origin and session page', async () => {
  const calls = [];
  const listeners = new Set();
  const chrome = {
    tabs: {
      query: async (q) => {
        calls.push(['query', q]);
        return [];
      },
      get: async () => ({ status: 'loading' }),
      create: async (props) => {
        calls.push(['create', props]);
        setTimeout(() => {
          for (const l of [...listeners]) l(5, { status: 'complete' });
        }, 0);
        return { id: 5, url: props.url, status: 'loading' };
      },
      remove: async (id) => calls.push(['remove', id]),
      onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
    },
    scripting: { executeScript: async () => [{ result: 'done' }] },
  };
  const result = await withVendorTab(chrome, mart, (exec) => exec(() => 1, []), { settleMs: 0, sleep: async () => {} });
  assert.equal(result, 'done');
  assert.deepEqual(calls, [
    ['query', { url: 'https://shop.example.com/*' }],
    ['create', { url: 'https://shop.example.com/coupons', active: false }],
    ['remove', 5],
  ]);
});

test("a store's own settings fields: shown, read, validated, and defaulted from its registry entry", async () => {
  const { target } = await import('../vendors/target.js');
  assert.deepEqual(vendorSettings(DEFAULT_SETTINGS, target), { enabled: false, accountLabel: '', reserveSlots: 5 });
  assert.equal(vendorSettings({ vendors: { target: { reserveSlots: 12 } } }, target).reserveSlots, 12);
  assert.equal(vendorSettings({ vendors: { target: { reserveSlots: 5000 } } }, target).reserveSlots, 5, 'out of range: the default');

  const fields = vendorFields([safeway, target], DEFAULT_SETTINGS);
  assert.deepEqual(fields[0].extras, [], 'Safeway has none');
  assert.deepEqual(fields[1].extras.map((x) => [x.id, x.label, x.value, x.min, x.max]), [['vendor-target-reserveSlots', 'Reserve slots', 5, 0, 1000]]);
  assert.match(fields[1].extras[0].hint, /10%/);
  const dom = {
    'vendor-target-enabled': { checked: true },
    'vendor-target-label': { value: 'Circle account' },
    'vendor-target-reserveSlots': { value: '9' },
  };
  const read = readVendorFields([target], (id) => dom[id]);
  assert.deepEqual(read, { target: { enabled: true, accountLabel: 'Circle account', reserveSlots: '9' } });
  assert.deepEqual(validateSettings({ vendors: read }).settings.vendors.target, { enabled: true, accountLabel: 'Circle account', reserveSlots: 9 });
  assert.equal(validateSettings({ vendors: { target: { enabled: true, reserveSlots: '' } } }).settings.vendors.target.reserveSlots, 5);
  for (const bad of ['-1', '2.5', 'ten', '1001']) {
    const result = validateSettings({ vendors: { target: { enabled: true, reserveSlots: bad } } });
    assert.equal(result.ok, false, bad);
    assert.deepEqual(vendorErrorTargets(result.errors), [{ id: 'vendor-target-error', message: 'Reserve slots: use a whole number from 0 to 1000' }]);
  }
  // The views name no store: the field comes from the registry entry.
  for (const file of ['options/options-view.js', 'options/options.js', 'popup/popup-view.js', 'popup/popup.js']) {
    const code = read_(file).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /'target'|\bTarget\b|[Rr]eserve/, file);
  }
});
