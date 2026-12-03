// The popup (design 5.5): last good run, signed-in state, counts, last errors, "Run now".
// Everything is rendered with textContent. Nothing from storage is treated as HTML.

import { createQueue } from '../lib/queue.js';
import { createState, progressView } from '../lib/state.js';
import { createStore } from '../lib/store.js';
import { loadSettings } from '../lib/settings.js';

const store = createStore(chrome.storage.local);
const state = createState(store);
const queue = createQueue(store);

function el(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function when(iso) {
  return iso ? new Date(iso).toLocaleString() : 'never';
}

function row(facts, label, value, className) {
  facts.append(el('dt', label), el('dd', value, className));
}

async function render() {
  const [s, settings, queued] = await Promise.all([state.read(), loadSettings(store), queue.size()]);
  const banner = document.getElementById('banner');
  const facts = document.getElementById('facts');
  const errors = document.getElementById('errors');
  banner.replaceChildren();
  facts.replaceChildren();
  errors.replaceChildren();

  const view = progressView(s);
  if (s.running) {
    const step = view.lastStep ? `, finished: ${view.lastStep}` : '';
    banner.append(el('p', `Running since ${when(s.running)}${step}`));
  }
  if (!settings.enabled) banner.append(el('p', 'Automatic runs are off (Options).', 'warn'));
  if (s.lastOutcome && ['not_configured', 'skipped_lease', 'crashed'].includes(s.lastOutcome.outcome)) {
    banner.append(el('p', `${when(s.lastOutcome.at)}: ${s.lastOutcome.detail}`, 'warn'));
  }

  const good = s.lastGoodRunAt ? `${when(s.lastGoodRunAt)} (${s.lastGoodMachine})` : 'never';
  row(facts, 'Last good run', good);
  row(
    facts,
    'Safeway',
    s.signedIn === null ? 'unknown' : s.signedIn ? 'signed in' : 'signed out: sign in on safeway.com',
    s.signedIn === false ? 'warn' : undefined,
  );
  const reachable = s.server.reachable;
  row(
    facts,
    'Server',
    reachable === null ? 'not contacted yet' : reachable ? 'reachable' : 'server unreachable',
    reachable === false ? 'warn' : undefined,
  );
  if (queued > 0 || s.queueDropped > 0) {
    row(facts, 'Queued', `${queued} waiting${s.queueDropped ? `, ${s.queueDropped} dropped by the cap` : ''}`);
  }
  // While a run is going these are its counts so far; the totals only include finished runs.
  const counts = view.counts;
  const scope = view.inProgress ? 'so far' : 'this run';
  row(facts, 'New receipts', counts ? `${counts.receipts_new} (${s.totals.receipts_new} total)` : '0');
  row(facts, 'Offers seen', counts ? String(counts.offers_seen) : '0');
  row(
    facts,
    'Clipped',
    counts ? `${counts.offers_clipped} ${scope} (${s.totals.offers_clipped} total)` : '0',
  );
  if (counts && counts.clip_failures > 0) {
    row(facts, 'Clip failures', `${counts.clip_failures} ${scope}`, 'warn');
  }
  if (s.lastRun) row(facts, 'Last run', `${s.lastRun.status}, ${when(s.lastRun.endedAt)}`);

  if (view.errors.length > 0) {
    errors.append(el('strong', view.inProgress ? 'Errors so far' : 'Last errors'));
    const list = el('ul', '', 'errors');
    for (const e of view.errors) list.append(el('li', `${e.step}: ${e.message}`));
    errors.append(list);
  }
  document.getElementById('run').disabled = Boolean(s.running);
}

document.getElementById('run').addEventListener('click', async () => {
  document.getElementById('run').disabled = true;
  await chrome.runtime.sendMessage({ type: 'run-now' });
  await render();
});
document.getElementById('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
chrome.storage.onChanged.addListener(() => void render());
void render();
