// Test doubles shared by the test files. All data is synthetic.

import { readFileSync } from 'node:fs';
import { createQueue } from '../lib/queue.js';
import { createState } from '../lib/state.js';
import { createStore } from '../lib/store.js';
import {
  LeaseHeldError,
  ServerHttpError,
  ServerUnreachableError,
} from '../lib/server-client.js';
import { normalizeOfferList, normalizeReceiptDetail, normalizeReceiptHeader } from '../vendors/safeway-normalize.js';

export function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

// chrome.storage.local shape: get(key) and set(object), both async.
export function memoryArea() {
  const data = {};
  return {
    data,
    async get(key) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(object) {
      for (const [k, v] of Object.entries(object)) data[k] = structuredClone(v);
    },
  };
}

export function fakeClock(startIso = '2026-12-02T18:00:00.000Z') {
  let ms = Date.parse(startIso);
  const sleeps = [];
  return {
    sleeps,
    now: () => new Date(ms),
    sleep: async (n) => {
      sleeps.push(n);
      ms += n;
    },
    advance: (n) => {
      ms += n;
    },
  };
}

// A server double. Every call is recorded in `calls`. Set `down` to make every call fail like a
// dead server, `leaseHeldBy` to refuse the lease, `known` to the receipt IDs it already has, or `pricesObserved` to the count the offers
// route reports. `plan(body)` answers the save plan route (default: nothing to do).
export function fakeServer({
  known = [],
  down = false,
  leaseHeldBy = null,
  pricesObserved = 0,
  plan = () => ({ save: [], unsave: [], keep: [] }),
} = {}) {
  const server = {
    known: new Set(known),
    down,
    leaseHeldBy,
    plan,
    pricesObserved, // what postOffers says it recorded as price observations
    calls: [],
    receiptsPosted: [],
    refuse: null, // function(name, args) returning an error to throw, or undefined
  };
  async function call(name, args, fn) {
    server.calls.push({ name, args });
    if (server.down) throw new ServerUnreachableError('server unreachable (TypeError)');
    const refusal = server.refuse && server.refuse(name, args);
    if (refusal) throw refusal;
    return fn();
  }
  return Object.assign(server, {
    knownReceiptIds: (vendor) => call('knownReceiptIds', [vendor], () => [...server.known]),
    postReceipts: (vendor, receipts) =>
      call('postReceipts', [vendor, receipts], () => {
        server.receiptsPosted.push(...receipts);
        for (const r of receipts) server.known.add(r.receipt_id);
        return { receipts_new: receipts.length, receipts_skipped: 0, line_items_new: 0 };
      }),
    offersPosted: [],
    eventsPosted: [],
    postOffers: (vendor, offers) =>
      call('postOffers', [vendor, offers], () => {
        server.offersPosted.push(offers);
        return { offers_seen: offers.length, prices_observed: server.pricesObserved };
      }),
    postClipEvents: (vendor, machine, events) =>
      call('postClipEvents', [vendor, machine, events], () => {
        server.eventsPosted.push(...events);
        return { events_new: events.length, events_duplicate: 0 };
      }),
    acquireLease: (vendor, machine) =>
      call('acquireLease', [vendor, machine], () => {
        if (server.leaseHeldBy) {
          throw new LeaseHeldError({
            lease: { machine: server.leaseHeldBy, expires_at: '2026-12-02T18:20:00Z' },
          });
        }
        return { lease: { machine, expires_at: '2026-12-02T18:30:00Z' } };
      }),
    releaseLease: (vendor, machine) =>
      call('releaseLease', [vendor, machine], () => ({ released: true })),
    postRun: (record) => call('postRun', [record], () => ({ run_id: 1, duplicate: false })),
    savePlan: (vendor, body) => call('savePlan', [vendor, body], () => server.plan(body)),
    named: (name) => server.calls.filter((c) => c.name === name),
  });
}

function defaultDetails(id) {
  if (id === 'aaaa00000000000000000101') return fixture('receipt-detail-101.json');
  if (id === 'aaaa00000000000000000102') return fixture('receipt-detail-102.json');
  return {
    receipts: [{
      posDateTime: '2026-12-01T00:05:00',
      dateString: 'Dec 1, 2026',
      timeString: '12:05 AM',
      storeId: '9999',
      items: [{ id: '00000003003', name: `Example item for ${id}`, quantity: 1, weightItem: false }],
    }],
  };
}

export function fixtureOffers() {
  return normalizeOfferList(fixture('offer-list.json')).offers;
}

// Synthetic normalized offers: n unclipped offers of one program, IDs from 2000000.
export function manyOffers(n, program = 'MF') {
  return Array.from({ length: n }, (_, i) => ({
    offer_id: String(2000000 + i),
    program,
    status: 'unclipped',
  }));
}

// A vendor adapter stub that serves the synthetic receipt and offer fixtures. `getReceipt` and
// `clip` calls are recorded in `calls`. `failFor` makes getReceipt throw for those IDs.
// `clipResult(offer, n)` decides each clip's result (n counts clips from 0); every clip
// succeeds by default.
export function stubAdapter({
  signedIn = true,
  receiptIds,
  failFor = [],
  details = defaultDetails,
  offers = fixtureOffers(),
  clipResult = () => ({ ok: true }),
} = {}) {
  const list = fixture('receipt-list.json').receipts.map(normalizeReceiptHeader);
  const headers = receiptIds ? list.filter((h) => receiptIds.includes(h.receipt_id)) : list;
  const adapter = {
    calls: [],
    id: 'safeway',
    banner: 'safeway',
    async checkSession() {
      adapter.calls.push('checkSession');
      return { signedIn, storeId: signedIn ? '9999' : null, loyaltyId: null };
    },
    async listReceipts() {
      adapter.calls.push('listReceipts');
      return headers;
    },
    async getReceipt(id) {
      adapter.calls.push(`getReceipt:${id}`);
      if (failFor.includes(id)) throw new Error('HTTP 500');
      const header = headers.find((h) => h.receipt_id === id);
      const raw = details(id);
      return normalizeReceiptDetail(raw, header);
    },
    async listOffers() {
      adapter.calls.push('listOffers');
      if (offers instanceof Error) throw offers;
      return structuredClone(offers);
    },
    clipped: [],
    async clip(offer) {
      adapter.calls.push(`clip:${offer.offer_id}`);
      const n = adapter.clipped.length;
      adapter.clipped.push(offer.offer_id);
      return clipResult(offer, n);
    },
  };
  return adapter;
}

export function makeDeps({
  server = fakeServer(),
  adapter = stubAdapter(),
  clock = fakeClock(),
  settings = { serverUrl: 'https://app.example.com', machine: 'laptop', enabled: true },
  steps,
  area = memoryArea(),
} = {}) {
  const store = createStore(area);
  const deps = {
    settings,
    vendor: 'safeway',
    server,
    queue: createQueue(store),
    state: createState(store),
    tabsOpened: 0,
    badges: [],
    withAdapter: async (fn) => {
      deps.tabsOpened += 1;
      return fn(adapter);
    },
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0.5,
    version: '0.1.0',
    badge: (status) => deps.badges.push(status),
    steps,
  };
  return { deps, server, adapter, clock, area, store };
}

export { ServerHttpError };
