// Client for the Coupon Clipper server's ingest API (docs/api.md "## Ingest").
//
// - Uses the options' server URL. The optional Access service token goes in the two
//   Cloudflare Access headers, only when both halves are set.
// - Never sends cookies and never follows redirects: an Access login redirect means the
//   service token is missing or wrong, and the client reports that instead of following it.
// - Errors: ServerUnreachableError (network failure, timeout, or a gateway or tunnel error),
//   AccountMismatchError (409 account_mismatch from any ingest route, the lease included),
//   LeaseHeldError (any other 409 from the lease routes), ServerHttpError (any other refusal).
// - The account fingerprint (v2 design 5.2): a client made with withFingerprint(hex) sends
//   X-Account-Fingerprint on every request, for one vendor's ingest. The base client sends none.
// - The save plan (v2 design 5.3 and 6.3): POST /api/v1/save-plan, an ingest route (the same auth
//   rule and fingerprint header). Its answer is checked in full before anything uses it.

import { SERVER_LEASE_TIMEOUT_MS, SERVER_TIMEOUT_MS } from './constants.js';

export class ServerUnreachableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ServerUnreachableError';
  }
}

export class ServerHttpError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'ServerHttpError';
    this.status = status;
    this.body = body;
  }
}

export class LeaseHeldError extends ServerHttpError {
  constructor(body) {
    super(409, 'another machine holds the run lease', body);
    this.name = 'LeaseHeldError';
    this.lease = body && body.lease ? body.lease : null;
  }
}

// The server refused a vendor's request because a different account is signed in at that store
// than the one it pinned. Nothing was written and no lease was granted.
export class AccountMismatchError extends ServerHttpError {
  constructor(body) {
    super(409, 'a different account is signed in at this store (account_mismatch)', body);
    this.name = 'AccountMismatchError';
    this.vendor = body && typeof body.vendor === 'string' ? body.vendor : null;
  }
}

export const FINGERPRINT_HEADER = 'X-Account-Fingerprint';
const HEX64 = /^[0-9a-f]{64}$/;
// An offer ID as the server's ingest rules allow it (docs/api.md "Identifiers").
const OFFER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const PLAN_LISTS = ['save', 'unsave', 'keep'];
const MAX_PLAN_IDS = 5000;

// The save plan answer, { save, unsave, keep }, each a list of offer IDs. Anything else (a missing
// or extra list, a non-string or malformed ID, a list over MAX_PLAN_IDS) is refused whole, so a
// malformed plan can never make the extension unsave something.
export function parseSavePlan(json) {
  const malformed = () => new ServerHttpError(200, 'the server sent a malformed save plan', null);
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw malformed();
  const plan = {};
  for (const name of PLAN_LISTS) {
    const list = json[name];
    if (!Array.isArray(list) || list.length > MAX_PLAN_IDS) throw malformed();
    for (const id of list) if (typeof id !== 'string' || !OFFER_ID.test(id)) throw malformed();
    plan[name] = [...new Set(list)];
  }
  return plan;
}

function isGatewayStatus(status) {
  return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
}

export function createServerClient(options) {
  const {
    baseUrl,
    accessClientId = '',
    accessClientSecret = '',
    fetchImpl = globalThis.fetch,
    timeoutMs = SERVER_TIMEOUT_MS,
    accountFingerprint = '',
  } = options;
  if (accountFingerprint && !HEX64.test(accountFingerprint)) {
    throw new Error('the account fingerprint must be 64 lowercase hex characters');
  }
  const root = String(baseUrl).replace(/\/+$/, '');

  async function request(method, path, { query, body, timeout = timeoutMs, fingerprint = true } = {}) {
    const url = new URL(root + path);
    for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
    const headers = { Accept: 'application/json' };
    if (accessClientId && accessClientSecret) {
      headers['CF-Access-Client-Id'] = accessClientId;
      headers['CF-Access-Client-Secret'] = accessClientSecret;
    }
    if (accountFingerprint && fingerprint) headers[FINGERPRINT_HEADER] = accountFingerprint;
    const init = {
      method,
      headers,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeout),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (err) {
      throw new ServerUnreachableError(`server unreachable (${err && err.name ? err.name : 'error'})`);
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new ServerHttpError(
        response.status || 0,
        'server redirected the request (check the Access service token)',
      );
    }
    if (isGatewayStatus(response.status)) {
      throw new ServerUnreachableError(`server unreachable (HTTP ${response.status})`);
    }
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    if (!response.ok) {
      if (response.status === 409 && json && json.error === 'account_mismatch') throw new AccountMismatchError(json);
      if (response.status === 409 && path === '/api/v1/runs/lease') throw new LeaseHeldError(json);
      throw new ServerHttpError(response.status, `HTTP ${response.status}`, json);
    }
    return json;
  }

  return {
    // The same client, sending this vendor's account fingerprint on every request.
    withFingerprint(hex) {
      return createServerClient({ ...options, accountFingerprint: hex });
    },
    // GET /api/v1/fingerprint-salt: the vendor's salt, 64 lowercase hex characters. Sent without
    // a fingerprint, since the fingerprint is made from it.
    async fingerprintSalt(vendor) {
      const result = await request('GET', '/api/v1/fingerprint-salt', { query: { vendor }, fingerprint: false });
      if (!result || result.vendor !== vendor || typeof result.salt !== 'string' || !HEX64.test(result.salt)) {
        throw new ServerHttpError(200, 'the server sent a malformed fingerprint salt', null);
      }
      return result.salt;
    },
    async knownReceiptIds(vendor) {
      const result = await request('GET', '/api/v1/known-receipts', { query: { vendor } });
      return Array.isArray(result && result.receipt_ids) ? result.receipt_ids : [];
    },
    postReceipts(vendor, receipts) {
      return request('POST', '/api/v1/receipts', { body: { vendor, receipts } });
    },
    postOffers(vendor, offers) {
      return request('POST', '/api/v1/offers', { body: { vendor, offers } });
    },
    postClipEvents(vendor, machine, events) {
      return request('POST', '/api/v1/clip-events', { body: { vendor, machine, events } });
    },
    acquireLease(vendor, machine) {
      return request('POST', '/api/v1/runs/lease', {
        body: { vendor, machine },
        timeout: SERVER_LEASE_TIMEOUT_MS,
      });
    },
    releaseLease(vendor, machine) {
      return request('DELETE', '/api/v1/runs/lease', {
        query: { vendor, machine },
        timeout: SERVER_LEASE_TIMEOUT_MS,
      });
    },
    postRun(record) {
      return request('POST', '/api/v1/runs', { body: record });
    },
    // POST /api/v1/save-plan with { vendor, slots, reserve, saved }: the account's slot cap, the
    // slots to keep free, and the IDs saved now. Returns { save, unsave, keep } (parseSavePlan).
    async savePlan(vendor, { slots, reserve, saved }) {
      const result = await request('POST', '/api/v1/save-plan', { body: { vendor, slots, reserve, saved } });
      return parseSavePlan(result);
    },
  };
}
