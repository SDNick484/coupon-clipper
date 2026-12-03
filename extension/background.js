// The service worker. Wires chrome.alarms, browser start-up, and the popup's "Run now" button
// to performRun (lib/run.js). All listeners are registered at the top level, as MV3 requires.

import {
  ALARM_RUN,
  ALARM_STARTUP,
  RUN_PERIOD_MINUTES,
  SITE_HEADERS_WAIT_MS,
  VENDOR_SAFEWAY,
} from './lib/constants.js';
import { createQueue } from './lib/queue.js';
import { performRun } from './lib/run.js';
import { shouldRunNow } from './lib/schedule.js';
import { createServerClient } from './lib/server-client.js';
import { withSafewayTab } from './lib/session-tab.js';
import { loadSettings, missingSettings, serverOriginPattern } from './lib/settings.js';
import { SITE_HEADER_URLS, createSiteHeaderCapture } from './lib/site-headers.js';
import { createState } from './lib/state.js';
import { createStore } from './lib/store.js';
import { createSafewayAdapter } from './vendors/safeway.js';

const store = createStore(chrome.storage.local);
const state = createState(store);
const queue = createQueue(store);
// Safeway's fixed site headers, seen in the page's own requests. Observe only: nothing is
// blocked or changed. Kept in chrome.storage.session (memory only) so a restarted worker has them.
const siteHeaders = createSiteHeaderCapture({ store: createStore(chrome.storage.session) });
let running = false;

function setBadge(status) {
  let text = '';
  let title = 'Coupon Clipper';
  if (status === 'signed_out') {
    text = '!';
    title = 'Coupon Clipper: signed out of safeway.com';
  } else if (status === 'failed' || status === 'clip_errors') {
    text = 'ERR';
    title = 'Coupon Clipper: the last run had errors';
  }
  chrome.action.setBadgeText({ text });
  if (text) chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
  chrome.action.setTitle({ title });
}

async function ensureAlarm() {
  if (!(await chrome.alarms.get(ALARM_RUN))) {
    chrome.alarms.create(ALARM_RUN, { delayInMinutes: 5, periodInMinutes: RUN_PERIOD_MINUTES });
  }
}

async function recordOutcome(outcome, detail) {
  await state.update((s) => ({
    ...s,
    lastOutcome: { at: new Date().toISOString(), outcome, detail },
  }));
}

async function startRun(trigger) {
  if (running) return { started: false, reason: 'a run is already going' };
  const settings = await loadSettings(store);
  const current = await state.read();
  const due = shouldRunNow(
    trigger,
    { enabled: settings.enabled, lastGoodRunAt: current.lastGoodRunAt },
    Date.now(),
  );
  if (!due) return { started: false, reason: 'not due' };
  running = true;
  try {
    if (missingSettings(settings).length === 0) {
      const granted = await chrome.permissions.contains({
        origins: [serverOriginPattern(settings.serverUrl)],
      });
      if (!granted) {
        await recordOutcome('not_configured', 'Grant access to the server in options');
        return { started: false, reason: 'server access not granted' };
      }
    }
    await performRun({
      settings,
      vendor: VENDOR_SAFEWAY,
      server: createServerClient({
        baseUrl: settings.serverUrl,
        accessClientId: settings.accessClientId,
        accessClientSecret: settings.accessClientSecret,
      }),
      queue,
      state,
      withAdapter: (fn) =>
        withSafewayTab(chrome, (exec) =>
          fn(
            createSafewayAdapter({
              exec,
              siteHeaders: () => siteHeaders.get({ waitMs: SITE_HEADERS_WAIT_MS }),
            }),
          ),
        ),
      now: () => new Date(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      random: Math.random,
      version: chrome.runtime.getManifest().version,
      badge: setBadge,
    });
    return { started: true };
  } catch (err) {
    console.error('coupon-clipper: run crashed', err);
    await state.update((s) => ({ ...s, running: null, live: null }));
    await recordOutcome('crashed', String(err && err.message ? err.message : err).slice(0, 200));
    return { started: false, reason: 'the run crashed' };
  } finally {
    running = false;
  }
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    siteHeaders.observe(details);
  },
  { urls: SITE_HEADER_URLS },
  ['requestHeaders'],
);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_RUN) void startRun('alarm');
  else if (alarm.name === ALARM_STARTUP) void startRun('startup');
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  chrome.alarms.create(ALARM_STARTUP, { delayInMinutes: 1 });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || message.type !== 'run-now') return false;
  startRun('manual').then(sendResponse);
  return true;
});

// Every time the worker starts: make sure the periodic alarm exists, drop a "running" mark left
// by a worker that was killed mid-run, and restore the badge (it does not survive a restart).
void ensureAlarm();
void state
  .update((s) => ({ ...s, running: null, live: null }))
  .then((s) => setBadge(s.lastRun ? s.lastRun.status : null));
