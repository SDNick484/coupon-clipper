// The Lunardi's (AppCard) adapter: offer and receipt normalizers, the offerType allowlist, clip
// pacing, the sign-in modal and 401 stopping only this store, and that no secret reaches the
// server. All data is synthetic: the token, customer ID, and phone number below are made up
// and are planted in the fake page's data so a leak would show.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountFingerprint, createSaltCache } from '../lib/fingerprint.js';
import { createQueue } from '../lib/queue.js';
import { runVendors } from '../lib/run.js';
import { clipTargets } from '../lib/steps.js';
import { createState, stateKeyFor } from '../lib/state.js';
import { createStore } from '../lib/store.js';
import { VENDORS, findVendor } from '../vendors/index.js';
import {
  LUNARDIS_CLIP_ALLOWLIST,
  LUNARDIS_CLIP_TYPES,
  LUNARDIS_PACING,
  LunardisChallengeError,
  createLunardisAdapter,
  isChallenge,
  lunardis,
  pageAppCard,
} from '../vendors/lunardis.js';
import {
  localTimestamp,
  normalizeLineItem,
  normalizeOffer,
  normalizeOfferList,
  normalizeReceiptDetail,
} from '../vendors/lunardis-normalize.js';
import { NormalizeError } from '../vendors/safeway-normalize.js';
import { safeway } from '../vendors/safeway.js';
import { fakeClock, fakeServer, fixture, memoryArea, stubAdapter } from './helpers.js';

const TOKEN = 'tok-SECRET-123';
const CUSTOMER = 'cust-0001';
const PHONE = '5550100';
const SALT = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const ALLOWED = 'buy_x_get_y_at_z_dollars_off_trig_list';
const SECRETS = [TOKEN, CUSTOMER, PHONE];

// ---- Normalizers ----------------------------------------------------------------------

test('an offer: program appcard, type, value text from the title, UPCs, and only named fields', () => {
  const { offers, warnings } = normalizeOfferList(fixture('lunardis-offers.json'));
  assert.deepEqual(warnings, ['offer has no usable id']);
  assert.deepEqual(offers.map((o) => o.offer_id), ['7000001', '7000002', '7000003', '7000004', '7000005']);
  const first = offers[0];
  assert.deepEqual(first, {
    offer_id: '7000001',
    program: 'appcard',
    status: 'unclipped',
    program_type: ALLOWED,
    value_text: 'SAVE $1.00',
    name: 'Example Yogurt',
    brand: 'Example Yogurt',
    description: 'Save $1.00 on any one Example Yogurt 32 oz tub. Limit 1 per visit.',
    category: 'Dairy',
    starts_at: localTimestamp('2026-12-01T00:00:00'),
    ends_at: localTimestamp('2026-12-31T23:59:59'),
    redemption_limit: 5,
    upc_list: ['0000000700001', '0000000700002'],
  });
  for (const offer of offers) {
    assert.equal(offer.program, 'appcard');
    assert.equal('clip_eligible' in offer, false);
    for (const secret of SECRETS) assert.equal(JSON.stringify(offer).includes(secret), false);
  }
});

test('offer status, category, expiry, a missing title, and a missing type', () => {
  const { offers } = normalizeOfferList(fixture('lunardis-offers.json'));
  const byId = Object.fromEntries(offers.map((o) => [o.offer_id, o]));
  assert.equal(byId['7000004'].status, 'clipped');
  assert.deepEqual(byId['7000004'].upc_list, []);
  assert.equal(byId['7000002'].category, 'Deli');
  // A date with no time expires at the end of that day.
  assert.equal(byId['7000002'].ends_at, new Date(2026, 11, 15, 23, 59, 59, 999).toISOString());
  // No title: the value text is built from saveValue (cents); no offerType: none is sent.
  assert.equal(byId['7000005'].value_text, '$3.00 off');
  assert.equal('program_type' in byId['7000005'], false);
  assert.equal('upc_list' in byId['7000002'] && byId['7000002'].upc_list.length, 1);
  assert.equal('redemption_limit' in byId['7000002'], false);
});

