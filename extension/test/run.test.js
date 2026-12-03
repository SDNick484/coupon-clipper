import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isGoodRun, performRun } from '../lib/run.js';
import { ServerHttpError } from '../lib/server-client.js';
import { batchReceipts, DEFAULT_STEPS, receiptsStep, sessionStep } from '../lib/steps.js';
import { progressView } from '../lib/state.js';
import { shouldRunNow } from '../lib/schedule.js';
import { RUN_INTERVAL_MS } from '../lib/constants.js';
import { SafewayChallengeError } from '../vendors/safeway.js';
import { fakeServer, makeDeps, manyOffers, stubAdapter } from './helpers.js';

test('only unknown receipt IDs are fetched and pushed', async () => {
  const server = fakeServer({ known: ['aaaa00000000000000000101', 'aaaa00000000000000000103'] });
  const { deps, adapter } = makeDeps({ server });
  const result = await performRun(deps);
  assert.equal(result.status, 'ok');
  assert.deepEqual(
    adapter.calls.filter((c) => c.startsWith('getReceipt')),
    ['getReceipt:aaaa00000000000000000102'],
  );
  assert.deepEqual(server.receiptsPosted.map((r) => r.receipt_id), ['aaaa00000000000000000102']);
  assert.equal(result.record.receipts_new, 1);
});

test('a first sync fetches every receipt, pushes them in one request, and posts the run record', async () => {
  const server = fakeServer();
  const { deps } = makeDeps({ server });
  const result = await performRun(deps);
  assert.equal(server.named('postReceipts').length, 1);
  assert.equal(server.receiptsPosted.length, 3);
  const [{ args: [record] }] = server.named('postRun');
  assert.equal(record.status, 'ok');
  assert.equal(record.machine, 'laptop');
  assert.equal(record.extension_version, '0.1.0');
  assert.equal(record.receipts_new, 3);
  assert.match(record.started_at, /Z$/);
  // The lease is claimed first, the run record is sent last, and the lease is released after.
  const order = server.calls.map((c) => c.name);
  // Offers and clip events go between the receipts and the run record.
  assert.deepEqual(order, [
    'acquireLease',
    'knownReceiptIds',
    'postReceipts',
    'postOffers',
    'postClipEvents',
    'postRun',
    'releaseLease',
  ]);
  assert.equal(result.outcome, 'ran');
});

test('a run waits a random 0.3 to 0.8 s between receipt detail calls, not before the first', async () => {
  const { deps, clock } = makeDeps({ steps: [sessionStep, receiptsStep] });
  await performRun(deps);
  // three receipts, so two pauses; random() is 0.5 in the helpers: 300 + 0.5 * 500
  assert.deepEqual(clock.sleeps, [550, 550]);
});

test('the lease skip: another machine holds the lease, so no tab, no Safeway calls, no run record', async () => {
  const server = fakeServer({ leaseHeldBy: 'desktop' });
  const { deps, adapter } = makeDeps({ server });
  const result = await performRun(deps);
  assert.deepEqual(result, { outcome: 'skipped_lease', holder: 'desktop' });
  assert.equal(deps.tabsOpened, 0);
  assert.deepEqual(adapter.calls, []);
  assert.deepEqual(server.calls.map((c) => c.name), ['acquireLease']);
  const state = await deps.state.read();
  assert.equal(state.lastOutcome.outcome, 'skipped_lease');
  assert.match(state.lastOutcome.detail, /desktop/);
  assert.equal(state.lastGoodRunAt, null);
});

test('signed out: reports signed_out, sets the badge, and stops before touching receipts', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({ signedIn: false });
  const { deps } = makeDeps({ server, adapter });
  const result = await performRun(deps);
  assert.equal(result.status, 'signed_out');
  assert.deepEqual(adapter.calls, ['checkSession']);
  assert.equal(server.named('knownReceiptIds').length, 0);
  assert.equal(server.named('postRun')[0].args[0].status, 'signed_out');
  assert.deepEqual(deps.badges, ['signed_out']);
  const state = await deps.state.read();
  assert.equal(state.signedIn, false);
  assert.equal(state.lastGoodRunAt, null);
  assert.equal(server.named('releaseLease').length, 1);
});

