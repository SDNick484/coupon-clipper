// The steps of a run (design 5.4), in order. Each step is { name, needsServer, run(ctx) }.
// The runner (run.js) calls them one after another, skips a step that needs the server when
// the server is down, and turns a throw into a run error.
//
// To add a step (for example offers, clip, or prices in the offers and clipping issue), write
// one here and add it to DEFAULT_STEPS in the right place. A step records results on `ctx`:
//   ctx.counts.<name> += n        counts that go in the run record
//   ctx.addError(step, message)   an error that does not fail the run (clip errors, notes)
//   ctx.fail(step, message)       an error that marks the run failed
//   ctx.stop(reason)              ends the run after this step ('signed_out', 'session_error',
//                                 'challenge', 'account_mismatch')
//   ctx.emitClipEvents(events)    sends clip events, or queues them while the server is down
//   ctx.adapter, ctx.server       the vendor adapter and the server client (for a store with an
//                                 account fingerprint, a client that sends it)
//   ctx.site, ctx.vendorName      'safeway.com' and 'Safeway', for messages
//   ctx.pacing, ctx.clipAllowlist the adapter's (v2 design 5.1)
//   ctx.sleep, ctx.random         injected, so pacing is testable with a fake clock
//   ctx.offers                    the normalized offer list, set by the offers step for clip
//
// Nothing here knows a store: what differs between stores comes from the adapter.

import {
  DEFAULT_PACING,
  MAX_ERROR_MESSAGE,
  MAX_OFFERS_PER_SNAPSHOT,
  MAX_RECEIPTS_PER_REQUEST,
  OFFERS_BODY_BUDGET_BYTES,
  RECEIPTS_BODY_BUDGET_BYTES,
} from './constants.js';
import { pause } from './pacing.js';
import { ServerHttpError, ServerUnreachableError } from './server-client.js';
import { findVendor } from '../vendors/index.js';

function describe(err) {
  return err && err.message ? err.message : String(err);
}

// A bot check, from any adapter: its errors carry `challenge: true` (the adapter's
// isChallenge decides). A challenge is never answered or retried.
export function isChallengeError(err) {
  return Boolean(err && err.challenge === true);
}

