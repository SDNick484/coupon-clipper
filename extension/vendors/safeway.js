// The Safeway vendor adapter (design 5.2, v2 design 5.1): session check, receipts, offers, and
// clipping. `safeway` at the bottom is its entry in the vendor registry (vendors/index.js).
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
// The access token stays in the page: pageFetchJson reads it there and adds it to the request
// body or headers there. The live capture (docs/safeway-api.md "Session and auth") found no
// SWY_SSO_TOKEN in document.cookie: the page keeps its token in the main-world global
// window.AB.userInfo.SWY_SHOP_TOKEN, with a copy at
// window.userInfoServiceRefAL.service._userSession.SWY_SHOP_TOKEN. Both in-page functions read
// those in that order and fall back to the SWY_SSO_TOKEN cookie. Nothing secret is returned to the extension, logged, or sent
// to the server. The loyalty (Club Card) number is held in memory for the run and is never
// forwarded. The fixed site headers (API key, client ID and secret) come from `siteHeaders()`,
// which reads them from the page's own traffic (lib/site-headers.js); they are never committed.
//
// Safety (design 5.4): this module never signs in, never answers a challenge (an HTML page
// where JSON was expected is reported, not handled), clips only allowlisted programs, and never
// calls the Rewards or points-redemption pages. The only Safeway paths it uses are the ones
// named below.
//
// Captured on the real site (2026-12-02): the token's location, the Club Card session-storage
// key, the instore request bodies, the receipt response shapes, and the already-clipped answer
// (see safeway-normalize.js). UNVERIFIED: a full run of this module against safeway.com, the
// site header capture, and whether a signed-out page still carries a (guest) SWY_SHOP_TOKEN.

import { DEFAULT_PACING } from '../lib/constants.js';
import {
  NormalizeError,
  cleanId,
  isAlreadyClippedMessage,
  normalizeOfferList,
  normalizeReceiptDetail,
  normalizeReceiptHeader,
  parseClipResponse,
  safeMessage,
} from './safeway-normalize.js';
import {
  SAFEWAY_CLIP_ALLOWLIST,
  SAFEWAY_ID,
  SAFEWAY_NAME,
  SAFEWAY_ORIGIN,
  SAFEWAY_SESSION_URL,
  SAFEWAY_SITE_HEADERS,
} from './safeway-site.js';

export const VENDOR_ID = SAFEWAY_ID;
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
// clipping stops at once. `challenge: true` is how the core recognizes a challenge from any
// adapter (lib/steps.js isChallengeError).
export class SafewayChallengeError extends SafewayHttpError {
  constructor(status) {
    super(status, 'not JSON, possibly a challenge; not answered');
    this.name = 'SafewayChallengeError';
    this.challenge = true;
  }
}

// The adapter's isChallenge (v2 design 5.1): a pageFetchJson result that is an HTML page or
// not JSON where JSON was expected.
export function isChallenge(response) {
  return Boolean(response && (response.html || response.notJson));
}

// How long checkSession waits for the page to show a live token before it says "signed out".
// Seen on the real site (2026-12-03): loaded with a stale access token (they last about 45
// minutes), the coupons page refreshes the session and then reloads itself, so for a few
// seconds after the tab first reports "complete" the page has an expired token, no token, or
// is mid-navigation and cannot be read. A page that is really signed out never gets a token,
// so it is reported after the whole wait.
export const SESSION_WAIT_MS = 20000;
export const SESSION_POLL_MS = 500;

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
    // The token, in the order the capture found it: the page's globals, then the cookie. Kept
    // in this function's body (not shared with pageFetchJson) because both are serialized.
    const readToken = () => {
      const paths = [
        ['AB', 'userInfo', 'SWY_SHOP_TOKEN'],
        ['userInfoServiceRefAL', 'service', '_userSession', 'SWY_SHOP_TOKEN'],
      ];
      for (const path of paths) {
        try {
          let value = window;
          for (const key of path) value = value == null ? undefined : value[key];
          if (typeof value === 'string' && value.trim() !== '') return value.trim();
        } catch {
          // No such global on this page: try the next place.
        }
      }
      try {
        const found = document.cookie.match(/(?:^|;\s*)SWY_SSO_TOKEN=([^;]*)/);
        if (found && found[1] !== '') return decodeURIComponent(found[1]);
      } catch {
        // No readable cookie.
      }
      return '';
    };
    const token = readToken();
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
    // A tab that has only just loaded can have a token
    // before the page has written its storage. The token's own object has the store (branchId)
    // and the loyalty number (clubCard) from the start, so they are read there when storage
    // does not have them yet.
    try {
      const info = window.AB && window.AB.userInfo;
      if (info && storeId === null && /^\d{1,10}$/.test(String(info.branchId))) storeId = String(info.branchId);
      if (info && loyaltyId === null && typeof info.clubCard === 'string' && /^\d{6,24}$/.test(info.clubCard)) {
        loyaltyId = info.clubCard;
      }
    } catch {
      // No such global on this page: the storage values stand.
    }
    return { ok: true, hasToken: token !== '', expiresAtMs, storeId, loyaltyId };
  } catch {
    return { ok: false };
  }
}