test('a good run records the last good run and clears nothing it should keep', async () => {
  const { deps } = makeDeps();
  await performRun(deps);
  const state = await deps.state.read();
  assert.equal(state.lastGoodMachine, 'laptop');
  assert.ok(state.lastGoodRunAt);
  assert.equal(state.signedIn, true);
  assert.equal(state.totals.receipts_new, 3);
  assert.equal(state.running, null);
  assert.equal(state.server.reachable, true);
});

test('server unreachable: no lease, receipts skipped, later steps still run, the run record is queued', async () => {
  const server = fakeServer({ down: true });
  const ran = [];
  const clipLike = {
    name: 'clip',
    needsServer: false,
    async run(ctx) {
      ran.push('clip');
      await ctx.emitClipEvents([{ offer_id: '1000001', clipped_at: '2026-12-02T18:01:00Z', result: 'ok' }]);
    },
  };
  const { deps, adapter } = makeDeps({
    server,
    steps: [
      { name: 'session', needsServer: false, run: async (ctx) => { await ctx.adapter.checkSession(); } },
      { name: 'receipts', needsServer: true, run: async () => { ran.push('receipts'); } },
      clipLike,
    ],
  });
  const result = await performRun(deps);
  assert.deepEqual(ran, ['clip']);
  assert.deepEqual(adapter.calls, ['checkSession']);
  const items = await deps.queue.items();
  assert.deepEqual(items.map((i) => i.type), ['clip_event', 'run']);
  assert.equal(items[1].record.errors[0].step, 'server');
  assert.equal(result.status, 'ok');
  const state = await deps.state.read();
  assert.equal(state.server.reachable, false);
  assert.equal(state.server.queued, 2);
  assert.equal(server.named('releaseLease').length, 0);
});

test('the queue is sent, clip events before the run record that covers them, on the next run that reaches the server', async () => {
  const down = fakeServer({ down: true });
  const shared = makeDeps({ server: down });
  await performRun(shared.deps);
  // Four allowlisted unclipped offers in the fixture were clipped and their events queued,
  // then the run record.
  assert.deepEqual((await shared.deps.queue.items()).map((i) => i.type), [
    'clip_event', 'clip_event', 'clip_event', 'clip_event', 'run',
  ]);

  const up = fakeServer({ known: ['aaaa00000000000000000101', 'aaaa00000000000000000102', 'aaaa00000000000000000103'] });
  const { deps } = makeDeps({ server: up, area: shared.area, adapter: stubAdapter({ offers: [] }) });
  await performRun(deps);
  assert.deepEqual(up.calls.map((c) => c.name), [
    'acquireLease',
    'postClipEvents', // the queued events from the run that could not reach the server
    'postRun', // and its record, after the events it covers
    'knownReceiptIds',
    'postRun',
    'releaseLease',
  ]);
  assert.equal(up.named('postClipEvents')[0].args[2].length, 4);
  assert.equal(await deps.queue.size(), 0);
});

test('a queued item the server refuses outright is dropped and noted, not retried forever', async () => {
  const down = fakeServer({ down: true });
  const shared = makeDeps({ server: down });
  await performRun(shared.deps);

  const up = fakeServer({ known: ['aaaa00000000000000000101', 'aaaa00000000000000000102', 'aaaa00000000000000000103'] });
  let refused = false;
  up.refuse = (name) => {
    if (name === 'postRun' && !refused) {
      refused = true;
      return new ServerHttpError(400, 'HTTP 400');
    }
    return undefined;
  };
  const { deps } = makeDeps({ server: up, area: shared.area });
  const result = await performRun(deps);
  assert.equal(await deps.queue.size(), 0);
  assert.match(result.record.errors[0].message, /dropped 1 queued item/);
});

