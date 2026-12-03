// The account fingerprint (v2 design 5.2): the HMAC, the salt cache, and the server client's
// side of the wire contract. All values are synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SALTS_KEY,
  accountFingerprint,
  createSaltCache,
  fingerprintFor,
  hexToBytes,
  hmacSha256Hex,
} from '../lib/fingerprint.js';
import {
  AccountMismatchError,
  FINGERPRINT_HEADER,
  LeaseHeldError,
  ServerHttpError,
  createServerClient,
} from '../lib/server-client.js';
import { createStore } from '../lib/store.js';
import { memoryArea } from './helpers.js';

const SALT = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const DIGEST = '4bf5f091a3ccc801161a6006943916d7c5789dedf3e47d967b31ec7cea65847e';

test('HMAC-SHA-256 matches RFC 4231 test case 2', async () => {
  const key = new TextEncoder().encode('Jefe');
  assert.equal(
    await hmacSha256Hex(key, 'what do ya want for nothing?'),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  );
});

test('the fingerprint is the HMAC of the account ID (UTF-8) keyed with the salt\'s bytes', async () => {
  // Computed independently: hmac.new(bytes.fromhex(SALT), b"example-account-0001", sha256).
  assert.equal(await accountFingerprint(SALT, 'example-account-0001'), DIGEST);
  assert.match(DIGEST, /^[0-9a-f]{64}$/);
  assert.deepEqual([...hexToBytes('00ff10')], [0, 255, 16]);
  // The key is the 32 decoded bytes, not the 64 hex characters.
  assert.notEqual(await hmacSha256Hex(new TextEncoder().encode(SALT), 'example-account-0001'), DIGEST);
});

test('a malformed salt or an empty account ID makes no fingerprint', async () => {
  for (const salt of ['', SALT.toUpperCase(), SALT.slice(2), `${SALT}00`, null]) {
    await assert.rejects(accountFingerprint(salt, 'example-account-0001'), /salt/);
  }
  for (const id of ['', '   ', null, 42]) await assert.rejects(accountFingerprint(SALT, id), /account ID/);
});

test('fingerprintFor never puts the account ID or the adapter\'s error in its answer', async () => {
  const salts = { get: async () => SALT };
  const ok = await fingerprintFor({ accountId: async () => 'example-account-0001' }, { vendor: 'examplemart', salts });
  assert.deepEqual(ok, { fingerprint: DIGEST, reason: null });
  const thrown = await fingerprintFor(
    { accountId: async () => { throw new Error('guest example-account-0001 not found'); } },
    { vendor: 'examplemart', salts },
  );
  assert.equal(thrown.fingerprint, null);
  assert.equal(JSON.stringify(thrown).includes('example-account'), false);
});

test('the salt cache asks the server once per store and server URL', async () => {
  const area = memoryArea();
  const store = createStore(area);
  const asked = [];
  const server = { fingerprintSalt: async (vendor) => { asked.push(vendor); return vendor === 'a' ? SALT : 'f'.repeat(64); } };
  const cache = createSaltCache({ store, server, serverUrl: 'https://app.example.com' });
  assert.equal(await cache.get('a'), SALT);
  assert.equal(await cache.get('a'), SALT);
  assert.equal(await cache.get('b'), 'f'.repeat(64));
  assert.deepEqual(asked, ['a', 'b']);
  assert.deepEqual(Object.keys(area.data[SALTS_KEY]), ['a', 'b']);

  const moved = createSaltCache({ store, server, serverUrl: 'https://other.example.com' });
  await moved.get('a');
  assert.deepEqual(asked, ['a', 'b', 'a']);
});

function respond(status, body) {
  return { status, ok: status >= 200 && status < 300, type: 'basic', json: async () => body };
}

function client(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, api: createServerClient({ baseUrl: 'https://app.example.com', fetchImpl }) };
}

test('a client with a fingerprint sends it on every ingest route; the base client never does', async () => {
  const { api, calls } = client(() => respond(200, { receipt_ids: [], lease: {} }));
  const exercise = async (c) => {
    await c.acquireLease('examplemart', 'laptop');
    await c.knownReceiptIds('examplemart');
    await c.postReceipts('examplemart', []);
    await c.postOffers('examplemart', []);
    await c.postClipEvents('examplemart', 'laptop', []);
    await c.postRun({ vendor: 'examplemart' });
    await c.releaseLease('examplemart', 'laptop');
  };
  await exercise(api.withFingerprint(DIGEST));
  assert.equal(calls.length, 7);
  assert.ok(calls.every((c) => c.init.headers[FINGERPRINT_HEADER] === DIGEST));
  calls.length = 0;
  await exercise(api);
  assert.ok(calls.every((c) => !(FINGERPRINT_HEADER in c.init.headers)));
  assert.throws(() => api.withFingerprint('not-hex'), /64 lowercase hex/);
});

test('the salt route: GET with the vendor, no fingerprint, and a malformed answer refused', async () => {
  const good = client(() => respond(200, { vendor: 'examplemart', salt: SALT }));
  assert.equal(await good.api.withFingerprint(DIGEST).fingerprintSalt('examplemart'), SALT);
  assert.equal(good.calls[0].url, 'https://app.example.com/api/v1/fingerprint-salt?vendor=examplemart');
  assert.equal(good.calls[0].init.method, 'GET');
  assert.equal(FINGERPRINT_HEADER in good.calls[0].init.headers, false);

  for (const body of [{ vendor: 'other', salt: SALT }, { vendor: 'examplemart', salt: SALT.toUpperCase() }, { vendor: 'examplemart' }, null]) {
    const bad = client(() => respond(200, body));
    await assert.rejects(bad.api.fingerprintSalt('examplemart'), ServerHttpError);
  }
});

test('409 account_mismatch is AccountMismatchError on the lease and on any other route; another lease 409 is still LeaseHeldError', async () => {
  const mismatch = client(() => respond(409, { error: 'account_mismatch', vendor: 'examplemart' }));
  const api = mismatch.api.withFingerprint(DIGEST);
  for (const call of [() => api.acquireLease('examplemart', 'laptop'), () => api.postReceipts('examplemart', [])]) {
    await assert.rejects(call(), (err) => {
      assert.ok(err instanceof AccountMismatchError);
      assert.equal(err.status, 409);
      assert.equal(err.vendor, 'examplemart');
      assert.equal(err instanceof LeaseHeldError, false);
      return true;
    });
  }
  const held = client(() => respond(409, { error: 'another machine holds the run lease', lease: { machine: 'desktop' } }));
  await assert.rejects(held.api.acquireLease('safeway', 'laptop'), LeaseHeldError);
});
