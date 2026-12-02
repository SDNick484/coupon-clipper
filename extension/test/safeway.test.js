import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NotImplementedError,
  SafewayHttpError,
  createSafewayAdapter,
  normalizeSession,
  pageFetchJson,
  pageReadSession,
} from '../vendors/safeway.js';
import { fixture } from './helpers.js';

const NOW = Date.parse('2026-12-02T18:00:00Z');

function adapterWith(handler) {
  const calls = [];
  const exec = async (func, args) => {
    calls.push({ func, args });
    return handler(func, args);
  };
  return { calls, adapter: createSafewayAdapter({ exec, now: () => NOW }) };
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

test('offers, clipping, and prices are stubs that say so', async () => {
  const { adapter } = adapterWith(() => goodSession);
  await assert.rejects(adapter.listOffers(), NotImplementedError);
  await assert.rejects(adapter.clip({ offer_id: '1' }), NotImplementedError);
  await assert.rejects(adapter.getPrices([], '9999'), NotImplementedError);
  assert.equal(adapter.id, 'safeway');
  assert.equal(adapter.banner, 'safeway');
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
