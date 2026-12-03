// What the popup shows (design 5.5, v2 design 5.6), as plain data: popup.js renders it. Built
// from the vendor registry, so a new store gets its row with no change here: one row per
// enabled store with its signed-in state, last run, counts, last errors, and anything that
// needs the owner, plus the server and the offline queue, which all stores share. A store whose
// runs report saved-offer slots (Target, v2 design 5.6) also shows slots filled and total.

import { siteName } from '../lib/session-tab.js';
import { vendorSettings } from '../lib/settings.js';
import { emptyState, needsOwnerOf, ownerMessage, progressView } from '../lib/state.js';

const OUTCOME_NOTES = ['not_configured', 'skipped_lease', 'crashed'];

function fact(label, value, warn = false) {
  return { label, value, warn };
}

function vendorRow(vendor, settings, s, when) {
  const { accountLabel } = vendorSettings(settings, vendor);
  const view = progressView(s);
  const notes = [];
  if (s.running) {
    const step = view.lastStep ? `, finished: ${view.lastStep}` : '';
    notes.push({ text: `Running since ${when(s.running)}${step}`, warn: false });
  }
  const reason = needsOwnerOf(s);
  if (reason) notes.push({ text: `Needs you: ${ownerMessage(reason, vendor.name)}`, warn: true });
  if (s.lastOutcome && OUTCOME_NOTES.includes(s.lastOutcome.outcome)) {
    notes.push({ text: `${when(s.lastOutcome.at)}: ${s.lastOutcome.detail}`, warn: true });
  }

  const facts = [];
  facts.push(fact('Last good run', s.lastGoodRunAt ? `${when(s.lastGoodRunAt)} (${s.lastGoodMachine})` : 'never'));
  facts.push(
    fact(
      'Session',
      s.signedIn === null ? 'unknown' : s.signedIn ? 'signed in' : `signed out: sign in on ${siteName(vendor.origin)}`,
      s.signedIn === false,
    ),
  );
  // While a run is going these are its counts so far; the totals only include finished runs.
  const counts = view.counts;
  const scope = view.inProgress ? 'so far' : 'this run';
  facts.push(fact('New receipts', counts ? `${counts.receipts_new} (${s.totals.receipts_new} total)` : '0'));
  facts.push(fact('Offers seen', counts ? String(counts.offers_seen) : '0'));
  facts.push(fact('Clipped', counts ? `${counts.offers_clipped} ${scope} (${s.totals.offers_clipped} total)` : '0'));
  if (counts && counts.clip_failures > 0) facts.push(fact('Clip failures', `${counts.clip_failures} ${scope}`, true));
  if (view.capacity) {
    const { slots, filled } = view.capacity;
    facts.push(fact('Saved slots', `${filled} of ${slots} filled`, filled >= slots));
  }
  if (s.lastRun) facts.push(fact('Last run', `${s.lastRun.status}, ${when(s.lastRun.endedAt)}`));

  return {
    id: vendor.id,
    title: accountLabel ? `${vendor.name} (${accountLabel})` : vendor.name,
    notes,
    facts,
    errors: {
      heading: view.inProgress ? 'Errors so far' : 'Last errors',
      items: view.errors.map((e) => `${e.step}: ${e.message}`),
    },
  };
}

// states: { [vendor id]: state } (lib/state.js read()). when(iso): how a time is shown.
export function popupView({ settings, vendors, states, queued = 0, when = (iso) => iso || 'never' }) {
  const stamp = (iso) => (iso ? when(iso) : 'never');
  const enabled = vendors.filter((vendor) => vendorSettings(settings, vendor).enabled);
  const stateOf = (vendor) => states[vendor.id] || emptyState();
  const banners = [];
  if (enabled.length === 0) banners.push({ text: 'No store is turned on (Options).', warn: true });
  if (!settings.enabled) banners.push({ text: 'Automatic runs are off (Options).', warn: true });

  // The server's state as the most recent store to reach for it saw it.
  let server = emptyState().server;
  let dropped = 0;
  for (const vendor of enabled) {
    const s = stateOf(vendor);
    dropped += s.queueDropped || 0;
    if (s.server.checkedAt && (!server.checkedAt || s.server.checkedAt > server.checkedAt)) server = s.server;
  }
  const facts = [
    fact(
      'Server',
      server.reachable === null ? 'not contacted yet' : server.reachable ? 'reachable' : 'server unreachable',
      server.reachable === false,
    ),
  ];
  if (queued > 0 || dropped > 0) {
    facts.push(fact('Queued', `${queued} waiting${dropped ? `, ${dropped} dropped by the cap` : ''}`));
  }

  return {
    banners,
    facts,
    rows: enabled.map((vendor) => vendorRow(vendor, settings, stateOf(vendor), stamp)),
    running: enabled.some((vendor) => Boolean(stateOf(vendor).running)),
  };
}
