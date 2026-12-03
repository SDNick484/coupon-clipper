// Saving by the server's plan (v2 design 5.3), for a store with a saved-offer cap, through a
// whole run: a stubbed adapter, a fake server, and a fake clock. The rule that matters most:
// the extension unsaves only offer IDs the plan put in `unsave`, never anything else. All data
// is synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PACING } from '../lib/constants.js';
import { performRun } from '../lib/run.js';
import { ServerHttpError, ServerUnreachableError } from '../lib/server-client.js';
import { clipStep, offersStep, saveTargets, sessionStep, unsaveTargets } from '../lib/steps.js';
import { popupView } from '../popup/popup-view.js';
import { TARGET_SETTINGS_FIELDS, targetReserve } from '../vendors/target.js';
import { fakeServer, makeDeps } from './helpers.js';

const STEPS = [sessionStep, offersStep, clipStep];
const NOW = '2026-12-02T18:00:00.000Z';

// A store like Target: a saved-offer cap, save and unsave, and the reserve rule. Not Target's
// own adapter (target.test.js runs that one), so this tests the core alone.
const capped = Object.freeze({
  id: 'examplemart',
  name: 'ExampleMart',
  origin: 'https://shop.example.com',
  sessionUrl: 'https://shop.example.com/coupons',
  clipAllowlist: Object.freeze(['coupon']),
  pacing: Object.freeze({ ...DEFAULT_PACING, clipPauseMs: [900, 1800] }),
  isChallenge: () => false,
  hasAccountId: false,
  hasCapacity: true,
  settingsFields: TARGET_SETTINGS_FIELDS,
  createAdapter: () => ({}),
});

function offer(id, status = 'unclipped', extra = {}) {
  return { offer_id: id, program: 'coupon', status, ends_at: '2026-12-31T07:59:59.000Z', ...extra };
}

// The account: c1 to c6 unsaved, x1 and x2 saved by the extension, p1 saved by a person (the
// server knows who saved what; the extension does not).
const OFFERS = [
  offer('c1'), offer('c2'), offer('c3'), offer('c4'), offer('c5'), offer('c6'),
  offer('x1', 'clipped'), offer('x2', 'clipped'), offer('p1', 'clipped'),
];

// fail: { 'save:c2': error, 'unsave:x1': error }.
function cappedAdapter({ offers = OFFERS, slots = 20, filled = 3, saved = ['x1', 'x2', 'p1'], fail = {} } = {}) {
  const adapter = {
    calls: [],
    clipAllowlist: capped.clipAllowlist,
    pacing: capped.pacing,
    async checkSession() {
      adapter.calls.push('checkSession');
      return { signedIn: true, storeId: '9999' };
    },
    async listOffers() {
      adapter.calls.push('listOffers');
      return structuredClone(offers);
    },
    async capacity() {
      adapter.calls.push('capacity');
      return { slots, filled, saved: [...saved] };
    },
    async clip(o) {
      adapter.calls.push(`save:${o.offer_id}`);
      if (fail[`save:${o.offer_id}`]) throw fail[`save:${o.offer_id}`];
      return { ok: true };
    },
    async unclip(o) {
      adapter.calls.push(`unsave:${o.offer_id}`);
      if (fail[`unsave:${o.offer_id}`]) throw fail[`unsave:${o.offer_id}`];
      return { ok: true };
    },
    reserve: (n, options) => targetReserve(n, options.reserveSlots),
  };
  return adapter;
}

function setup({ adapter = cappedAdapter(), plan, server = fakeServer({ plan }), reserveSlots } = {}) {
  const settings = {
    serverUrl: 'https://app.example.com',
    machine: 'laptop',
    enabled: true,
    vendors: { examplemart: { enabled: true, ...(reserveSlots === undefined ? {} : { reserveSlots }) } },
  };
  const made = makeDeps({ server, adapter, steps: STEPS, settings });
  made.deps.vendor = 'examplemart';
  made.deps.descriptor = capped;
  return made;
}

const storeCalls = (adapter) => adapter.calls.filter((c) => c.startsWith('save:') || c.startsWith('unsave:'));
const planBody = (server) => server.named('savePlan')[0].args[1];

class Challenge extends Error {
  constructor() {
    super('HTTP 435 (a bot check; not answered)');
    this.status = 435;
    this.challenge = true;
  }
}

class HttpFailure extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

// ---- The reserve ---------------------------------------------------------------------

