// The vendor loop (v2 design 5.2) with Safeway and a fake second store, ExampleMart, whose
// adapter has accountId(). One store signed out, challenged, or mismatched stops only that
// store. All data is synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSaltCache } from '../lib/fingerprint.js';
import { createQueue } from '../lib/queue.js';
import { dueVendors, runVendors } from '../lib/run.js';
import { AccountMismatchError } from '../lib/server-client.js';
import { badgeView, createState, stateKeyFor } from '../lib/state.js';
import { createStore } from '../lib/store.js';
import { safeway } from '../vendors/safeway.js';
import { fakeClock, fakeServer, memoryArea, stubAdapter } from './helpers.js';

const SALT = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const ACCOUNT = 'example-account-0001';
// HMAC-SHA-256(key = bytes of SALT, message = ACCOUNT), computed independently with Python's
// hmac module. And the same for another account.
const DIGEST = '4bf5f091a3ccc801161a6006943916d7c5789dedf3e47d967b31ec7cea65847e';
const OTHER_DIGEST = '79bff2800ad58d4ac9581a9ca1fd64e3dc967d5379b0fae0c05d822d545318c8';
const SERVER_URL = 'https://app.example.com';

// ExampleMart's adapter. `calls` records every call into the store.
function martAdapter({ signedIn = true, accountId = ACCOUNT, challengeOn = null, calls = [] } = {}) {
  const challenge = () => Object.assign(new Error('HTTP 435, a bot check; not answered'), { status: 435, challenge: true });
  return {
    calls,
    id: 'examplemart',
    name: 'ExampleMart',
    async accountId() {
      calls.push('accountId');
      return accountId;
    },
    async checkSession() {
      calls.push('checkSession');
      return { signedIn, storeId: '9999' };
    },
    async listReceipts() {
      calls.push('listReceipts');
      if (challengeOn === 'listReceipts') throw challenge();
      return [{ receipt_id: 'em-0001', purchase_date: '2026-11-20' }];
    },
    async getReceipt(id) {
      calls.push(`getReceipt:${id}`);
      return { receipt_id: id, purchase_date: '2026-11-20', store_id: '9999', line_items: [] };
    },
    async listOffers() {
      calls.push('listOffers');
      return [
        { offer_id: 'em-offer-1', program: 'coupon', status: 'unclipped' },
        { offer_id: 'em-offer-2', program: 'points', status: 'unclipped' },
        { offer_id: 'em-offer-3', program: 'coupon', status: 'unclipped' },
      ];
    },
    async clip(offer) {
      calls.push(`clip:${offer.offer_id}`);
      return { ok: true };
    },
  };
}

// ExampleMart's registry entry. Its allowlist and pacing are its own.
const mart = Object.freeze({
  id: 'examplemart',
  name: 'ExampleMart',
  origin: 'https://shop.example.com',
  sessionUrl: 'https://shop.example.com/coupons',
  clipAllowlist: Object.freeze(['coupon']),
  pacing: Object.freeze({ clipPauseMs: [100, 100], detailPauseMs: [200, 200] }),
  isChallenge: (response) => Boolean(response && response.status === 435),
  hasAccountId: true,
  createAdapter: () => martAdapter(),
});

// A server double that keeps the fingerprint pin the way the server does: the first fingerprint
// a store sends pins it, a different one is refused with 409 account_mismatch and nothing
// written, and a request without one behaves as in v1. `sent` records every request with the
// fingerprint it carried.
function pinningServer({ pins = {}, down = false } = {}) {
  const base = fakeServer({ down });
  base.sent = [];
  base.saltCalls = [];
  base.pins = pins;
  const routes = ['knownReceiptIds', 'postReceipts', 'postOffers', 'postClipEvents', 'acquireLease', 'releaseLease', 'postRun'];
  const client = (fingerprint) => {
    const out = {
      withFingerprint: (hex) => client(hex),
      async fingerprintSalt(vendor) {
        base.saltCalls.push(vendor);
        if (base.down) throw new Error('server unreachable');
        return SALT;
      },
    };
    for (const name of routes) {
      out[name] = async (...args) => {
        const vendor = name === 'postRun' ? args[0].vendor : args[0];
        base.sent.push({ name, vendor, fingerprint, args });
        if (fingerprint && !base.down) {
          if (!base.pins[vendor]) base.pins[vendor] = fingerprint;
          else if (base.pins[vendor] !== fingerprint) throw new AccountMismatchError({ error: 'account_mismatch', vendor });
        }
        return base[name](...args);
      };
    }
    return out;
  };
  return { server: client(''), base };
}

