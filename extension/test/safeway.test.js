import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NotImplementedError,
  SafewayChallengeError,
  SafewayHttpError,
  createSafewayAdapter,
  normalizeSession,
  pageFetchJson,
  pageReadSession,
} from '../vendors/safeway.js';
import { fixture } from './helpers.js';

const NOW = Date.parse('2026-12-02T18:00:00Z');

// Synthetic stand-ins for the site's fixed headers. Real values are never committed.
const SITE = { 'X-SWY_API_KEY': 'k0000', 'X-IBM-Client-Id': 'id-0000', 'X-IBM-Client-Secret': 'secret-0000' };

function adapterWith(handler, { siteHeaders = async () => ({ ...SITE }) } = {}) {
  const calls = [];
  const exec = async (func, args) => {
    calls.push({ func, args });
    return handler(func, args);
  };
  return { calls, adapter: createSafewayAdapter({ exec, now: () => NOW, siteHeaders, random: () => 0.25 }) };
}

const goodSession = { ok: true, hasToken: true, expiresAtMs: NOW + 600_000, storeId: '9999', loyaltyId: '1234567890' };

test('session: a live token is signed in, with the store and loyalty number', () => {
  assert.deepEqual(normalizeSession(goodSession, NOW), {
    signedIn: true,
    storeId: '9999',
    loyaltyId: '1234567890',
  });
});

test('session: no token, an expired token, or a failed read is signed out', () => {
  const out = { signedIn: false, storeId: null, loyaltyId: null };
  assert.deepEqual(normalizeSession({ ok: true, hasToken: false }, NOW), out);
  assert.deepEqual(normalizeSession({ ...goodSession, expiresAtMs: NOW - 1 }, NOW), out);
  assert.deepEqual(normalizeSession({ ok: false }, NOW), out);
  assert.deepEqual(normalizeSession(undefined, NOW), out);
});

test('session: a malformed loyalty number or store ID is dropped, not forwarded', () => {
  const session = normalizeSession({ ...goodSession, loyaltyId: 'abc', storeId: 'bad id!' }, NOW);
  assert.equal(session.loyaltyId, null);
  assert.equal(session.storeId, null);
  assert.equal(session.signedIn, true);
});

test('listReceipts posts the documented instore body from the page, with the token added there', async () => {
  const { adapter, calls } = adapterWith((func) =>
    func === pageReadSession ? goodSession : { ok: true, status: 200, json: fixture('receipt-list.json') },
  );
  await adapter.checkSession();
  const headers = await adapter.listReceipts();
  assert.equal(headers.length, 3);
  const [, request] = calls;
  assert.equal(request.func, pageFetchJson);
  assert.deepEqual(request.args[0], {
    url: '/order-account/api/instore',
    method: 'POST',
    body: { params: { clubcard: '1234567890', 'client-section': 'purchase' } },
    tokenInBody: true,
  });
  // The token itself is never an argument: the page reads it from its own cookie.
  assert.doesNotMatch(JSON.stringify(request.args), /SWY_SSO_TOKEN|eyJ/);
});

test('getReceipt sends the receipt ID and banner, then normalizes the detail with its list header', async () => {
  const { adapter, calls } = adapterWith((func, args) => {
    if (func === pageReadSession) return goodSession;
    if (args[0].body.params.id) return { ok: true, status: 200, json: fixture('receipt-detail-101.json') };
    return { ok: true, status: 200, json: fixture('receipt-list.json') };
  });
  await adapter.checkSession();
  await adapter.listReceipts();
  const receipt = await adapter.getReceipt('900000000101');
  assert.equal(receipt.purchase_time, '18:57');
  assert.equal(receipt.line_items.length, 2);
  assert.deepEqual(calls.at(-1).args[0].body, {
    params: { clubcard: '1234567890', id: '900000000101' },
    banner: 'safeway',
  });
});