test('clip events emitted while the server is up go straight to it', async () => {
  const server = fakeServer({ known: ['aaaa00000000000000000101', 'aaaa00000000000000000102', 'aaaa00000000000000000103'] });
  const events = [{ offer_id: '1', clipped_at: '2026-12-02T18:01:00Z', result: 'ok' }];
  const { deps } = makeDeps({
    server,
    steps: [{ name: 'clip', needsServer: false, run: (ctx) => ctx.emitClipEvents(events) }],
  });
  await performRun(deps);
  assert.deepEqual(server.named('postClipEvents')[0].args, ['safeway', 'laptop', events]);
  assert.equal(await deps.queue.size(), 0);
});

test('the offline queue cap holds through a run, and the drop count is kept for the popup', async () => {
  const server = fakeServer({ down: true });
  const events = Array.from({ length: 2005 }, (_, i) => ({
    offer_id: String(i),
    clipped_at: '2026-12-02T18:01:00Z',
    result: 'ok',
  }));
  const { deps } = makeDeps({
    server,
    steps: [{ name: 'clip', needsServer: false, run: (ctx) => ctx.emitClipEvents(events) }],
  });
  await performRun(deps);
  // 2,005 events queued, then the run record: 2,006 items, so the 6 oldest events are dropped.
  const items = await deps.queue.items();
  assert.equal(items.length, 2000);
  assert.equal(items[0].event.offer_id, '6');
  assert.equal(items.at(-1).type, 'run');
  assert.equal((await deps.state.read()).queueDropped, 6);
});

test('when every receipt fails, the run is failed and nothing is pushed', async () => {
  const ids = ['aaaa00000000000000000101', 'aaaa00000000000000000102', 'aaaa00000000000000000103'];
  const server = fakeServer();
  const adapter = stubAdapter({ failFor: ids });
  const { deps } = makeDeps({ server, adapter });
  const result = await performRun(deps);
  // Three receipts exist and all fail: three errors, nothing pushed, and the run is failed.
  assert.equal(result.status, 'failed');
  assert.equal(server.named('postReceipts').length, 0);
  assert.equal(result.record.errors.filter((e) => e.step === 'receipts').length, 3);
});

test('the receipt stop rule ends the step after five failures in a row', async () => {
  const many = Array.from({ length: 8 }, (_, i) => `aaaa0000000000000000100${i}`);
  const list = many.map((id) => ({ _id: id, posDateTime: '2026-11-20T18:57:00.000Z' }));
  const adapter = {
    calls: [],
    checkSession: async () => ({ signedIn: true }),
    listReceipts: async () => list.map((raw) => ({ receipt_id: raw._id, purchase_date: '2026-11-20' })),
    getReceipt: async (id) => {
      adapter.calls.push(id);
      throw new Error('HTTP 429');
    },
  };
  const { deps } = makeDeps({ adapter, steps: [sessionStep, receiptsStep] });
  const result = await performRun(deps);
  assert.equal(adapter.calls.length, 5);
  assert.match(result.record.errors.at(-1).message, /stopped after 5 failures in a row/);
});

function challengeAdapter({ onList, onDetail }) {
  const ids = Array.from({ length: 8 }, (_, i) => `aaaa0000000000000000100${i}`);
  const adapter = {
    calls: [],
    checkSession: async () => ({ signedIn: true }),
    listReceipts: async () => {
      adapter.calls.push('listReceipts');
      if (onList) throw onList();
      return ids.map((receipt_id) => ({ receipt_id, purchase_date: '2026-11-20' }));
    },
    getReceipt: async (id) => {
      adapter.calls.push(id);
      throw onDetail(id);
    },
    listOffers: async () => {
      adapter.calls.push('listOffers');
      return [];
    },
  };
  return adapter;
}

