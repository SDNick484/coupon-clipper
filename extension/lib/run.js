// One run (design 5.4): claim the lease, flush the offline queue, run the steps inside the
// session tab, push the run record, release the lease. Everything outside the extension is
// injected (deps), so the whole thing is testable with Node's built-in runner and stubs.
//
// deps:
//   settings         { serverUrl, machine, ... } from options
//   server           the server client (lib/server-client.js)
//   queue, state     lib/queue.js and lib/state.js instances
//   withAdapter(fn)  opens the session tab, calls fn(adapter), closes the tab (lib/session-tab.js)
//   now(), sleep(ms), random()   clock, injected for tests
//   version          the extension version, for the run record
//   vendor           'safeway'
//   steps            defaults to DEFAULT_STEPS
//   badge(status)    optional, sets the toolbar badge

import { CLIP_EVENTS_PER_REQUEST, MAX_ERROR_MESSAGE, MAX_RUN_ERRORS } from './constants.js';
import { missingSettings } from './settings.js';
import { LeaseHeldError, ServerHttpError, ServerUnreachableError } from './server-client.js';
import { DEFAULT_STEPS } from './steps.js';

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

function createContext(deps, startedAt) {
  const { settings, server, queue, vendor } = deps;
  const ctx = {
    vendor,
    machine: settings.machine,
    server,
    adapter: null,
    session: null,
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
        const chunk = events.slice(i, i + CLIP_EVENTS_PER_REQUEST);
        if (!ctx.serverDown) {
          try {
            await server.postClipEvents(vendor, ctx.machine, chunk);
            continue;
          } catch (err) {
            if (!isRetryable(err)) {
              ctx.fail('server', `clip events refused: ${err.message}`, { http_status: err.status });
              continue;
            }
            ctx.markServerDown(err);
          }
        }
        await ctx.queueItems(chunk.map((event) => ({ type: 'clip_event', vendor, machine: ctx.machine, event })));
      }
      await ctx.publish();
    },
  };
  return ctx;
}

// Sends what an earlier run queued, in order. Stops at the first retryable problem. An item the
// server refuses outright (a 400) can never succeed, so it is dropped and noted.
async function flushQueue(ctx, deps) {
  const items = await deps.queue.items();
  let at = 0;
  while (at < items.length) {
    const item = items[at];
    let count = 1;
    try {
      if (item.type === 'clip_event') {
        const batch = [item];
        while (at + batch.length < items.length && batch.length < CLIP_EVENTS_PER_REQUEST) {
          const next = items[at + batch.length];
          if (next.type !== 'clip_event' || next.vendor !== item.vendor || next.machine !== item.machine) break;
          batch.push(next);
        }
        count = batch.length;
        await ctx.server.postClipEvents(item.vendor, item.machine, batch.map((b) => b.event));
      } else {
        await ctx.server.postRun(item.record);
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
  return {
    vendor: ctx.vendor,
    machine: ctx.machine,
    extension_version: deps.version,
    started_at: ctx.startedAt.toISOString(),
    ended_at: endedAt.toISOString(),
    status,
    ...ctx.counts,
    errors: ctx.errors.slice(0, MAX_RUN_ERRORS),
  };
}

async function runSteps(ctx, deps) {
  for (const step of deps.steps || DEFAULT_STEPS) {
    if (ctx.stopped) break;
    if (step.needsServer && ctx.serverDown) continue;
    try {
      await step.run(ctx);
    } catch (err) {
      if (err instanceof ServerUnreachableError) ctx.markServerDown(err);
      else if (err instanceof ServerHttpError) ctx.fail('server', `${step.name}: ${err.message}`, { http_status: err.status });
      else ctx.fail(step.name, `${step.name} step failed: ${err && err.message ? err.message : err}`);
    }
    ctx.lastStep = step.name;
    await ctx.publish();
  }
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

  const ctx = createContext(deps, startedAt);
  let haveLease = false;
  try {
    const lease = await deps.server.acquireLease(ctx.vendor, ctx.machine);
    haveLease = Boolean(lease);
    ctx.serverChecked = true;
  } catch (err) {
    if (err instanceof LeaseHeldError) {
      // Another machine is running. Skip: no tab, no Safeway calls, no run record.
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
      await deps.withAdapter(async (adapter) => {
        ctx.adapter = adapter;
        await runSteps(ctx, deps);
      });
    } catch (err) {
      ctx.fail('session', `could not use a safeway.com tab: ${err && err.message ? err.message : err}`);
    }

    record = buildRecord(ctx, deps, deps.now());
    if (!ctx.serverDown) {
      try {
        await deps.server.postRun(record);
      } catch (err) {
        if (isRetryable(err)) ctx.markServerDown(err);
        else ctx.addError('server', `run record refused: ${err.message}`, { http_status: err.status });
        record = buildRecord(ctx, deps, deps.now());
        if (isRetryable(err)) await ctx.queueItems([{ type: 'run', record }]);
      }
    } else {
      record = buildRecord(ctx, deps, deps.now());
      await ctx.queueItems([{ type: 'run', record }]);
    }
  } finally {
    if (haveLease && !ctx.serverDown) {
      try {
        await deps.server.releaseLease(ctx.vendor, ctx.machine);
      } catch {
        // The lease expires on its own after 30 minutes.
      }
    }
  }

  const queued = await deps.queue.size();
  const good = isGoodRun(record.status);
  const endedAtIso = record.ended_at;
  await deps.state.update((s) => ({
    ...s,
    running: null,
    live: null,
    lastRun: {
      startedAt: record.started_at,
      endedAt: endedAtIso,
      status: record.status,
      machine: ctx.machine,
      counts: { ...ctx.counts },
      errors: record.errors.slice(-5).map((e) => ({ step: e.step, message: e.message })),
    },
    lastOutcome: { at: endedAtIso, outcome: record.status, detail: null },
    lastGoodRunAt: good ? endedAtIso : s.lastGoodRunAt,
    lastGoodMachine: good ? ctx.machine : s.lastGoodMachine,
    signedIn: ctx.session ? ctx.session.signedIn : s.signedIn,
    server: { reachable: !ctx.serverDown, message: ctx.serverReason, checkedAt: endedAtIso, queued },
    totals: {
      receipts_new: s.totals.receipts_new + ctx.counts.receipts_new,
      offers_clipped: s.totals.offers_clipped + ctx.counts.offers_clipped,
    },
    queueDropped: s.queueDropped + ctx.queueDropped,
  }));
  if (deps.badge) deps.badge(record.status);
  return { outcome: 'ran', status: record.status, record };
}
