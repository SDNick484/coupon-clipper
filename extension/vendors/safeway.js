// The Safeway vendor adapter (design 5.2): session check, receipts, offers, and clipping.
// getPrices is a stub: no working price lookup exists yet (design 5.4 step 5). Price-type offers
// (PD/BASE: offerPrice and regularPrice) need nothing more here: normalizeOffer keeps them as
// value_text and regular_price_cents, and the server turns them into price observations when the
// offers step pushes the snapshot.
//
// Safeway's calls only work from inside a safeway.com page (design 5.3), so the adapter never
// calls Safeway itself. It is given `exec(func, args)`, which runs a function in the page's
// main world and returns its result. The two functions that run there are pageReadSession and
// pageFetchJson below. They are serialized when injected, so they must stay self-contained:
// no imports and no references to anything outside their own body.
//
// The access token stays in the page: pageFetchJson reads it from the cookie and adds it to the
// request body or headers there. Nothing secret is returned to the extension, logged, or sent
// to the server. The loyalty (Club Card) number is held in memory for the run and is never
// forwarded. The fixed site headers (API key, client ID and secret) come from `siteHeaders()`,
// which reads them from the page's own traffic (lib/site-headers.js); they are never committed.
//
// Safety (design 5.4): this module never signs in, never answers a challenge (an HTML page
// where JSON was expected is reported, not handled), clips only allowlisted programs, and never
// calls the Rewards or points-redemption pages. The only Safeway paths it uses are the ones
// named below.
//
// UNVERIFIED against the real site: the session-storage scan for the Club Card number, the
// receipt response field names (see safeway-normalize.js), the in-page call path, how the site
// reports an already-clipped offer, and the site header capture. Nothing here was run against
// safeway.com.

import { CLIP_ALLOWLIST } from '../lib/constants.js';
import {
  NormalizeError,
  cleanId,
  isAlreadyClippedMessage,
  normalizeOfferList,
  normalizeReceipt,
  normalizeReceiptHeader,
  parseClipResponse,
  pick,
  safeMessage,
} from './safeway-normalize.js';

export const VENDOR_ID = 'safeway';
export const BANNER = 'safeway';
const INSTORE_PATH = '/order-account/api/instore';
const OFFERS_PATH = '/abs/pub/xapi/offers/companiongalleryoffer';
const CLIP_PATH = '/abs/pub/web/j4u/api/offers/clip';
// The documented values of the two fixed headers that are not per-site secrets. A value seen in
// the page's own traffic wins.
const DEFAULT_SITE_HEADERS = { 'X-SWY_VERSION': '1.0', 'X-SWY_BANNER': 'safeway' };

