import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LeaseHeldError,
  ServerHttpError,
  ServerUnreachableError,
  createServerClient,
  parseSavePlan,
} from '../lib/server-client.js';

function respond(status, body, extra = {}) {
  return { status, ok: status >= 200 && status < 300, type: 'basic', json: async () => body, ...extra };
}

function client(handler, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, api: createServerClient({ baseUrl: 'https://app.example.com/', fetchImpl, ...options }) };
}

test('known-receipts sends the vendor query and returns the IDs', async () => {
  const { api, calls } = client(() => respond(200, { vendor: 'safeway', receipt_ids: ['1', '2'] }));
  assert.deepEqual(await api.knownReceiptIds('safeway'), ['1', '2']);
  assert.equal(calls[0].url, 'https://app.example.com/api/v1/known-receipts?vendor=safeway');
  assert.equal(calls[0].init.method, 'GET');
});

test('the Access service token is sent only when both halves are set, and cookies never are', async () => {
  const withToken = client(() => respond(200, { receipt_ids: [] }), {
    accessClientId: 'id.access',
    accessClientSecret: 'shh',
  });
  await withToken.api.knownReceiptIds('safeway');
  const sent = withToken.calls[0].init;
  assert.equal(sent.headers['CF-Access-Client-Id'], 'id.access');
  assert.equal(sent.headers['CF-Access-Client-Secret'], 'shh');
  assert.equal(sent.credentials, 'omit');
  assert.equal(sent.redirect, 'manual');

  const half = client(() => respond(200, { receipt_ids: [] }), { accessClientId: 'id.access' });
  await half.api.knownReceiptIds('safeway');
  assert.equal('CF-Access-Client-Id' in half.calls[0].init.headers, false);
  assert.equal('CF-Access-Client-Secret' in half.calls[0].init.headers, false);
});

test('bodies are JSON posts to the documented paths', async () => {
  const { api, calls } = client(() => respond(200, {}));
  await api.postReceipts('safeway', [{ receipt_id: '1' }]);
  await api.postClipEvents('safeway', 'laptop', [{ offer_id: '1' }]);
  await api.postRun({ vendor: 'safeway', machine: 'laptop' });
  assert.deepEqual(calls.map((c) => c.url.replace('https://app.example.com', '')), [
    '/api/v1/receipts',
    '/api/v1/clip-events',
    '/api/v1/runs',
  ]);
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    vendor: 'safeway',
    machine: 'laptop',
    events: [{ offer_id: '1' }],
  });
});

test('the lease is claimed with a JSON body and released with query parameters and no body', async () => {
  const { api, calls } = client(() => respond(200, { lease: {}, released: true }));
  await api.acquireLease('safeway', 'laptop');
  await api.releaseLease('safeway', 'laptop');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { vendor: 'safeway', machine: 'laptop' });
  assert.equal(calls[1].init.method, 'DELETE');
  assert.equal(calls[1].url, 'https://app.example.com/api/v1/runs/lease?vendor=safeway&machine=laptop');
  assert.equal(calls[1].init.body, undefined);
  assert.equal('Content-Type' in calls[1].init.headers, false);
});

test('409 from the lease is LeaseHeldError carrying the holder', async () => {
  const { api } = client(() =>
    respond(409, { error: 'another machine holds the run lease', lease: { machine: 'desktop' } }),
  );
  await assert.rejects(api.acquireLease('safeway', 'laptop'), (err) => {
    assert.ok(err instanceof LeaseHeldError);
    assert.equal(err.lease.machine, 'desktop');
    return true;
  });
});

test('network failures, timeouts, and gateway errors are "unreachable"', async () => {
  const dead = client(() => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(dead.api.knownReceiptIds('safeway'), ServerUnreachableError);
  for (const status of [502, 503, 504, 522, 530]) {
    const { api } = client(() => respond(status, null));
    await assert.rejects(api.knownReceiptIds('safeway'), ServerUnreachableError, String(status));
  }
});

test('an Access login redirect is an auth error, not followed', async () => {
  const { api } = client(() => respond(0, null, { type: 'opaqueredirect', ok: false }));
  await assert.rejects(api.knownReceiptIds('safeway'), (err) => {
    assert.ok(err instanceof ServerHttpError);
    assert.match(err.message, /Access service token/);
    return true;
  });
});

test('validation refusals surface the status and body', async () => {
  const { api } = client(() => respond(400, { error: 'invalid request', details: [] }));
  await assert.rejects(api.postReceipts('safeway', []), (err) => {
    assert.ok(err instanceof ServerHttpError);
    assert.equal(err.status, 400);
    assert.equal(err.body.error, 'invalid request');
    return true;
  });
});

test('the save plan is a JSON post with the fingerprint, and its answer is checked', async () => {
  const fingerprint = 'ab'.repeat(32);
  const { api, calls } = client(() => respond(200, { save: ['1', '2', '2'], unsave: ['3'], keep: [] }));
  const plan = await api.withFingerprint(fingerprint).savePlan('target', { slots: 75, reserve: 8, saved: ['3', '4'] });
  assert.deepEqual(plan, { save: ['1', '2'], unsave: ['3'], keep: [] });
  assert.equal(calls[0].url, 'https://app.example.com/api/v1/save-plan');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['X-Account-Fingerprint'], fingerprint);
  assert.deepEqual(JSON.parse(calls[0].init.body), { vendor: 'target', slots: 75, reserve: 8, saved: ['3', '4'] });
});

test('a malformed save plan is refused whole, so nothing in it is acted on', async () => {
  for (const body of [
    null,
    [],
    { save: [], unsave: [] },
    { save: [], unsave: ['ok', 7], keep: [] },
    { save: [], unsave: ['../x'], keep: [] },
    { save: 'a', unsave: [], keep: [] },
    { save: [], unsave: Array.from({ length: 5001 }, (_, i) => String(i)), keep: [] },
  ]) {
    assert.throws(() => parseSavePlan(body), (err) => err instanceof ServerHttpError && /malformed save plan/.test(err.message), JSON.stringify(body)?.slice(0, 40));
  }
  const { api } = client(() => respond(200, { save: [], unsave: ['x y'], keep: [] }));
  await assert.rejects(api.savePlan('target', { slots: 75, reserve: 8, saved: [] }), /malformed save plan/);
  const missing = client(() => respond(404, { error: 'not found' }));
  await assert.rejects(missing.api.savePlan('target', { slots: 75, reserve: 8, saved: [] }), (err) => err.status === 404);
});
