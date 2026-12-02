// Shared constants. Limits mirror docs/api.md "## Ingest".

export const VENDOR_SAFEWAY = 'safeway';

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
export const DETAIL_PAUSE_MS = [300, 800]; // random pause between Safeway detail calls

export const SAFEWAY_ORIGIN = 'https://www.safeway.com';
export const SESSION_SETTLE_MS = 4000; // let the page's own session refresh finish
export const TAB_LOAD_TIMEOUT_MS = 45000;

export const SERVER_TIMEOUT_MS = 15000;
export const SERVER_LEASE_TIMEOUT_MS = 8000;

// Same pattern as the server's machine label.
export const MACHINE_PATTERN = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9._-])?$/;
