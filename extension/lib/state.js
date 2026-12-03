// What the popup shows. Written by the run, read by the popup. Local to this browser.
//
// Each store has its own state record (v2 design 5.2). Safeway's stays under v1's key, so an
// upgrade keeps its last good run (and the next alarm does not run early); another store's is
// under `state:<id>`.

export const STATE_KEY = 'state';

export function stateKeyFor(vendorId) {
  return !vendorId || vendorId === 'safeway' ? STATE_KEY : `${STATE_KEY}:${vendorId}`;
}

// Why a store needs the owner: the extension never signs in, answers a challenge, or switches
// accounts, so each of these waits for a person.
export const OWNER_REASONS = Object.freeze(['signed_out', 'challenge', 'account_mismatch']);

export function emptyState() {
  return {
    running: null, // ISO time a run started, while one is going
    live: null, // progress of the run in flight: { counts, errors, lastStep }, null otherwise
    lastRun: null, // summary of the most recent finished run (see run.js)
    lastOutcome: null, // most recent attempt, including skipped ones: { at, outcome, detail }
    lastGoodRunAt: null,
    lastGoodMachine: null,
    signedIn: null, // true, false, or null when unknown
    needsOwner: null, // one of OWNER_REASONS after the last attempt that ran, or null
    server: { reachable: null, message: null, checkedAt: null, queued: 0 },
    totals: { receipts_new: 0, offers_clipped: 0 },
    queueDropped: 0, // events dropped from the offline queue by the cap, ever
  };
}

// What the popup shows for counts and errors: the run in flight while one is going, the last
// finished run otherwise. `counts` is null before any run has reported. `capacity` is a store's
// saved-offer slots ({ slots, filled }, Target) from the latest run that read them, or null.
export function progressView(s) {
  if (s.running && s.live) {
    return {
      inProgress: true,
      counts: s.live.counts,
      errors: s.live.errors || [],
      lastStep: s.live.lastStep || null,
      capacity: s.live.capacity || (s.lastRun && s.lastRun.capacity) || null,
    };
  }
  const run = s.lastRun;
  return {
    inProgress: false,
    counts: run ? run.counts : null,
    errors: run ? run.errors : [],
    lastStep: null,
    capacity: (run && run.capacity) || null,
  };
}

// The reason a store needs the owner, or null. A state written by v1 has no needsOwner: its
// signed-out last run still counts (a v2 run always sets both together).
export function needsOwnerOf(s) {
  if (s && OWNER_REASONS.includes(s.needsOwner)) return s.needsOwner;
  if (s && s.lastRun && s.lastRun.status === 'signed_out') return 'signed_out';
  return null;
}

// How the badge title and the popup say it, naming the store.
export function ownerMessage(reason, name) {
  if (reason === 'signed_out') return `signed out of ${name}`;
  if (reason === 'challenge') return `${name} showed a bot check; open the site and check it`;
  if (reason === 'account_mismatch') return `a different account is signed in at ${name}`;
  return null;
}

// The toolbar badge over every enabled store. entries: [{ name, state }]. "!" when any store
// needs the owner, "ERR" when a store's last run had errors, nothing otherwise. The title names
// the stores.
export function badgeView(entries) {
  const needs = [];
  const errored = [];
  for (const { name, state } of entries) {
    if (!state) continue;
    const reason = needsOwnerOf(state);
    if (reason) needs.push(ownerMessage(reason, name));
    else if (state.lastRun && (state.lastRun.status === 'failed' || state.lastRun.status === 'clip_errors')) errored.push(name);
  }
  if (needs.length > 0) return { text: '!', title: `Coupon Clipper: ${needs.join('; ')}` };
  if (errored.length > 0) return { text: 'ERR', title: `Coupon Clipper: the last ${errored.join(' and ')} run had errors` };
  return { text: '', title: 'Coupon Clipper' };
}

export function createState(store, key = STATE_KEY) {
  return {
    key,
    async read() {
      const saved = await store.get(key, {});
      const base = emptyState();
      return {
        ...base,
        ...saved,
        server: { ...base.server, ...(saved.server || {}) },
        totals: { ...base.totals, ...(saved.totals || {}) },
      };
    },
    async update(change) {
      const next = change(await this.read());
      await store.set(key, next);
      return next;
    },
  };
}
