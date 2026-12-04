// Shared constants. Limits mirror docs/api.md "## Ingest".
//
// Values that belong to one store live with its adapter under vendors/. The Safeway names kept
// here (CLIP_ALLOWLIST, SAFEWAY_ORIGIN, SAFEWAY_SESSION_URL) are v1 aliases of those values; the
// core reads the adapter instead (vendors/index.js).

import { SAFEWAY_CLIP_ALLOWLIST, SAFEWAY_ID, SAFEWAY_ORIGIN, SAFEWAY_SESSION_URL } from '../vendors/safeway-site.js';

export const VENDOR_SAFEWAY = SAFEWAY_ID;

export const ALARM_RUN = 'coupon-clipper-run';
export const ALARM_STARTUP = 'coupon-clipper-startup'; // one-shot, a minute after browser start-up
export const RUN_PERIOD_MINUTES = 6 * 60; // design 5.4: every 6 hours while Chrome is open
export const RUN_INTERVAL_MS = RUN_PERIOD_MINUTES * 60 * 1000;
// An alarm run is skipped when this machine had a good run more recently than this. It is a
// little under the period so a run that took a few minutes does not make the next alarm skip.
export const ALARM_MIN_GAP_MS = 5.5 * 60 * 60 * 1000;

export const QUEUE_CAP = 2000; // design 5.4: offline queue, oldest dropped first

export const MAX_RECEIPTS_PER_REQUEST = 100; // server list limit
export const RECEIPTS_BODY_BUDGET_BYTES = 1_500_000; // server body limit is 2 MiB
export const CLIP_EVENTS_PER_REQUEST = 500; // server allows 2,000; keep requests small
export const MAX_RUN_ERRORS = 100; // server list limit on a run record
export const MAX_ERROR_MESSAGE = 500;

export const CONSECUTIVE_FAILURE_STOP = 5; // design 5.4 stop rule, also used for receipt detail
export const DETAIL_PAUSE_MS = [300, 800]; // random pause between receipt detail calls

// Clipping (design 5.4 step 4). Each adapter carries its own allowlist (adapter.clipAllowlist);
// this is v1's name for Safeway's, kept as an alias.
export const CLIP_ALLOWLIST = Object.freeze({ [SAFEWAY_ID]: SAFEWAY_CLIP_ALLOWLIST });
export const CLIP_PAUSE_MS = [300, 800]; // random pause before each clip
export const CLIP_BATCH_SIZE = 12; // after every 12 clips...
export const CLIP_BATCH_PAUSE_MS = [15000, 25000]; // ...a longer random pause
// No clip budget: no cap is known (design 5.4). The stop rule is CONSECUTIVE_FAILURE_STOP.

// The pacing a run uses when an adapter gives none: v1's Safeway numbers above. An adapter's
// `pacing` (v2 design 5.4) overrides any of these keys.
export const DEFAULT_PACING = Object.freeze({
  detailPauseMs: DETAIL_PAUSE_MS, // random pause between receipt detail calls
  clipPauseMs: CLIP_PAUSE_MS, // random pause before each clip
  clipBatchSize: CLIP_BATCH_SIZE, // after this many clips...
  clipBatchPauseMs: CLIP_BATCH_PAUSE_MS, // ...a longer random pause
  consecutiveFailureStop: CONSECUTIVE_FAILURE_STOP, // the stop rule for receipts and clips
});

export const MAX_OFFERS_PER_SNAPSHOT = 5000; // server list limit; the snapshot is one request
export const OFFERS_BODY_BUDGET_BYTES = 1_900_000; // server body limit is 2 MiB

export { SAFEWAY_ORIGIN, SAFEWAY_SESSION_URL };
// How long the offer and clip calls wait for the site headers to be seen in the page's traffic.
export const SITE_HEADERS_WAIT_MS = 15000;
export const SESSION_SETTLE_MS = 4000; // let the page's own session refresh finish
export const TAB_LOAD_TIMEOUT_MS = 45000;
// Chrome refuses tab edits while the owner drags a tab: ask again this often, this many times
// (about 20 seconds in all).
export const TAB_EDIT_RETRY_MS = 500;
export const TAB_EDIT_ATTEMPTS = 40;

export const SERVER_TIMEOUT_MS = 15000;
export const SERVER_LEASE_TIMEOUT_MS = 8000;

// The account label (v2 design 5.2): the owner's own short text, sent with run records.
export const ACCOUNT_LABEL_MAX = 60; // the server's limit

// Same pattern as the server's machine label.
export const MACHINE_PATTERN = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9._-])?$/;
