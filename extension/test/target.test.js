// The Target adapter, its in-page calls, and a Target run through the core. The page is a fake:
// the real pageFetchJson and pageReadSession are run against a window, a cookie, and a fetch
// that answers from a route table. No network. All data is synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSaltCache } from '../lib/fingerprint.js';
import { createQueue } from '../lib/queue.js';
import { runVendors } from '../lib/run.js';
import { createState, stateKeyFor } from '../lib/state.js';
import { createStore } from '../lib/store.js';
import { VENDORS, findVendor } from '../vendors/index.js';
import {
  TARGET_MAX_RECEIPT_DETAILS,
  TARGET_PACING,
  TargetChallengeError,
  TargetHttpError,
  TargetSetupError,
  createTargetAdapter,
  isChallenge,
  pageFetchJson,
  pageReadSession,
  target,
} from '../vendors/target.js';
import { fakeClock, fakeServer, fixture, memoryArea } from './helpers.js';

const KEYS = {
  order: 'test-order-key-0001',
  loyalty: 'test-loyalty-key-0001',
  client: 'test-client-key-0001',
  redsky: 'test-redsky-key-0001',
};
const OFFER_PATHS = {
  getSavedOffersV1: 'loyalty_guest_offerlists/v1/external',
  postOfferV1: 'loyalty_guest_offerlists/v1/external',
  deleteOfferV1: 'loyalty_guest_offerlists/v1/external',
};
const WINDOW = {
  __CONFIG__: {
    services: {
      apiPlatform: {
        apiKey: KEYS.order,
        circleOfferLoyaltyKeys: { loyaltyApiKey: KEYS.loyalty, loyaltyClientKey: KEYS.client },
        apis: { loyaltyGuestOfferLists: { endpointPaths: OFFER_PATHS } },
      },
      redskyAggregations: { apiKey: KEYS.redsky },
    },
  },
};
const COOKIE = 'other=1; fiatsCookie=DSI_9999%7CDSN_Example; visitorId=SYNTHETICVISITOR';
const SALT = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const SENSITIVE = [
  'SYNTHETIC-GUEST', 'SYNTHETICVISITOR', 'Alex Sample', '1 Example Way', 'Exampleville', 'ZZ-CARD', '555-0100',
  KEYS.order, KEYS.loyalty, KEYS.client,
];

// A fake target.com page. respond(url, init) answers { status, body, type }. `exec` runs a
// function in it, the way lib/session-tab.js does. `fetches` records every request the page made.
function fakePage({ respond, win = WINDOW, cookie = COOKIE }) {
  const fetches = [];
  const execs = [];
  const fetch = async (url, init) => {
    fetches.push({ url, init });
    const { status = 200, type = 'application/json', body = '{}' } = respond(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? type : null) },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  const exec = async (func, args) => {
    execs.push({ func, args });
    const run = new Function('window', 'document', 'fetch', `return (${func.toString()})`)(win, { cookie }, fetch);
    return run(...args);
  };
  return { exec, fetches, execs };
}

const json = (body) => ({ status: 200, body });
const SAVED = [{ offers: [], user_meta_data: { total_earned_slots: 75, total_filled_slots: 1 } }];

// Routes for a normal account: the fixtures, one page each. Saves and unsaves answer 200.
function normalRoutes(extra = () => undefined, { cleanOnline = true, saved = SAVED } = {}) {
  return (url, init = {}) => {
    const early = extra(url, init);
    if (early) return early;
    if (url.includes('loyalty_guest_offerlists') && (init.method === 'POST' || init.method === 'DELETE')) return json({});
    if (url.includes('loyalty_guest_offerlists')) return json(saved);
    if (url.includes('get_circle_noncircle_recommended_promotions_v1')) {
      return json(fixture(url.includes('page_token=') ? 'target-offer-grid-page2.json' : 'target-offer-grid-page1.json'));
    }
    if (url.includes('order_history') && url.includes('STORE')) return json(fixture('target-order-history-store.json'));
    if (url.includes('order_history') && url.includes('ONLINE')) {
      const online = fixture('target-order-history-online.json');
      // The fixture's last entry is a bad one (it makes a warning, which fails a run).
      return json(cleanOnline ? { ...online, orders: online.orders.slice(0, 2) } : online);
    }
    if (url.includes('/post_orders/v1/orders/9999-0001-0001-9002/store')) return json(fixture('target-receipt-detail-9002.json'));
    if (url.includes('/post_orders/v1/orders/')) {
      return json({ packages: [{ order_lines: [{ quantity: 1, item: { tcin: '90000050', description: 'Example item' } }] }] });
    }
    return { status: 404, body: '{"error":"not found, Alex Sample"}' };
  };
}

function adapterOn(page, { sleeps = [] } = {}) {
  return createTargetAdapter({
    exec: page.exec,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    timeZone: 'America/Los_Angeles',
  });
}

// ---- The registry entry --------------------------------------------------------------