test('the reserve: 5 slots or 10% of the cap, whichever is larger, and the setting replaces the 5', () => {
  assert.equal(targetReserve(75), 8, '10% of 75, rounded up');
  assert.equal(targetReserve(40), 5);
  assert.equal(targetReserve(75, 20), 20);
  assert.equal(targetReserve(75, 0), 8, 'the 10% floor stays');
  assert.equal(targetReserve(3), 3, 'never more than the cap');
  assert.equal(targetReserve(0), 0);
  assert.equal(targetReserve(null), 0);
  assert.equal(targetReserve(75, -1), 8, 'a bad setting falls back to 5');
});

test('the plan request carries the cap, the reserve from the setting, and the IDs saved now', async () => {
  const { deps, server } = setup({ adapter: cappedAdapter({ slots: 75 }), reserveSlots: 12 });
  await performRun(deps);
  assert.deepEqual(server.named('savePlan')[0].args, ['examplemart', { slots: 75, reserve: 12, saved: ['x1', 'x2', 'p1'] }]);

  const defaults = setup({ adapter: cappedAdapter({ slots: 75 }) });
  await performRun(defaults.deps);
  assert.equal(planBody(defaults.server).reserve, 8, 'unset: 5 or 10% of 75');
});

test('the order of a run: snapshot pushed, then capacity, then the plan', async () => {
  const { deps, server, adapter } = setup();
  await performRun(deps);
  assert.deepEqual(adapter.calls.slice(0, 3), ['checkSession', 'listOffers', 'capacity']);
  const names = server.calls.map((c) => c.name);
  assert.ok(names.indexOf('postOffers') < names.indexOf('savePlan'));
});

// ---- Applying the plan ---------------------------------------------------------------

test('unsave first, then save, in the plan\'s order; each unsave is a clip event with action unclip', async () => {
  const plan = () => ({ save: ['c3', 'c1', 'c2'], unsave: ['x2', 'x1'], keep: ['p1'] });
  const { deps, server, adapter, clock } = setup({ plan });
  const result = await performRun(deps);
  assert.deepEqual(storeCalls(adapter), ['unsave:x2', 'unsave:x1', 'save:c3', 'save:c1', 'save:c2']);
  assert.deepEqual(
    server.eventsPosted.map((e) => [e.offer_id, e.action, e.result]),
    [['x2', 'unclip', 'ok'], ['x1', 'unclip', 'ok'], ['c3', 'clip', 'ok'], ['c1', 'clip', 'ok'], ['c2', 'clip', 'ok']],
  );
  assert.equal(result.record.offers_clipped, 3);
  assert.equal(result.record.capacity_slots, 20);
  assert.equal(result.record.capacity_filled, 4, '3 - 2 unsaved + 3 saved');
  assert.equal(result.record.status, 'ok');
  // A 0.9 to 1.8 s pause before each of the five calls (random() is 0.5).
  assert.equal(clock.sleeps.filter((ms) => ms === 1350).length, 5);
});

test('the hard rule: an unsave only ever for an ID the plan put in unsave that is saved now', async () => {
  // A plan that tries everything it should not: an ID not saved now, an ID it also keeps, an
  // ID it also saves. Only x1 qualifies. p1 (a person's) is not in unsave and is never touched.
  const plan = () => ({ save: ['x2', 'c1'], unsave: ['x1', 'gone1', 'x2', 'p1', 'x1'], keep: ['p1'] });
  const { deps, adapter } = setup({ plan });
  await performRun(deps);
  const unsaves = storeCalls(adapter).filter((c) => c.startsWith('unsave:'));
  assert.deepEqual(unsaves, ['unsave:x1']);
  assert.deepEqual(storeCalls(adapter), ['unsave:x1', 'save:c1'], 'x2 is saved already, so it is not saved again');

  // An empty plan unsaves nothing at all, whatever is saved.
  const empty = setup({ plan: () => ({ save: [], unsave: [], keep: [] }) });
  await performRun(empty.deps);
  assert.deepEqual(storeCalls(empty.adapter), []);

  // The pure rule, for any plan.
  for (const [unsave, save, keep, saved, expected] of [
    [['a', 'b'], [], [], ['a', 'b', 'c'], ['a', 'b']],
    [['a', 'z'], [], [], ['a'], ['a']],
    [['a'], ['a'], [], ['a'], []],
    [['a'], [], ['a'], ['a'], []],
    [[], [], [], ['a', 'b'], []],
  ]) {
    assert.deepEqual(unsaveTargets({ save, unsave, keep }, saved), expected);
  }
});

