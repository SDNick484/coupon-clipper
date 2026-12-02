// The server-unreachable queue (design 5.4). Holds clip events and run records in
// chrome.storage.local until a run reaches the server. Capped, oldest dropped first.
//
// Items:
//   { type: 'clip_event', vendor, machine, event }   event as in docs/api.md "clip-events"
//   { type: 'run', record }                          body of POST /api/v1/runs

import { QUEUE_CAP } from './constants.js';

export const QUEUE_KEY = 'queue';

function wellFormed(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.type === 'clip_event') {
    return typeof item.vendor === 'string' && typeof item.machine === 'string' && !!item.event;
  }
  return item.type === 'run' && !!item.record;
}

export function createQueue(store, { cap = QUEUE_CAP } = {}) {
  async function items() {
    const saved = await store.get(QUEUE_KEY, []);
    return Array.isArray(saved) ? saved.filter(wellFormed) : [];
  }
  return {
    items,
    async size() {
      return (await items()).length;
    },
    // Appends, then drops the oldest items beyond the cap. Returns how many were dropped.
    async push(newItems) {
      const all = (await items()).concat(newItems.filter(wellFormed));
      const dropped = Math.max(0, all.length - cap);
      await store.set(QUEUE_KEY, dropped > 0 ? all.slice(dropped) : all);
      return { dropped };
    },
    // Removes the first n items, after they were sent.
    async removeFirst(n) {
      await store.set(QUEUE_KEY, (await items()).slice(n));
    },
  };
}
