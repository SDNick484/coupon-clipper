// The popup (design 5.5, v2 design 5.6): the server and queue, then one row per enabled store
// with its last good run, signed-in state, counts, last errors, and anything that needs the
// owner, and "Run now". The content comes from popup-view.js; everything is rendered with
// textContent. Nothing from storage is treated as HTML.

import { createQueue } from '../lib/queue.js';
import { loadSettings } from '../lib/settings.js';
import { createState, stateKeyFor } from '../lib/state.js';
import { createStore } from '../lib/store.js';
import { VENDORS } from '../vendors/index.js';
import { popupView } from './popup-view.js';

const store = createStore(chrome.storage.local);
const queue = createQueue(store);

function el(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function facts(list) {
  const dl = el('dl', '');
  for (const f of list) dl.append(el('dt', f.label), el('dd', f.value, f.warn ? 'warn' : undefined));
  return dl;
}

async function render() {
  const [settings, queued] = await Promise.all([loadSettings(store), queue.size()]);
  const states = {};
  for (const vendor of VENDORS) states[vendor.id] = await createState(store, stateKeyFor(vendor.id)).read();
  const view = popupView({
    settings,
    vendors: VENDORS,
    states,
    queued,
    when: (iso) => new Date(iso).toLocaleString(),
  });

  const banner = document.getElementById('banner');
  banner.replaceChildren(...view.banners.map((b) => el('p', b.text, b.warn ? 'warn' : undefined)));
  document.getElementById('facts').replaceChildren(...facts(view.facts).childNodes);

  const vendors = document.getElementById('vendors');
  vendors.replaceChildren();
  for (const row of view.rows) {
    const section = el('section', '');
    section.append(el('h2', row.title));
    for (const note of row.notes) section.append(el('p', note.text, note.warn ? 'warn' : undefined));
    section.append(facts(row.facts));
    if (row.errors.items.length > 0) {
      section.append(el('strong', row.errors.heading));
      const list = el('ul', '', 'errors');
      for (const item of row.errors.items) list.append(el('li', item));
      section.append(list);
    }
    vendors.append(section);
  }
  document.getElementById('run').disabled = view.running;
}

document.getElementById('run').addEventListener('click', async () => {
  document.getElementById('run').disabled = true;
  await chrome.runtime.sendMessage({ type: 'run-now' });
  await render();
});
document.getElementById('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
chrome.storage.onChanged.addListener(() => void render());
void render();
