// The steps of a run (design 5.4), in order. Each step is { name, needsServer, run(ctx) }.
// The runner (run.js) calls them one after another, skips a step that needs the server when
// the server is down, and turns a throw into a run error.
//
// To add a step (for example offers, clip, or prices in the offers and clipping issue), write
// one here and add it to DEFAULT_STEPS in the right place. A step records results on `ctx`:
//   ctx.counts.<name> += n        counts that go in the run record
//   ctx.addError(step, message)   an error that does not fail the run (clip errors, notes)
//   ctx.fail(step, message)       an error that marks the run failed
//   ctx.stop(reason)              ends the run after this step ('signed_out', 'session_error')
//   ctx.emitClipEvents(events)    sends clip events, or queues them while the server is down
//   ctx.adapter, ctx.server       the vendor adapter and the server client
//   ctx.sleep, ctx.random         injected, so pacing is testable with a fake clock

import { CONSECUTIVE_FAILURE_STOP, DETAIL_PAUSE_MS, MAX_RECEIPTS_PER_REQUEST, RECEIPTS_BODY_BUDGET_BYTES } from './constants.js';
import { pause } from './pacing.js';
import { ServerHttpError } from './server-client.js';

function describe(err) {
  return err && err.message ? err.message : String(err);
}

// 1. Session. Never signs in, enters credentials, or answers a challenge.
export const sessionStep = {
  name: 'session',
  needsServer: false,
  async run(ctx) {
    let session;
    try {
      session = await ctx.adapter.checkSession();
    } catch (err) {
      ctx.fail('session', `session check failed: ${describe(err)}`);
      ctx.stop('session_error');
      return;
    }
    ctx.session = session;
    if (!session.signedIn) {
      ctx.addError('session', 'signed out of safeway.com');
      ctx.stop('signed_out');
    }
  },
};

function byteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

// Groups receipts into requests of at most 100 receipts and RECEIPTS_BODY_BUDGET_BYTES.
export function batchReceipts(receipts) {
  const batches = [];
  let current = [];
  let bytes = 0;
  for (const receipt of receipts) {
    const size = byteLength(receipt) + 1;
    if (current.length > 0 && (current.length >= MAX_RECEIPTS_PER_REQUEST || bytes + size > RECEIPTS_BODY_BUDGET_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(receipt);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function pushBatch(ctx, batch) {
  try {
    const result = await ctx.server.postReceipts(ctx.vendor, batch);
    ctx.counts.receipts_new += result && Number.isInteger(result.receipts_new) ? result.receipts_new : 0;
  } catch (err) {
    // The server takes a request whole or not at all, so one refused receipt would block the
    // rest. Retry a refused batch one receipt at a time to isolate it.
    if (err instanceof ServerHttpError && err.status === 400 && batch.length > 1) {
      for (const receipt of batch) await pushBatch(ctx, [receipt]);
      return;
    }
    if (err instanceof ServerHttpError && err.status === 400) {
      ctx.fail('receipts', `server refused receipt ${batch[0].receipt_id}: ${describe(err)}`, { http_status: 400 });
      return;
    }
    throw err;
  }
}

// 2. Receipts: list them, fetch detail only for IDs the server does not know, push the new ones.
export const receiptsStep = {
  name: 'receipts',
  needsServer: true,
  async run(ctx) {
    const known = new Set(await ctx.server.knownReceiptIds(ctx.vendor));
    let headers;
    try {
      headers = await ctx.adapter.listReceipts();
    } catch (err) {
      ctx.fail('receipts', `listing receipts failed: ${describe(err)}`, { http_status: err.status });
      return;
    }
    const warnings = ctx.adapter.takeWarnings ? ctx.adapter.takeWarnings() : [];
    for (const warning of warnings) ctx.fail('receipts', warning);

    const seen = new Set();
    const wanted = [];
    for (const header of headers) {
      if (known.has(header.receipt_id) || seen.has(header.receipt_id)) continue;
      seen.add(header.receipt_id);
      wanted.push(header.receipt_id);
    }

    const fetched = [];
    let consecutive = 0;
    for (const [index, id] of wanted.entries()) {
      if (index > 0) await pause(ctx, DETAIL_PAUSE_MS);
      try {
        fetched.push(await ctx.adapter.getReceipt(id));
        consecutive = 0;
      } catch (err) {
        consecutive += 1;
        ctx.fail('receipts', `receipt ${id}: ${describe(err)}`, { http_status: err.status });
        if (consecutive >= CONSECUTIVE_FAILURE_STOP) {
          ctx.fail('receipts', `stopped after ${CONSECUTIVE_FAILURE_STOP} failures in a row`);
          break;
        }
      }
    }

    for (const batch of batchReceipts(fetched)) await pushBatch(ctx, batch);
  },
};

// Offers, clip, and prices go here (issue #8; prices are not in v1):
//   offersStep: list all offers and push the snapshot (server.postOffers).
//   clipStep:   clip unclipped allowlisted offers with pacing and the stop rule, then
//               ctx.emitClipEvents(...). Clipping needs only Safeway, so needsServer is false.
//   pricesStep: skipped in v1 (getPrices is a stub).
export const DEFAULT_STEPS = [sessionStep, receiptsStep];
