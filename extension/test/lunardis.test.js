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
  normalizeOrdersCount,
  normalizeOrdersMonth,
  normalizeReceiptDetail,
  normalizeReceiptHeader,
} from '../vendors/lunardis-normalize.js';
import { NormalizeError } from '../vendors/safeway-normalize.js';
import { safeway } from '../vendors/safeway.js';
import { fakeClock, fakeServer, fixture, memoryArea, stubAdapter } from './helpers.js';

const TOKEN = 'tok-SECRET-123';
const CUSTOMER = 'cust-0001';
const PHONE = '5550100';
const SALT = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const ALLOWED = 'buy_x_get_y_at_z_dollars_off_trig_list';
const AUTH_TOKEN = 'auth-SECRET-456';
const RECEIPT_ID = '900000501';
// Planted in the fake page's data. The receipt detail carries the store's address and phone, the
// tenders, and the customer; none of it may reach a request, the server, or the run state.
const SECRETS = [TOKEN, AUTH_TOKEN, CUSTOMER, PHONE, '1 Example Way', '555-0100', 'device-0001', 'last4', 'Example Market 9999'];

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

test('ordersCount: the months with visits, newest first', () => {
  assert.deepEqual(normalizeOrdersCount(fixture('lunardis-orders-count.json')), [
    { year: 2026, month: 11 },
    { year: 2026, month: 10 },
    { year: 2025, month: 12 },
  ]);
  assert.deepEqual(normalizeOrdersCount({ years: [] }), []);
  assert.deepEqual(normalizeOrdersCount({ years: [{ year: 2025, months: [{ month: 1, visits: 1 }, { month: 3, visits: 2 }] }, { year: 2026, months: [{ month: 2, visits: 1 }] }] }), [
    { year: 2026, month: 2 }, { year: 2025, month: 3 }, { year: 2025, month: 1 },
  ]);
  assert.throws(() => normalizeOrdersCount({}), NormalizeError);
  assert.throws(() => normalizeOrdersCount({ years: [{ year: 2026 }] }), NormalizeError);
});