test("Target's entry: the fingerprint is on, it starts disabled, and the cap is 40 receipt details", () => {
  assert.equal(findVendor('target'), target);
  // Registered after Safeway (Safeway runs first); later stores are added after it.
  assert.equal(VENDORS[1], target);
  assert.equal(target.hasAccountId, true);
  assert.equal(target.enabledByDefault, undefined);
  assert.equal(target.origin, 'https://www.target.com');
  assert.equal(target.sessionUrl, 'https://www.target.com/deals/all?facet=tap_to_apply');
  assert.equal(TARGET_PACING.maxReceiptDetails, 40);
  assert.equal(TARGET_MAX_RECEIPT_DETAILS, 40);
  assert.deepEqual(TARGET_PACING.listPauseMs, [1200, 2200]);
  assert.deepEqual(TARGET_PACING.detailPauseMs, [900, 1800]);
  assert.equal(TARGET_PACING.consecutiveFailureStop, 5);
  assert.deepEqual([...target.clipAllowlist], ['circle_coupon', 'circle_bonus']);
  assert.equal(target.hasCapacity, true);
  assert.deepEqual(target.settingsFields.map((f) => [f.key, f.default, f.min]), [['reserveSlots', 5, 0]]);
});

test('challenge detection: HTTP 435, a px-captcha body, or HTML where JSON was expected', () => {
  assert.equal(isChallenge({ status: 435 }), true);
  assert.equal(isChallenge({ status: 200, captcha: true }), true);
  assert.equal(isChallenge({ status: 200, html: true }), true);
  assert.equal(isChallenge({ status: 200, ok: true, json: {} }), false);
  assert.equal(isChallenge({ status: 401 }), false);
  assert.equal(isChallenge(undefined), false);
});

// ---- In the page ---------------------------------------------------------------------

test('in the page: the site keys go on the request there and never come back', async () => {
  const page = fakePage({ respond: () => json({ orders: [] }) });
  const order = await page.exec(pageFetchJson, [{ url: 'https://api.target.com/x', auth: 'order' }]);
  const loyalty = await page.exec(pageFetchJson, [{ url: 'https://api.target.com/y', auth: 'loyalty' }]);
  const none = await page.exec(pageFetchJson, [{ url: 'https://api.target.com/z' }]);
  assert.deepEqual(page.fetches[0].init.headers, { Accept: 'application/json', 'x-api-key': KEYS.order });
  assert.deepEqual(page.fetches[1].init.headers, {
    Accept: 'application/json', 'x-api-key': KEYS.loyalty, Authorization: KEYS.client,
  });
  assert.deepEqual(page.fetches[2].init.headers, { Accept: 'application/json' });
  assert.equal(page.fetches[0].init.credentials, 'include');
  for (const result of [order, loyalty, none]) {
    for (const key of Object.values(KEYS)) assert.ok(!JSON.stringify(result).includes(key));
  }
  assert.deepEqual(order, { ok: true, status: 200, json: { orders: [] }, notJson: false, html: false, captcha: false });
});

test('in the page: no keys means no call at all', async () => {
  for (const win of [{}, { __CONFIG__: { services: {} } }, { __CONFIG__: { services: { apiPlatform: { apiKey: '' } } } }]) {
    const page = fakePage({ win, respond: () => json({}) });
    const result = await page.exec(pageFetchJson, [{ url: 'https://api.target.com/x', auth: 'order' }]);
    assert.deepEqual(result, { ok: false, status: 0, error: 'no site keys in the page' });
    assert.equal(page.fetches.length, 0);
  }
  const noClient = { __CONFIG__: { services: { apiPlatform: { circleOfferLoyaltyKeys: { loyaltyApiKey: 'k' } } } } };
  const page = fakePage({ win: noClient, respond: () => json({}) });
  assert.equal((await page.exec(pageFetchJson, [{ url: 'https://api.target.com/x', auth: 'loyalty' }])).ok, false);
  assert.equal(page.fetches.length, 0);
});

test("in the page: the page config's path wins for the saved-offers URL, the query is kept", async () => {
  const win = structuredClone(WINDOW);
  win.__CONFIG__.services.apiPlatform.apis.loyaltyGuestOfferLists.endpointPaths.getSavedOffersV1 = 'loyalty_guest_offerlists/v2/external';
  const page = fakePage({ win, respond: () => json([]) });
  const req = {
    url: 'https://api.target.com/loyalty_guest_offerlists/v1/external?a=1',
    auth: 'loyalty',
    configPath: ['apiPlatform', 'apis', 'loyaltyGuestOfferLists', 'endpointPaths', 'getSavedOffersV1'],
  };
  await page.exec(pageFetchJson, [req]);
  assert.equal(page.fetches[0].url, 'https://api.target.com/loyalty_guest_offerlists/v2/external?a=1');
  // A path that does not look like a path is ignored.
  win.__CONFIG__.services.apiPlatform.apis.loyaltyGuestOfferLists.endpointPaths.getSavedOffersV1 = 'https://evil.example.net/x';
  await page.exec(pageFetchJson, [req]);
  assert.equal(page.fetches[1].url, 'https://api.target.com/loyalty_guest_offerlists/v1/external?a=1');
});

test('in the page: a failed call returns a status and never a body, and a challenge is flagged', async () => {
  const cases = [
    [{ status: 404, body: '{"error":"for Alex Sample, 1 Example Way"}' }, { status: 404, captcha: false }],
    [{ status: 435, body: '<html><div id="px-captcha"></div></html>', type: 'text/html' }, { status: 435, captcha: true, html: true }],
    [{ status: 200, body: '<html>px-captcha</html>', type: 'text/html' }, { status: 200, captcha: true, html: true, json: null }],
    [{ status: 200, body: '<html>check</html>', type: 'text/html' }, { status: 200, html: true, captcha: false }],
  ];
  for (const [reply, expected] of cases) {
    const page = fakePage({ respond: () => reply });
    const result = await page.exec(pageFetchJson, [{ url: 'https://api.target.com/x', auth: 'order' }]);
    assert.equal(result.json, null);
    for (const [key, value] of Object.entries(expected)) assert.equal(result[key], value, key);
    assert.doesNotMatch(JSON.stringify(result), /Alex Sample|Example Way/);
  }
  const page = fakePage({ respond: () => { throw new TypeError('offline'); } });
  assert.deepEqual(await page.exec(pageFetchJson, [{ url: 'https://api.target.com/x' }]), {
    ok: false, status: 0, error: 'network error',
  });
});

