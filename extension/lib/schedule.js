// When a trigger should actually start a run (design 5.4).

import { ALARM_MIN_GAP_MS, RUN_INTERVAL_MS } from './constants.js';

// trigger: 'manual' (popup button), 'startup' (browser start-up), or 'alarm'.
// Manual always runs. Start-up runs when the last good run was more than 6 hours ago (or there
// was none). An alarm runs when the last good run is older than ALARM_MIN_GAP_MS. Automatic
// triggers do nothing while the "enabled" option is off.
export function shouldRunNow(trigger, { enabled, lastGoodRunAt }, nowMs) {
  if (trigger === 'manual') return true;
  if (!enabled) return false;
  const last = lastGoodRunAt ? Date.parse(lastGoodRunAt) : Number.NaN;
  if (Number.isNaN(last)) return true;
  const age = nowMs - last;
  if (trigger === 'startup') return age > RUN_INTERVAL_MS;
  if (trigger === 'alarm') return age > ALARM_MIN_GAP_MS;
  return false;
}
