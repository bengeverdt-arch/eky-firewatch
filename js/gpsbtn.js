// ── GPS toggle shared by the Weather page and the Fires page ──
// One location rule for the whole site (both pages share localStorage):
//   saved pin (fwManualLoc)  →  else GPS if turned on (fwGps !== 'off')  →  else London default
// Turning GPS ON clears the saved pin (same as the old "⊕ GPS" button). Turning it OFF keeps the
// pin if there is one, otherwise falls back to London.

const KEY = 'fwGps';
export function gpsPrefOn() {
  try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; }
}
export function setGpsPref(on) {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* ignore */ }
}
export function hasSavedPin() {
  try {
    const s = JSON.parse(localStorage.getItem('fwManualLoc') || 'null');
    return !!(s && typeof s.lat === 'number' && typeof s.lon === 'number');
  } catch { return false; }
}

// state: 'on' | 'locating' | 'pin' | 'off' | 'blocked' | 'nofix'
const LOOK = {
  on:       { cls: 'on',    txt: '◉ GPS ON',                    tip: 'Using your phone\'s GPS. Tap to turn GPS off.' },
  locating: { cls: 'wait',  txt: '◎ FINDING GPS…',              tip: 'Waiting for a GPS fix.' },
  pin:      { cls: 'warn',  txt: '📍 USING PIN · TAP FOR GPS',  tip: 'Using the location you pinned on the map. Tap to use GPS instead (clears the pin).' },
  off:      { cls: 'warn',  txt: '◎ GPS OFF · TAP TO TURN ON',  tip: 'GPS is off — using London, KY. Tap to use your location.' },
  blocked:  { cls: 'bad',   txt: '⚠ GPS BLOCKED · ALLOW LOCATION', tip: 'Location permission is off for this site. Allow it in your browser\'s site settings, then tap to retry.' },
  nofix:    { cls: 'warn',  txt: '◎ NO GPS FIX · TAP TO RETRY', tip: 'Couldn\'t get a GPS fix — using London, KY for now. Tap to try again.' },
};

// Short labels for tight headers — color carries the state, the tooltip/title explains it
// (pin: amber "◎ GPS" = not using GPS right now, tap to turn it on — user preferred GPS over PIN)
const SHORT = { on: '◉ GPS', locating: '◎ GPS…', pin: '◎ GPS', off: '◎ GPS OFF', blocked: '⚠ GPS', nofix: '◎ NO GPS' };

export function renderGpsBtn(el, state, accuracyM) {
  if (!el) return;
  const l = LOOK[state] || LOOK.off;
  const compact = el.dataset.compact === '1';
  el.className = `gpsbtn ${l.cls}${compact ? ' compact' : ''}`;
  el.textContent = compact ? SHORT[state] || SHORT.off
    : l.txt + (state === 'on' && Number.isFinite(accuracyM) && accuracyM < 1000 ? ` ±${Math.round(accuracyM)} m` : '');
  el.title = l.tip;
  el.setAttribute('aria-pressed', String(state === 'on'));
  el.dataset.state = state;
}
