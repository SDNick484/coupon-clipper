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
};
const WINDOW = {
  __CONFIG__: {
    services: {
      apiPlatform: {
        apiKey: KEYS.order,
        circleOfferLoyaltyKeys: { loyaltyApiKey: KEYS.loyalty, loyaltyClientKey: KEYS.client },
        apis: { loyaltyGuestOfferLists: { endpointPaths: { getSavedOffersV1: 'loyalty_guest_offerlists/v1/external' } } },
      },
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

// Routes for a normal account: the fixtures, one page each.
function normalRoutes(extra = () => undefined, { cleanOnline = true } = {}) {
  return (url) => {
    const early = extra(url);
    if (early) return early;
    if (url.includes('loyalty_guest_offerlists')) return json(SAVED);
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
  assert.equal(VENDORS.at(-1), target);
  assert.equal(target.hasAccountId, true);
  assert.equal(target.enabledByDefault, undefined);
  assert.equal(target.origin, 'https://www.target.com');
  assert.equal(target.sessionUrl, 'https://www.target.com/deals/all?facet=tap_to_apply');
  assert.equal(TARGET_PACING.maxReceiptDetails, 40);
  assert.equal(TARGET_MAX_RECEIPT_DETAILS, 40);
  assert.deepEqual(TARGET_PACING.listPauseMs, [1200, 2200]);
  assert.deepEqual(TARGET_PACING.detailPauseMs, [900, 1800]);
  assert.equal(TARGET_PACING.consecutiveFailureStop, 5);
  assert.deepEqual([...target.clipAllowlist], []);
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

test('offers are #43: listOffers and clip say so, and the keys are not touched', async () => {
  const adapter = adapterOn(fakePage({ respond: normalRoutes() }));
  await assert.rejects(adapter.listOffers(), (err) => err.notImplemented === true);
  await assert.rejects(adapter.clip({ offer_id: '1', program: 'circle_coupon' }), (err) => err.notImplemented === true);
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

test('a first run imports the history: receipts reach the server, offers are left for #43, the run is ok', async () => {
  const r = runnerFor({ respond: normalRoutes() });
  const results = await r.run();
  assert.deepEqual(results.map((x) => [x.vendor, x.outcome, x.status, x.stopped]), [['target', 'ran', 'ok', null]]);
  assert.deepEqual(r.server.receiptsPosted.map((x) => x.receipt_id), [
    '9999-0001-0001-9003', 'online-990000000001', '9999-0001-0001-9002', '9999-0001-0001-9001',
  ]);
  assert.equal(r.server.named('postOffers').length, 0);
  assert.equal(r.server.named('postClipEvents').length, 0);
  const record = r.server.named('postRun')[0].args[0];
  assert.equal(record.vendor, 'target');
  assert.equal(record.receipts_new, 4);
  assert.equal(record.account_label, 'Circle account');
  assert.equal(record.offers_seen, 0);
  assert.deepEqual(record.errors, []);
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