export class NotImplementedError extends Error {
  constructor(what) {
    super(`${what} is not implemented yet`);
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

// An HTML page where JSON was expected: probably a bot challenge. It is never answered, and
// clipping stops at once.
export class SafewayChallengeError extends SafewayHttpError {
  constructor(status) {
    super(status, 'not JSON, possibly a challenge; not answered');
    this.name = 'SafewayChallengeError';
  }
}

// Something the run cannot fix by retrying: no session token, no store, or no site headers.
export class SafewaySetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SafewaySetupError';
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

// req: { url, method, body, tokenInBody, headers, tokenHeaders }. Same-origin fetch with the
// page's cookies. `headers` are added as given (the fixed site headers). With tokenInBody the
// access token goes in the body; with tokenHeaders it goes in the SWY_SSO_TOKEN and
// X-swyConsumerDirectoryPro headers, plus a fresh x-swy-correlation-id. Either way the token is
// read from the page's cookie here and never leaves the page.
//
// Returns { ok, status, json, notJson, html, message, error }. Never returns the body of a
// failed call, since it may carry account details: only a short message picked out of it, with
// long digit runs masked.
export async function pageFetchJson(req) {
  try {
    const init = {
      method: req.method || 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    };
    for (const [name, value] of Object.entries(req.headers || {})) init.headers[name] = String(value);
    let token = null;
    if (req.tokenInBody || req.tokenHeaders) {
      const found = document.cookie.match(/(?:^|;\s*)SWY_SSO_TOKEN=([^;]*)/);
      if (!found) return { ok: false, status: 0, error: 'no session token' };
      token = decodeURIComponent(found[1]);
    }
    if (req.tokenHeaders) {
      init.headers.SWY_SSO_TOKEN = token;
      init.headers['X-swyConsumerDirectoryPro'] = token;
      init.headers['x-swy-correlation-id'] = crypto.randomUUID();
    }
    if (req.body !== undefined) {
      const body = JSON.parse(JSON.stringify(req.body));
      if (req.tokenInBody) body.token = token;
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(req.url, init);
    const type = (response.headers && response.headers.get('content-type')) || '';
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    let message = null;
    if (!response.ok && json && typeof json === 'object') {
      const first = Array.isArray(json.errors) ? json.errors[0] : null;
      const raw = [json.message, json.errorMessage, json.errorMsg, json.error && json.error.message,
        typeof json.error === 'string' ? json.error : null, first && first.message]
        .find((v) => typeof v === 'string' && v.trim() !== '');
      if (raw) message = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\d{6,}/g, '#').slice(0, 200);
    }
    return {
      ok: response.ok,
      status: response.status,
      json: response.ok ? json : null,
      notJson: response.ok && json === null,
      html: json === null && /text\/html/i.test(type),
      message,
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

// exec(func, args): runs func in the safeway.com page (lib/session-tab.js).
// siteHeaders(): the fixed site headers seen in the page's traffic, or null (lib/site-headers.js).
// random(): for the offer list's cache-busting `rand` parameter.
export function createSafewayAdapter({ exec, now = Date.now, siteHeaders = async () => null, random = Math.random }) {
  let session = null;
  const listed = new Map(); // receipt_id -> normalized header
  let warnings = [];

  async function call(request) {
    const result = await exec(pageFetchJson, [request]);
    if (!result) throw new SafewayHttpError(0, 'the page did not answer');
    if (result.html || result.notJson) {
      // Probably a bot challenge page. The extension never answers one.
      throw new SafewayChallengeError(result.status);
    }
    if (!result.ok) {
      if (result.error === 'no session token') throw new SafewaySetupError('no session token in the page (signed out?)');
      const error = new SafewayHttpError(result.status, safeMessage(result.error || result.message));
      error.detail = safeMessage(result.message);
      throw error;
    }
    return result.json;
  }

  function requireStoreId() {
    if (!session || !session.signedIn || !session.storeId) {
      throw new SafewaySetupError('could not find the store in the page; check the session first');
    }
    return session.storeId;
  }

  async function apiHeaders() {
    const seen = await siteHeaders();
    if (!seen) {
      throw new SafewaySetupError(
        "Safeway's site headers were not seen in the page's traffic; open the safeway.com coupons page once and run again",
      );
    }
    return { ...DEFAULT_SITE_HEADERS, ...seen };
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

    // The whole offer gallery, normalized to the offers payload in docs/api.md. Offers that
    // cannot be normalized are left out and reported through takeWarnings().
    async listOffers() {
      const storeId = requireStoreId();
      const rand = Math.floor(random() * 1_000_000);
      const query = `storeId=${encodeURIComponent(storeId)}&rand=${rand}&includeRedmBonusPathFPOffers=true`;
      const json = await call({
        url: `${OFFERS_PATH}?${query}`,
        method: 'GET',
        headers: await apiHeaders(),
        tokenHeaders: true,
      });
      const { offers, warnings: skipped } = normalizeOfferList(json);
      warnings.push(...skipped);
      return offers;
    },

    // Clips one normalized offer, sending clipType C (clip) and L (add to list) as the site
    // does. Returns { ok, alreadyClipped?, error?, httpStatus?, stop? }; `stop` means clipping
    // should stop now (a challenge, no session, or no site headers), whatever the count.
    async clip(offer) {
      const allowed = CLIP_ALLOWLIST[VENDOR_ID];
      if (!offer || !allowed.includes(offer.program)) {
        // The clip step filters first. This is the second lock on the same door.
        throw new Error(`refusing to clip program ${offer && offer.program}: not on the allowlist`);
      }
      const offerId = cleanId(offer.offer_id);
      if (offerId === null) throw new Error('refusing to clip an offer without a valid id');
      try {
        const storeId = requireStoreId();
        const json = await call({
          url: `${CLIP_PATH}?storeId=${encodeURIComponent(storeId)}`,
          method: 'POST',
          headers: await apiHeaders(),
          tokenHeaders: true,
          body: {
            items: [
              { clipType: 'C', itemId: offerId, itemType: offer.program },
              { clipType: 'L', itemId: offerId, itemType: offer.program },
            ],
          },
        });
        const result = parseClipResponse(json, offerId);
        return result.ok ? result : { ...result, httpStatus: 200 };
      } catch (err) {
        if (err instanceof SafewayChallengeError || err instanceof SafewaySetupError) {
          return { ok: false, stop: true, error: err.message, httpStatus: err.status || undefined };
        }
        if (err instanceof SafewayHttpError) {
          if (isAlreadyClippedMessage(err.detail)) return { ok: true, alreadyClipped: true };
          return { ok: false, stop: err.status === 401, error: err.message, httpStatus: err.status || undefined };
        }
        throw err;
      }
    },

    // STUB (not in v1, design 5.4 step 5): no working price lookup exists yet.
    async getPrices(_productIds, _storeId) {
      throw new NotImplementedError('getPrices');
    },
  };
}