test('unusable list entries are skipped and reported as warnings', async () => {
  const list = { receipts: [{ transactionId: 'bad id', date: '2026-11-20' }, ...fixture('receipt-list.json').receipts] };
  const { adapter } = adapterWith((func) =>
    func === pageReadSession ? goodSession : { ok: true, status: 200, json: list },
  );
  await adapter.checkSession();
  assert.equal((await adapter.listReceipts()).length, 3);
  assert.equal(adapter.takeWarnings().length, 1);
  assert.deepEqual(adapter.takeWarnings(), []);
});

test('an HTTP error or a non-JSON page (a possible challenge) is an error, never answered', async () => {
  for (const reply of [
    { ok: false, status: 403 },
    { ok: true, status: 200, notJson: true, json: null },
    undefined,
  ]) {
    const { adapter } = adapterWith((func) => (func === pageReadSession ? goodSession : reply));
    await adapter.checkSession();
    await assert.rejects(adapter.listReceipts(), SafewayHttpError);
  }
});

test('receipt calls refuse to run without a loyalty number', async () => {
  const { adapter } = adapterWith(() => ({ ...goodSession, loyaltyId: null }));
  await adapter.checkSession();
  await assert.rejects(adapter.listReceipts(), /loyalty number/);
});

test('prices are still a stub that says so', async () => {
  const { adapter } = adapterWith(() => goodSession);
  await assert.rejects(adapter.getPrices([], '9999'), NotImplementedError);
  assert.equal(adapter.id, 'safeway');
  assert.equal(adapter.banner, 'safeway');
});

const offerList = () => ({ ok: true, status: 200, json: fixture('offer-list.json') });

test('listOffers calls the documented gallery URL with the site headers and the token added in the page', async () => {
  const { adapter, calls } = adapterWith((func) => (func === pageReadSession ? goodSession : offerList()));
  await adapter.checkSession();
  const offers = await adapter.listOffers();
  assert.equal(offers.length, 6);
  const request = calls.at(-1);
  assert.equal(request.func, pageFetchJson);
  assert.deepEqual(request.args[0], {
    url: '/abs/pub/xapi/offers/companiongalleryoffer?storeId=9999&rand=250000&includeRedmBonusPathFPOffers=true',
    method: 'GET',
    headers: { 'X-SWY_VERSION': '1.0', 'X-SWY_BANNER': 'safeway', ...SITE },
    tokenHeaders: true,
  });
  assert.doesNotMatch(JSON.stringify(request.args), /SWY_SSO_TOKEN|eyJ/);
});

test('listOffers needs a store and the site headers, and makes no call without them', async () => {
  const noStore = adapterWith(() => ({ ...goodSession, storeId: null }));
  await noStore.adapter.checkSession();
  await assert.rejects(noStore.adapter.listOffers(), /store/);
  assert.equal(noStore.calls.length, 1);

  const noHeaders = adapterWith((func) => (func === pageReadSession ? goodSession : offerList()), {
    siteHeaders: async () => null,
  });
  await noHeaders.adapter.checkSession();
  await assert.rejects(noHeaders.adapter.listOffers(), /site headers were not seen/);
  assert.equal(noHeaders.calls.length, 1);
});

test('unusable offers are left out of the list and reported as warnings', async () => {
  const json = fixture('offer-list.json');
  json.companionGalleryOffer['bad'] = { offerId: '1000099', status: 'U' }; // no offerPgm
  const { adapter } = adapterWith((func) => (func === pageReadSession ? goodSession : { ok: true, status: 200, json }));
  await adapter.checkSession();
  assert.equal((await adapter.listOffers()).length, 6);
  assert.deepEqual(adapter.takeWarnings(), ['offer 1000099: missing or invalid offerPgm']);
});

function clipReply(offerId, program, statuses = [1, 1]) {
  return {
    ok: true,
    status: 200,
    json: {
      items: [
        { clipType: 'C', itemId: offerId, itemType: program, status: statuses[0], clipId: '5550001', checked: false },
        { clipType: 'L', itemId: offerId, itemType: program, status: statuses[1] },
      ],
    },
  };
}

