// One store's run (design 5.4): claim the lease, flush the offline queue, run the steps inside
// the session tab, push the run record, release the lease. runVendors (at the bottom) is the
// vendor loop (v2 design 5.2): one such run per enabled store, Safeway first, each with its own
// lease, session tab, run record, and stop state. Everything outside the extension is injected
// (deps), so the whole thing is testable with Node's built-in runner and stubs.
//
// performRun deps:
//   settings         { serverUrl, machine, ... } from options
//   server           the server client (lib/server-client.js), without a fingerprint
//   queue, state     lib/queue.js and lib/state.js instances (state is this store's)
//   withAdapter(fn)  opens the session tab, calls fn(adapter), closes the tab (lib/session-tab.js)
//   now(), sleep(ms), random()   clock, injected for tests
//   version          the extension version, for the run record
//   vendor           the store's id, 'safeway'
//   descriptor       optional, the store's registry entry (vendors/index.js); looked up by id
//   accountLabel     optional, the owner's label for this store's account, sent with the record
//   salts            the fingerprint salt cache (lib/fingerprint.js), for a store with accountId()
//   steps            defaults to DEFAULT_STEPS
//   badge(status)    optional, sets the toolbar badge
//
// A store whose adapter has accountId() (the account fingerprint, v2 design 5.2) runs in a
// different order: the session tab opens first, the account ID is read there and hashed, and
// only then is the lease claimed, because the lease request already carries the fingerprint. A
// 409 account_mismatch stops that store: nothing is saved or clipped there. Safeway has no
// accountId(), so its order is v1's: no tab is opened while another machine holds the lease.

import { CLIP_EVENTS_PER_REQUEST, DEFAULT_PACING, MAX_ERROR_MESSAGE, MAX_RUN_ERRORS } from './constants.js';
import { fingerprintFor } from './fingerprint.js';
import { shouldRunNow } from './schedule.js';
import { siteName } from './session-tab.js';
import { enabledVendors, missingSettings, vendorSettings } from './settings.js';
import { AccountMismatchError, LeaseHeldError, ServerHttpError, ServerUnreachableError } from './server-client.js';
import { OWNER_REASONS, ownerMessage } from './state.js';
import { DEFAULT_STEPS } from './steps.js';
import { VENDORS, findVendor } from '../vendors/index.js';

// A refusal worth retrying later: the server is down, or auth is not set up yet, or it is busy.
export function isRetryable(err) {
  if (err instanceof ServerUnreachableError) return true;
  if (!(err instanceof ServerHttpError)) return false;
  return err.status >= 500 || [0, 401, 403, 408, 429].includes(err.status);
}

// A good run is one with status ok or clip_errors, the same rule as the server's freshness
// (server/coupon_clipper/scoring.py): a few refused clips do not make the data stale, and the
// next automatic run waits the full interval. failed and signed_out are not good.
export function isGoodRun(status) {
  return status === 'ok' || status === 'clip_errors';
}