test('localTimestamp reads local times and refuses anything else', () => {
  assert.equal(localTimestamp('2026-12-31T23:59:59'), new Date(2026, 11, 31, 23, 59, 59).toISOString());
  assert.equal(localTimestamp('2026-12-31T07:00:00Z'), '2026-12-31T07:00:00.000Z');
  assert.equal(localTimestamp('2026-12-01', { endOfDay: false }), new Date(2026, 11, 1).toISOString());
  assert.equal(localTimestamp('12/31/2026'), null);
  assert.equal(localTimestamp(1767225600000), null);
  assert.equal(localTimestamp('2026-13-45T00:00:00'), null);
});

test('the clipped list forces status clipped, and the merge keeps an offer in both lists clipped', async () => {
  const adapter = createLunardisAdapter({ exec: fakePage().exec });
  const offers = await adapter.listOffers();
  assert.deepEqual(offers.map((o) => [o.offer_id, o.status]), [
    ['7000001', 'unclipped'],
    ['7000002', 'unclipped'],
    ['7000003', 'unclipped'],
    ['7000004', 'clipped'],
    ['7000005', 'unclipped'],
    ['7000007', 'clipped'],
  ]);
  // The offer in both lists keeps the gallery's copy, with the UPCs it had.
  assert.deepEqual(offers.find((o) => o.offer_id === '7000004').upc_list, []);
  assert.deepEqual(adapter.takeWarnings(), ['offer has no usable id']);
  assert.deepEqual(adapter.takeWarnings(), []);
});

test('an offer list that is not the expected shape is refused', () => {
  assert.throws(() => normalizeOfferList({ offers: 'nope' }), NormalizeError);
  assert.throws(() => normalizeOfferList(null), NormalizeError);
  assert.throws(() => normalizeOffer({ title: 'x' }), NormalizeError);
});

test('more than 1000 UPCs on one offer are cut to 1000 with a warning', () => {
  const upcList = Array.from({ length: 1002 }, (_, i) => String(1000000000000 + i));
  const warnings = [];
  const offer = normalizeOffer({ offerId: '7100001', offerType: ALLOWED, upcList }, { warnings });
  assert.equal(offer.upc_list.length, 1000);
  assert.match(warnings[0], /1002 UPCs/);
});

test('a receipt: lines without UPCs are sent by name, one with a UPC keeps it, money is cents', () => {
  const receipt = normalizeReceiptDetail(fixture('lunardis-receipt-501.json'), { receipt_id: 'aaaa00000000000000000501' });
  assert.deepEqual(receipt, {
    receipt_id: 'aaaa00000000000000000501',
    purchase_date: '2026-11-20',
    purchase_time: '18:57',
    item_count: 3,
    final_total_cents: 2067,
    tax_cents: 0,
    line_items: [
      { name: 'Example Yogurt 32 oz', quantity: 2, weight_item: false, regular_total_cents: 598, regular_price_cents: 299 },
      { name: 'Example Bread', quantity: 1, weight_item: false, upc: '0000000700006', regular_total_cents: 349, regular_price_cents: 349 },
      { name: 'Example Deli Turkey', quantity: 1.35, weight_item: true, regular_total_cents: 1120 },
    ],
  });
  for (const secret of SECRETS) assert.equal(JSON.stringify(receipt).includes(secret), false);
});

test('receipt problems are refused, not guessed: wrong receipt, no date, no lines, a line with no description', () => {
  const good = fixture('lunardis-receipt-501.json');
  assert.throws(() => normalizeReceiptDetail(good, { receipt_id: 'bbbb' }), /another receipt/);
  assert.throws(() => normalizeReceiptDetail({ receipt: { ...good.receipt, dateTime: 'soon' } }), /date/);
  assert.throws(() => normalizeReceiptDetail({ receipt: { id: 'r1', dateTime: '2026-11-20T10:00:00' } }), /no line items/);
  assert.throws(() => normalizeReceiptDetail('x'), /unrecognized/);
  assert.throws(() => normalizeLineItem({ quantity: 1 }, 0), /no description/);
  assert.throws(() => normalizeReceiptDetail({ receipt: { ...good.receipt, items: [{ quantity: 1 }] } }), /line 1/);
});

// ---- A fake appcard.com page ------------------------------------------------------------

