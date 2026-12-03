// The account fingerprint (v2 design 5.2), shared with the server (docs/api.md).
//
// For a store whose adapter has accountId(), every ingest request for that store carries
// X-Account-Fingerprint: the HMAC-SHA-256 (WebCrypto) of the account ID, UTF-8, keyed with the
// bytes of the store's salt (64 lowercase hex characters, so 32 bytes). The server hands the
// salt out once per store (GET /api/v1/fingerprint-salt), pins the first digest it sees, and
// answers a different one with 409 account_mismatch.
//
// The account ID is used for nothing else: it is hashed here and dropped. It is never stored,
// logged, put in an error, or sent. Only the hex digest leaves this module.

const HEX64 = /^[0-9a-f]{64}$/;

export const SALTS_KEY = 'fingerprintSalts';

export function isHex64(value) {
  return typeof value === 'string' && HEX64.test(value);
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error('not lowercase hex');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// HMAC-SHA-256 of message (a string, UTF-8) under keyBytes, as lowercase hex.
export async function hmacSha256Hex(keyBytes, message, subtle = globalThis.crypto.subtle) {
  const key = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The fingerprint of one account at one store.
export async function accountFingerprint(saltHex, accountId) {
  if (!isHex64(saltHex)) throw new Error('the fingerprint salt is not 64 lowercase hex characters');
  if (typeof accountId !== 'string' || accountId.trim() === '') throw new Error('no account ID');
  return hmacSha256Hex(hexToBytes(saltHex), accountId);
}

// Each store's salt, fetched from the server once and kept in chrome.storage.local, next to the
// server URL it came from: pointing the extension at another server fetches that server's salt.
// store: lib/store.js; server: the server client.
export function createSaltCache({ store, server, serverUrl }) {
  return {
    async get(vendor) {
      const saved = await store.get(SALTS_KEY, {});
      const entry = saved && typeof saved === 'object' ? saved[vendor] : null;
      if (entry && entry.server === serverUrl && isHex64(entry.salt)) return entry.salt;
      const salt = await server.fingerprintSalt(vendor);
      const latest = await store.get(SALTS_KEY, {});
      await store.set(SALTS_KEY, { ...(latest && typeof latest === 'object' ? latest : {}), [vendor]: { salt, server: serverUrl } });
      return salt;
    },
  };
}

// Reads the account ID through the adapter and returns its fingerprint, or null when there is
// none to be had (no ID in the page, or no salt because the server could not be reached). The
// reason is returned without the ID or anything the adapter's error said, which could hold it.
export async function fingerprintFor(adapter, { vendor, salts }) {
  let accountId;
  try {
    accountId = await adapter.accountId();
  } catch {
    return { fingerprint: null, reason: 'the account ID could not be read in the page' };
  }
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    return { fingerprint: null, reason: 'the account ID could not be read in the page' };
  }
  let salt;
  try {
    salt = await salts.get(vendor);
  } catch (err) {
    return { fingerprint: null, reason: 'the fingerprint salt could not be fetched from the server', error: err };
  }
  return { fingerprint: await accountFingerprint(salt, accountId), reason: null };
}