test('in the page: the store comes from fiatsCookie, and nothing else is read from it', async () => {
  const page = fakePage({ respond: () => json({}) });
  assert.deepEqual(await page.exec(pageReadSession, []), { ok: true, storeId: '9999' });
  for (const cookie of ['', 'other=1', 'fiatsCookie=nothing', 'visitorId=x']) {
    const bare = fakePage({ respond: () => json({}), cookie });
    assert.deepEqual(await bare.exec(pageReadSession, []), { ok: true, storeId: null }, cookie);
  }
});

// ---- The session ---------------------------------------------------------------------

test('signed in when the saved-offers GET answers 200: the store comes from the cookie', async () => {
  const page = fakePage({ respond: normalRoutes() });
  const adapter = adapterOn(page);
  assert.deepEqual(await adapter.checkSession(), { signedIn: true, storeId: '9999' });
  assert.equal(page.fetches.length, 1);
  assert.match(page.fetches[0].url, /^https:\/\/api\.target\.com\/loyalty_guest_offerlists\/v1\/external$/);
  assert.equal(page.fetches[0].init.method, 'GET');
});

test('signed in without a store pick still reports signed in, with no store', async () => {
  const page = fakePage({ respond: normalRoutes(), cookie: 'other=1' });
  assert.deepEqual(await adapterOn(page).checkSession(), { signedIn: true, storeId: null });
});

test('401 or 403 is signed out; any other failure is an error, not a guess', async () => {
  for (const status of [401, 403]) {
    const page = fakePage({ respond: () => ({ status, body: '{}' }) });
    assert.deepEqual(await adapterOn(page).checkSession(), { signedIn: false, storeId: null });
  }
  const page = fakePage({ respond: () => ({ status: 500, body: '{}' }) });
  await assert.rejects(adapterOn(page).checkSession(), (err) => err instanceof TargetHttpError && err.status === 500);
  const keyless = fakePage({ respond: () => json({}), win: {} });
  await assert.rejects(adapterOn(keyless).checkSession(), /no site keys/);
});

test('a challenge on the session check is a challenge error, never signed out', async () => {
  for (const reply of [{ status: 435, body: '' }, { status: 200, body: '<html>px-captcha</html>', type: 'text/html' }]) {
    const page = fakePage({ respond: () => reply });
    await assert.rejects(adapterOn(page).checkSession(), (err) => err instanceof TargetChallengeError && err.challenge === true);
  }
});

test('accountId() is the guest ID from the first order history page, read in the page', async () => {
  const page = fakePage({ respond: normalRoutes() });
  assert.equal(await adapterOn(page).accountId(), 'SYNTHETIC-GUEST-0001');
  assert.match(page.fetches[0].url, /order_history\?page_number=1&page_size=1&order_purchase_type=STORE/);
  // No ID in the response: null, so the core saves nothing (lib/fingerprint.js).
  const none = fakePage({ respond: () => json({ orders: [] }) });
  assert.equal(await adapterOn(none).accountId(), null);
});

// ---- Receipts ------------------------------------------------------------------------

test('listReceipts merges store and online orders newest first, and the requests are the documented ones', async () => {
  const page = fakePage({ respond: normalRoutes(undefined, { cleanOnline: false }) });
  const sleeps = [];
  const adapter = adapterOn(page, { sleeps });
  const headers = await adapter.listReceipts();
  assert.deepEqual(headers.map((h) => h.receipt_id), [
    '9999-0001-0001-9003', // 2026-11-28
    'online-990000000001', // 2026-11-25
    '9999-0001-0001-9002', // 2026-11-20
    '9999-0001-0001-9001', // 2026-11-10
  ]);
  assert.ok(headers.every((h) => !('line_items' in h)));
  assert.deepEqual(page.fetches.map((f) => new URL(f.url).searchParams.get('order_purchase_type')), ['STORE', 'ONLINE']);
  const store = new URL(page.fetches[0].url);
  assert.equal(store.origin + store.pathname, 'https://api.target.com/guest_order_aggregations/v1/order_history');
  assert.deepEqual(Object.fromEntries(store.searchParams), {
    page_number: '1', page_size: '10', order_purchase_type: 'STORE', pending_order: 'true', shipt_status: 'true',
  });
  assert.equal(new URL(page.fetches[1].url).searchParams.get('pending_order'), 'false');
  assert.deepEqual(sleeps, [1700], 'one list pause, between the two requests (random 0.5 of 1.2 to 2.2 s)');
  // The online order with every line cancelled and the one with a bad number were skipped.
  const warnings = adapter.takeWarnings();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /online order list entry 3 on page 1/);
  assert.deepEqual(adapter.takeWarnings(), []);
});