function loopDeps({
  server,
  vendors = [safeway, mart],
  adapters = {},
  settings = {},
  area = memoryArea(),
  clock = fakeClock(),
} = {}) {
  const store = createStore(area);
  const states = {};
  const tabs = [];
  const full = {
    serverUrl: SERVER_URL,
    machine: 'laptop',
    enabled: true,
    vendors: { examplemart: { enabled: true, accountLabel: 'main account' } },
    ...settings,
  };
  const made = {
    safeway: adapters.safeway || stubAdapter(),
    examplemart: adapters.examplemart || martAdapter(),
  };
  return {
    tabs,
    area,
    clock,
    adapters: made,
    stateFor: (id) => (states[id] ||= createState(store, stateKeyFor(id))),
    deps: {
      settings: full,
      vendors,
      server,
      salts: createSaltCache({ store, server, serverUrl: full.serverUrl }),
      queue: createQueue(store),
      stateFor: (id) => (states[id] ||= createState(store, stateKeyFor(id))),
      withAdapterFor: (vendor) => async (fn) => {
        tabs.push(vendor.id);
        return fn(made[vendor.id]);
      },
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0.5,
      version: '0.2.0',
    },
  };
}

const sentFor = (base, vendor) => base.sent.filter((s) => s.vendor === vendor);
const runsOf = (base, vendor) => base.named('postRun').map((c) => c.args[0]).filter((r) => r.vendor === vendor);

test('each store runs in turn with its own lease, tab, run record, and state', async () => {
  const { server, base } = pinningServer();
  const loop = loopDeps({ server });
  const results = await runVendors(loop.deps);
  assert.deepEqual(results.map((r) => [r.vendor, r.outcome, r.status]), [
    ['safeway', 'ran', 'ok'],
    ['examplemart', 'ran', 'ok'],
  ]);
  assert.deepEqual(loop.tabs, ['safeway', 'examplemart']);
  for (const vendor of ['safeway', 'examplemart']) {
    assert.deepEqual(base.named('acquireLease').filter((c) => c.args[0] === vendor).length, 1, vendor);
    assert.deepEqual(base.named('releaseLease').filter((c) => c.args[0] === vendor).length, 1, vendor);
    assert.equal(runsOf(base, vendor).length, 1, vendor);
  }
  // Safeway's run is v1's, whole: lease, receipts, offers, clips, record, release.
  assert.deepEqual(sentFor(base, 'safeway').map((s) => s.name), [
    'acquireLease', 'knownReceiptIds', 'postReceipts', 'postOffers', 'postClipEvents', 'postRun', 'releaseLease',
  ]);
  // Each store's own state record; Safeway's stays under v1's key.
  assert.ok(loop.area.data.state.lastGoodRunAt);
  assert.ok(loop.area.data['state:examplemart'].lastGoodRunAt);
  assert.equal(loop.area.data['state:examplemart'].lastRun.counts.offers_clipped, 2);
});

test('the fingerprint header goes on every ingest request for a store with accountId(), and only for it', async () => {
  const { server, base } = pinningServer();
  const loop = loopDeps({ server });
  await runVendors(loop.deps);
  const safewaySent = sentFor(base, 'safeway');
  const martSent = sentFor(base, 'examplemart');
  assert.ok(safewaySent.length > 0);
  assert.ok(safewaySent.every((s) => s.fingerprint === ''), 'Safeway has no accountId(): no header');
  assert.deepEqual(martSent.map((s) => s.name), [
    'acquireLease', 'knownReceiptIds', 'postReceipts', 'postOffers', 'postClipEvents', 'postRun', 'releaseLease',
  ]);
  assert.ok(martSent.every((s) => s.fingerprint === DIGEST), 'every ExampleMart request, the lease included');
  // The account ID is read in the tab before the lease is claimed.
  assert.equal(loop.adapters.examplemart.calls[0], 'accountId');
  assert.deepEqual(base.pins, { examplemart: DIGEST });
});

test('the salt is fetched once per store and cached; the raw account ID is never sent or stored', async () => {
  const { server, base } = pinningServer();
  const area = memoryArea();
  await runVendors(loopDeps({ server, area }).deps);
  await runVendors(loopDeps({ server, area }).deps);
  assert.deepEqual(base.saltCalls, ['examplemart']);
  assert.deepEqual(area.data.fingerprintSalts, { examplemart: { salt: SALT, server: SERVER_URL } });
  const everything = JSON.stringify(base.sent) + JSON.stringify(area.data);
  assert.equal(everything.includes(ACCOUNT), false);
});

