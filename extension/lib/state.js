// What the popup shows. Written by the run, read by the popup. Local to this browser.

export const STATE_KEY = 'state';

export function emptyState() {
  return {
    running: null, // ISO time a run started, while one is going
    live: null, // progress of the run in flight: { counts, errors, lastStep }, null otherwise
    lastRun: null, // summary of the most recent finished run (see run.js)
    lastOutcome: null, // most recent attempt, including skipped ones: { at, outcome, detail }
    lastGoodRunAt: null,
    lastGoodMachine: null,
    signedIn: null, // true, false, or null when unknown
    server: { reachable: null, message: null, checkedAt: null, queued: 0 },
    totals: { receipts_new: 0, offers_clipped: 0 },
    queueDropped: 0, // events dropped from the offline queue by the cap, ever
  };
}

// What the popup shows for counts and errors: the run in flight while one is going, the last
// finished run otherwise. `counts` is null before any run has reported.
export function progressView(s) {
  if (s.running && s.live) {
    return { inProgress: true, counts: s.live.counts, errors: s.live.errors || [], lastStep: s.live.lastStep || null };
  }
  const run = s.lastRun;
  return { inProgress: false, counts: run ? run.counts : null, errors: run ? run.errors : [], lastStep: null };
}

export function createState(store) {
  return {
    async read() {
      const saved = await store.get(STATE_KEY, {});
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
      await store.set(STATE_KEY, next);
      return next;
    },
  };
}