test('an online listing failure keeps the store receipts, and says so', async () => {
  const page = fakePage({ respond: normalRoutes((url) => (url.includes('ONLINE') ? { status: 400, body: '{}' } : undefined)) });
  const adapter = adapterOn(page);
  assert.equal((await adapter.listReceipts()).length, 3);
  assert.match(adapter.takeWarnings()[0], /online orders could not be listed: HTTP 400/);
  // A store listing failure is the run's failure.
  const broken = fakePage({ respond: normalRoutes((url) => (url.includes('STORE') ? { status: 500, body: '{}' } : undefined)) });
  await assert.rejects(adapterOn(broken).listReceipts(), TargetHttpError);
});

test('listReceipts pages on with a pause between pages, and stops at the last page', async () => {
  const pages = (n) => ({ total_pages: n, orders: [] });
  const respond = (url) => {
    const query = new URL(url).searchParams;
    if (query.get('order_purchase_type') === 'ONLINE') return json(pages(0));
    const page = Number(query.get('page_number'));
    return json({
      total_pages: 3,
      orders: [{ store_receipt_id: `r-${page}`, placed_date: `2026-11-0${page}`, store_id: '9999' }],
    });
  };
  const page = fakePage({ respond });
  const sleeps = [];
  const headers = await adapterOn(page, { sleeps }).listReceipts();
  assert.deepEqual(headers.map((h) => h.receipt_id), ['r-3', 'r-2', 'r-1']);
  assert.equal(page.fetches.length, 4); // three store pages and one online page
  assert.deepEqual(sleeps, [1700, 1700, 1700]);
});

function manyOrders(count) {
  return (url) => {
    const query = new URL(url).searchParams;
    if (query.get('order_purchase_type') === 'ONLINE') return json({ total_pages: 0, orders: [] });
    const first = (Number(query.get('page_number')) - 1) * 10;
    const orders = [];
    for (let i = first; i < Math.min(first + 10, count); i += 1) {
      const day = String(28 - Math.floor(i / 4)).padStart(2, '0');
      orders.push({
        store_receipt_id: `9999-${String(1000 + i)}`,
        placed_date: `2026-10-${day}T${String(23 - (i % 4)).padStart(2, '0')}:00:00-07:00`,
        store_id: '9999',
      });
    }
    return json({ guest_id: 'SYNTHETIC-GUEST-0001', total_pages: Math.ceil(count / 10), orders });
  };
}

test('with a cap, paging stops once enough new orders are found; known ones do not count', async () => {
  const page = fakePage({ respond: manyOrders(112) });
  const adapter = adapterOn(page);
  const known = new Set(Array.from({ length: 10 }, (_, i) => `9999-${1000 + i}`)); // the whole first page
  const headers = await adapter.listReceipts({ known, limit: 15 });
  const storePages = page.fetches.filter((f) => f.url.includes('STORE')).length;
  assert.equal(storePages, 3, 'page 1 all known, pages 2 and 3 bring 20 new, which is over 15');
  assert.equal(headers.length, 30);
  // Without a cap it pages through the whole history.
  const all = fakePage({ respond: manyOrders(112) });
  assert.equal((await adapterOn(all).listReceipts()).length, 112);
  assert.equal(all.fetches.filter((f) => f.url.includes('STORE')).length, 12);
});

test('getReceipt: a store receipt is one call with the keys added in the page; an online one makes none', async () => {
  const page = fakePage({ respond: normalRoutes() });
  const adapter = adapterOn(page);
  await adapter.listReceipts();
  const before = page.fetches.length;
  const receipt = await adapter.getReceipt('9999-0001-0001-9002');
  assert.equal(page.fetches.length, before + 1);
  assert.equal(page.fetches.at(-1).url, 'https://api.target.com/post_orders/v1/orders/9999-0001-0001-9002/store');
  assert.equal(page.fetches.at(-1).init.headers['x-api-key'], KEYS.order);
  assert.equal(receipt.receipt_id, '9999-0001-0001-9002');
  assert.equal(receipt.purchase_time, '18:30');
  assert.equal(receipt.line_items.length, 3);
  const onlineOrder = await adapter.getReceipt('online-990000000001');
  assert.equal(page.fetches.length, before + 1, 'no request for an online order');
  assert.equal(onlineOrder.line_items[0].tcin, '90000004');
  await assert.rejects(adapter.getReceipt('not-listed'), /was not in the list/);
});

test('the detail call is not paced by the adapter (the core paces it); list calls after the first are', async () => {
  const page = fakePage({ respond: normalRoutes() });
  const sleeps = [];
  const adapter = adapterOn(page, { sleeps });
  await adapter.accountId();
  await adapter.checkSession();
  assert.deepEqual(sleeps, [1700], 'the second call of the run waits');
  await adapter.listReceipts();
  const slept = sleeps.length;
  await adapter.getReceipt('9999-0001-0001-9002');
  assert.equal(sleeps.length, slept);
});

test('after a challenge the adapter makes no further call at all', async () => {
  let challenge = false;
  const page = fakePage({
    respond: normalRoutes((url) => (challenge && url.includes('post_orders') ? { status: 435, body: '' } : undefined)),
  });
  const adapter = adapterOn(page);
  await adapter.listReceipts();
  challenge = true;
  await assert.rejects(adapter.getReceipt('9999-0001-0001-9002'), (err) => err.challenge === true && err.status === 435);
  const seen = page.fetches.length;
  for (const fn of [
    () => adapter.getReceipt('9999-0001-0001-9001'),
    () => adapter.checkSession(),
    () => adapter.accountId(),
    () => adapter.listReceipts(),
  ]) {
    await assert.rejects(fn(), (err) => err.challenge === true);
  }
  assert.equal(page.fetches.length, seen, 'no retry, and no second request');
});