function pacingOf(ctx) {
  return ctx.pacing || DEFAULT_PACING;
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
      ctx.fail('session', `session check failed: ${describe(err)}`, { http_status: err.status });
      // A bot check is never answered or retried; the owner is told to look at the site.
      ctx.stop(isChallengeError(err) ? 'challenge' : 'session_error');
      return;
    }
    ctx.session = session;
    if (!session.signedIn) {
      ctx.addError('session', `signed out of ${ctx.site || ctx.vendor}`);
      ctx.stop('signed_out');
      return;
    }
    // A store with an account fingerprint saves and clips nothing without one (v2 design 5.2).
    if (ctx.fingerprintRequired && !ctx.fingerprint) {
      ctx.fail(
        'session',
        `no account fingerprint (${ctx.fingerprintReason || 'unknown reason'}), so nothing was saved or clipped at ${ctx.vendorName}`,
      );
      ctx.stop('session_error');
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

// A challenge (the adapter's isChallenge, for Safeway HTML where JSON was expected) is never
// answered or retried: the run stops at the first one, from any call to the store, so no further
// call is made into it.
function stopForChallenge(ctx, where) {
  ctx.fail('receipts', `${where}: stopping the run, the page needs attention (a challenge is never answered)`);
  ctx.stop('challenge');
}

// 2. Receipts: list them, fetch detail only for IDs the server does not know, push the new ones.
// Stop rule: 5 detail failures in a row end the step; a challenge on any call to the store ends the
// whole run at once (receipts fetched before it are still pushed, that is the server's call).
export const receiptsStep = {
  name: 'receipts',
  needsServer: true,
  async run(ctx) {
    const known = new Set(await ctx.server.knownReceiptIds(ctx.vendor));
    const pacing = pacingOf(ctx);
    // A store that caps receipt details per run (Target's backfill, v2 design 5.4) gets the
    // known IDs and the cap, so it can stop paging once it has enough new ones.
    const cap = Number.isInteger(pacing.maxReceiptDetails) && pacing.maxReceiptDetails > 0 ? pacing.maxReceiptDetails : null;
    let headers;
    try {
      headers = await ctx.adapter.listReceipts({ known, limit: cap });
    } catch (err) {
      ctx.fail('receipts', `listing receipts failed: ${describe(err)}`, { http_status: err.status });
      if (isChallengeError(err)) stopForChallenge(ctx, 'listing receipts');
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

    // Newest first (the adapter's order), at most `cap` details per run; the rest wait for a
    // later run, until the history is caught up.
    if (cap !== null && wanted.length > cap) wanted.length = cap;

    const fetched = [];
    let consecutive = 0;
    let challenged = false;
    for (const [index, id] of wanted.entries()) {
      if (index > 0) await pause(ctx, pacing.detailPauseMs);
      try {
        fetched.push(await ctx.adapter.getReceipt(id));
        consecutive = 0;
      } catch (err) {
        consecutive += 1;
        ctx.fail('receipts', `receipt ${id}: ${describe(err)}`, { http_status: err.status });
        if (isChallengeError(err)) {
          challenged = true;
          break;
        }
        if (consecutive >= pacing.consecutiveFailureStop) {
          ctx.fail('receipts', `stopped after ${pacing.consecutiveFailureStop} failures in a row`);
          break;
        }
      }
    }

    if (challenged) stopForChallenge(ctx, 'fetching receipt detail');
    for (const batch of batchReceipts(fetched)) await pushBatch(ctx, batch);
  },
};

// 3. Offers: list the whole gallery and push it as one snapshot. Price-type offers in it become
// price observations on the server (design 5.4 step 5, see the comment in the push below). The server expires stored
// offers missing from a snapshot, so it is never split across requests, and an empty or
// failed listing is never pushed. Listing needs only the store, so with the server down the
// list is still taken for the clip step and only the push is skipped.
export const offersStep = {
  name: 'offers',
  needsServer: false,
  async run(ctx) {
    let offers;
    try {
      offers = await ctx.adapter.listOffers();
    } catch (err) {
      // A store whose offers are not built yet (Target before #43) has nothing to list or clip:
      // that is not a failure, so its history runs come out ok.
      if (err && err.notImplemented === true) return;
      ctx.fail('offers', `listing offers failed: ${describe(err)}`, { http_status: err.status });
      return;
    }
    const warnings = ctx.adapter.takeWarnings ? ctx.adapter.takeWarnings() : [];
    for (const warning of warnings) ctx.addError('offers', `offer left out: ${warning}`);
    ctx.offers = offers;
    ctx.counts.offers_seen = offers.length;

    if (offers.length === 0) {
      ctx.fail('offers', 'the offer list was empty, so no snapshot was pushed');
      return;
    }
    if (ctx.serverDown) return;
    if (offers.length > MAX_OFFERS_PER_SNAPSHOT || byteLength({ vendor: ctx.vendor, offers }) > OFFERS_BODY_BUDGET_BYTES) {
      ctx.fail('offers', `the offer snapshot (${offers.length} offers) is over the server's limits, so it was not pushed`);
      return;
    }
    try {
      const result = await ctx.server.postOffers(ctx.vendor, offers);
      // The server ties price-type offers (PD/BASE) to products and records them as price
      // observations (server/coupon_clipper/offer_prices.py), at most once a day per offer, so
      // there is no separate prices request to make. It reports how many it recorded.
      if (result && Number.isInteger(result.prices_observed) && result.prices_observed > 0) {
        ctx.counts.prices_observed += result.prices_observed;
      }
    } catch (err) {
      if (err instanceof ServerUnreachableError) {
        ctx.markServerDown(err);
        return;
      }
      throw err; // the runner records a server refusal; ctx.offers is set, so clipping goes on
    }
  },
};

// A store's clip allowlist from the registry; empty (nothing clipped) for an unknown store.
export function clipAllowlistFor(vendor) {
  const found = findVendor(vendor);
  return found && Array.isArray(found.clipAllowlist) ? found.clipAllowlist : [];
}

// The offers the clip step may clip: unclipped, not yet ended, on the vendor's allowlist. Every
// other program is recorded by the offers step and never clipped. allowlist: the adapter's
// clipAllowlist, or a vendor id to look it up in the registry.
export function clipTargets(offers, allowlist, nowMs) {
  const allowed = new Set(Array.isArray(allowlist) ? allowlist : clipAllowlistFor(allowlist));
  const seen = new Set();
  return (offers || []).filter((offer) => {
    if (!offer || offer.status !== 'unclipped' || !allowed.has(offer.program)) return false;
    if (offer.ends_at && Date.parse(offer.ends_at) <= nowMs) return false;
    if (seen.has(offer.offer_id)) return false;
    seen.add(offer.offer_id);
    return true;
  });
}

async function clipOne(ctx, offer) {
  try {
    const result = await ctx.adapter.clip(offer);
    return result && typeof result === 'object' ? result : { ok: false, error: 'the adapter gave no result' };
  } catch (err) {
    return { ok: false, error: describe(err), httpStatus: err && err.status };
  }
}

function validStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

// 4. Clip (design 5.4 step 4). Pacing: a random 0.3 to 0.8 s before each clip, and a random
// 15 to 25 s pause after every 12. Stop rule: 5 failures in a row end clipping, each recorded
// with its HTTP status and message; a challenge, a lost session, or missing site headers end
// it at once. Already clipped counts as success. No clip budget. Clip events go to the server
// after every 12 clips and at the end (queued offline while it is down).
export const clipStep = {
  name: 'clip',
  needsServer: false,
  async run(ctx) {
    if (!Array.isArray(ctx.offers)) return; // the offer list failed: nothing to clip
    const pacing = pacingOf(ctx);
    const allowlist = Array.isArray(ctx.clipAllowlist) ? ctx.clipAllowlist : ctx.vendor;
    const targets = clipTargets(ctx.offers, allowlist, ctx.now().getTime());
    let pending = [];
    const flush = async () => {
      if (pending.length === 0) return;
      const events = pending;
      pending = [];
      await ctx.emitClipEvents(events);
    };

    let consecutive = 0;
    for (const [index, offer] of targets.entries()) {
      if (index > 0 && index % pacing.clipBatchSize === 0) {
        await flush();
        if (ctx.stopped) break; // the server refused this store's events (account_mismatch)
        await pause(ctx, pacing.clipBatchPauseMs);
      }
      await pause(ctx, pacing.clipPauseMs);
      const result = await clipOne(ctx, offer);
      const clipped_at = ctx.now().toISOString();
      if (result.ok) {
        consecutive = 0;
        ctx.counts.offers_clipped += 1;
        pending.push({ offer_id: offer.offer_id, clipped_at, result: 'ok' });
        continue;
      }

      consecutive += 1;
      ctx.counts.clip_failures += 1;
      const message = String(result.error || 'clip failed').slice(0, MAX_ERROR_MESSAGE);
      const http_status = validStatus(result.httpStatus);
      const event = { offer_id: offer.offer_id, clipped_at, result: 'error', error: message };
      if (http_status) event.http_status = http_status;
      pending.push(event);
      ctx.addError('clip', `offer ${offer.offer_id}: ${message}`, { http_status, offer_id: offer.offer_id });
      if (result.stop) {
        ctx.addError('clip', 'stopped clipping: the page needs attention (see the error before this one)');
        break;
      }
      if (consecutive >= pacing.consecutiveFailureStop) {
        ctx.addError(
          'clip',
          `stopped clipping after ${pacing.consecutiveFailureStop} failures in a row (possible cap or throttling)`,
        );
        break;
      }
    }
    await flush();
  },
};

// Prices (design 5.4 step 5): there is no separate step. getPrices (a store price lookup) is a
// stub because no working lookup exists, and the price-type offers in the snapshot are turned
// into price observations by the server when the offers step pushes it.
export const DEFAULT_STEPS = [sessionStep, receiptsStep, offersStep, clipStep];