function createContext(deps, startedAt, descriptor) {
  const { settings, queue, vendor } = deps;
  const ctx = {
    vendor,
    vendorName: descriptor ? descriptor.name : vendor,
    site: descriptor ? siteName(descriptor.origin) : vendor,
    pacing: { ...DEFAULT_PACING, ...((descriptor && descriptor.pacing) || {}) },
    clipAllowlist: descriptor && Array.isArray(descriptor.clipAllowlist) ? descriptor.clipAllowlist : null,
    machine: settings.machine,
    server: deps.server, // replaced by a client that sends the fingerprint, once there is one
    fingerprintRequired: false,
    fingerprint: null,
    fingerprintReason: null,
    adapter: null,
    session: null,
    // The store's own settings (Target's reserve slots), with its defaults.
    vendorOptions: descriptor ? vendorSettings(settings, descriptor) : {},
    offersPushed: false,
    capacity: null, // { slots, filled } for a store with a saved-offer cap (Target)
    counts: { receipts_new: 0, offers_seen: 0, offers_clipped: 0, clip_failures: 0, prices_observed: 0 },
    errors: [],
    failed: false,
    stopped: null,
    serverDown: false,
    serverReason: null,
    serverChecked: false, // true once the lease call has reached (or failed to reach) the server
    lastStep: null,
    queueDropped: 0,
    startedAt,
    now: deps.now,
    sleep: deps.sleep,
    random: deps.random,

    addError(step, message, extra = {}) {
      const entry = { step, message: String(message).slice(0, MAX_ERROR_MESSAGE), at: deps.now().toISOString() };
      if (Number.isInteger(extra.http_status) && extra.http_status >= 100 && extra.http_status <= 599) {
        entry.http_status = extra.http_status;
      }
      if (extra.offer_id) entry.offer_id = extra.offer_id;
      ctx.errors.push(entry);
    },
    fail(step, message, extra) {
      ctx.addError(step, message, extra);
      ctx.failed = true;
    },
    stop(reason) {
      ctx.stopped = reason;
    },
    // The server refused this store's data: a different account is signed in than it pinned.
    accountMismatch() {
      if (ctx.stopped !== 'account_mismatch') {
        ctx.addError('server', `${ownerMessage('account_mismatch', ctx.vendorName)}; nothing more is saved or clipped there this run`, { http_status: 409 });
      }
      ctx.stop('account_mismatch');
    },
    // The adapter for this run. Its own pacing and allowlist win over the registry entry's.
    useAdapter(adapter) {
      ctx.adapter = adapter;
      if (adapter && adapter.pacing) ctx.pacing = { ...DEFAULT_PACING, ...adapter.pacing };
      if (adapter && Array.isArray(adapter.clipAllowlist)) ctx.clipAllowlist = adapter.clipAllowlist;
    },
    markServerDown(err) {
      ctx.serverDown = true;
      ctx.serverReason = err && err.message ? err.message : 'server problem';
      if (!ctx.errors.some((e) => e.step === 'server')) ctx.addError('server', ctx.serverReason, { http_status: err && err.status });
    },
    // Writes the run's progress to state (one storage write): what the popup shows while the run
    // is going. Called after each step and after each batch of clip events, never per clip. A
    // failed write must not fail the run.
    async publish() {
      try {
        const queued = await deps.queue.size();
        await deps.state.update((s) => ({
          ...s,
          running: startedAt.toISOString(),
          signedIn: ctx.session ? ctx.session.signedIn : s.signedIn,
          server: ctx.serverChecked
            ? { reachable: !ctx.serverDown, message: ctx.serverReason, checkedAt: deps.now().toISOString(), queued }
            : s.server,
          live: {
            counts: { ...ctx.counts },
            ...(ctx.capacity ? { capacity: { ...ctx.capacity } } : {}),
            errors: ctx.errors.slice(-5).map((e) => ({ step: e.step, message: e.message })),
            lastStep: ctx.lastStep,
          },
        }));
      } catch {
        // Progress is best effort.
      }
    },
    async queueItems(items) {
      const { dropped } = await queue.push(items);
      ctx.queueDropped += dropped;
    },
    // Sends clip events to the server, or queues them (design 5.4: with the server down, clip
    // anyway and queue the events). Events: { offer_id, clipped_at, result, http_status?, error? }.
    async emitClipEvents(events) {
      for (let i = 0; i < events.length; i += CLIP_EVENTS_PER_REQUEST) {
        if (ctx.stopped === 'account_mismatch') break;
        const chunk = events.slice(i, i + CLIP_EVENTS_PER_REQUEST);
        if (!ctx.serverDown) {
          try {
            await ctx.server.postClipEvents(vendor, ctx.machine, chunk);
            continue;
          } catch (err) {
            if (err instanceof AccountMismatchError) {
              ctx.accountMismatch();
              break;
            }
            if (!isRetryable(err)) {
              ctx.fail('server', `clip events refused: ${err.message}`, { http_status: err.status });
              continue;
            }
            ctx.markServerDown(err);
          }
        }
        await ctx.queueItems(chunk.map((event) => withFingerprint({ type: 'clip_event', vendor, machine: ctx.machine, event }, ctx)));
      }
      await ctx.publish();
    },
  };
  return ctx;
}