test('a challenge on the online list is not swallowed as a warning', async () => {
  const page = fakePage({ respond: normalRoutes((url) => (url.includes('ONLINE') ? { status: 435, body: '' } : undefined)) });
  await assert.rejects(adapterOn(page).listReceipts(), (err) => err.challenge === true);
});

// ---- Offers, capacity, save, and unsave ----------------------------------------------

const gridCalls = (page) => page.fetches.filter((f) => f.url.includes('get_circle_noncircle_recommended_promotions_v1'));
const offerCalls = (page) =>
  page.fetches.filter((f) => f.url.includes('loyalty_guest_offerlists') && ['POST', 'DELETE'].includes(f.init.method));

test('listOffers pages the grid with a pause, and the key and visitor ID are added in the page only', async () => {
  const sleeps = [];
  const page = fakePage({ respond: normalRoutes() });
  const adapter = adapterOn(page, { sleeps });
  await adapter.checkSession();
  const offers = await adapter.listOffers();
  assert.deepEqual(offers.map((o) => [o.offer_id, o.program, o.status]), [
    ['800000001', 'circle_coupon', 'unclipped'],
    ['800000002', 'circle_bonus', 'unclipped'],
    ['800000003', 'circle_coupon', 'clipped'],
    ['800000004', 'circle_coupon', 'unclipped'],
    ['800000006', 'circle_other', 'unclipped'],
    ['800000007', 'circle_coupon', 'unclipped'],
  ]);
  const calls = gridCalls(page);
  assert.equal(calls.length, 2);
  const first = new URL(calls[0].url);
  assert.equal(first.origin, 'https://redsky.target.com');
  for (const [key, value] of [
    ['placement_id', 'deals_offer_grid_tap'], ['pricing_store_id', '9999'], ['purchasable_store_ids', '9999'],
    ['page', '/deals/all'], ['channel', 'WEB'], ['key', KEYS.redsky], ['visitor_id', 'SYNTHETICVISITOR'],
  ]) {
    assert.equal(first.searchParams.get(key), value, key);
  }
  assert.equal(new URL(calls[1].url).searchParams.get('page_token'), 'synthetic-token-2');
  assert.ok(sleeps.includes(1700), 'a 1.2 to 2.2 s pause between grid pages');
  const args = JSON.stringify(page.execs.map((e) => e.args));
  assert.ok(!args.includes(KEYS.redsky) && !args.includes('SYNTHETICVISITOR'), 'neither is passed into the page call');
});

test('listOffers stops on a page with nothing new, and leaves out an entry it cannot read', async () => {
  const loop = fixture('target-offer-grid-page1.json');
  loop.data.recommended_deals.deals.push({ circle_offer: { offer_status: 'active' } });
  const page = fakePage({ respond: normalRoutes((url) => (url.includes('recommended_promotions') ? json(loop) : undefined)) });
  const adapter = adapterOn(page);
  const offers = await adapter.listOffers();
  assert.equal(gridCalls(page).length, 2, 'the second page repeats the first, so paging stops');
  assert.equal(offers.length, 4);
  assert.deepEqual(adapter.takeWarnings(), ['offer 5 on page 1: offer has no usable id', 'offer 5 on page 2: offer has no usable id']);
});

test('listOffers needs a picked store, a site key, and a visitor ID, and calls nothing without them', async () => {
  const noStore = fakePage({ respond: normalRoutes(), cookie: 'visitorId=SYNTHETICVISITOR' });
  await assert.rejects(adapterOn(noStore).listOffers(), TargetSetupError);
  assert.equal(noStore.fetches.length, 0);
  const noKey = fakePage({ respond: normalRoutes(), win: { __CONFIG__: { services: {} } } });
  await assert.rejects(adapterOn(noKey).listOffers(), TargetSetupError);
  assert.equal(noKey.fetches.length, 0);
  const noVisitor = fakePage({ respond: normalRoutes(), cookie: 'fiatsCookie=DSI_9999' });
  await assert.rejects(adapterOn(noVisitor).listOffers(), /no visitor ID/);
  assert.equal(noVisitor.fetches.length, 0);
});

test('capacity() reads the cap and the saved IDs from the saved-offers GET, never a fixed 75', async () => {
  const page = fakePage({ respond: normalRoutes(undefined, { saved: fixture('target-saved-offers.json') }) });
  const capacity = await adapterOn(page).capacity();
  assert.deepEqual(capacity, { slots: 75, filled: 2, saved: ['800000003', '800000090'] });
  const forty = fakePage({ respond: normalRoutes(undefined, { saved: [{ offers: [], user_meta_data: { total_earned_slots: 40, total_filled_slots: 0 } }] }) });
  assert.equal((await adapterOn(forty).capacity()).slots, 40);
  const call = page.fetches[0];
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.headers['x-api-key'], KEYS.loyalty);
});

