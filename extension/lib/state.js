// What the popup shows. Written by the run, read by the popup. Local to this browser.

export const STATE_KEY = 'state';

export function emptyState() {
  return {
    running: null, // ISO time a run started, while one is going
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