test('a month of receipts: the ID as a string, the date from year, month, and day, the totals in cents', () => {
  const { headers, warnings } = normalizeOrdersMonth(fixture('lunardis-orders-2026-11.json'), { year: 2026, month: 11 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(headers, [
    { receipt_id: '900000501', purchase_date: '2026-11-20', final_total_cents: 1867, tax_cents: 0 },
    { receipt_id: '900000502', purchase_date: '2026-11-08', final_total_cents: 450, tax_cents: 36 },
  ]);
  const odd = normalizeOrdersMonth({ receipts: [{ day: 31, id: 1, totalAmount: 1 }, { day: 3 }, { day: 5, id: 7, totalAmount: 1 }] }, { year: 2026, month: 11 });
  assert.deepEqual(odd.headers.map((h) => h.receipt_id), ['7']);
  assert.equal(odd.warnings.length, 2);
  assert.throws(() => normalizeOrdersMonth({}, { year: 2026, month: 11 }), NormalizeError);
  assert.throws(() => normalizeReceiptHeader({ id: 5, day: 1 }, { year: 2026, month: 13 }), /date/);
});

test('a receipt: lines go by name with no UPC, the line total is reduced_total_cents, the time is read in UTC', () => {
  const header = { receipt_id: RECEIPT_ID, purchase_date: '2026-11-20', final_total_cents: 1867, tax_cents: 0 };
  const receipt = normalizeReceiptDetail(fixture('lunardis-receipt-501.json'), header);
  assert.deepEqual(receipt, {
    receipt_id: RECEIPT_ID,
    purchase_date: '2026-11-20',
    purchase_time: '18:57', // the store's wall clock encoded as UTC: never converted to a zone
    item_count: 5,
    store_id: '9999',
    final_total_cents: 1867,
    tax_cents: 0,
    line_items: [
      { name: 'Example Yogurt 32 oz', quantity: 2, weight_item: false, reduced_total_cents: 598 },
      { name: 'Example Bread', quantity: 1, weight_item: false, reduced_total_cents: 349 },
      { name: 'Example Deli Turkey', quantity: 3, weight_item: false, reduced_total_cents: 1120 },
      { name: 'CRV Deposit', quantity: 2, weight_item: false, reduced_total_cents: 10 },
      { name: 'Example Coupon Adjustment', quantity: 1, weight_item: false, reduced_total_cents: -210 },
    ],
  });
  // The lines add up to the receipt's total, and none carries an ID, a UPC, or a regular price.
  assert.equal(receipt.line_items.reduce((sum, l) => sum + l.reduced_total_cents, 0), receipt.final_total_cents);
  for (const line of receipt.line_items) {
    for (const key of ['upc', 'bpn', 'tcin', 'dpci', 'regular_price_cents', 'regular_total_cents']) assert.equal(key in line, false);
  }
  const text = JSON.stringify(receipt);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, secret);
  assert.equal(text.includes('90000000001'), false, 'the internal item ID is not sent');
});

test('receipt quantities: a negative or missing itemAmount keeps the line', () => {
  assert.equal(normalizeLineItem({ itemName: 'Return', itemAmount: -2, price: -4 }, 0).quantity, 2);
  assert.equal(normalizeLineItem({ itemName: 'Adjustment', price: -1 }, 0).quantity, 1);
  assert.equal(normalizeLineItem({ itemName: 'Free item', itemAmount: 1, price: 0 }, 0).reduced_total_cents, 0);
  assert.equal('reduced_total_cents' in normalizeLineItem({ itemName: 'No price', itemAmount: 1 }, 0), false);
});

test('receipt problems are refused, not guessed: a bad shape, no date, no lines, a line with no name', () => {
  const good = fixture('lunardis-receipt-501.json');
  const header = { receipt_id: RECEIPT_ID };
  assert.throws(() => normalizeReceiptDetail('x', header), /unrecognized/);
  assert.throws(() => normalizeReceiptDetail({ ...good, shoppingHistoryItems: undefined }, header), /unrecognized/);
  assert.throws(() => normalizeReceiptDetail(good, {}), /no usable id/);
  assert.throws(() => normalizeReceiptDetail({ ...good, shoppingHistory: { timestamp: 'soon' } }, header), /date/);
  // With a bad timestamp, the list's date stands and no time is sent.
  const dated = normalizeReceiptDetail({ ...good, shoppingHistory: { timestamp: 'soon', totalAmount: 1 } }, { ...header, purchase_date: '2026-11-20' });
  assert.equal(dated.purchase_date, '2026-11-20');
  assert.equal('purchase_time' in dated, false);
  assert.throws(() => normalizeLineItem({ itemAmount: 1 }, 0), /no name/);
  assert.throws(() => normalizeReceiptDetail({ ...good, shoppingHistoryItems: [{ itemAmount: 1 }] }, header), /line 1/);
});

// ---- A fake appcard.com page ------------------------------------------------------------

// Stands in for exec(func, args). It records every request the adapter makes, answers like the
// page would, and checks that only pageAppCard is ever injected. `behavior` can make the page
// show the sign-in modal, answer 401 or a sign-in HTML page, or fail activations.
function fakePage({
  modal = false,
  hasToken = true,
  probeStatus = 200,
  activate = () => ({ ok: true, status: 200, json: {} }),
  customerId = CUSTOMER,
  months = true,
  listStatus = 200,
} = {}) {
  const page = { requests: [], ops: [] };
  const count = months ? fixture('lunardis-orders-count.json') : { years: [] };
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
    if (/\/ordersCount$/.test(req.url)) {
      return listStatus === 200 ? { ok: true, status: 200, json: count } : { ok: false, status: listStatus, message: 'Invalid token passed' };
    }
    const month = req.url.match(/\/merchant\/\{merchant\}\/(\d{4})\/(\d{2})\/orders\?/);
    if (month) return { ok: true, status: 200, json: fixture(`lunardis-orders-${month[1]}-${month[2]}.json`) };
    if (/\/receipts\//.test(req.url)) return { ok: true, status: 200, json: fixture('lunardis-receipt-501.json') };
    return { ok: false, status: 404 };
  };
  page.activations = () => page.requests.filter((r) => /\/activate/.test(r.url));
  return page;
}

test('the adapter reads offers and receipts through the page, with placeholders only', async () => {
  const page = fakePage();
  const adapter = createLunardisAdapter({ exec: page.exec, sleep: async () => {} });
  assert.deepEqual(await adapter.checkSession(), { signedIn: true, storeId: null });
  await adapter.listOffers();
  assert.equal(await adapter.accountId(), CUSTOMER);
  assert.deepEqual(page.requests.map((r) => [r.method, r.url.split('?')[0]]), [
    ['GET', '/baseapi/1.0/token/{token}/offers/unclipped_recommendation_flag'],
    ['GET', '/baseapi/1.0/token/{token}/offers/unclipped_recommendation_flag'],
    ['GET', '/baseapi/1.0/token/{token}/offers/clipped'],
  ]);
  assert.match(page.requests[1].url, /page_size=1000.*branch_id=\{branch_id\}.*unclipped_only=False/);
  await assert.rejects(adapter.getReceipt('../x'), /valid id/);
});

test('listReceipts: ordersCount, then one paced call per month with visits, newest first, both headers on every call', async () => {
  const page = fakePage();
  const sleeps = [];
  const adapter = createLunardisAdapter({ exec: page.exec, sleep: async (ms) => sleeps.push(ms), random: () => 0.5 });
  const headers = await adapter.listReceipts();
  assert.deepEqual(headers.map((h) => [h.receipt_id, h.purchase_date]), [
    ['900000501', '2026-11-20'],
    ['900000502', '2026-11-08'],
    ['900000503', '2026-10-03'],
    ['900000504', '2025-12-24'],
  ]);
  assert.deepEqual(page.requests.map((r) => r.url), [
    '/baseapi/1.0/merchant/{merchant}/ordersCount',
    '/baseapi/1.0/merchant/{merchant}/2026/11/orders?branch_id={branch_id}',
    '/baseapi/1.0/merchant/{merchant}/2026/10/orders?branch_id={branch_id}',
    '/baseapi/1.0/merchant/{merchant}/2025/12/orders?branch_id={branch_id}',
  ]);
  for (const request of page.requests) {
    assert.deepEqual(request.headers, { 'api-key': '{api_key}', 'x-authentication-token': '{auth_token}' });
    assert.equal(request.method, 'GET');
  }
  assert.deepEqual(sleeps, [550, 550, 550]); // 0.3 to 0.8 s before each month's call
  assert.deepEqual(adapter.takeWarnings(), []);
});

test('getReceipt: the authenticationToken goes in the query and no header; the list entry fills what the detail lacks', async () => {
  const page = fakePage();
  const adapter = createLunardisAdapter({ exec: page.exec, sleep: async () => {} });
  await adapter.listReceipts();
  page.requests.length = 0;
  const receipt = await adapter.getReceipt(RECEIPT_ID);
  assert.equal(receipt.receipt_id, RECEIPT_ID);
  assert.deepEqual(page.requests.map((r) => [r.method, r.url, r.headers]), [
    ['GET', `/baseapi/1.0/merchant/{merchant}/receipts/${RECEIPT_ID}?authenticationToken={auth_token}`, undefined],
  ]);
});

test('a refused receipt list (403, invalid token) is an error, not an empty list', async () => {
  const adapter = createLunardisAdapter({ exec: fakePage({ listStatus: 403 }).exec, sleep: async () => {} });
  await assert.rejects(adapter.listReceipts(), /HTTP 403 \(Invalid token passed\)/);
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
    listPauseMs: [300, 800],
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

// Seen on the first live run: the activate answers 200 with a body that is not JSON, labelled
// text/html, and the offer is clipped. That is a success, not a sign-in page.
test('clip(): a 200 with no JSON body is a clip; an HTML page or a 401 still stops clipping', async () => {
  const answers = {
    7000001: { ok: true, status: 200, json: null, html: false, message: null },
    7000002: { ok: true, status: 200, json: null, html: true, message: null },
  };
  const adapter = createLunardisAdapter({
    exec: fakePage({ activate: (req) => answers[req.url.match(/offers\/(\d+)\/activate/)[1]] }).exec,
  });
  const offers = await adapter.listOffers();
  const byId = (id) => offers.find((o) => o.offer_id === id);
  assert.deepEqual(await adapter.clip(byId('7000001')), { ok: true });
  const page = await adapter.clip(byId('7000002'));
  assert.equal(page.ok, false);
  assert.equal(page.stop, true);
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

test('a run: receipts and offers reach the server with the fingerprint, and only the allowed offers are activated', async () => {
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
  // All four receipts were listed and fetched, and pushed by name (no UPC, no regular price).
  assert.deepEqual(base.receiptsPosted.map((r) => r.receipt_id), ['900000501', '900000502', '900000503', '900000504']);
  assert.ok(base.receiptsPosted.every((r) => r.line_items.length === 5 && r.line_items.every((l) => !('upc' in l))));
  assert.equal(base.receiptsPosted[0].purchase_date, '2026-11-20');
  const snapshot = base.offersPosted[0];
  assert.deepEqual(snapshot.map((o) => o.offer_id), ['7000001', '7000002', '7000003', '7000004', '7000005', '7000007']);
  assert.deepEqual(snapshot.find((o) => o.offer_id === '7000003').program_type, 'points_multiplier_example');
  assert.deepEqual(base.eventsPosted.map((e) => [e.offer_id, e.result]), [['7000001', 'ok'], ['7000002', 'ok']]);
  const record = base.named('postRun')[0].args[0];
  assert.equal(record.account_label, "Lunardi's account");
  assert.equal(record.receipts_new, 4);
  assert.equal(record.offers_clipped, 2);
  // The same fixture answers every receipt, so the totals come from it, not the lists.
  assert.equal(page.requests.filter((r) => /\/receipts\//.test(r.url)).length, 4);
});

test('clip pacing: a random 0.3 to 0.8 s before each clip and a 15 to 25 s pause every 12', async () => {
  const many = {
    offers: Array.from({ length: 25 }, (_, i) => ({
      offerId: String(7200000 + i), activated: false, title: 'SAVE $1.00', saveValue: '100',
      brand: 'Example Brand', offerType: ALLOWED, upcList: [],
    })),
  };
  const page = fakePage({ months: false });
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

test('no token, customer ID, phone, address, or tender detail appears in anything sent to the server', async () => {
  const { server, base } = recordingServer();
  // The page's offers carry the customer ID, phone, and a token in an image URL, and the receipt
  // detail carries the store's address and phone, the tenders, the customer, and a token (the
  // fixtures); a failing clip's message carries a long digit run.
  const page = fakePage({ activate: () => ({ ok: false, status: 500, message: `failed for ${PHONE}${PHONE}` }) });
  const run = loop({ server, page });
  await runVendors(run.deps);
  const everything = JSON.stringify([
    base.receiptsPosted,
    base.sent.map((s) => ({ name: s.name, args: s.args })),
    base.offersPosted,
    base.eventsPosted,
    base.named('postRun').map((c) => c.args),
    await run.states.lunardis.read(),
  ]);
  assert.ok(base.sent.length > 0 && base.offersPosted.length > 0 && base.receiptsPosted.length === 4);
  assert.equal(base.receiptsPosted[0].store_id, '9999'); // branchId is the one branchDetails field sent
  for (const secret of SECRETS) assert.equal(everything.includes(secret), false, `${secret} leaked`);
  assert.equal(JSON.stringify(page.requests).includes('tok-'), false);
});

// ---- The in-page function, against a stubbed page ------------------------------------------

test('pageAppCard reads each value where the page keeps it, fills placeholders inside the page, and never returns one', async () => {
  const MERCHANT = '4242';
  const urls = [
    `https://appcard.com/baseapi/1.0/merchant/${MERCHANT}/ordersCount`,
    'https://appcard.com/baseapi/1.0/offers/clipped?branch_id=br-9999&api-key=key-0000&page_size=1000',
    `https://appcard.com/baseapi/1.0/customers/${CUSTOMER}/loyalty?branch_id=br-9999`,
    'https://example.com/other?branch_id=wrong',
  ];
  const keys = { [MERCHANT]: TOKEN, at: 'not-the-path-token-0000000000' };
  const storage = { getItem: (k) => keys[k] ?? null };
  const idbEntry = { merchantId: 4242, value: JSON.stringify({ authenticationToken: AUTH_TOKEN, merchantId: 4242 }) };
  const idbReads = [];
  const fakeIndexedDB = {
    open(name) {
      const request = {};
      setTimeout(() => {
        request.result = {
          close() {},
          transaction: (store, mode) => ({
            objectStore: (storeName) => ({
              get(key) {
                idbReads.push([name, store, mode, storeName, key]);
                const get = {};
                setTimeout(() => {
                  get.result = key === `ac:cache:appcard.com:${MERCHANT}:base` ? idbEntry : undefined;
                  get.onsuccess();
                }, 0);
                return get;
              },
            }),
          }),
        };
        request.onsuccess();
      }, 0);
      return request;
    },
  };
  const fetched = [];
  const names = ['window', 'document', 'performance', 'location', 'fetch', 'getComputedStyle', 'indexedDB'];
  const saved = Object.fromEntries(names.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set('window', { localStorage: storage });
  set('document', { querySelectorAll: () => [] });
  set('performance', { getEntriesByType: () => urls.map((name) => ({ name })) });
  set('location', { href: 'https://appcard.com/app/available-coupons' });
  set('getComputedStyle', () => ({ visibility: 'visible' }));
  set('indexedDB', fakeIndexedDB);
  set('fetch', async (url, init) => {
    fetched.push({ url, init });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"offers":[]}' };
  });
  try {
    const session = await pageAppCard({ op: 'session' });
    assert.deepEqual(session, { ok: true, hasToken: true, hasBranch: true, hasMerchant: true, signInModal: false });
    assert.deepEqual(await pageAppCard({ op: 'account' }), { ok: true, customerId: CUSTOMER });

    // The path token is localStorage[merchant], not localStorage.at.
    const clip = await pageAppCard({
      op: 'fetch',
      method: 'PUT',
      url: '/baseapi/1.0/token/{token}/offers/7000001/activate?branchId={branch_id}',
    });
    assert.deepEqual(clip, { ok: true, status: 200, json: { offers: [] }, html: false, message: null });
    assert.equal(fetched[0].url, `/baseapi/1.0/token/${TOKEN}/offers/7000001/activate?branchId=br-9999`);
    assert.equal(fetched[0].init.method, 'PUT');
    assert.equal(fetched[0].init.credentials, 'include');
    assert.equal(idbReads.length, 0, 'IndexedDB is read only when a request needs the authenticationToken');

    // A list call: the api key and the authenticationToken go as headers.
    await pageAppCard({
      op: 'fetch',
      url: '/baseapi/1.0/merchant/{merchant}/ordersCount',
      headers: { 'api-key': '{api_key}', 'x-authentication-token': '{auth_token}' },
    });
    assert.equal(fetched[1].url, `/baseapi/1.0/merchant/${MERCHANT}/ordersCount`);
    assert.equal(fetched[1].init.headers['api-key'], 'key-0000');
    assert.equal(fetched[1].init.headers['x-authentication-token'], AUTH_TOKEN);
    assert.equal(fetched[1].init.headers.Accept, 'application/json');
    assert.deepEqual(idbReads, [['ac-cache', 'ac-kv', 'readonly', 'ac-kv', `ac:cache:appcard.com:${MERCHANT}:base`]]);

    // The detail call: the authenticationToken in the query, no headers.
    await pageAppCard({ op: 'fetch', url: '/baseapi/1.0/merchant/{merchant}/receipts/900000501?authenticationToken={auth_token}' });
    assert.equal(fetched[2].url, `/baseapi/1.0/merchant/${MERCHANT}/receipts/900000501?authenticationToken=${AUTH_TOKEN}`);
    assert.deepEqual(Object.keys(fetched[2].init.headers), ['Accept']);

    // A 200 that is not JSON is an HTML page only when the body is one. The activate's own
    // answer is labelled text/html and is not a page.
    const answer = (body) => set('fetch', async () => ({
      ok: true, status: 200, headers: { get: () => 'text/html; charset=utf-8' }, text: async () => body,
    }));
    const put = { op: 'fetch', method: 'PUT', url: '/baseapi/1.0/token/{token}/offers/7000001/activate?branchId={branch_id}' };
    for (const body of ['', 'OK']) {
      answer(body);
      assert.deepEqual(await pageAppCard(put), { ok: true, status: 200, json: null, html: false, message: null });
    }
    for (const body of ['<!DOCTYPE html><html><head></head><body>Sign in</body></html>', '\n <html lang="en">']) {
      answer(body);
      assert.deepEqual(await pageAppCard(put), { ok: true, status: 200, json: null, html: true, message: null });
    }

    // A value the page does not hold is an error and no call is made.
    urls.length = 0;
    assert.deepEqual(await pageAppCard({ op: 'session' }), { ok: true, hasToken: false, hasBranch: false, hasMerchant: false, signInModal: false });
    assert.deepEqual(await pageAppCard({ op: 'fetch', url: '/x/{token}' }), { ok: false, status: 0, error: 'no token in the page' });
    assert.deepEqual(await pageAppCard({ op: 'fetch', url: '/x/{merchant}' }), { ok: false, status: 0, error: 'no merchant in the page' });
    assert.equal(fetched.length, 3);
  } finally {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});