// A queued item keeps the fingerprint of the account that made it, so it is sent with that one
// later, whichever account is signed in by then.
function withFingerprint(item, ctx) {
  return ctx.fingerprint ? { ...item, fingerprint: ctx.fingerprint } : item;
}

function serverFor(deps, fingerprint) {
  return fingerprint ? deps.server.withFingerprint(fingerprint) : deps.server;
}

// Sends what an earlier run queued, in order. Stops at the first retryable problem. An item the
// server refuses outright (a 400, or account_mismatch) can never succeed, so it is dropped and
// noted.
async function flushQueue(ctx, deps) {
  const items = await deps.queue.items();
  let at = 0;
  while (at < items.length) {
    const item = items[at];
    let count = 1;
    try {
      const server = serverFor(deps, item.fingerprint);
      if (item.type === 'clip_event') {
        const batch = [item];
        while (at + batch.length < items.length && batch.length < CLIP_EVENTS_PER_REQUEST) {
          const next = items[at + batch.length];
          if (
            next.type !== 'clip_event' ||
            next.vendor !== item.vendor ||
            next.machine !== item.machine ||
            next.fingerprint !== item.fingerprint
          ) {
            break;
          }
          batch.push(next);
        }
        count = batch.length;
        await server.postClipEvents(item.vendor, item.machine, batch.map((b) => b.event));
      } else {
        await server.postRun(item.record);
      }
    } catch (err) {
      if (isRetryable(err)) {
        ctx.markServerDown(err);
        return;
      }
      ctx.addError('server', `dropped ${count} queued item(s) the server refused: ${err.message}`, { http_status: err.status });
    }
    at += count;
    await deps.queue.removeFirst(count);
  }
}

function buildRecord(ctx, deps, endedAt) {
  let status = 'ok';
  if (ctx.stopped === 'signed_out') status = 'signed_out';
  else if (ctx.counts.clip_failures > 0) status = 'clip_errors';
  else if (ctx.failed) status = 'failed';
  const record = {
    vendor: ctx.vendor,
    machine: ctx.machine,
    extension_version: deps.version,
    started_at: ctx.startedAt.toISOString(),
    ended_at: endedAt.toISOString(),
    status,
    ...ctx.counts,
    errors: ctx.errors.slice(0, MAX_RUN_ERRORS),
  };
  // The owner's own label for this store's account, only when one is set (v2 design 5.2).
  if (deps.accountLabel) record.account_label = deps.accountLabel;
  // Target's saved-offer slots, when this run read them (v2 design 5.6).
  if (ctx.capacity) {
    record.capacity_slots = ctx.capacity.slots;
    record.capacity_filled = ctx.capacity.filled;
  }
  return record;
}

async function runSteps(ctx, deps) {
  for (const step of deps.steps || DEFAULT_STEPS) {
    if (ctx.stopped) break;
    if (step.needsServer && ctx.serverDown) continue;
    try {
      await step.run(ctx);
    } catch (err) {
      if (err instanceof AccountMismatchError) ctx.accountMismatch();
      else if (err instanceof ServerUnreachableError) ctx.markServerDown(err);
      else if (err instanceof ServerHttpError) ctx.fail('server', `${step.name}: ${err.message}`, { http_status: err.status });
      else ctx.fail(step.name, `${step.name} step failed: ${err && err.message ? err.message : err}`);
    }
    ctx.lastStep = step.name;
    await ctx.publish();
  }
}

// The lease answered account_mismatch: the store stops before anything is listed, saved, or
// clipped. There is no run record, since the server would refuse that too.
async function stopForMismatch(ctx, deps) {
  const at = deps.now().toISOString();
  await deps.state.update((s) => ({
    ...s,
    running: null,
    live: null,
    needsOwner: 'account_mismatch',
    lastOutcome: { at, outcome: 'account_mismatch', detail: ownerMessage('account_mismatch', ctx.vendorName) },
    server: { ...s.server, reachable: true, message: null, checkedAt: at },
  }));
  if (deps.badge) deps.badge('account_mismatch');
  return { outcome: 'account_mismatch' };
}

