// Safeway's static site values: where its session tab opens, which offer programs may be
// clipped, and which fixed request headers the page's own traffic carries. This module imports
// nothing, so lib/constants.js and lib/site-headers.js can keep their v1 names for these values
// without an import cycle. The adapter (vendors/safeway.js) is what the core reads them from.

export const SAFEWAY_ID = 'safeway';
export const SAFEWAY_NAME = 'Safeway';

export const SAFEWAY_ORIGIN = 'https://www.safeway.com';
// The page a run opens when the owner has no safeway.com tab. The coupons page makes the
// site's own offer call, which is where the fixed site headers are seen (lib/site-headers.js).
// The old /foru/coupons-deals.html now redirects here (capture of 2026-12-02).
export const SAFEWAY_SESSION_URL = `${SAFEWAY_ORIGIN}/loyalty/coupons-deals`;

// Clipping (design 5.4 step 4). Only these offer programs are ever clipped; everything else is
// recorded and left alone. This is how points-spending offers are kept out: by allowlist, not by
// trying to recognize them. Mirrors CLIP_ALLOWLIST in server/coupon_clipper/ingest.py.
export const SAFEWAY_CLIP_ALLOWLIST = Object.freeze(['SC', 'MF', 'PD']);

// Safeway's fixed per-site request headers (docs/safeway-api.md "Session and auth"), read at
// runtime from the page's requests to these URLs. Only these five names are ever kept.
export const SAFEWAY_SITE_HEADERS = Object.freeze({
  key: 'safewaySiteHeaders', // chrome.storage.session key
  urls: Object.freeze(['https://www.safeway.com/abs/pub/*']),
  names: Object.freeze(['X-SWY_VERSION', 'X-SWY_BANNER', 'X-SWY_API_KEY', 'X-IBM-Client-Id', 'X-IBM-Client-Secret']),
  required: Object.freeze(['X-SWY_API_KEY', 'X-IBM-Client-Id', 'X-IBM-Client-Secret']),
});
