// The Safeway vendor adapter (design 5.2). Session check and receipts work today. Offers,
// clipping, and prices are stubs, filled in by the offers and clipping issue (#8).
//
// Safeway's calls only work from inside a safeway.com page (design 5.3), so the adapter never
// calls Safeway itself. It is given `exec(func, args)`, which runs a function in the page's
// main world and returns its result. The two functions that run there are pageReadSession and
// pageFetchJson below. They are serialized when injected, so they must stay self-contained:
// no imports and no references to anything outside their own body.
//
// The access token stays in the page: pageFetchJson reads it from the cookie and adds it to the
// request body there. Nothing secret is returned to the extension, logged, or sent to the
// server. The loyalty (Club Card) number is held in memory for the run and is never forwarded.
//
// UNVERIFIED against the real site: the session-storage scan for the Club Card number, the
// receipt response field names (see safeway-normalize.js), and the in-page call path. Nothing
// here was run against safeway.com.

import {
  NormalizeError,
  cleanId,
  normalizeReceipt,
  normalizeReceiptHeader,
  pick,
} from './safeway-normalize.js';

export const VENDOR_ID = 'safeway';
export const BANNER = 'safeway';
const INSTORE_PATH = '/order-account/api/instore';

export class NotImplementedError extends Error {
  constructor(what) {
    super(`${what} is not implemented yet (offers and clipping are a later issue)`);
    this.name = 'NotImplementedError';
  }
}

export class SafewayHttpError extends Error {
  constructor(status, detail) {
    super(detail ? `HTTP ${status} (${detail})` : `HTTP ${status}`);
    this.name = 'SafewayHttpError';
    this.status = status;
  }
}

// ---- Runs in the safeway.com page (injected through chrome.scripting) -------------------

export function pageReadSession() {
  try {
    const jar = {};
    for (const part of document.cookie.split(';')) {
      const at = part.indexOf('=');
      if (at > 0) jar[part.slice(0, at).trim()] = part.slice(at + 1).trim();
    }
    const token = jar.SWY_SSO_TOKEN ? decodeURIComponent(jar.SWY_SSO_TOKEN) : '';
    let expiresAtMs = null;
    if (token) {
      try {
        const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const claims = JSON.parse(atob(body));
        if (typeof claims.exp === 'number') expiresAtMs = claims.exp * 1000;
      } catch {
        expiresAtMs = null;
      }
    }
    let storeId = null;
    try {
      const cached = JSON.parse(localStorage.getItem('abJ4uCoupons') || 'null');
      if (cached && cached.storeId) storeId = String(cached.storeId);
    } catch {
      storeId = null;
    }
    let loyaltyId = null;
    try {
      for (let i = 0; i < sessionStorage.length && loyaltyId === null; i += 1) {
        const key = sessionStorage.key(i);
        if (/club.?card|loyalty/i.test(key)) {
          const found = String(sessionStorage.getItem(key)).match(/\d{6,24}/);
          if (found) loyaltyId = found[0];
        }
      }
    } catch {
      loyaltyId = null;
    }
    return { ok: true, hasToken: token !== '', expiresAtMs, storeId, loyaltyId };
  } catch {
    return { ok: false };
  }
}

// req: { url, method, body, tokenInBody }. Same-origin fetch with the page's cookies. Returns
// { ok, status, json, notJson, error }. Never returns the response text of a failed call,
// since it may carry account details.
export async function pageFetchJson(req) {
  try {
    const init = {
      method: req.method || 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    };
    if (req.body !== undefined) {
      const body = JSON.parse(JSON.stringify(req.body));
      if (req.tokenInBody) {
        const found = document.cookie.match(/(?:^|;\s*)SWY_SSO_TOKEN=([^;]*)/);
        if (!found) return { ok: false, status: 0, error: 'no session token' };
        body.token = decodeURIComponent(found[1]);
      }
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(req.url, init);
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      ok: response.ok,
      status: response.status,
      json: response.ok ? json : null,
      notJson: response.ok && json === null,
    };
  } catch {
    return { ok: false, status: 0, error: 'network error' };
  }
}