test('save is a POST and unsave a DELETE to the page config paths, per offer, with the store and the loyalty keys', async () => {
  const win = structuredClone(WINDOW);
  win.__CONFIG__.services.apiPlatform.apis.loyaltyGuestOfferLists.endpointPaths = {
    ...OFFER_PATHS,
    postOfferV1: '/loyalty_guest_offerlists/v9/save/',
    deleteOfferV1: 'loyalty_guest_offerlists/v9/remove',
  };
  const page = fakePage({ respond: normalRoutes(), win });
  const adapter = adapterOn(page);
  assert.deepEqual(await adapter.clip({ offer_id: '800000001', program: 'circle_coupon' }), { ok: true });
  assert.deepEqual(await adapter.unclip({ offer_id: '800000090' }), { ok: true });
  const [save, unsave] = offerCalls(page);
  assert.equal(save.url, 'https://api.target.com/loyalty_guest_offerlists/v9/save/800000001?location_id=9999');
  assert.equal(save.init.method, 'POST');
  assert.equal(save.init.body, undefined, 'no body (CouponSweep sends none)');
  assert.deepEqual(save.init.headers, { Accept: 'application/json', 'x-api-key': KEYS.loyalty, Authorization: KEYS.client });
  assert.equal(unsave.url, 'https://api.target.com/loyalty_guest_offerlists/v9/remove/800000090?location_id=9999');
  assert.equal(unsave.init.method, 'DELETE');

  // With the config's own paths (the capture's), the same captured path.
  const fallback = fakePage({ respond: normalRoutes() });
  await adapterOn(fallback).unclip({ offer_id: '800000090' });
  assert.equal(offerCalls(fallback)[0].url, 'https://api.target.com/loyalty_guest_offerlists/v1/external/800000090?location_id=9999');
});

test('save and unsave refuse an ID that is not a plain offer ID, and call nothing', async () => {
  const page = fakePage({ respond: normalRoutes() });
  const adapter = adapterOn(page);
  for (const id of ['../x', '1?a=b', '', 'a b', undefined]) {
    await assert.rejects(adapter.unclip({ offer_id: id }));
    await assert.rejects(adapter.clip({ offer_id: id }));
  }
  assert.equal(page.fetches.length, 0);
});

test('a challenge on a save is a challenge error, and the adapter makes no further call', async () => {
  for (const reply of [{ status: 435, body: '' }, { status: 200, body: '<html><div id="px-captcha"></div></html>', type: 'text/html' }]) {
    const page = fakePage({ respond: normalRoutes((url, init) => (init.method === 'POST' ? reply : undefined)) });
    const adapter = adapterOn(page);
    await assert.rejects(adapter.clip({ offer_id: '800000001' }), (err) => err instanceof TargetChallengeError && err.challenge === true);
    const count = page.fetches.length;
    await assert.rejects(adapter.unclip({ offer_id: '800000090' }), TargetChallengeError);
    await assert.rejects(adapter.listOffers(), TargetChallengeError);
    assert.equal(page.fetches.length, count);
  }
  // A plain failure is an HTTP error with its status, and no body.
  const failing = fakePage({ respond: normalRoutes((url, init) => (init.method === 'POST' ? { status: 400, body: '{"detail":"Alex Sample"}' } : undefined)) });
  await assert.rejects(adapterOn(failing).clip({ offer_id: '800000001' }), (err) => err instanceof TargetHttpError && err.status === 400 && !/Alex/.test(err.message));
});

// ---- A Target run through the core ---------------------------------------------------

function runnerFor({ respond, known = [], server = fakeServer({ known }), area = memoryArea() }) {
  const page = fakePage({ respond });
  const clock = fakeClock();
  const store = createStore(area);
  server.withFingerprint = () => server;
  server.fingerprintSalt = async () => SALT;
  const states = {};
  const settings = {
    serverUrl: 'https://app.example.com',
    machine: 'laptop',
    enabled: true,
    vendors: { target: { enabled: true, accountLabel: 'Circle account' } },
  };
  const run = () =>
    runVendors({
      settings,
      vendors: [target],
      server,
      salts: createSaltCache({ store, server, serverUrl: settings.serverUrl }),
      queue: createQueue(store),
      stateFor: (id) => (states[id] ||= createState(store, stateKeyFor(id))),
      withAdapterFor: (vendor) => async (fn) =>
        fn(vendor.createAdapter({ exec: page.exec, sleep: clock.sleep, random: () => 0.5, timeZone: 'America/Los_Angeles' })),
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0.5,
      version: '0.2.0',
    });
  return { run, page, server, clock, area, state: () => states.target };
}

test('a first run imports the history, pushes the offers, and asks for a plan; an empty plan saves nothing', async () => {
  const r = runnerFor({ respond: normalRoutes() });
  const results = await r.run();
  assert.deepEqual(results.map((x) => [x.vendor, x.outcome, x.status, x.stopped]), [['target', 'ran', 'ok', null]]);
  assert.deepEqual(r.server.receiptsPosted.map((x) => x.receipt_id), [
    '9999-0001-0001-9003', 'online-990000000001', '9999-0001-0001-9002', '9999-0001-0001-9001',
  ]);
  assert.equal(r.server.named('postOffers').length, 1);
  assert.equal(r.server.offersPosted[0].length, 6);
  assert.deepEqual(r.server.named('savePlan')[0].args, ['target', { slots: 75, reserve: 8, saved: [] }]);
  assert.equal(r.server.named('postClipEvents').length, 0);
  assert.equal(offerCalls(r.page).length, 0);
  const record = r.server.named('postRun')[0].args[0];
  assert.equal(record.vendor, 'target');
  assert.equal(record.receipts_new, 4);
  assert.equal(record.account_label, 'Circle account');
  assert.equal(record.offers_seen, 6);
  assert.equal(record.capacity_slots, 75);
  assert.equal(record.capacity_filled, 1);
  assert.deepEqual(record.errors, []);
});