// req: { url, method, body, tokenInBody, headers, tokenHeaders }. Same-origin fetch with the
// page's cookies. `headers` are added as given (the fixed site headers). With tokenInBody the
// access token goes in the body as `token`; with tokenHeaders it goes in the SWY_SSO_TOKEN and
// X-swyConsumerDirectoryPro headers, plus a fresh x-swy-correlation-id. Either way the token is
// read here (the page's SWY_SHOP_TOKEN global, else the SWY_SSO_TOKEN cookie) and never leaves
// the page. Without a token no call is made: an empty token gets a 422 from the instore call.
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
      // Same lookup as pageReadSession (duplicated because both are serialized on their own).
      const paths = [
        ['AB', 'userInfo', 'SWY_SHOP_TOKEN'],
        ['userInfoServiceRefAL', 'service', '_userSession', 'SWY_SHOP_TOKEN'],
      ];
      for (const path of paths) {
        try {
          let value = window;
          for (const key of path) value = value == null ? undefined : value[key];
          if (typeof value === 'string' && value.trim() !== '') {
            token = value.trim();
            break;
          }
        } catch {
          // No such global on this page: try the next place.
        }
      }
      if (token === null) {
        try {
          const found = document.cookie.match(/(?:^|;\s*)SWY_SSO_TOKEN=([^;]*)/);
          if (found && found[1] !== '') token = decodeURIComponent(found[1]);
        } catch {
          token = null;
        }
      }
      if (!token) return { ok: false, status: 0, error: 'no session token' };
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

// The list response is {"receipts": [...]} (docs/safeway-api.md "Receipts").
function receiptListFrom(json) {
  const list = json && typeof json === 'object' ? json.receipts : undefined;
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
// sleep(ms): the pause between session reads while the page settles.
export function createSafewayAdapter({
  exec,
  now = Date.now,
  siteHeaders = async () => null,
  random = Math.random,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let session = null;
  const listed = new Map(); // receipt_id -> normalized header
  let warnings = [];

  async function call(request) {
    const result = await exec(pageFetchJson, [request]);
    if (!result) throw new SafewayHttpError(0, 'the page did not answer');
    if (isChallenge(result)) {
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
    name: SAFEWAY_NAME,
    origin: SAFEWAY_ORIGIN,
    sessionUrl: SAFEWAY_SESSION_URL,
    clipAllowlist: SAFEWAY_CLIP_ALLOWLIST,
    pacing: DEFAULT_PACING,
    isChallenge,
    // No accountId(), capacity(), or unclip(): Safeway's account check is not required in v2
    // (v2 design 5.2), it has no clip cap, and nothing is ever unclipped.

    // { signedIn, storeId, loyaltyId }, or signedIn false. Never signs in.
    // Reads the page until it shows a live token, for up to SESSION_WAIT_MS (see there): the
    // page may still be refreshing its own session. A read that throws (the page is navigating)
    // is tried again; if the last one throws too, that error is the answer, not "signed out".
    async checkSession() {
      const reads = Math.ceil(SESSION_WAIT_MS / SESSION_POLL_MS) + 1;
      for (let i = 0; i < reads; i += 1) {
        if (i > 0) await sleep(SESSION_POLL_MS);
        let raw;
        try {
          raw = await exec(pageReadSession, []);
        } catch (err) {
          if (i === reads - 1) throw err;
          continue;
        }
        session = normalizeSession(raw, now());
        if (session.signedIn) break;
      }
      return session;
    },

    // Normalized receipt headers. Entries that cannot be normalized are skipped and reported
    // through takeWarnings().
    async listReceipts() {
      const json = await call({
        url: INSTORE_PATH,
        method: 'POST',
        // The page sends the banner on the list call too.
        body: { params: { clubcard: requireLoyaltyId(), 'client-section': 'purchase' }, banner: BANNER },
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
      return normalizeReceiptDetail(json, listed.get(id) || { receipt_id: id });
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

    // Clips one normalized offer with a clipType C item and its L item, as the site's own button
    // does. Safeway rejects a C item sent alone ("missing clipType=L pair"), so the L item, which
    // also puts the offer on the shopping list, cannot be left out. Returns { ok, alreadyClipped?, error?, httpStatus?, stop? }; `stop`
    // means clipping should stop now (a challenge, no session, or no site headers), whatever the count.
    async clip(offer) {
      const allowed = SAFEWAY_CLIP_ALLOWLIST;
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

// Safeway's entry in the vendor registry (vendors/index.js). The static members are the
// adapter's own (the core reads them before any tab is open); createAdapter makes the adapter
// for one run, inside the session tab.
export const safeway = Object.freeze({
  id: SAFEWAY_ID,
  name: SAFEWAY_NAME,
  origin: SAFEWAY_ORIGIN,
  sessionUrl: SAFEWAY_SESSION_URL,
  clipAllowlist: SAFEWAY_CLIP_ALLOWLIST,
  pacing: DEFAULT_PACING,
  isChallenge,
  siteHeaders: SAFEWAY_SITE_HEADERS,
  hasAccountId: false,
  enabledByDefault: true, // v1's store: on after the upgrade, as it was
  createAdapter: (options) => createSafewayAdapter(options),
});
