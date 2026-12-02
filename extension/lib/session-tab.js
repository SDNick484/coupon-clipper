// The Safeway session tab (design 5.4).
//
// Safeway's calls only work from a safeway.com page, so a run opens an inactive tab, lets the
// page refresh its own session from the owner's cookies, and runs the vendor's calls in that
// page. If the owner already has a safeway.com tab, it is used and left open. A tab this
// module opened is always closed again. It never focuses a tab or a window: tabs are created
// with active: false and no call here touches window focus.
//
// The tab it opens is the coupons page, because that page's own offer call is where the
// extension sees the site's fixed request headers (lib/site-headers.js).

import { SAFEWAY_ORIGIN, SAFEWAY_SESSION_URL, SESSION_SETTLE_MS, TAB_LOAD_TIMEOUT_MS } from './constants.js';

function waitForLoad(chromeApi, tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const done = (fn, value) => {
      clearTimeout(timer);
      chromeApi.tabs.onUpdated.removeListener(listener);
      fn(value);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') done(resolve);
    };
    const timer = setTimeout(
      () => done(reject, new Error('the safeway.com tab did not finish loading')),
      timeoutMs,
    );
    chromeApi.tabs.onUpdated.addListener(listener);
    // The tab may have finished before the listener was attached.
    chromeApi.tabs.get(tabId).then(
      (tab) => {
        if (tab && tab.status === 'complete') done(resolve);
      },
      (err) => done(reject, err),
    );
  });
}

// Calls fn(exec), where exec(func, args) runs func in the tab's page (main world) and returns
// its result. The tab is closed afterwards if this call opened it.
export async function withSafewayTab(
  chromeApi,
  fn,
  { settleMs = SESSION_SETTLE_MS, loadTimeoutMs = TAB_LOAD_TIMEOUT_MS, sleep } = {},
) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const existing = await chromeApi.tabs.query({ url: `${SAFEWAY_ORIGIN}/*` });
  let tab = existing.find((t) => !t.discarded && t.status === 'complete') || existing[0];
  let opened = false;
  if (!tab) {
    tab = await chromeApi.tabs.create({ url: SAFEWAY_SESSION_URL, active: false });
    opened = true;
    await waitForLoad(chromeApi, tab.id, loadTimeoutMs);
    await wait(settleMs);
  } else if (tab.discarded || tab.status !== 'complete') {
    if (tab.discarded) await chromeApi.tabs.reload(tab.id);
    await waitForLoad(chromeApi, tab.id, loadTimeoutMs);
  }
  const tabId = tab.id;
  const exec = async (func, args) => {
    const frames = await chromeApi.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func,
      args,
    });
    return frames && frames[0] ? frames[0].result : undefined;
  };
  try {
    return await fn(exec);
  } finally {
    if (opened) {
      try {
        await chromeApi.tabs.remove(tabId);
      } catch {
        // The owner closed it already.
      }
    }
  }
}