test('a save only for a current, unsaved, allowlisted offer in the plan', () => {
  const nowMs = Date.parse(NOW);
  const offers = [
    offer('c1'),
    offer('ended', 'unclipped', { ends_at: '2026-12-01T00:00:00.000Z' }),
    offer('auto', 'unclipped', { auto_applied: true }),
    offer('other', 'unclipped', { program: 'other' }),
    offer('x1', 'clipped'),
    offer('c2'),
  ];
  const plan = { save: ['ended', 'auto', 'other', 'x1', 'missing', 'c2', 'c1', 'c2'], unsave: [], keep: [] };
  assert.deepEqual(saveTargets(plan, offers, ['coupon'], ['x1'], nowMs).map((o) => o.offer_id), ['c2', 'c1']);
  assert.deepEqual(saveTargets({ ...plan, unsave: ['c2'] }, offers, ['coupon'], [], nowMs).map((o) => o.offer_id), ['c1']);
});

test('saving stops when the account is full: the reserve stays free whatever the plan says', async () => {
  // 20 slots, 3 filled, reserve 5: room for 12. The plan asks for 6, then for more than room.
  const plan = () => ({ save: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], unsave: [], keep: [] });
  const roomy = setup({ plan });
  await performRun(roomy.deps);
  assert.equal(storeCalls(roomy.adapter).length, 6);

  const tight = setup({ plan, adapter: cappedAdapter({ slots: 10, filled: 3 }) });
  const result = await performRun(tight.deps);
  // 10 slots, reserve 5 (10% of 10 is 1): room for 2.
  assert.deepEqual(storeCalls(tight.adapter), ['save:c1', 'save:c2']);
  assert.equal(result.record.capacity_filled, 5);
  assert.ok(result.record.errors.some((e) => /full \(5 of 10, 5 kept free\); 4 planned save/.test(e.message)));
  assert.equal(result.record.status, 'ok');

  // Already into the reserve (a person's saves): nothing is added, but a swap still swaps.
  const swap = setup({
    plan: () => ({ save: ['c1', 'c2'], unsave: ['x1'], keep: [] }),
    adapter: cappedAdapter({ slots: 10, filled: 9 }),
  });
  await performRun(swap.deps);
  assert.deepEqual(storeCalls(swap.adapter), ['unsave:x1', 'save:c1']);
});

test('a failed unsave frees no slot, so it buys no save', async () => {
  const plan = () => ({ save: ['c1', 'c2'], unsave: ['x1'], keep: [] });
  const { deps, adapter, server } = setup({
    plan,
    adapter: cappedAdapter({ slots: 10, filled: 5, fail: { 'unsave:x1': new HttpFailure(500) } }),
  });
  const result = await performRun(deps);
  assert.deepEqual(storeCalls(adapter), ['unsave:x1']);
  assert.deepEqual(server.eventsPosted.map((e) => [e.offer_id, e.action, e.result, e.http_status]), [['x1', 'unclip', 'error', 500]]);
  assert.equal(result.record.clip_failures, 1);
  assert.equal(result.record.status, 'clip_errors');
});

test('a challenge on a save stops the run at once: nothing more is called, and the owner is told', async () => {
  const plan = () => ({ save: ['c1', 'c2', 'c3'], unsave: [], keep: [] });
  const { deps, adapter, server } = setup({ plan, adapter: cappedAdapter({ fail: { 'save:c2': new Challenge() } }) });
  const result = await performRun(deps);
  assert.deepEqual(storeCalls(adapter), ['save:c1', 'save:c2']);
  assert.equal(result.stopped, 'challenge');
  assert.equal((await deps.state.read()).needsOwner, 'challenge');
  assert.deepEqual(server.eventsPosted.map((e) => [e.offer_id, e.result]), [['c1', 'ok'], ['c2', 'error']]);

  // On an unsave, nothing is saved after it either.
  const early = setup({
    plan: () => ({ save: ['c1'], unsave: ['x1', 'x2'], keep: [] }),
    adapter: cappedAdapter({ fail: { 'unsave:x1': new Challenge() } }),
  });
  assert.equal((await performRun(early.deps)).stopped, 'challenge');
  assert.deepEqual(storeCalls(early.adapter), ['unsave:x1']);
});