test('a challenged receipt detail call stops the whole run after one call', async () => {
  const adapter = challengeAdapter({ onDetail: () => new SafewayChallengeError(200) });
  const { deps } = makeDeps({ adapter, steps: DEFAULT_STEPS });
  const result = await performRun(deps);
  assert.deepEqual(adapter.calls, ['listReceipts', 'aaaa00000000000000001000']);
  assert.equal(result.status, 'failed');
  const messages = result.record.errors.map((e) => e.message);
  assert.match(messages[0], /possibly a challenge; not answered/);
  assert.match(messages.at(-1), /stopping the run.*challenge is never answered/);
  assert.equal(result.record.errors.filter((e) => e.step === 'receipts').length, 2);
});

test('receipts fetched before a challenge are still pushed, and the run still stops', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({ receiptIds: ['aaaa00000000000000000101', 'aaaa00000000000000000102'] });
  const real = adapter.getReceipt;
  adapter.getReceipt = async (id) => {
    if (id === 'aaaa00000000000000000102') throw new SafewayChallengeError(403);
    return real(id);
  };
  const { deps } = makeDeps({ server, adapter, steps: DEFAULT_STEPS });
  const result = await performRun(deps);
  assert.equal(server.receiptsPosted.length, 1);
  assert.equal(adapter.calls.includes('listOffers'), false);
  assert.equal(result.status, 'failed');
});

test('a challenged receipt list also stops the run before any later Safeway call', async () => {
  const adapter = challengeAdapter({ onList: () => new SafewayChallengeError(200) });
  const { deps } = makeDeps({ adapter, steps: DEFAULT_STEPS });
  const result = await performRun(deps);
  assert.deepEqual(adapter.calls, ['listReceipts']);
  assert.equal(result.status, 'failed');
});

test('an ordinary receipt failure is not a challenge: later steps still run and five in a row end the step', async () => {
  const adapter = challengeAdapter({ onDetail: () => new Error('HTTP 429') });
  const { deps } = makeDeps({ adapter, steps: DEFAULT_STEPS });
  await performRun(deps);
  assert.equal(adapter.calls.filter((c) => c.startsWith('aaaa')).length, 5);
  assert.equal(adapter.calls.includes('listOffers'), true);
});

test('receipts go to the server in requests of at most 100', async () => {
  const receipts = Array.from({ length: 250 }, (_, i) => ({
    receipt_id: String(i),
    purchase_date: '2026-11-20',
    line_items: [],
  }));
  assert.deepEqual(batchReceipts(receipts).map((b) => b.length), [100, 100, 50]);
});

test('large receipts are also batched by size, under the 2 MiB body limit', async () => {
  const fat = (id) => ({
    receipt_id: id,
    purchase_date: '2026-11-20',
    line_items: Array.from({ length: 500 }, () => ({
      upc: '1', name: 'x'.repeat(200), quantity: 1, weight_item: false,
    })),
  });
  const batches = batchReceipts(Array.from({ length: 40 }, (_, i) => fat(String(i))));
  assert.ok(batches.length > 1);
  for (const batch of batches) {
    assert.ok(new TextEncoder().encode(JSON.stringify({ vendor: 'safeway', receipts: batch })).length < 2 * 1024 * 1024);
  }
});

test('a batch the server refuses is retried one receipt at a time so one bad receipt does not block the rest', async () => {
  const server = fakeServer();
  server.refuse = (name, args) => {
    if (name !== 'postReceipts') return undefined;
    const receipts = args[1];
    return receipts.some((r) => r.receipt_id === 'aaaa00000000000000000102') ? new ServerHttpError(400, 'HTTP 400') : undefined;
  };
  const { deps } = makeDeps({ server });
  const result = await performRun(deps);
  assert.deepEqual(server.receiptsPosted.map((r) => r.receipt_id), ['aaaa00000000000000000101', 'aaaa00000000000000000103']);
  assert.equal(result.status, 'failed');
  assert.match(result.record.errors[0].message, /aaaa00000000000000000102/);
});

