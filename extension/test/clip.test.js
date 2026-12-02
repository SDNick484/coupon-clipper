// The offers and clip steps (design 5.4 steps 3 and 4) through a whole run, with a stubbed
// adapter, a fake server, and a fake clock. All data is synthetic.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CLIP_ALLOWLIST } from '../lib/constants.js';
import { performRun } from '../lib/run.js';
import { ServerHttpError, ServerUnreachableError } from '../lib/server-client.js';
import { clipStep, clipTargets, offersStep, sessionStep } from '../lib/steps.js';
import { fakeServer, fixtureOffers, makeDeps, manyOffers, stubAdapter } from './helpers.js';

const STEPS = [sessionStep, offersStep, clipStep];
const clipsOf = (adapter) => adapter.calls.filter((c) => c.startsWith('clip:')).map((c) => c.slice(5));

test('the allowlist is SC, MF, and PD, the same as the server', () => {
  assert.deepEqual([...CLIP_ALLOWLIST.safeway], ['SC', 'MF', 'PD']);
  assert.ok(Object.isFrozen(CLIP_ALLOWLIST.safeway));
});

test('only unclipped allowlisted offers are clipped; everything is still pushed in the snapshot', async () => {
  const server = fakeServer();
  const adapter = stubAdapter();
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  const result = await performRun(deps);
  // 1000004 is already clipped and 1000006 is program GR: recorded, never clipped. 1000005
  // (REWARDS_ACCUMULATION, which earns points) is SC and is clipped.
  assert.deepEqual(clipsOf(adapter), ['1000001', '1000002', '1000003', '1000005']);
  assert.equal(server.offersPosted.length, 1);
  assert.deepEqual(server.offersPosted[0].map((o) => o.offer_id), ['1000001', '1000002', '1000003', '1000004', '1000005', '1000006']);
  assert.equal(result.record.offers_seen, 6);
  assert.equal(result.record.offers_clipped, 4);
  assert.equal(result.record.status, 'ok');
  // The snapshot never sends clip_eligible: the server decides it.
  assert.ok(server.offersPosted[0].every((o) => !('clip_eligible' in o)));
});

test('the PD/BASE price offer reaches the server with the fields it needs to record a price, and the count comes back', async () => {
  const server = fakeServer({ pricesObserved: 1 });
  const { deps } = makeDeps({ server, adapter: stubAdapter(), steps: STEPS });
  const result = await performRun(deps);
  const priceOffer = server.offersPosted[0].find((o) => o.offer_id === '1000003');
  assert.equal(priceOffer.program, 'PD');
  assert.equal(priceOffer.promo_type, 'BASE');
  assert.equal(priceOffer.name, 'Example Coffee 12 oz');
  assert.equal(priceOffer.value_text, '$7.89 Each');
  assert.equal(priceOffer.regular_price_cents, 999);
  // Prices are recorded by the server from the snapshot: no separate prices request is made.
  assert.deepEqual(server.calls.map((c) => c.name).filter((n) => /price/i.test(n)), []);
  assert.equal(result.record.prices_observed, 1);
});

test('prices_observed counts what the server recorded, and ignores anything else it sends', async () => {
  for (const [sent, expected] of [[0, 0], [3, 3], [-1, 0], [1.5, 0], ['2', 0], [undefined, 0]]) {
    const server = fakeServer({ pricesObserved: sent });
    const { deps } = makeDeps({ server, adapter: stubAdapter(), steps: STEPS });
    assert.equal((await performRun(deps)).record.prices_observed, expected, String(sent));
  }
});

test('with the server down no snapshot is pushed, so no prices are counted', async () => {
  const server = fakeServer({ down: true, pricesObserved: 5 });
  const { deps } = makeDeps({ server, adapter: stubAdapter(), steps: STEPS });
  assert.equal((await performRun(deps)).record.prices_observed, 0);
});

test('clipTargets drops other programs, clipped and ended offers, and repeats', () => {
  const now = Date.parse('2026-12-02T18:00:00Z');
  const offers = [
    { offer_id: '1', program: 'MF', status: 'unclipped' },
    { offer_id: '2', program: 'XX', status: 'unclipped' },
    { offer_id: '3', program: 'SC', status: 'clipped' },
    { offer_id: '4', program: 'PD', status: 'unclipped', ends_at: '2026-12-01T00:00:00.000Z' },
    { offer_id: '5', program: 'PD', status: 'unclipped', ends_at: '2026-12-31T00:00:00.000Z' },
    { offer_id: '1', program: 'MF', status: 'unclipped' },
    { offer_id: '6', program: 'mf', status: 'unclipped' },
  ];
  assert.deepEqual(clipTargets(offers, 'safeway', now).map((o) => o.offer_id), ['1', '5']);
  assert.deepEqual(clipTargets(offers, 'some-other-vendor', now), []);
});