test('five failures in a row end saving', async () => {
  const fail = Object.fromEntries(['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => [`save:${id}`, new HttpFailure(500)]));
  const plan = () => ({ save: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], unsave: [], keep: [] });
  const { deps, adapter } = setup({ plan, adapter: cappedAdapter({ fail }) });
  const result = await performRun(deps);
  assert.equal(storeCalls(adapter).length, 5);
  assert.ok(result.record.errors.some((e) => /stopped saving after 5 failures in a row/.test(e.message)));
});

// ---- No server, no saves -------------------------------------------------------------

test('server unreachable from the start: nothing is saved or unsaved, and the run record is queued with the slots', async () => {
  const server = fakeServer({ down: true, plan: () => ({ save: ['c1'], unsave: ['x1'], keep: [] }) });
  const { deps, adapter } = setup({ server });
  const result = await performRun(deps);
  assert.deepEqual(storeCalls(adapter), []);
  assert.ok(adapter.calls.includes('capacity'), 'the slots are still read for the record');
  assert.equal(server.named('savePlan').length, 0, 'the server is known to be down: no plan is asked for');
  const queued = await deps.queue.items();
  assert.deepEqual(queued.map((q) => q.type), ['run']);
  assert.equal(queued[0].record.capacity_slots, 20);
  assert.ok(result.record.errors.some((e) => /server is unreachable, so nothing was saved at ExampleMart/.test(e.message)));
  assert.equal(server.eventsPosted.length, 0);
});

test('the plan request failing saves nothing: unreachable or refused', async () => {
  const plan = () => ({ save: ['c1'], unsave: ['x1'], keep: [] });
  const unreachable = setup({ plan });
  unreachable.server.refuse = (name) => (name === 'savePlan' ? new ServerUnreachableError('server unreachable (TypeError)') : undefined);
  const down = await performRun(unreachable.deps);
  assert.deepEqual(storeCalls(unreachable.adapter), []);
  assert.ok(down.record.errors.some((e) => /nothing was saved/.test(e.message)));
  assert.deepEqual((await unreachable.deps.queue.items()).map((q) => q.type), ['run']);

  const refused = setup({ plan });
  refused.server.refuse = (name) => (name === 'savePlan' ? new ServerHttpError(404, 'HTTP 404', null) : undefined);
  const result = await performRun(refused.deps);
  assert.deepEqual(storeCalls(refused.adapter), []);
  assert.equal(result.record.status, 'failed');
  assert.ok(result.record.errors.some((e) => e.step === 'server' && /save plan refused/.test(e.message)));
});

test('the snapshot not reaching the server saves nothing: the plan would rank old offers', async () => {
  const { deps, adapter, server } = setup({ plan: () => ({ save: ['c1'], unsave: ['x1'], keep: [] }) });
  server.refuse = (name) => (name === 'postOffers' ? new ServerHttpError(400, 'HTTP 400', null) : undefined);
  await performRun(deps);
  assert.deepEqual(storeCalls(adapter), []);
  assert.equal(server.named('savePlan').length, 0);
});

test('no slot count from the store: nothing is saved', async () => {
  const adapter = cappedAdapter();
  adapter.capacity = async () => ({ slots: null, filled: 0, saved: [] });
  const { deps, server } = setup({ adapter, plan: () => ({ save: ['c1'], unsave: [], keep: [] }) });
  const result = await performRun(deps);
  assert.deepEqual(storeCalls(adapter), []);
  assert.equal(server.named('savePlan').length, 0);
  assert.equal(result.record.status, 'failed');
  assert.equal('capacity_slots' in result.record, false);
});

// ---- What the owner sees -------------------------------------------------------------

test('the popup row shows slots filled and total; a store without slots shows none', async () => {
  const { deps } = setup({ plan: () => ({ save: ['c1'], unsave: [], keep: [] }) });
  await performRun(deps);
  const state = await deps.state.read();
  assert.deepEqual(state.lastRun.capacity, { slots: 20, filled: 4 });
  const settings = { enabled: true, vendors: { examplemart: { enabled: true }, safeway: { enabled: false } } };
  const view = popupView({ settings, vendors: [capped], states: { examplemart: state } });
  assert.deepEqual(view.rows[0].facts.find((f) => f.label === 'Saved slots'), { label: 'Saved slots', value: '4 of 20 filled', warn: false });
  const plain = popupView({ settings, vendors: [capped], states: { examplemart: { ...state, lastRun: { ...state.lastRun, capacity: undefined } } } });
  assert.equal(plain.rows[0].facts.some((f) => f.label === 'Saved slots'), false);
});