// Stands in for exec(func, args). It records every request the adapter makes, answers like the
// page would, and checks that only pageAppCard is ever injected. `behavior` can make the page
// show the sign-in modal, answer 401 or a sign-in HTML page, or fail activations.
function fakePage({ modal = false, hasToken = true, probeStatus = 200, activate = () => ({ ok: true, status: 200, json: {} }), customerId = CUSTOMER } = {}) {
  const page = { requests: [], ops: [] };
  page.exec = async (func, args) => {
    assert.equal(func, pageAppCard, 'only pageAppCard runs in the page');
    const req = args[0];
    page.ops.push(req.op);
    if (req.op === 'session') return { ok: true, hasToken, hasBranch: true, hasMerchant: true, signInModal: modal };
    if (req.op === 'account') return { ok: true, customerId };
    page.requests.push(req);
    // The adapter sends placeholders; the page fills them in. None of the secrets may be here.
    for (const secret of SECRETS) assert.equal(JSON.stringify(req).includes(secret), false, 'a secret in a request');
    if (/page_size=1&/.test(req.url) && probeStatus !== 200) {
      return { ok: false, status: probeStatus };
    }
    if (/unclipped_recommendation_flag/.test(req.url)) return { ok: true, status: 200, json: fixture('lunardis-offers.json') };
    if (/offers\/clipped/.test(req.url)) return { ok: true, status: 200, json: fixture('lunardis-clipped.json') };
    if (/\/activate/.test(req.url)) return activate(req, page);
    if (/\/receipts\//.test(req.url)) return { ok: true, status: 200, json: fixture('lunardis-receipt-501.json') };
    return { ok: false, status: 404 };
  };
  page.activations = () => page.requests.filter((r) => /\/activate/.test(r.url));
  return page;
}

test('the adapter reads the offer list and the receipt through the page, with placeholders only', async () => {
  const page = fakePage();
  const adapter = createLunardisAdapter({ exec: page.exec });
  assert.deepEqual(await adapter.checkSession(), { signedIn: true, storeId: null });
  await adapter.listOffers();
  assert.equal(await adapter.accountId(), CUSTOMER);
  const receipt = await adapter.getReceipt('aaaa00000000000000000501');
  assert.equal(receipt.receipt_id, 'aaaa00000000000000000501');
  assert.deepEqual(page.requests.map((r) => [r.method, r.url.split('?')[0]]), [
    ['GET', '/baseapi/1.0/token/{token}/offers/unclipped_recommendation_flag'],
    ['GET', '/baseapi/1.0/token/{token}/offers/unclipped_recommendation_flag'],
    ['GET', '/baseapi/1.0/token/{token}/offers/clipped'],
    ['GET', '/baseapi/1.0/merchant/{merchant}/receipts/aaaa00000000000000000501'],
  ]);
  assert.match(page.requests[1].url, /page_size=1000.*branch_id=\{branch_id\}.*unclipped_only=False/);
  assert.equal(page.requests[3].apiKey, true);
  await assert.rejects(adapter.getReceipt('../x'), /valid id/);
});

test('listReceipts reports no receipts and calls nothing: the receipt-list request is not captured yet', async () => {
  const page = fakePage();
  const adapter = createLunardisAdapter({ exec: page.exec });
  assert.deepEqual(await adapter.listReceipts(), []);
  assert.deepEqual(page.ops, []);
});

test('checkSession: signed out with no token, with the sign-in modal open, or on a 401; other errors throw', async () => {
  const none = createLunardisAdapter({ exec: fakePage({ hasToken: false }).exec });
  assert.deepEqual(await none.checkSession(), { signedIn: false, storeId: null });
  const modalPage = fakePage({ modal: true });
  assert.deepEqual(await createLunardisAdapter({ exec: modalPage.exec }).checkSession(), { signedIn: false, storeId: null });
  assert.deepEqual(modalPage.requests, []); // nothing is called while the modal is open
  assert.deepEqual(await createLunardisAdapter({ exec: fakePage({ probeStatus: 401 }).exec }).checkSession(), { signedIn: false, storeId: null });
  await assert.rejects(createLunardisAdapter({ exec: fakePage({ probeStatus: 500 }).exec }).checkSession(), /HTTP 500/);
});

test('isChallenge: a 401, an HTML page, or the modal; a 200 answer or a 500 is not', () => {
  assert.equal(isChallenge({ ok: false, status: 401 }), true);
  assert.equal(isChallenge({ ok: true, status: 200, html: true }), true);
  assert.equal(isChallenge({ ok: true, status: 200, signInModal: true }), true);
  assert.equal(isChallenge({ ok: true, status: 200, json: {} }), false);
  assert.equal(isChallenge({ ok: false, status: 500 }), false);
  assert.equal(isChallenge(null), false);
  assert.equal(new LunardisChallengeError(401).challenge, true);
});

// ---- The registry entry -----------------------------------------------------------------

test('the registry entry: appcard.com, the session page, the fingerprint, off by default, one line each', () => {
  assert.equal(findVendor('lunardis'), lunardis);
  assert.equal(VENDORS[0], safeway);
  assert.ok(VENDORS.includes(lunardis));
  assert.equal(lunardis.name, "Lunardi's");
  assert.equal(lunardis.origin, 'https://appcard.com');
  assert.equal(lunardis.sessionUrl, 'https://appcard.com/app/available-coupons');
  assert.equal(lunardis.hasAccountId, true);
  assert.equal(lunardis.enabledByDefault, undefined);
  assert.equal(typeof createLunardisAdapter({ exec: async () => null }).accountId, 'function');
  assert.deepEqual([...lunardis.clipAllowlist], ['appcard']);
});

test('pacing is the v2 design 5.4 numbers: 0.3 to 0.8 s per clip, 15 to 25 s every 12, 5 failures stop', () => {
  assert.deepEqual(LUNARDIS_PACING, {
    detailPauseMs: [300, 800],
    clipPauseMs: [300, 800],
    clipBatchSize: 12,
    clipBatchPauseMs: [15000, 25000],
    consecutiveFailureStop: 5,
  });
  assert.ok(Object.isFrozen(LUNARDIS_PACING));
});

// ---- The offerType allowlist --------------------------------------------------------------

test('the extension allowlist is the server one: program appcard and the one captured offerType', () => {
  assert.deepEqual([...LUNARDIS_CLIP_ALLOWLIST], ['appcard']);
  assert.deepEqual([...LUNARDIS_CLIP_TYPES], [ALLOWED]);
  assert.ok(Object.isFrozen(LUNARDIS_CLIP_ALLOWLIST) && Object.isFrozen(LUNARDIS_CLIP_TYPES));
});

test('an offer of an unknown or missing type is never a clip target, and clip() refuses it too', async () => {
  const adapter = createLunardisAdapter({ exec: fakePage().exec });
  const offers = await adapter.listOffers();
  const now = Date.parse('2026-12-02T18:00:00Z');
  const targets = clipTargets(offers, lunardis.clipAllowlist, now, (o) => adapter.canClip(o));
  // 7000003 has another type, 7000005 has none, 7000004 and 7000007 are clipped already.
  assert.deepEqual(targets.map((o) => o.offer_id), ['7000001', '7000002']);
  // Without the adapter's test the program allowlist alone would let them through.
  assert.deepEqual(clipTargets(offers, lunardis.clipAllowlist, now).map((o) => o.offer_id), ['7000001', '7000002', '7000003', '7000005']);
  for (const id of ['7000003', '7000005']) {
    await assert.rejects(adapter.clip(offers.find((o) => o.offer_id === id)), /not on the allowlist/);
  }
  await assert.rejects(adapter.clip({ offer_id: '1', program: 'appcard', program_type: 'x' }), /not on the allowlist/);
  await assert.rejects(adapter.clip({ offer_id: '1', program: 'MF', program_type: ALLOWED }), /not on the allowlist/);
  assert.deepEqual(await adapter.clip(offers[0]), { ok: true });
});

test('clip() activates with PUT, treats an already-activated answer as success, and reports other errors', async () => {
  const adapter = createLunardisAdapter({
    exec: fakePage({
      activate: (req) => (req.url.includes('/7000001/')
        ? { ok: false, status: 400, message: 'Offer already clipped' }
        : { ok: false, status: 500, message: 'boom 123456789' }),
    }).exec,
  });
  const offers = await adapter.listOffers();
  assert.deepEqual(await adapter.clip(offers[0]), { ok: true, alreadyClipped: true });
  const failed = await adapter.clip(offers[1]);
  assert.equal(failed.ok, false);
  assert.equal(failed.stop, undefined);
  assert.equal(failed.httpStatus, 500);
  assert.match(failed.error, /HTTP 500 \(boom #\)/);
});

// ---- Whole runs ----------------------------------------------------------------------------

// A server double that records every request with its fingerprint, and answers the salt.
function recordingServer() {
  const base = fakeServer();
  base.sent = [];
  const routes = ['knownReceiptIds', 'postReceipts', 'postOffers', 'postClipEvents', 'acquireLease', 'releaseLease', 'postRun'];
  const client = (fingerprint) => {
    const out = { withFingerprint: (hex) => client(hex), fingerprintSalt: async () => SALT };
    for (const name of routes) {
      out[name] = async (...args) => {
        const vendor = name === 'postRun' ? args[0].vendor : args[0];
        base.sent.push({ name, vendor, fingerprint, args });
        return base[name](...args);
      };
    }
    return out;
  };
  return { server: client(''), base };
}

function loop({ server, page, vendors = [lunardis], clock = fakeClock(), safewayAdapter = stubAdapter() }) {
  const store = createStore(memoryArea());
  const states = {};
  const adapters = { lunardis: createLunardisAdapter({ exec: page.exec }), safeway: safewayAdapter };
  return {
    adapters,
    clock,
    states,
    deps: {
      settings: { serverUrl: 'https://app.example.com', machine: 'laptop', enabled: true, vendors: { lunardis: { enabled: true, accountLabel: 'Lunardi\'s account' } } },
      vendors,
      server,
      salts: createSaltCache({ store, server, serverUrl: 'https://app.example.com' }),
      queue: createQueue(store),
      stateFor: (id) => (states[id] ||= createState(store, stateKeyFor(id))),
      withAdapterFor: (vendor) => async (fn) => fn(adapters[vendor.id]),
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0.5,
      version: '0.2.0',
    },
  };
}

const sentFor = (base, vendor) => base.sent.filter((s) => s.vendor === vendor);

test('a run: the fingerprint goes on every request, only the allowed offers are activated, the list step is skipped cleanly', async () => {
  const { server, base } = recordingServer();
  const page = fakePage();
  const run = loop({ server, page });
  const [result] = await runVendors(run.deps);
  assert.equal(result.status, 'ok');
  assert.deepEqual(page.activations().map((r) => r.url.match(/offers\/(\d+)\//)[1]), ['7000001', '7000002']);
  assert.ok(page.activations().every((r) => r.method === 'PUT'));
  const digest = await accountFingerprint(SALT, CUSTOMER);
  const sent = sentFor(base, 'lunardis');
  assert.ok(sent.length > 0);
  assert.ok(sent.every((s) => s.fingerprint === digest), 'every ingest request carries the fingerprint');
  // The receipts step found nothing and pushed nothing; the snapshot went up with every offer.
  assert.equal(base.receiptsPosted.length, 0);
  const snapshot = base.offersPosted[0];
  assert.deepEqual(snapshot.map((o) => o.offer_id), ['7000001', '7000002', '7000003', '7000004', '7000005', '7000007']);
  assert.deepEqual(snapshot.find((o) => o.offer_id === '7000003').program_type, 'points_multiplier_example');
  assert.deepEqual(base.eventsPosted.map((e) => [e.offer_id, e.result]), [['7000001', 'ok'], ['7000002', 'ok']]);
  const record = base.named('postRun')[0].args[0];
  assert.equal(record.account_label, "Lunardi's account");
  assert.equal(record.receipts_new, 0);
  assert.equal(record.offers_clipped, 2);
});

test('clip pacing: a random 0.3 to 0.8 s before each clip and a 15 to 25 s pause every 12', async () => {
  const many = {
    offers: Array.from({ length: 25 }, (_, i) => ({
      offerId: String(7200000 + i), activated: false, title: 'SAVE $1.00', saveValue: '100',
      brand: 'Example Brand', offerType: ALLOWED, upcList: [],
    })),
  };
  const page = fakePage();
  const inner = page.exec;
  page.exec = async (func, args) => {
    if (args[0].op === 'fetch' && /unclipped_recommendation_flag/.test(args[0].url) && !/page_size=1&/.test(args[0].url)) {
      page.requests.push(args[0]);
      return { ok: true, status: 200, json: many };
    }
    return inner(func, args);
  };
  const { server } = recordingServer();
  const run = loop({ server, page });
  const [result] = await runVendors(run.deps);
  assert.equal(result.status, 'ok');
  assert.equal(page.activations().length, 25);
  // random() is 0.5: 550 ms before each clip, 20 s after the 12th and the 24th.
  const expected = [];
  for (let i = 0; i < 25; i += 1) {
    if (i > 0 && i % 12 === 0) expected.push(20000);
    expected.push(550);
  }
  assert.deepEqual(run.clock.sleeps, expected);
});

test('five clip failures in a row stop clipping', async () => {
  const page = fakePage({ activate: () => ({ ok: false, status: 500, message: 'nope' }) });
  const many = { offers: Array.from({ length: 8 }, (_, i) => ({ offerId: String(7300000 + i), offerType: ALLOWED, title: 'SAVE $1.00' })) };
  const inner = page.exec;
  page.exec = async (func, args) => (args[0].op === 'fetch' && /page_size=1000.*unclipped_only/.test(args[0].url)
    ? { ok: true, status: 200, json: many }
    : inner(func, args));
  const { server, base } = recordingServer();
  await runVendors(loop({ server, page }).deps);
  assert.equal(page.activations().length, 5);
  assert.equal(base.named('postRun')[0].args[0].clip_failures, 5);
});

test('a 401 on a clip stops this store at the first one and leaves Safeway running', async () => {
  const { server, base } = recordingServer();
  const page = fakePage({ activate: () => ({ ok: false, status: 401 }) });
  const run = loop({ server, page, vendors: [lunardis, safeway] });
  const results = await runVendors(run.deps);
  assert.equal(page.activations().length, 1, 'no further clip is tried after the 401');
  assert.deepEqual(results.map((r) => r.vendor), ['lunardis', 'safeway']);
  assert.equal(results[0].status, 'clip_errors');
  assert.equal(results[1].status, 'ok');
  assert.ok(run.adapters.safeway.calls.includes('listOffers'));
  const events = base.eventsPosted.filter((e) => e.offer_id.startsWith('7'));
  assert.deepEqual(events.map((e) => [e.offer_id, e.result, e.http_status]), [['7000001', 'error', 401]]);
});

test('the sign-in modal stops this store before any call, and Safeway still runs', async () => {
  const { server, base } = recordingServer();
  const page = fakePage({ modal: true });
  const run = loop({ server, page, vendors: [lunardis, safeway] });
  const results = await runVendors(run.deps);
  assert.deepEqual(results.map((r) => [r.vendor, r.status, r.stopped]), [
    ['lunardis', 'signed_out', 'signed_out'],
    ['safeway', 'ok', null],
  ]);
  assert.deepEqual(page.requests, []);
  assert.equal(base.offersPosted.length, 1); // only Safeway's snapshot
  assert.equal((await run.states.lunardis.read()).needsOwner, 'signed_out');
  assert.equal((await run.states.safeway.read()).needsOwner, null);
});

test('a 401 on the session probe is signed out, and nothing else is called', async () => {
  const { server } = recordingServer();
  const page = fakePage({ probeStatus: 401 });
  const [result] = await runVendors(loop({ server, page }).deps);
  assert.equal(result.status, 'signed_out');
  assert.equal(page.requests.length, 1);
});

test('no account ID in the page: nothing is saved or clipped, and no request carries a fingerprint', async () => {
  const { server, base } = recordingServer();
  const page = fakePage({ customerId: null });
  const [result] = await runVendors(loop({ server, page }).deps);
  assert.equal(result.status, 'failed');
  // Only the session probe was made: no offer list, no clip.
  assert.deepEqual(page.requests.map((r) => r.url.includes('page_size=1&')), [true]);
  assert.equal(base.eventsPosted.length, 0);
  assert.ok(sentFor(base, 'lunardis').every((s) => !s.fingerprint));
  assert.equal(base.offersPosted.length, 0);
});

test('the session token, customer ID, and phone number never appear in anything sent to the server', async () => {
  const { server, base } = recordingServer();
  // The page's offers carry the customer ID, phone, and a token in an image URL (the fixture);
  // a failing clip's message carries a long digit run.
  const page = fakePage({ activate: () => ({ ok: false, status: 500, message: `failed for ${PHONE}${PHONE}` }) });
  const adapter = createLunardisAdapter({ exec: page.exec });
  const run = loop({ server, page });
  await runVendors(run.deps);
  // A receipt is normalized from JSON that carries all three, too.
  const receipt = await adapter.getReceipt('aaaa00000000000000000501');
  const everything = JSON.stringify([
    base.sent.map((s) => ({ name: s.name, args: s.args })),
    base.offersPosted,
    base.eventsPosted,
    base.named('postRun').map((c) => c.args),
    receipt,
    await run.states.lunardis.read(),
  ]);
  assert.ok(base.sent.length > 0 && base.offersPosted.length > 0);
  for (const secret of SECRETS) assert.equal(everything.includes(secret), false, `${secret} leaked`);
  assert.equal(JSON.stringify(page.requests).includes('tok-'), false);
});

// ---- The in-page function, against a stubbed page ------------------------------------------

test('pageAppCard fills the token into the URL inside the page and never returns it', async () => {
  const urls = [
    `https://appcard.com/baseapi/1.0/token/${TOKEN}/offers/clipped?branch_id=br-9999&api_key=key-0000&page_size=1000`,
    'https://appcard.com/baseapi/1.0/merchant/merch-0001/something',
  ];
  const keys = { customerProfile: JSON.stringify({ user: { customer_id: CUSTOMER, phone: PHONE } }) };
  const storage = {
    get length() { return Object.keys(keys).length; },
    key: (i) => Object.keys(keys)[i],
    getItem: (k) => keys[k] ?? null,
  };
  const fetched = [];
  const saved = Object.fromEntries(['window', 'document', 'performance', 'location', 'fetch', 'getComputedStyle'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set('window', { localStorage: storage, sessionStorage: { length: 0, key: () => null, getItem: () => null } });
  set('document', { querySelectorAll: () => [] });
  set('performance', { getEntriesByType: () => urls.map((name) => ({ name })) });
  set('location', { href: 'https://appcard.com/app/available-coupons' });
  set('getComputedStyle', () => ({ visibility: 'visible' }));
  set('fetch', async (url, init) => {
    fetched.push({ url, init });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"offers":[]}' };
  });
  try {
    const session = await pageAppCard({ op: 'session' });
    assert.deepEqual(session, { ok: true, hasToken: true, hasBranch: true, hasMerchant: true, signInModal: false });
    assert.deepEqual(await pageAppCard({ op: 'account' }), { ok: true, customerId: CUSTOMER });
    const result = await pageAppCard({
      op: 'fetch',
      method: 'PUT',
      url: '/baseapi/1.0/token/{token}/offers/7000001/activate?branchId={branch_id}',
      apiKey: true,
    });
    assert.deepEqual(result, { ok: true, status: 200, json: { offers: [] }, html: false, message: null });
    assert.equal(fetched[0].url, `/baseapi/1.0/token/${TOKEN}/offers/7000001/activate?branchId=br-9999&api_key=key-0000`);
    assert.equal(fetched[0].init.method, 'PUT');
    assert.equal(fetched[0].init.credentials, 'include');
    // A placeholder the page cannot fill is an error, and no call is made.
    urls.length = 0;
    assert.deepEqual(await pageAppCard({ op: 'session' }), { ok: true, hasToken: false, hasBranch: false, hasMerchant: false, signInModal: false });
    assert.deepEqual(await pageAppCard({ op: 'fetch', url: '/x/{token}' }), { ok: false, status: 0, error: 'no token in the page' });
    assert.equal(fetched.length, 1);
  } finally {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});