async function signedInAdapter(reply, options) {
  const made = adapterWith((func, args) => (func === pageReadSession ? goodSession : reply(args[0])), options);
  await made.adapter.checkSession();
  return made;
}

test('clip sends both clipType C and L for the offer, as the site does, to the documented URL', async () => {
  const { adapter, calls } = await signedInAdapter(() => clipReply('1000003', 'PD'));
  const result = await adapter.clip({ offer_id: '1000003', program: 'PD', status: 'unclipped' });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls.at(-1).args[0], {
    url: '/abs/pub/web/j4u/api/offers/clip?storeId=9999',
    method: 'POST',
    headers: { 'X-SWY_VERSION': '1.0', 'X-SWY_BANNER': 'safeway', ...SITE },
    tokenHeaders: true,
    body: {
      items: [
        { clipType: 'C', itemId: '1000003', itemType: 'PD' },
        { clipType: 'L', itemId: '1000003', itemType: 'PD' },
      ],
    },
  });
});

test('clip succeeds only when every item has status 1', async () => {
  const { adapter } = await signedInAdapter(() => clipReply('1000001', 'MF', [1, 0]));
  const result = await adapter.clip({ offer_id: '1000001', program: 'MF', status: 'unclipped' });
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 200);
  assert.match(result.error, /C=1, L=0/);
});

test('an already-clipped answer counts as success', async () => {
  const inBody = await signedInAdapter(() => {
    const reply = clipReply('1000001', 'MF', [0, 0]);
    reply.json.items[0].errorMsg = 'Offer has already been clipped';
    return reply;
  });
  assert.deepEqual(await inBody.adapter.clip({ offer_id: '1000001', program: 'MF' }), { ok: true, alreadyClipped: true });

  const asError = await signedInAdapter(() => ({ ok: false, status: 400, message: 'Offer already clipped' }));
  assert.deepEqual(await asError.adapter.clip({ offer_id: '1000001', program: 'MF' }), { ok: true, alreadyClipped: true });
});

test('clip refuses a program off the allowlist without making any call', async () => {
  const { adapter, calls } = await signedInAdapter(() => clipReply('1000006', 'GR'));
  for (const program of ['GR', 'REWARDS', '', undefined]) {
    await assert.rejects(adapter.clip({ offer_id: '1000006', program }), /allowlist/);
  }
  assert.equal(calls.length, 1); // only the session check
});

test('clip failures carry the HTTP status and message; a challenge, 401, or lost session say stop', async () => {
  const throttled = await signedInAdapter(() => ({ ok: false, status: 429, message: 'Too Many Requests' }));
  assert.deepEqual(await throttled.adapter.clip({ offer_id: '1000001', program: 'MF' }), {
    ok: false,
    stop: false,
    error: 'HTTP 429 (Too Many Requests)',
    httpStatus: 429,
  });

  for (const reply of [
    { ok: false, status: 403, html: true },
    { ok: true, status: 200, notJson: true, json: null },
    { ok: false, status: 401 },
    { ok: false, status: 0, error: 'no session token' },
  ]) {
    const { adapter } = await signedInAdapter(() => reply);
    const result = await adapter.clip({ offer_id: '1000001', program: 'MF' });
    assert.equal(result.ok, false);
    assert.equal(result.stop, true, JSON.stringify(reply));
  }

  const noHeaders = await signedInAdapter(() => clipReply('1000001', 'MF'), { siteHeaders: async () => null });
  const result = await noHeaders.adapter.clip({ offer_id: '1000001', program: 'MF' });
  assert.equal(result.stop, true);
  assert.equal(noHeaders.calls.length, 1);
});

test('an HTML page on any call is a challenge error and is never answered', async () => {
  const { adapter } = adapterWith((func) => (func === pageReadSession ? goodSession : { ok: false, status: 403, html: true }));
  await adapter.checkSession();
  await assert.rejects(adapter.listOffers(), SafewayChallengeError);
  await assert.rejects(adapter.listReceipts(), SafewayChallengeError);
});