test('per-store clip allowlist and pacing: only the store\'s own programs are clipped, at its own pace', async () => {
  const { server } = pinningServer();
  const loop = loopDeps({ server, vendors: [mart] });
  await runVendors(loop.deps);
  const clips = loop.adapters.examplemart.calls.filter((c) => c.startsWith('clip:'));
  assert.deepEqual(clips, ['clip:em-offer-1', 'clip:em-offer-3']); // 'points' is not on its allowlist
  assert.deepEqual(loop.clock.sleeps, [100, 100]); // its clipPauseMs, not Safeway's 0.3 to 0.8 s
});

test('the account label goes with the run record of its store only, and only when set', async () => {
  const { server, base } = pinningServer();
  await runVendors(loopDeps({ server }).deps);
  assert.equal(runsOf(base, 'examplemart')[0].account_label, 'main account');
  assert.equal('account_label' in runsOf(base, 'safeway')[0], false);
});

test('signed out at one store stops only that store, and the badge names it', async () => {
  const { server, base } = pinningServer();
  const loop = loopDeps({
    server,
    vendors: [mart, safeway],
    adapters: { examplemart: martAdapter({ signedIn: false }) },
  });
  const results = await runVendors(loop.deps);
  assert.deepEqual(results.map((r) => r.status), ['signed_out', 'ok']);
  assert.deepEqual(loop.adapters.examplemart.calls, ['accountId', 'checkSession']);
  assert.equal(runsOf(base, 'examplemart')[0].status, 'signed_out');
  assert.ok(loop.adapters.safeway.calls.includes('listOffers'));
  const badge = badgeView([
    { name: 'Safeway', state: await loop.stateFor('safeway').read() },
    { name: 'ExampleMart', state: await loop.stateFor('examplemart').read() },
  ]);
  assert.deepEqual(badge, { text: '!', title: 'Coupon Clipper: signed out of ExampleMart' });
});

test('a challenge at one store stops only that store: nothing more is called there', async () => {
  const { server } = pinningServer();
  const loop = loopDeps({
    server,
    vendors: [mart, safeway],
    adapters: { examplemart: martAdapter({ challengeOn: 'listReceipts' }) },
  });
  const results = await runVendors(loop.deps);
  assert.deepEqual(results.map((r) => [r.status, r.stopped]), [['failed', 'challenge'], ['ok', null]]);
  assert.deepEqual(loop.adapters.examplemart.calls, ['accountId', 'checkSession', 'listReceipts']);
  const martState = await loop.stateFor('examplemart').read();
  assert.equal(martState.needsOwner, 'challenge');
  assert.equal((await loop.stateFor('safeway').read()).needsOwner, null);
  assert.equal(badgeView([{ name: 'ExampleMart', state: martState }]).text, '!');
  assert.match(badgeView([{ name: 'ExampleMart', state: martState }]).title, /ExampleMart/);
});

test('a different account at one store: the lease is refused, nothing is saved or clipped there, and the others run', async () => {
  const { server, base } = pinningServer({ pins: { examplemart: OTHER_DIGEST } });
  const loop = loopDeps({ server, vendors: [mart, safeway] });
  const results = await runVendors(loop.deps);
  assert.deepEqual(results.map((r) => [r.vendor, r.outcome]), [['examplemart', 'account_mismatch'], ['safeway', 'ran']]);
  // Only the account ID was read at ExampleMart, and only the refused lease reached the server.
  assert.deepEqual(loop.adapters.examplemart.calls, ['accountId']);
  assert.deepEqual(sentFor(base, 'examplemart').map((s) => s.name), ['acquireLease']);
  assert.equal(base.named('postRun').filter((c) => c.args[0].vendor === 'examplemart').length, 0);
  const martState = await loop.stateFor('examplemart').read();
  assert.equal(martState.needsOwner, 'account_mismatch');
  assert.equal(martState.lastOutcome.outcome, 'account_mismatch');
  assert.deepEqual(badgeView([{ name: 'ExampleMart', state: martState }]), {
    text: '!',
    title: 'Coupon Clipper: a different account is signed in at ExampleMart',
  });
  assert.equal(results[1].status, 'ok');
  assert.ok(loop.adapters.safeway.calls.some((c) => c.startsWith('clip:')));
});

test('a mismatch later in the run stops the store at once: no clips and no run record', async () => {
  const { server, base } = pinningServer();
  base.refuse = (name, args) =>
    name === 'postOffers' && args[0] === 'examplemart' ? new AccountMismatchError({ error: 'account_mismatch', vendor: 'examplemart' }) : undefined;
  const loop = loopDeps({ server, vendors: [mart, safeway] });
  const results = await runVendors(loop.deps);
  assert.equal(results[0].stopped, 'account_mismatch');
  assert.equal(loop.adapters.examplemart.calls.some((c) => c.startsWith('clip:')), false);
  assert.equal(runsOf(base, 'examplemart').length, 0);
  assert.equal(await loop.deps.queue.size(), 0);
  assert.equal((await loop.stateFor('examplemart').read()).needsOwner, 'account_mismatch');
  assert.equal(results[1].status, 'ok');
});