// Lease, queue, steps, record, release. useAdapter(fn) gives fn the adapter: deps.withAdapter,
// or for a store whose tab is already open, the adapter in it.
async function leaseAndRun(ctx, deps, useAdapter) {
  const { startedAt } = ctx;
  let haveLease = false;
  try {
    const lease = await ctx.server.acquireLease(ctx.vendor, ctx.machine);
    haveLease = Boolean(lease);
    ctx.serverChecked = true;
  } catch (err) {
    if (err instanceof AccountMismatchError) return stopForMismatch(ctx, deps);
    if (err instanceof LeaseHeldError) {
      // Another machine is running. Skip: no tab, no calls to the store, no run record.
      const holder = err.lease && err.lease.machine ? err.lease.machine : 'another machine';
      await deps.state.update((s) => ({
        ...s,
        lastOutcome: { at: startedAt.toISOString(), outcome: 'skipped_lease', detail: `${holder} holds the run lease` },
      }));
      return { outcome: 'skipped_lease', holder };
    }
    ctx.serverChecked = true;
    ctx.markServerDown(err);
  }

  await ctx.publish(); // marks the run as going, and shows the server's state at once
  let record;
  try {
    if (haveLease) {
      await flushQueue(ctx, deps);
      await ctx.publish();
    }
    try {
      await useAdapter(async (adapter) => {
        ctx.useAdapter(adapter);
        try {
          await runSteps(ctx, deps);
        } finally {
          // The session tab was replaced or reopened mid-run (lib/session-tab.js): a note for the
          // record, not a failure, since the run carried on.
          const notes = adapter && typeof adapter.takeTabEvents === 'function' ? adapter.takeTabEvents() : [];
          for (const note of notes) ctx.addError('session', note);
        }
      });
    } catch (err) {
      ctx.fail('session', `could not use a ${ctx.site} tab: ${err && err.message ? err.message : err}`);
    }

    record = buildRecord(ctx, deps, deps.now());
    if (ctx.stopped === 'account_mismatch') {
      // The server refuses this store's data for the rest of the run: the record is not sent
      // or queued.
    } else if (!ctx.serverDown) {
      try {
        await ctx.server.postRun(record);
      } catch (err) {
        if (err instanceof AccountMismatchError) ctx.accountMismatch();
        else if (isRetryable(err)) ctx.markServerDown(err);
        else ctx.addError('server', `run record refused: ${err.message}`, { http_status: err.status });
        record = buildRecord(ctx, deps, deps.now());
        if (isRetryable(err)) await ctx.queueItems([withFingerprint({ type: 'run', record }, ctx)]);
      }
    } else {
      record = buildRecord(ctx, deps, deps.now());
      await ctx.queueItems([withFingerprint({ type: 'run', record }, ctx)]);
    }
  } finally {
    if (haveLease && !ctx.serverDown) {
      try {
        await ctx.server.releaseLease(ctx.vendor, ctx.machine);
      } catch {
        // The lease expires on its own after 30 minutes.
      }
    }
  }

  const queued = await deps.queue.size();
  const good = isGoodRun(record.status);
  const endedAtIso = record.ended_at;
  const needsOwner = OWNER_REASONS.includes(ctx.stopped) ? ctx.stopped : null;
  await deps.state.update((s) => ({
    ...s,
    running: null,
    live: null,
    lastRun: {
      startedAt: record.started_at,
      endedAt: endedAtIso,
      status: record.status,
      stopped: ctx.stopped,
      machine: ctx.machine,
      counts: { ...ctx.counts },
      ...(ctx.capacity ? { capacity: { ...ctx.capacity } } : {}),
      errors: record.errors.slice(-5).map((e) => ({ step: e.step, message: e.message })),
    },
    lastOutcome: { at: endedAtIso, outcome: record.status, detail: null },
    lastGoodRunAt: good ? endedAtIso : s.lastGoodRunAt,
    lastGoodMachine: good ? ctx.machine : s.lastGoodMachine,
    signedIn: ctx.session ? ctx.session.signedIn : s.signedIn,
    needsOwner,
    server: { reachable: !ctx.serverDown, message: ctx.serverReason, checkedAt: endedAtIso, queued },
    totals: {
      receipts_new: s.totals.receipts_new + ctx.counts.receipts_new,
      offers_clipped: s.totals.offers_clipped + ctx.counts.offers_clipped,
    },
    queueDropped: s.queueDropped + ctx.queueDropped,
  }));
  if (deps.badge) deps.badge(record.status);
  return { outcome: 'ran', status: record.status, stopped: ctx.stopped, record };
}

