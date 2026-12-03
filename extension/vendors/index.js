// The vendor registry: every store the extension knows, in run order (Safeway first). The core
// (lib/run.js, lib/steps.js), background.js, the popup, and the options page are all built from
// this list, so adding a store is one line here plus its origin in manifest.json
// host_permissions. Keep one entry per line.
//
// An entry (v2 design 5.1) has the adapter's static members, which the core reads before any
// tab is open:
//   id, name              'safeway', 'Safeway'
//   origin, sessionUrl    where the session tab opens (lib/session-tab.js)
//   clipAllowlist         the offer programs that may ever be clipped; anything else is
//                         recorded and left alone
//   pacing                delays and the stop rule, over lib/constants.js DEFAULT_PACING
//   isChallenge(response) recognizes a bot check in one of the adapter's own page responses;
//                         the adapter then throws an error with `challenge: true`, and the core
//                         stops that store instead of counting a failure
//   siteHeaders           optional: fixed request headers read from the page (lib/site-headers.js)
//   hasAccountId          true when the adapter has accountId() (the account fingerprint)
//   hasCapacity           optional: true when the adapter has capacity() and unclip(), a store
//                         with a saved-offer cap (Target). Its clip step saves by the server's
//                         save plan instead of clipping everything (lib/steps.js, v2 design 5.3)
//   settingsFields        optional: the store's own settings, shown on the options page and
//                         passed to the run ([{ key, label, hint, min, max, default }], whole
//                         numbers; lib/settings.js)
//   enabledByDefault      optional: true only for Safeway; every new store starts disabled
//   createAdapter({ exec, siteHeaders, now, random })
//                         the adapter for one run, inside the session tab. It has the members
//                         above plus checkSession(), listReceipts(), getReceipt(id),
//                         listOffers(), clip(offer), and optionally takeWarnings(),
//                         accountId(), capacity(), unclip(offer), and reserve(slots, options).
//                         capacity() is { slots, filled, saved: [offer ids] }; unclip is only
//                         ever called on an ID the server's save plan put in `unsave`.
//
// accountId() returns the account's own stable ID, read in the page. The core only hashes it
// (lib/fingerprint.js) and never stores, logs, or sends it.

import { safeway } from './safeway.js';
import { target } from './target.js';
import { lunardis } from './lunardis.js';

export const VENDORS = Object.freeze([
  safeway,
  target,
  lunardis,
]);

export function findVendor(id, vendors = VENDORS) {
  return vendors.find((vendor) => vendor.id === id) || null;
}