test('a step that throws is recorded and does not stop later steps', async () => {
  const ran = [];
  const { deps } = makeDeps({
    steps: [
      { name: 'offers', needsServer: false, run: async () => { throw new Error('boom'); } },
      { name: 'clip', needsServer: false, run: async () => { ran.push('clip'); } },
    ],
  });
  const result = await performRun(deps);
  assert.deepEqual(ran, ['clip']);
  assert.equal(result.status, 'failed');
  assert.match(result.record.errors[0].message, /boom/);
});

test('without a server URL or machine label nothing runs', async () => {
  const server = fakeServer();
  const { deps } = makeDeps({ server, settings: { serverUrl: '', machine: '', enabled: true } });
  const result = await performRun(deps);
  assert.equal(result.outcome, 'not_configured');
  assert.equal(server.calls.length, 0);
  assert.equal(deps.tabsOpened, 0);
  assert.match((await deps.state.read()).lastOutcome.detail, /server URL and machine label/);
});

test('a failure to open the session tab fails the run but still posts the record and releases the lease', async () => {
  const server = fakeServer();
  const { deps } = makeDeps({ server });
  deps.withAdapter = async () => { throw new Error('tab did not load'); };
  const result = await performRun(deps);
  assert.equal(result.status, 'failed');
  assert.equal(server.named('postRun').length, 1);
  assert.equal(server.named('releaseLease').length, 1);
});

// Live progress: the popup reads state while the run is going.

// Wraps state.update to keep every state a run writes, so a test can see the in-flight ones.
function recordStates(deps) {
  const seen = [];
  const original = deps.state.update.bind(deps.state);
  deps.state.update = async (change) => {
    const next = await original(change);
    seen.push(next);
    return next;
  };
  return seen;
}

test('state shows the session result, server reachability, and counts as each step finishes', async () => {
  const server = fakeServer();
  const { deps } = makeDeps({ server });
  const seen = recordStates(deps);
  await performRun(deps);

  const going = seen.filter((s) => s.running);
  // The first write marks the run going and already shows the server as reachable.
  assert.equal(going[0].server.reachable, true);
  assert.equal(going[0].signedIn, null);
  assert.equal(going[0].live.lastStep, null);

  const after = (step) => going.find((s) => s.live.lastStep === step);
  assert.equal(after('session').signedIn, true);
  assert.equal(after('receipts').live.counts.receipts_new, 3);
  assert.equal(after('receipts').live.counts.offers_seen, 0);
  assert.ok(after('offers').live.counts.offers_seen > 0);
  assert.equal(after('offers').live.counts.offers_clipped, 0);
  const view = progressView(after('offers'));
  assert.equal(view.inProgress, true);
  assert.equal(view.counts.offers_seen, after('offers').live.counts.offers_seen);

  const final = seen.at(-1);
  assert.equal(final.running, null);
  assert.equal(final.live, null);
  assert.equal(progressView(final).inProgress, false);
  assert.equal(progressView(final).counts.offers_clipped, final.lastRun.counts.offers_clipped);
});

test('state shows the counts mid-clipping, after each batch of clip events', async () => {
  const offers = manyOffers(30);
  const { deps } = makeDeps({ adapter: stubAdapter({ offers }) });
  const seen = recordStates(deps);
  await performRun(deps);

  const clipped = seen.filter((s) => s.running).map((s) => s.live.counts.offers_clipped);
  // Batches of 12: a write at 12 and at 24 (and 30 at the end of the step), before the run ends.
  assert.ok(clipped.includes(12), `no write at 12 clipped: ${clipped}`);
  assert.ok(clipped.includes(24), `no write at 24 clipped: ${clipped}`);
  assert.equal(Math.max(...clipped), 30);
  // The lastStep stays 'offers' while clipping is in flight.
  const mid = seen.find((s) => s.running && s.live.counts.offers_clipped === 12);
  assert.equal(mid.live.lastStep, 'offers');
  assert.equal(mid.live.counts.offers_seen, 30);
});