test('pacing: 0.3 to 0.8 s before each clip, plus 15 to 25 s after every 12', async () => {
  const adapter = stubAdapter({ offers: manyOffers(25) });
  const { deps, clock } = makeDeps({ adapter, steps: STEPS });
  await performRun(deps);
  // random() is 0.5 in the helpers: 300 + 0.5 * 500 = 550, and 15000 + 0.5 * 10000 = 20000.
  const expected = [
    ...Array(12).fill(550),
    20000,
    ...Array(12).fill(550),
    20000,
    550,
  ];
  assert.deepEqual(clock.sleeps, expected);
  assert.equal(clipsOf(adapter).length, 25);
});

test('pacing uses the random value across the whole range', async () => {
  for (const [random, short, long] of [[0, 300, 15000], [1, 800, 25000]]) {
    const adapter = stubAdapter({ offers: manyOffers(13) });
    const { deps, clock } = makeDeps({ adapter, steps: STEPS });
    deps.random = () => random;
    await performRun(deps);
    assert.deepEqual(clock.sleeps, [...Array(12).fill(short), long, short]);
  }
});

test('each clip is timed by the clock, after its pause', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({ offers: manyOffers(2) });
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  await performRun(deps);
  assert.deepEqual(server.eventsPosted.map((e) => e.clipped_at), [
    '2026-12-02T18:00:00.550Z',
    '2026-12-02T18:00:01.100Z',
  ]);
});

test('the stop rule: five failures in a row end clipping, each recorded with status and message', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({
    offers: manyOffers(20),
    clipResult: () => ({ ok: false, error: 'HTTP 429 (Too Many Requests)', httpStatus: 429 }),
  });
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(clipsOf(adapter).length, 5);
  assert.equal(result.record.status, 'clip_errors');
  assert.equal(result.record.clip_failures, 5);
  const clipErrors = result.record.errors.filter((e) => e.step === 'clip');
  assert.equal(clipErrors.length, 6);
  for (const error of clipErrors.slice(0, 5)) {
    assert.equal(error.http_status, 429);
    assert.match(error.message, /Too Many Requests/);
    assert.ok(error.offer_id);
  }
  assert.match(clipErrors[5].message, /stopped clipping after 5 failures in a row/);
  assert.equal(server.eventsPosted.length, 5);
  assert.deepEqual(server.eventsPosted[0], {
    offer_id: '2000000',
    clipped_at: '2026-12-02T18:00:00.550Z',
    result: 'error',
    error: 'HTTP 429 (Too Many Requests)',
    http_status: 429,
  });
  assert.deepEqual(deps.badges, ['clip_errors']);
});