test('a store with accountId() but no readable ID saves and clips nothing, and sends no header', async () => {
  const { server, base } = pinningServer();
  const loop = loopDeps({ server, vendors: [mart], adapters: { examplemart: martAdapter({ accountId: null }) } });
  const [result] = await runVendors(loop.deps);
  assert.equal(result.status, 'failed');
  assert.deepEqual(loop.adapters.examplemart.calls, ['accountId', 'checkSession']);
  assert.ok(sentFor(base, 'examplemart').every((s) => s.fingerprint === ''));
  assert.match(runsOf(base, 'examplemart')[0].errors[0].message, /no account fingerprint.*nothing was saved or clipped at ExampleMart/);
  assert.deepEqual(base.saltCalls, []); // no ID, so no salt was needed
});

test('server down with no salt yet: that store does nothing, while Safeway still clips offline as in v1', async () => {
  const { server } = pinningServer({ down: true });
  const loop = loopDeps({ server, vendors: [mart, safeway] });
  const results = await runVendors(loop.deps);
  assert.equal(results[0].status, 'failed');
  assert.equal(loop.adapters.examplemart.calls.some((c) => c === 'listOffers' || c.startsWith('clip:')), false);
  assert.ok(loop.adapters.safeway.calls.some((c) => c.startsWith('clip:')));
});

test('queued items keep the fingerprint of the account that made them and are sent with it', async () => {
  const area = memoryArea();
  const up = pinningServer();
  await runVendors(loopDeps({ server: up.server, area, vendors: [mart] }).deps); // caches the salt
  const down = pinningServer({ down: true });
  await runVendors(loopDeps({ server: down.server, area, vendors: [mart] }).deps);
  const queued = area.data.queue;
  assert.ok(queued.length > 0);
  assert.ok(queued.every((item) => item.fingerprint === DIGEST));

  const again = pinningServer();
  const loop = loopDeps({ server: again.server, area, vendors: [safeway] });
  await runVendors(loop.deps);
  // Flushed in Safeway's run, each with ExampleMart's fingerprint; Safeway's own calls have none.
  const flushed = again.base.sent.filter((s) => s.vendor === 'examplemart');
  assert.deepEqual(flushed.map((s) => s.name), ['postClipEvents', 'postRun']);
  assert.ok(flushed.every((s) => s.fingerprint === DIGEST));
  assert.ok(sentFor(again.base, 'safeway').every((s) => s.fingerprint === ''));
  assert.equal(area.data.queue.length, 0);
});

test('a crash in one store\'s run does not stop the next one', async () => {
  const { server } = pinningServer();
  const loop = loopDeps({ server, vendors: [mart, safeway] });
  const realStateFor = loop.deps.stateFor;
  loop.deps.stateFor = (id) => {
    const state = realStateFor(id);
    if (id !== 'examplemart') return state;
    return { ...state, read: state.read.bind(state), update: async () => { throw new Error('storage full'); } };
  };
  const results = await runVendors(loop.deps);
  assert.deepEqual(results.map((r) => r.outcome), ['crashed', 'ran']);
  assert.equal(results[1].status, 'ok');
});

test('due stores: enabled ones only, new stores start disabled, each judged by its own last good run', async () => {
  const area = memoryArea();
  const store = createStore(area);
  const stateFor = (id) => createState(store, stateKeyFor(id));
  const nowMs = Date.parse('2026-12-02T18:00:00Z');
  const base = { serverUrl: SERVER_URL, machine: 'laptop', enabled: true };
  const ids = async (settings, trigger) =>
    (await dueVendors({ settings, vendors: [safeway, mart], stateFor, trigger, nowMs })).map((v) => v.id);

  assert.deepEqual(await ids({ ...base, vendors: {} }, 'manual'), ['safeway']); // ExampleMart is off until turned on
  const both = { ...base, vendors: { examplemart: { enabled: true, accountLabel: '' } } };
  assert.deepEqual(await ids(both, 'manual'), ['safeway', 'examplemart']);
  assert.deepEqual(await ids({ ...base, vendors: { safeway: { enabled: false, accountLabel: '' } } }, 'manual'), []);

  await stateFor('safeway').update((s) => ({ ...s, lastGoodRunAt: '2026-12-02T17:00:00.000Z' }));
  assert.deepEqual(await ids(both, 'alarm'), ['examplemart']);
  assert.deepEqual(await ids(both, 'manual'), ['safeway', 'examplemart']);
  assert.deepEqual(await ids({ ...both, enabled: false }, 'alarm'), []);
});