test('mid-run clip failures show in the live counts and errors', async () => {
  const offers = manyOffers(14);
  const adapter = stubAdapter({ offers, clipResult: (o, n) => (n === 1 ? { ok: false, error: 'HTTP 500', httpStatus: 500 } : { ok: true }) });
  const { deps } = makeDeps({ adapter });
  const seen = recordStates(deps);
  await performRun(deps);
  const mid = seen.find((s) => s.running && s.live.counts.offers_clipped === 11);
  assert.equal(mid.live.counts.clip_failures, 1);
  assert.match(mid.live.errors.at(-1).message, /HTTP 500/);
});

test('server down: the live state says unreachable as soon as the lease fails', async () => {
  const { deps } = makeDeps({ server: fakeServer({ down: true }) });
  const seen = recordStates(deps);
  await performRun(deps);
  assert.equal(seen.find((s) => s.running).server.reachable, false);
});

test('a run that was skipped for the lease writes no live state', async () => {
  const { deps } = makeDeps({ server: fakeServer({ leaseHeldBy: 'desktop' }) });
  await performRun(deps);
  const state = await deps.state.read();
  assert.equal(state.live, null);
  assert.equal(state.running, null);
});

test('a failed progress write does not fail the run', async () => {
  const { deps } = makeDeps();
  const original = deps.state.update.bind(deps.state);
  let calls = 0;
  deps.state.update = async (change) => {
    calls += 1;
    // Fail every progress write; the final write (running becomes null) must still work.
    const probe = change({ ...(await deps.state.read()), totals: { receipts_new: 0, offers_clipped: 0 }, queueDropped: 0 });
    if (probe.running) throw new Error('storage full');
    return original(change);
  };
  const result = await performRun(deps);
  assert.equal(result.status, 'ok');
  assert.ok(calls > 2);
  assert.ok((await deps.state.read()).lastGoodRunAt);
});

test('clip_errors counts as a good run, as on the server, and the next alarm waits', async () => {
  const adapter = stubAdapter({ clipResult: (o, n) => (n === 0 ? { ok: false, error: 'HTTP 500', httpStatus: 500 } : { ok: true }) });
  const { deps, clock } = makeDeps({ adapter });
  const result = await performRun(deps);
  assert.equal(result.status, 'clip_errors');
  const state = await deps.state.read();
  assert.equal(state.lastGoodRunAt, result.record.ended_at);
  assert.equal(state.lastGoodMachine, 'laptop');

  const enabled = true;
  const now = clock.now().getTime();
  assert.equal(shouldRunNow('alarm', { enabled, lastGoodRunAt: state.lastGoodRunAt }, now + 3600_000), false);
  assert.equal(shouldRunNow('startup', { enabled, lastGoodRunAt: state.lastGoodRunAt }, now + RUN_INTERVAL_MS - 1000), false);
  assert.equal(shouldRunNow('startup', { enabled, lastGoodRunAt: state.lastGoodRunAt }, now + RUN_INTERVAL_MS + 1000), true);
});

test('failed and signed_out runs are not good; ok and clip_errors are', async () => {
  assert.deepEqual(['ok', 'clip_errors', 'failed', 'signed_out'].map(isGoodRun), [true, true, false, false]);
  const { deps } = makeDeps({ adapter: stubAdapter({ failFor: ['aaaa00000000000000000101', 'aaaa00000000000000000102', 'aaaa00000000000000000103'] }) });
  const result = await performRun(deps);
  assert.equal(result.status, 'failed');
  assert.equal((await deps.state.read()).lastGoodRunAt, null);
});

test('what happened to the session tab is noted in the run record without failing the run', async () => {
  const { deps, adapter } = makeDeps();
  const notes = ['Chrome replaced the safeway.com tab during the run (a new tab id); the run followed it'];
  adapter.takeTabEvents = () => notes.splice(0);
  const result = await performRun(deps);
  assert.equal(result.status, 'ok');
  assert.deepEqual(
    result.record.errors.filter((e) => e.step === 'session').map((e) => e.message),
    ['Chrome replaced the safeway.com tab during the run (a new tab id); the run followed it'],
  );
});