test('a Target run applies the plan: unsave then save, only the plan\'s unsaves, events with their action', async () => {
  const saved = fixture('target-saved-offers.json');
  const plan = () => ({ save: ['800000002', '800000004', '800000006', '800000001'], unsave: ['800000003', '800000090', '800000999'], keep: ['800000090'] });
  const server = fakeServer({ plan });
  const r = runnerFor({ respond: normalRoutes(undefined, { saved }), server });
  const results = await r.run();
  assert.deepEqual(results.map((x) => x.status), ['ok']);
  // 800000090 is also kept and 800000999 is not saved: only 800000003 is unsaved. 800000004 is
  // auto_applied and 800000006 is not a coupon or bonus: neither is saved.
  assert.deepEqual(offerCalls(r.page).map((f) => [f.init.method, f.url.split('/').at(-1)]), [
    ['DELETE', '800000003?location_id=9999'],
    ['POST', '800000002?location_id=9999'],
    ['POST', '800000001?location_id=9999'],
  ]);
  assert.deepEqual(r.server.eventsPosted.map((e) => [e.offer_id, e.action, e.result]), [
    ['800000003', 'unclip', 'ok'], ['800000002', 'clip', 'ok'], ['800000001', 'clip', 'ok'],
  ]);
  // The snapshot that reached the server carries redeemed_count for the offers the saved-offers
  // list names (800000003 here; 800000090 is not in the grid), and none for grid-only offers.
  const snapshot = r.server.named('postOffers')[0].args[1];
  assert.deepEqual(snapshot.filter((o) => 'redeemed_count' in o).map((o) => [o.offer_id, o.redeemed_count]), [['800000003', 1]]);
  assert.equal(snapshot.length, 6);
  const record = r.server.named('postRun')[0].args[0];
  assert.equal(record.offers_clipped, 2);
  assert.equal(record.capacity_filled, 3);
  assert.deepEqual((await r.state().read()).lastRun.capacity, { slots: 75, filled: 3 });
  // Nothing from the saved-offers response but IDs and counts reaches the server or storage.
  const out = JSON.stringify(r.server.calls) + JSON.stringify(r.area.data);
  for (const value of SENSITIVE) assert.ok(!out.includes(value), value);
});

test('a challenge on a Target save stops the run: no further call into Target, and the owner is told', async () => {
  const server = fakeServer({ plan: () => ({ save: ['800000001', '800000002', '800000007'], unsave: [], keep: [] }) });
  let posts = 0;
  const respond = normalRoutes((url, init) => {
    if (init.method !== 'POST') return undefined;
    posts += 1;
    return posts === 2 ? { status: 435, body: '' } : undefined;
  });
  const r = runnerFor({ respond, server });
  const results = await r.run();
  assert.deepEqual(results.map((x) => x.stopped), ['challenge']);
  assert.equal(offerCalls(r.page).length, 2);
  assert.equal(r.page.fetches.at(-1), offerCalls(r.page)[1], 'the failed save was the last call into Target');
  assert.equal((await r.state().read()).needsOwner, 'challenge');
  assert.deepEqual(r.server.eventsPosted.map((e) => [e.offer_id, e.result, e.http_status]), [
    ['800000001', 'ok', undefined], ['800000002', 'error', 435],
  ]);
});

test('the server unreachable: Target saves and unsaves nothing that run', async () => {
  const server = fakeServer({ down: true, plan: () => ({ save: ['800000001'], unsave: ['800000003'], keep: [] }) });
  const r = runnerFor({ respond: normalRoutes(undefined, { saved: fixture('target-saved-offers.json') }), server });
  await r.run();
  assert.equal(offerCalls(r.page).length, 0);
  assert.equal(r.server.named('savePlan').length, 0);
});

test('an order the server already has is not fetched again', async () => {
  const r = runnerFor({ respond: normalRoutes(), known: ['9999-0001-0001-9003', '9999-0001-0001-9002', 'online-990000000001'] });
  await r.run();
  const details = r.page.fetches.filter((f) => f.url.includes('/post_orders/'));
  assert.deepEqual(details.map((f) => f.url.split('/').at(-2)), ['9999-0001-0001-9001']);
});

test('the backfill takes at most 40 receipt details per run, newest first, until it catches up', async () => {
  const detail = (url) => {
    if (!url.includes('/post_orders/')) return undefined;
    return json({ packages: [{ order_lines: [{ quantity: 1, item: { tcin: '90000050', description: 'Example item' } }] }] });
  };
  const respond = (url) => {
    if (url.includes('loyalty_guest_offerlists')) return json(SAVED);
    return detail(url) || manyOrders(112)(url);
  };
  const r = runnerFor({ respond });
  const ids = (n) => Array.from({ length: n }, (_, i) => `9999-${1000 + i}`);

  await r.run();
  assert.deepEqual(r.server.receiptsPosted.map((x) => x.receipt_id), ids(40), 'the newest 40');
  const firstDetails = r.page.fetches.filter((f) => f.url.includes('/post_orders/')).length;
  assert.equal(firstDetails, 40);
  assert.equal(r.page.fetches.filter((f) => f.url.includes('order_history') && f.url.includes('STORE') && f.url.includes('page_size=10')).length, 4, 'paging stopped at 40 new');
  assert.equal(r.clock.sleeps.filter((ms) => ms === 1350).length, 39, 'a 0.9 to 1.8 s pause between receipt details');

  await r.run();
  assert.deepEqual(r.server.receiptsPosted.map((x) => x.receipt_id), ids(80));
  await r.run();
  assert.deepEqual(r.server.receiptsPosted.map((x) => x.receipt_id), ids(112), 'caught up: 32 left');
  const before = r.page.fetches.filter((f) => f.url.includes('/post_orders/')).length;
  await r.run();
  assert.equal(r.page.fetches.filter((f) => f.url.includes('/post_orders/')).length, before, 'nothing more to fetch');
  assert.equal(r.server.receiptsPosted.length, 112);
});

