import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NotImplementedError,
  SESSION_POLL_MS,
  SESSION_WAIT_MS,
  SafewayChallengeError,
  SafewayHttpError,
  createSafewayAdapter,
  normalizeSession,
  pageFetchJson,
  pageReadSession,
} from '../vendors/safeway.js';
import { parseClipResponse } from '../vendors/safeway-normalize.js';
import { fixture } from './helpers.js';

const NOW = Date.parse('2026-12-02T18:00:00Z');

// Synthetic stand-ins for the site's fixed headers. Real values are never committed.
const SITE = { 'X-SWY_API_KEY': 'k0000', 'X-IBM-Client-Id': 'id-0000', 'X-IBM-Client-Secret': 'secret-0000' };

function adapterWith(handler, { siteHeaders = async () => ({ ...SITE }), sleep = async () => {} } = {}) {
  const calls = [];
  const exec = async (func, args) => {
    calls.push({ func, args });
    return handler(func, args);
  };
  return { calls, adapter: createSafewayAdapter({ exec, now: () => NOW, siteHeaders, random: () => 0.25, sleep }) };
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

// The coupons page, loaded with a stale access token, refreshes the session and reloads itself
// (seen on the real site, 2026-12-03): for a few seconds the page has no token, an expired one,
// or cannot be read at all.
test('checkSession waits for the page to finish its own session refresh before calling it signed out', async () => {
  const reads = [
    () => ({ ...goodSession, expiresAtMs: NOW - 1 }), // the stale token, before the page's reload
    () => { throw new Error('Frame with ID 0 was removed.'); }, // mid-reload
    () => ({ ok: true, hasToken: false, expiresAtMs: null, storeId: null, loyaltyId: null }), // not set yet
    () => goodSession,
  ];
  const sleeps = [];
  let read = 0;
  const adapter = createSafewayAdapter({
    exec: async () => reads[read++](),
    now: () => NOW,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(await adapter.checkSession(), { signedIn: true, storeId: '9999', loyaltyId: '1234567890' });
  assert.equal(read, 4);
  assert.deepEqual(sleeps, [SESSION_POLL_MS, SESSION_POLL_MS, SESSION_POLL_MS]);
});

test('checkSession: a signed-in page is read once, with no wait', async () => {
  const sleeps = [];
  const { adapter, calls } = adapterWith(() => goodSession, { sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal((await adapter.checkSession()).signedIn, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test('checkSession: a page that never has a live token is signed out, after the whole wait', async () => {
  let slept = 0;
  const { adapter, calls } = adapterWith(() => ({ ok: true, hasToken: false }), { sleep: async (ms) => { slept += ms; } });
  assert.deepEqual(await adapter.checkSession(), { signedIn: false, storeId: null, loyaltyId: null });
  assert.equal(slept, SESSION_WAIT_MS);
  assert.equal(calls.length, SESSION_WAIT_MS / SESSION_POLL_MS + 1);
});

test('checkSession: a page that can never be read is an error, not signed out', async () => {
  const { adapter } = adapterWith(() => { throw new Error('Frame with ID 0 was removed.'); });
  await assert.rejects(adapter.checkSession(), /Frame with ID 0 was removed/);
});

test('listReceipts posts the captured instore body (with the banner) from the page, with the token added there', async () => {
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
    body: { params: { clubcard: '1234567890', 'client-section': 'purchase' }, banner: 'safeway' },
    tokenInBody: true,
  });
  // The token itself is never an argument: the page reads it from its own globals.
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
  const receipt = await adapter.getReceipt('aaaa00000000000000000101');
  assert.equal(receipt.receipt_id, 'aaaa00000000000000000101');
  assert.equal(receipt.purchase_time, '18:57');
  assert.equal(receipt.store_id, '9999');
  assert.equal(receipt.line_items.length, 3);
  assert.deepEqual(calls.at(-1).args[0].body, {
    params: { clubcard: '1234567890', id: 'aaaa00000000000000000101' },
    banner: 'safeway',
  });
});

test('unusable list entries are skipped and reported as warnings', async () => {
  const list = { receipts: [{ _id: 'bad id', posDateTime: '2026-11-20T18:57:00.000Z' }, ...fixture('receipt-list.json').receipts] };
  const { adapter } = adapterWith((func) =>
    func === pageReadSession ? goodSession : { ok: true, status: 200, json: list },
  );
  await adapter.checkSession();
  assert.equal((await adapter.listReceipts()).length, 3);
  assert.equal(adapter.takeWarnings().length, 1);
  assert.deepEqual(adapter.takeWarnings(), []);
});

test('a list response without the receipts wrapper is refused, not guessed at', async () => {
  for (const json of [[], { orders: [] }, { data: [] }, { receipts: {} }]) {
    const { adapter } = adapterWith((func) => (func === pageReadSession ? goodSession : { ok: true, status: 200, json }));
    await adapter.checkSession();
    await assert.rejects(adapter.listReceipts(), /unrecognized receipt list response/);
  }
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

// A clip reply's C item. Pass `extra` items to add the L item the site echoes back.
function clipReply(offerId, program, status = 1, extra = []) {
  return {
    ok: true,
    status: 200,
    json: {
      items: [
        { clipType: 'C', itemId: offerId, itemType: program, status, clipId: '5550001', checked: false },
        ...extra,
      ],
    },
  };
}

async function signedInAdapter(reply, options) {
  const made = adapterWith((func, args) => (func === pageReadSession ? goodSession : reply(args[0])), options);
  await made.adapter.checkSession();
  return made;
}

test('clip sends clipType C and its L pair for the offer, as the site does, to the documented URL', async () => {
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

test('the captured missing-L-pair refusal is a clip failure with its message', async () => {
  // Captured 2026-12-02 from a live run that sent the C item alone.
  const message = 'Invalid clipType=C clip detected, missing clipType=L pair';
  const { adapter } = await signedInAdapter(() => ({
    ok: true,
    status: 200,
    json: { items: [{ clipType: 'C', itemId: '1000001', itemType: 'MF', status: 0, errorMsg: message }] },
  }));
  const result = await adapter.clip({ offer_id: '1000001', program: 'MF', status: 'unclipped' });
  assert.equal(result.ok, false);
  assert.equal(result.alreadyClipped, undefined);
  assert.equal(result.error, message);
});

test('clip succeeds when the C item has status 1, and a list echo with another status does not decide it', async () => {
  const { adapter } = await signedInAdapter(() => clipReply('1000001', 'MF', 1));
  assert.deepEqual(await adapter.clip({ offer_id: '1000001', program: 'MF', status: 'unclipped' }), { ok: true });

  const withEcho = await signedInAdapter(() =>
    clipReply('1000001', 'MF', 1, [{ clipType: 'L', itemId: '1000001', itemType: 'MF', status: 0 }]),
  );
  assert.deepEqual(await withEcho.adapter.clip({ offer_id: '1000001', program: 'MF' }), { ok: true });
});

test('clip fails when the C item has status 0 and another error, with the message for the run record', async () => {
  const { adapter } = await signedInAdapter(() => ({
    ok: true,
    status: 200,
    json: {
      items: [{ clipType: 'C', itemId: '1000001', itemType: 'MF', status: 0, errorMsg: 'Offer not available', errorCd: 'EMJOC9999E' }],
    },
  }));
  const result = await adapter.clip({ offer_id: '1000001', program: 'MF', status: 'unclipped' });
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.error, 'Offer not available');
});

test('an already-clipped answer counts as success', async () => {
  const inBody = await signedInAdapter(() => {
    const reply = clipReply('1000001', 'MF', 0);
    reply.json.items[0].errorMsg = 'Offer has already been clipped';
    return reply;
  });
  assert.deepEqual(await inBody.adapter.clip({ offer_id: '1000001', program: 'MF' }), { ok: true, alreadyClipped: true });

  const asError = await signedInAdapter(() => ({ ok: false, status: 400, message: 'Offer already clipped' }));
  assert.deepEqual(await asError.adapter.clip({ offer_id: '1000001', program: 'MF' }), { ok: true, alreadyClipped: true });
});

// The already-clipped answer as captured (2026-12-02), with synthetic IDs.
function duplicateItem(clipType, offerId, extra = {}) {
  return {
    clipType,
    itemId: offerId,
    itemType: 'PD',
    status: 0,
    clipId: '999',
    faultCode: { code: 'EMJOC4007E', description: 'Duplicate, item already clipped' },
    checked: false,
    errorMsg: 'Duplicate, item already clipped',
    errorCd: 'EMJOC4007E',
    ...extra,
  };
}

test('the captured already-clipped answer (HTTP 200, status 0, EMJOC4007E) counts as success', async () => {
  const { adapter } = await signedInAdapter(() => ({
    ok: true,
    status: 200,
    json: { items: [duplicateItem('C', '123456')] },
  }));
  assert.deepEqual(await adapter.clip({ offer_id: '123456', program: 'PD' }), { ok: true, alreadyClipped: true });
});

test('already clipped is matched on the code alone, and on the wording alone as a fallback', () => {
  const codeOnly = (where) => {
    const item = duplicateItem('C', '123456', { errorMsg: 'Something else', faultCode: { code: 'X', description: 'Something else' } });
    if (where === 'faultCode') {
      delete item.errorCd;
      item.faultCode.code = 'EMJOC4007E';
    }
    return { items: [item, duplicateItem('L', '123456')] };
  };
  assert.deepEqual(parseClipResponse(codeOnly('errorCd'), '123456'), { ok: true, alreadyClipped: true });
  assert.deepEqual(parseClipResponse(codeOnly('faultCode'), '123456'), { ok: true, alreadyClipped: true });

  const wordsOnly = duplicateItem('C', '123456', { errorCd: 'OTHER', faultCode: { code: 'OTHER', description: 'Offer already clipped' } });
  delete wordsOnly.errorMsg;
  assert.deepEqual(parseClipResponse({ items: [wordsOnly] }, '123456'), { ok: true, alreadyClipped: true });

  // Another code and other words are a failure, with the message for the run record.
  const other = duplicateItem('C', '123456', {
    errorCd: 'EMJOC9999E',
    errorMsg: 'Offer not available',
    faultCode: { code: 'EMJOC9999E', description: 'Offer not available' },
  });
  const result = parseClipResponse({ items: [other, duplicateItem('L', '123456')] }, '123456');
  assert.equal(result.ok, false);
  assert.match(result.error, /Offer not available/);

  // The list item alone saying "duplicate" does not make a failed clip a success.
  const listOnly = parseClipResponse({ items: [{ ...other }, duplicateItem('L', '123456')] }, '123456');
  assert.equal(listOnly.ok, false);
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
});

// A synthetic JWT whose payload has the given claims. Nothing real.
function fakeJwt(claims) {
  const part = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.c2lnbmF0dXJl`;
}

// Runs pageReadSession from its source text alone, with a fake page around it. `win` is the
// page's window (its globals); omit it to model a page without them.
// `storage: false` models a page that has not written its storage yet (a tab just opened in the
// background): no cached offer gallery and no Adobe data elements.
function readInFakePage({ win, cookie = 'other=1', storage = true } = {}) {
  const page = {
    document: { cookie },
    localStorage: { getItem: () => (storage ? JSON.stringify({ storeId: '9999' }) : null) },
    sessionStorage: storage
      ? { length: 1, key: () => 'com.adobe.reactor.dataElements.user: clubCardNumber', getItem: () => '"1234567890"' }
      : { length: 0, key: () => null, getItem: () => null },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  };
  const params = ['document', 'localStorage', 'sessionStorage', 'atob'];
  const values = [page.document, page.localStorage, page.sessionStorage, page.atob];
  if (win !== undefined) {
    params.push('window');
    values.push(win);
  }
  return new Function(...params, `return (${pageReadSession.toString()})()`)(...values);
}

test('in the page: the session token is the SWY_SHOP_TOKEN global, with its exp read from the JWT', () => {
  const exp = Math.floor(NOW / 1000) + 600;
  const raw = readInFakePage({ win: { AB: { userInfo: { SWY_SHOP_TOKEN: fakeJwt({ exp }) } } } });
  assert.equal(raw.ok, true);
  assert.equal(raw.hasToken, true);
  assert.equal(raw.expiresAtMs, exp * 1000);
  assert.equal(raw.storeId, '9999');
  assert.equal(raw.loyaltyId, '1234567890');
  // The token is never returned to the extension.
  assert.deepEqual(Object.keys(raw).sort(), ['expiresAtMs', 'hasToken', 'loyaltyId', 'ok', 'storeId']);
  assert.doesNotMatch(JSON.stringify(raw), /eyJ/);
  assert.deepEqual(normalizeSession(raw, NOW), { signedIn: true, storeId: '9999', loyaltyId: '1234567890' });
});

test('in the page: before the page writes its storage, the store and loyalty number come from the token global', () => {
  // Seen live (2026-12-30): scheduled runs read a token and then failed with "could not find the
  // store in the page" and "could not find the loyalty number in the page". The token's own
  // object, window.AB.userInfo, has both as soon as it has the token.
  const exp = Math.floor(NOW / 1000) + 600;
  const userInfo = { SWY_SHOP_TOKEN: fakeJwt({ exp }), branchId: '9998', clubCard: '2234567890' };
  const early = readInFakePage({ win: { AB: { userInfo } }, storage: false });
  assert.deepEqual(normalizeSession(early, NOW), { signedIn: true, storeId: '9998', loyaltyId: '2234567890' });
  assert.deepEqual(Object.keys(early).sort(), ['expiresAtMs', 'hasToken', 'loyaltyId', 'ok', 'storeId']);

  // A numeric store is read too.
  const numeric = readInFakePage({ win: { AB: { userInfo: { ...userInfo, branchId: 9998 } } }, storage: false });
  assert.equal(numeric.storeId, '9998');

  // The page's storage wins when it is there, as before.
  const settled = readInFakePage({ win: { AB: { userInfo } } });
  assert.deepEqual(normalizeSession(settled, NOW), { signedIn: true, storeId: '9999', loyaltyId: '1234567890' });

  // Values of the wrong shape are not used: no store and no loyalty number, as before.
  for (const bad of [{ branchId: '', clubCard: '' }, { branchId: 'store', clubCard: '12345' }, { branchId: {}, clubCard: 1234567890 }, {}]) {
    const raw = readInFakePage({ win: { AB: { userInfo: { SWY_SHOP_TOKEN: fakeJwt({ exp }), ...bad } } }, storage: false });
    assert.deepEqual(normalizeSession(raw, NOW), { signedIn: true, storeId: null, loyaltyId: null }, JSON.stringify(bad));
  }
});

test('in the page: the token falls back to the user-session service global, then the cookie', () => {
  const exp = Math.floor(NOW / 1000) + 600;
  const service = { userInfoServiceRefAL: { service: { _userSession: { SWY_SHOP_TOKEN: fakeJwt({ exp }) } } } };
  const fromService = readInFakePage({ win: { AB: { userInfo: {} }, ...service } });
  assert.equal(fromService.hasToken, true);
  assert.equal(fromService.expiresAtMs, exp * 1000);

  const fromCookie = readInFakePage({ win: {}, cookie: `other=1; SWY_SSO_TOKEN=${fakeJwt({ exp })}` });
  assert.equal(fromCookie.hasToken, true);
  assert.equal(fromCookie.expiresAtMs, exp * 1000);

  // A token that is not a JWT still counts; its expiry is unknown.
  const opaque = readInFakePage({ win: { AB: { userInfo: { SWY_SHOP_TOKEN: 'a.b.c' } } } });
  assert.equal(opaque.hasToken, true);
  assert.equal(opaque.expiresAtMs, null);
});

test('in the page: no global and no cookie (or an expired token) reads as signed out', () => {
  const signedOut = { signedIn: false, storeId: null, loyaltyId: null };
  for (const win of [undefined, {}, { AB: {} }, { AB: { userInfo: { SWY_SHOP_TOKEN: '' } } }, { AB: { userInfo: { SWY_SHOP_TOKEN: 42 } } }]) {
    const raw = readInFakePage({ win });
    assert.equal(raw.ok, true, JSON.stringify(win));
    assert.equal(raw.hasToken, false, JSON.stringify(win));
    assert.deepEqual(normalizeSession(raw, NOW), signedOut);
  }
  // A getter that throws (a page in the middle of loading) is not an error either.
  const throwing = { get AB() { throw new Error('not ready'); } };
  assert.equal(readInFakePage({ win: throwing }).hasToken, false);

  const expired = readInFakePage({ win: { AB: { userInfo: { SWY_SHOP_TOKEN: fakeJwt({ exp: Math.floor(NOW / 1000) - 1 }) } } } });
  assert.deepEqual(normalizeSession(expired, NOW), signedOut);
});

// Runs pageFetchJson from its source text alone, with a fake page around it.
const PAGE_WINDOW = { AB: { userInfo: { SWY_SHOP_TOKEN: 'eyJ.synthetic.token' } } };

function inFakePage({ win = PAGE_WINDOW, cookie = 'other=1', respond }) {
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
  const run = new Function('window', 'document', 'fetch', 'crypto', `return (${pageFetchJson.toString()})`)(
    win,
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

test('in the page: no token global and no cookie means no call at all', async () => {
  for (const win of [{}, { AB: { userInfo: { SWY_SHOP_TOKEN: '' } } }]) {
    const page = inFakePage({ win, respond: () => ({}) });
    for (const req of [{ url: '/abs/x', tokenHeaders: true }, { url: '/x', method: 'POST', body: {}, tokenInBody: true }]) {
      assert.deepEqual(await page.run(req), { ok: false, status: 0, error: 'no session token' });
    }
    assert.equal(page.sent.length, 0);
  }
});

test('in the page: the instore body gets the SWY_SHOP_TOKEN as token, beside params and banner', async () => {
  const page = inFakePage({ respond: () => ({ body: '{"receipts":[]}' }) });
  const body = { params: { clubcard: '1234567890', 'client-section': 'purchase' }, banner: 'safeway' };
  const result = await page.run({ url: '/order-account/api/instore', method: 'POST', body, tokenInBody: true });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(page.sent[0].init.body), { ...body, token: 'eyJ.synthetic.token' });
  assert.equal(page.sent[0].init.headers['Content-Type'], 'application/json');
  assert.equal('SWY_SSO_TOKEN' in page.sent[0].init.headers, false);
  // The caller's body is not changed.
  assert.equal('token' in body, false);
});

test('in the page: the second global, then the SWY_SSO_TOKEN cookie, are used when the first is missing', async () => {
  const service = { userInfoServiceRefAL: { service: { _userSession: { SWY_SHOP_TOKEN: 'eyJ.from.service' } } } };
  const fromService = inFakePage({ win: service, respond: () => ({}) });
  await fromService.run({ url: '/abs/x', tokenHeaders: true });
  assert.equal(fromService.sent[0].init.headers.SWY_SSO_TOKEN, 'eyJ.from.service');

  const fromCookie = inFakePage({ win: {}, cookie: 'SWY_SSO_TOKEN=eyJ.synthetic%2Ecookie; other=1', respond: () => ({}) });
  await fromCookie.run({ url: '/abs/x', tokenHeaders: true });
  assert.equal(fromCookie.sent[0].init.headers.SWY_SSO_TOKEN, 'eyJ.synthetic.cookie');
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