export async function performRun(deps) {
  const startedAt = deps.now();
  const missing = missingSettings(deps.settings);
  if (missing.length > 0) {
    await deps.state.update((s) => ({
      ...s,
      lastOutcome: { at: startedAt.toISOString(), outcome: 'not_configured', detail: `Set the ${missing.join(' and ')} in options` },
    }));
    return { outcome: 'not_configured' };
  }

  const descriptor = deps.descriptor || findVendor(deps.vendor);
  const ctx = createContext(deps, startedAt, descriptor);
  if (!descriptor || !descriptor.hasAccountId) return leaseAndRun(ctx, deps, deps.withAdapter);

  // The account fingerprint: the tab first, then the lease with the fingerprint on it.
  ctx.fingerprintRequired = true;
  let entered = false;
  let result;
  try {
    await deps.withAdapter(async (adapter) => {
      entered = true;
      const found =
        adapter && typeof adapter.accountId === 'function' && deps.salts
          ? await fingerprintFor(adapter, { vendor: ctx.vendor, salts: deps.salts })
          : { fingerprint: null, reason: 'the adapter cannot read the account ID' };
      ctx.fingerprint = found.fingerprint;
      ctx.fingerprintReason = found.reason;
      if (ctx.fingerprint) ctx.server = deps.server.withFingerprint(ctx.fingerprint);
      result = await leaseAndRun(ctx, deps, (fn) => fn(adapter));
    });
  } catch (err) {
    if (entered) throw err;
    // The tab could not be opened: record that as v1 does (lease, failed record, release).
    return leaseAndRun(ctx, deps, async () => {
      throw err;
    });
  }
  return result;
}

// The enabled stores that are due for this trigger, each judged by its own last good run, in
// registry order (Safeway first). stateFor(id): that store's lib/state.js instance.
export async function dueVendors({ settings, vendors = VENDORS, stateFor, trigger, nowMs }) {
  const due = [];
  for (const vendor of enabledVendors(settings, vendors)) {
    const state = await stateFor(vendor.id).read();
    if (shouldRunNow(trigger, { enabled: settings.enabled, lastGoodRunAt: state.lastGoodRunAt }, nowMs)) {
      due.push(vendor);
    }
  }
  return due;
}

// The vendor loop (v2 design 5.2): runs each given store one after another, in order. Each has
// its own lease, session tab, run record, state, and stop: one store signed out, challenged,
// mismatched, or crashed does not stop the others.
//
// deps: performRun's, except that vendors (registry entries, usually from dueVendors),
// stateFor(id), and withAdapterFor(vendor) take the place of vendor, state, and withAdapter.
// Returns [{ vendor, outcome, status?, stopped? }], one per store.
export async function runVendors(deps) {
  const results = [];
  for (const vendor of deps.vendors) {
    const state = deps.stateFor(vendor.id);
    try {
      const result = await performRun({
        settings: deps.settings,
        server: deps.server,
        queue: deps.queue,
        salts: deps.salts,
        now: deps.now,
        sleep: deps.sleep,
        random: deps.random,
        version: deps.version,
        steps: deps.steps,
        vendor: vendor.id,
        descriptor: vendor,
        accountLabel: vendorSettings(deps.settings, vendor).accountLabel,
        state,
        withAdapter: deps.withAdapterFor(vendor),
      });
      results.push({ vendor: vendor.id, outcome: result.outcome, status: result.status, stopped: result.stopped });
    } catch (err) {
      const detail = String(err && err.message ? err.message : err).slice(0, 200);
      try {
        await state.update((s) => ({
          ...s,
          running: null,
          live: null,
          lastOutcome: { at: deps.now().toISOString(), outcome: 'crashed', detail },
        }));
      } catch {
        // Nothing more to do for this store; the next one still runs.
      }
      results.push({ vendor: vendor.id, outcome: 'crashed', detail });
    }
  }
  return results;
}