// ---- Runs in the extension ------------------------------------------------------------

// Reads the list out of whichever wrapper the response uses.
function receiptListFrom(json) {
  if (Array.isArray(json)) return json;
  const list = pick(json, 'receipts', 'orders', 'transactions', 'data', 'items');
  if (Array.isArray(list)) return list;
  throw new NormalizeError('unrecognized receipt list response');
}

export function normalizeSession(raw, nowMs) {
  if (!raw || raw.ok !== true || !raw.hasToken) {
    return { signedIn: false, storeId: null, loyaltyId: null };
  }
  if (typeof raw.expiresAtMs === 'number' && raw.expiresAtMs <= nowMs) {
    return { signedIn: false, storeId: null, loyaltyId: null };
  }
  const loyalty = typeof raw.loyaltyId === 'string' && /^\d{6,24}$/.test(raw.loyaltyId);
  return {
    signedIn: true,
    storeId: cleanId(raw.storeId),
    loyaltyId: loyalty ? raw.loyaltyId : null,
  };
}

export function createSafewayAdapter({ exec, now = Date.now }) {
  let session = null;
  const listed = new Map(); // receipt_id -> normalized header
  let warnings = [];

  async function call(request) {
    const result = await exec(pageFetchJson, [request]);
    if (!result) throw new SafewayHttpError(0, 'the page did not answer');
    if (!result.ok) throw new SafewayHttpError(result.status, result.error);
    if (result.notJson) {
      // Probably a bot challenge page. The extension never answers one.
      throw new SafewayHttpError(result.status, 'not JSON, possibly a challenge');
    }
    return result.json;
  }

  function requireLoyaltyId() {
    if (!session || !session.loyaltyId) {
      throw new Error('could not find the loyalty number in the page; check the session first');
    }
    return session.loyaltyId;
  }

  return {
    id: VENDOR_ID,
    banner: BANNER,

    // { signedIn, storeId, loyaltyId }, or signedIn false. Never signs in.
    async checkSession() {
      session = normalizeSession(await exec(pageReadSession, []), now());
      return session;
    },

    // Normalized receipt headers. Entries that cannot be normalized are skipped and reported
    // through takeWarnings().
    async listReceipts() {
      const json = await call({
        url: INSTORE_PATH,
        method: 'POST',
        body: { params: { clubcard: requireLoyaltyId(), 'client-section': 'purchase' } },
        tokenInBody: true,
      });
      const headers = [];
      listed.clear();
      receiptListFrom(json).forEach((raw, index) => {
        try {
          const header = normalizeReceiptHeader(raw);
          listed.set(header.receipt_id, header);
          headers.push(header);
        } catch (err) {
          if (!(err instanceof NormalizeError)) throw err;
          warnings.push(`receipt list entry ${index + 1}: ${err.message}`);
        }
      });
      return headers;
    },

    takeWarnings() {
      const taken = warnings;
      warnings = [];
      return taken;
    },

    // One receipt with line items, in the server's payload shape.
    async getReceipt(id) {
      const json = await call({
        url: INSTORE_PATH,
        method: 'POST',
        body: { params: { clubcard: requireLoyaltyId(), id }, banner: BANNER },
        tokenInBody: true,
      });
      return normalizeReceipt(json, listed.get(id) || { receipt_id: id });
    },

    // STUB (issue #8): the offer gallery, normalized to the offers payload in docs/api.md.
    async listOffers() {
      throw new NotImplementedError('listOffers');
    },

    // STUB (issue #8): clip one offer. Returns { ok, error? }.
    async clip(_offer) {
      throw new NotImplementedError('clip');
    },

    // STUB (not in v1, design 5.4 step 5): no working price lookup exists yet.
    async getPrices(_productIds, _storeId) {
      throw new NotImplementedError('getPrices');
    },
  };
}