test('the stop rule counts failures in a row: a success resets the count', async () => {
  // Fail four, succeed one, fail four, succeed one, ... never five in a row.
  const adapter = stubAdapter({
    offers: manyOffers(15),
    clipResult: (_offer, n) => ((n + 1) % 5 === 0 ? { ok: true } : { ok: false, error: 'HTTP 500', httpStatus: 500 }),
  });
  const { deps } = makeDeps({ adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(clipsOf(adapter).length, 15);
  assert.equal(result.record.offers_clipped, 3);
  assert.equal(result.record.clip_failures, 12);
});

test('a challenge, a lost session, or missing site headers stop clipping at once', async () => {
  const adapter = stubAdapter({
    offers: manyOffers(10),
    clipResult: () => ({ ok: false, stop: true, error: 'HTTP 403 (not JSON, possibly a challenge; not answered)', httpStatus: 403 }),
  });
  const { deps } = makeDeps({ adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(clipsOf(adapter).length, 1);
  assert.equal(result.record.status, 'clip_errors');
  assert.match(result.record.errors.at(-1).message, /stopped clipping/);
});

test('already clipped counts as success, and an adapter that throws counts as a failure', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({
    offers: manyOffers(3),
    clipResult: (_offer, n) => {
      if (n === 0) return { ok: true, alreadyClipped: true };
      if (n === 1) throw new Error('page went away');
      return { ok: true };
    },
  });
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(result.record.offers_clipped, 2);
  assert.equal(result.record.clip_failures, 1);
  assert.deepEqual(server.eventsPosted.map((e) => e.result), ['ok', 'error', 'ok']);
  assert.equal(server.eventsPosted[1].error, 'page went away');
  assert.equal('http_status' in server.eventsPosted[1], false);
});

test('no clip budget: every eligible offer is clipped, however many there are', async () => {
  const adapter = stubAdapter({ offers: manyOffers(400) });
  const { deps } = makeDeps({ adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(result.record.offers_clipped, 400);
});

test('clip events go to the server after every 12 clips and at the end', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({ offers: manyOffers(30) });
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  await performRun(deps);
  assert.deepEqual(server.named('postClipEvents').map((c) => c.args[2].length), [12, 12, 6]);
});

test('server unreachable: offers are still listed and clipped, and clip events and the run record are queued', async () => {
  const server = fakeServer({ down: true });
  const adapter = stubAdapter();
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.deepEqual(clipsOf(adapter), ['1000001', '1000002', '1000003', '1000005']);
  assert.equal(server.named('postOffers').length, 0);
  const items = await deps.queue.items();
  assert.deepEqual(items.map((i) => i.type), ['clip_event', 'clip_event', 'clip_event', 'clip_event', 'run']);
  assert.deepEqual(items[0], {
    type: 'clip_event',
    vendor: 'safeway',
    machine: 'laptop',
    event: { offer_id: '1000001', clipped_at: '2026-12-02T18:00:00.550Z', result: 'ok' },
  });
  assert.equal(items.at(-1).record.offers_clipped, 4);
  assert.equal(result.record.offers_clipped, 4);
  const state = await deps.state.read();
  assert.equal(state.server.reachable, false);
  assert.equal(state.server.queued, 5);
});

test('the server going down mid-run: the snapshot push fails, clipping goes on, events are queued', async () => {
  const server = fakeServer();
  // postOffers meets a dead server, and so does everything after it.
  server.refuse = (name) => {
    if (name !== 'postOffers') return undefined;
    server.down = true;
    return new ServerUnreachableError('server unreachable (TypeError)');
  };
  const adapter = stubAdapter();
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  await performRun(deps);
  assert.equal(clipsOf(adapter).length, 4);
  assert.equal(server.named('postClipEvents').length, 0); // known down: not even tried
  assert.deepEqual((await deps.queue.items()).map((i) => i.type), ['clip_event', 'clip_event', 'clip_event', 'clip_event', 'run']);
});

test('a refused snapshot is a server error, but clipping still happens', async () => {
  const server = fakeServer();
  server.refuse = (name) => (name === 'postOffers' ? new ServerHttpError(400, 'HTTP 400') : undefined);
  const adapter = stubAdapter();
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(clipsOf(adapter).length, 4);
  assert.equal(result.record.status, 'failed');
  assert.match(result.record.errors[0].message, /offers: HTTP 400/);
});

test('a failed or empty offer list pushes nothing and clips nothing', async () => {
  for (const offers of [new Error('HTTP 503'), []]) {
    const server = fakeServer();
    const adapter = stubAdapter({ offers });
    const { deps } = makeDeps({ server, adapter, steps: STEPS });
    const result = await performRun(deps);
    assert.equal(server.named('postOffers').length, 0);
    assert.deepEqual(clipsOf(adapter), []);
    assert.equal(result.record.status, 'failed');
    assert.equal(result.record.errors[0].step, 'offers');
  }
});

test('a snapshot over the server limits is not split (that would expire offers) and not pushed', async () => {
  const server = fakeServer();
  const adapter = stubAdapter({ offers: manyOffers(5001, 'GR') });
  const { deps } = makeDeps({ server, adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(server.named('postOffers').length, 0);
  assert.match(result.record.errors[0].message, /over the server's limits/);
  assert.equal(result.record.offers_seen, 5001);
});

test('offers the adapter left out are noted without failing the run', async () => {
  const adapter = stubAdapter({ offers: fixtureOffers() });
  adapter.takeWarnings = () => ['offer 1000099: missing or invalid offerPgm'];
  const { deps } = makeDeps({ adapter, steps: STEPS });
  const result = await performRun(deps);
  assert.equal(result.record.status, 'ok');
  assert.match(result.record.errors[0].message, /1000099/);
});

test('signed out: no offers are listed and nothing is clipped', async () => {
  const adapter = stubAdapter({ signedIn: false });
  const { deps } = makeDeps({ adapter });
  const result = await performRun(deps);
  assert.equal(result.status, 'signed_out');
  assert.deepEqual(adapter.calls, ['checkSession']);
});

test('the popup counts: offers seen and clipped this run, and clipped in total', async () => {
  const shared = makeDeps({ adapter: stubAdapter(), steps: STEPS });
  await performRun(shared.deps);
  const again = makeDeps({ adapter: stubAdapter(), area: shared.area, steps: STEPS });
  await performRun(again.deps);
  const state = await again.deps.state.read();
  assert.equal(state.lastRun.counts.offers_seen, 6);
  assert.equal(state.lastRun.counts.offers_clipped, 4);
  assert.equal(state.lastRun.counts.clip_failures, 0);
  assert.equal(state.totals.offers_clipped, 8);
});

test('no Safeway Rewards or points-redemption call exists anywhere in the extension', () => {
  for (const file of ['background.js', 'lib/steps.js', 'lib/run.js', 'lib/session-tab.js', 'vendors/safeway.js']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /rewards\/|scorecard|ocrp|redeem/i, file);
  }
});