test('a challenge on a receipt detail stops the run at once: no retry, nothing more called', async () => {
  let details = 0;
  const respond = normalRoutes((url) => {
    if (!url.includes('/post_orders/')) return undefined;
    details += 1;
    return details === 2 ? { status: 435, body: '<html><div id="px-captcha"></div></html>', type: 'text/html' } : undefined;
  });
  const r = runnerFor({ respond });
  const results = await r.run();
  assert.deepEqual(results.map((x) => [x.status, x.stopped]), [['failed', 'challenge']]);
  const calls = r.page.fetches.filter((f) => f.url.includes('/post_orders/'));
  assert.equal(calls.length, 2, 'the second detail call was the last call into Target');
  assert.equal(r.page.fetches.at(-1), calls[1]);
  assert.equal(r.server.named('postOffers').length, 0);
  assert.equal((await r.state().read()).needsOwner, 'challenge');
  // The receipt fetched before the challenge (the online one needs no call) is still pushed.
  assert.ok(r.server.receiptsPosted.length >= 1);
});

test('a challenge on the first call ends the run after that one request', async () => {
  for (const reply of [{ status: 435, body: '' }, { status: 200, body: '<html>px-captcha</html>', type: 'text/html' }]) {
    const r = runnerFor({ respond: () => reply });
    const results = await r.run();
    assert.deepEqual(results.map((x) => x.stopped), ['challenge']);
    assert.equal(r.page.fetches.length, 1);
    assert.equal((await r.state().read()).needsOwner, 'challenge');
  }
});

test('a challenge on the receipt list stops the run before any detail call', async () => {
  const r = runnerFor({ respond: normalRoutes((url) => (url.includes('order_history') && !url.includes('page_size=1&') ? { status: 435, body: '' } : undefined)) });
  const results = await r.run();
  assert.deepEqual(results.map((x) => x.stopped), ['challenge']);
  assert.equal(r.page.fetches.filter((f) => f.url.includes('/post_orders/')).length, 0);
  assert.equal(r.server.receiptsPosted.length, 0);
});

test('signed out: the run stops at the session, with the fingerprint unread and nothing imported', async () => {
  const r = runnerFor({ respond: () => ({ status: 401, body: '{}' }) });
  const results = await r.run();
  assert.deepEqual(results.map((x) => [x.status, x.stopped]), [['signed_out', 'signed_out']]);
  assert.equal(r.server.receiptsPosted.length, 0);
});

test('five receipt detail failures in a row end the step', async () => {
  const respond = normalRoutes((url) => (url.includes('/post_orders/') ? { status: 500, body: '{}' } : undefined));
  const orders = Array.from({ length: 8 }, (_, i) => ({ store_receipt_id: `r-${i}`, placed_date: `2026-11-0${i + 1}` }));
  const r = runnerFor({
    respond: (url) =>
      url.includes('STORE') && url.includes('order_history') && !url.includes('page_size=1&')
        ? json({ total_pages: 1, orders })
        : respond(url),
  });
  await r.run();
  assert.equal(r.page.fetches.filter((f) => f.url.includes('/post_orders/')).length, 5);
});

test('nothing sensitive is sent to the server, queued, or kept in state: no token, guest ID, name, address, or payment value', async () => {
  const r = runnerFor({ respond: normalRoutes() });
  await r.run();
  assert.equal(r.server.receiptsPosted.length, 4);
  // Everything the server double was sent, every storage write, and everything passed to the page.
  const sent = JSON.stringify(r.server.calls);
  const stored = JSON.stringify(r.area.data);
  const execArgs = JSON.stringify(r.page.execs.map((e) => e.args));
  for (const value of SENSITIVE) {
    assert.ok(!sent.includes(value), `server: ${value}`);
    assert.ok(!stored.includes(value), `storage: ${value}`);
  }
  for (const value of Object.values(KEYS)) assert.ok(!execArgs.includes(value), `exec args: ${value}`);
  // Receipts carry only the named fields.
  for (const receipt of r.server.receiptsPosted) {
    assert.deepEqual(
      Object.keys(receipt).filter((k) => !['receipt_id', 'purchase_date', 'purchase_time', 'store_id', 'item_count',
        'final_total_cents', 'regular_total_cents', 'discount_total_cents', 'tax_cents', 'line_items'].includes(k)),
      [],
    );
    for (const line of receipt.line_items) {
      assert.deepEqual(
        Object.keys(line).filter((k) => !['tcin', 'dpci', 'name', 'quantity', 'weight_item', 'department',
          'regular_price_cents', 'discount_cents', 'reduced_price_cents', 'regular_total_cents',
          'discount_total_cents', 'reduced_total_cents'].includes(k)),
        [],
      );
    }
  }
  // Error messages made from a failure carry no response body either.
  const failing = runnerFor({ respond: normalRoutes((url) => (url.includes('/post_orders/') ? { status: 500, body: '{"detail":"Alex Sample 1 Example Way"}' } : undefined)) });
  await failing.run();
  const failed = JSON.stringify(failing.server.calls) + JSON.stringify(failing.area.data);
  assert.doesNotMatch(failed, /Alex Sample|Example Way/);
});