test('the in-page functions are self-contained, since they are serialized into the page', () => {
  // Rebuild each from its source text alone. A reference to a module-level name would throw.
  for (const fn of [pageReadSession, pageFetchJson]) {
    const rebuilt = new Function(`return (${fn.toString()})`)();
    assert.equal(typeof rebuilt, 'function');
  }
  const cookieJar = 'SWY_SSO_TOKEN=a.b.c; other=1';
  const fake = {
    document: { cookie: cookieJar },
    localStorage: { getItem: () => JSON.stringify({ storeId: '9999' }) },
    sessionStorage: { length: 1, key: () => 'clubCardNumber', getItem: () => '1234567890' },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  };
  const run = new Function('document', 'localStorage', 'sessionStorage', 'atob', `return (${pageReadSession.toString()})()`);
  const raw = run(fake.document, fake.localStorage, fake.sessionStorage, fake.atob);
  assert.equal(raw.hasToken, true);
  assert.equal(raw.storeId, '9999');
  assert.equal(raw.loyaltyId, '1234567890');
  assert.equal(raw.expiresAtMs, null);
  assert.equal('token' in raw, false);
});

// Runs pageFetchJson from its source text alone, with a fake page around it.
function inFakePage({ cookie = 'SWY_SSO_TOKEN=eyJ.synthetic%2Etoken; other=1', respond }) {
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url, init });
    const { status = 200, type = 'application/json', body = '{}' } = respond(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? type : null) },
      text: async () => body,
    };
  };
  const crypto = { randomUUID: () => '00000000-0000-4000-8000-000000000000' };
  const run = new Function('document', 'fetch', 'crypto', `return (${pageFetchJson.toString()})`)(
    { cookie },
    fetch,
    crypto,
  );
  return { sent, run };
}

test('in the page: site headers as given, the token in both token headers, a correlation ID', async () => {
  const page = inFakePage({ respond: () => ({ body: '{"companionGalleryOffer":{}}' }) });
  const result = await page.run({ url: '/abs/x', method: 'GET', headers: SITE, tokenHeaders: true });
  assert.deepEqual(result, {
    ok: true, status: 200, json: { companionGalleryOffer: {} }, notJson: false, html: false, message: null,
  });
  const { headers, body } = page.sent[0].init;
  assert.equal(headers['X-IBM-Client-Id'], 'id-0000');
  assert.equal(headers.SWY_SSO_TOKEN, 'eyJ.synthetic.token');
  assert.equal(headers['X-swyConsumerDirectoryPro'], 'eyJ.synthetic.token');
  assert.equal(headers['x-swy-correlation-id'], '00000000-0000-4000-8000-000000000000');
  assert.equal(body, undefined);
  assert.equal(page.sent[0].init.credentials, 'include');
});

test('in the page: no token cookie means no call at all', async () => {
  const page = inFakePage({ cookie: 'other=1', respond: () => ({}) });
  const result = await page.run({ url: '/abs/x', tokenHeaders: true });
  assert.deepEqual(result, { ok: false, status: 0, error: 'no session token' });
  assert.equal(page.sent.length, 0);
});

test('in the page: a failed call returns only a short masked message, never its body', async () => {
  const page = inFakePage({
    respond: () => ({
      status: 400,
      body: JSON.stringify({ message: 'Offer already clipped for card 1234567890', account: { email: 'a@example.com' } }),
    }),
  });
  const result = await page.run({ url: '/abs/clip', method: 'POST', body: { items: [] }, tokenHeaders: true });
  assert.deepEqual(result, {
    ok: false, status: 400, json: null, notJson: false, html: false, message: 'Offer already clipped for card #',
  });
  assert.doesNotMatch(JSON.stringify(result), /example\.com/);
});

test('in the page: an HTML answer is flagged, so the adapter treats it as a challenge', async () => {
  for (const status of [200, 403]) {
    const page = inFakePage({ respond: () => ({ status, type: 'text/html; charset=utf-8', body: '<html>check</html>' }) });
    const result = await page.run({ url: '/abs/x', tokenHeaders: true });
    assert.equal(result.html, true);
  }
});
