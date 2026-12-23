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
// Same spot for both pages; stays until GPS is turned on
export function savePin(lat, lon) {
  try { localStorage.setItem('fwManualLoc', JSON.stringify({ lat, lon })); return hasSavedPin(); } catch { return false; }
}
export function hasSavedPin() {
  try {
    const s = JSON.parse(localStorage.getItem('fwManualLoc') || 'null');
    return !!(s && typeof s.lat === 'number' && typeof s.lon === 'number');
  } catch { return false; }
}

// Ask for location permission from inside the tap itself. Some browsers (iOS Safari) only show
// the "Allow location?" prompt for requests made directly from a user gesture, and our real
// request may run later after other awaits. The result is ignored; it just primes the prompt.
export function primeGpsPrompt() {
  try { navigator.geolocation?.getCurrentPosition(() => {}, () => {}, { timeout: 15000, maximumAge: 60000 }); } catch { /* ignore */ }
}

// Is permission permanently denied for this site? (null = unknown / API missing, e.g. older Safari)
export async function gpsDenied() {
  try { return (await navigator.permissions?.query({ name: 'geolocation' }))?.state === 'denied'; } catch { return null; }
}

// Browsers never re-prompt once the user said "Don't Allow" — explain how to turn it back on.
export function showGpsHelp(onRetry) {
  document.getElementById('gpsHelp')?.remove();
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const box = document.createElement('div');
  box.id = 'gpsHelp';
  box.className = 'gpshelp';
  box.innerHTML = `
    <div class="gh-card" role="dialog" aria-label="Turn on location">
      <div class="gh-title">⚠ LOCATION IS BLOCKED FOR THIS SITE</div>
      <div class="gh-text">Your browser won't ask again after "Don't Allow" — it has to be turned back on in settings:</div>
      ${ios ? `
      <ol class="gh-steps">
        <li>Tap <b>aA</b> (or the page icon) at the left of the address bar → <b>Website Settings</b> → <b>Location</b> → <b>Allow</b>.</li>
        <li>If that's already Allow: iPhone <b>Settings → Privacy &amp; Security → Location Services</b> → make sure it's on, and <b>Safari Websites</b> is set to <b>While Using</b>.</li>
      </ol>` : `
      <ol class="gh-steps">
        <li>Tap the icon at the left of the address bar (🔒 or ⚙) → <b>Permissions</b> (or Site settings) → <b>Location</b> → <b>Allow</b>.</li>
        <li>If that's already Allow: phone <b>Settings → Location</b> → make sure it's on and Chrome is allowed.</li>
      </ol>`}
      <div class="gh-btns">
        <button class="gh-retry">TRY AGAIN</button>
        <button class="gh-close">CLOSE</button>
      </div>
    </div>`;
  const onKey = e => { if (e.key === 'Escape') close(); };
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
  box.addEventListener('click', e => {
    if (e.target === box || e.target.closest('.gh-close')) close();
    if (e.target.closest('.gh-retry')) { close(); primeGpsPrompt(); onRetry?.(); }
  });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(box);
}

// state: 'on' | 'locating' | 'pin' | 'off' | 'blocked' | 'nofix'
const LOOK = {
  on:       { cls: 'on',    txt: '◉ GPS ON',                    tip: 'Using your phone\'s GPS. Tap to turn GPS off.' },
  locating: { cls: 'wait',  txt: '◎ FINDING GPS…',              tip: 'Waiting for a GPS fix.' },
  pin:      { cls: 'warn',  txt: '📍 USING PIN · TAP FOR GPS',  tip: 'Using the location you pinned on the Fires page. Tap to use GPS instead (clears the pin).' },
  off:      { cls: 'warn',  txt: '◎ GPS OFF · TAP TO TURN ON',  tip: 'GPS is off — using London, KY. Tap to use your location.' },
  blocked:  { cls: 'bad',   txt: '⚠ GPS BLOCKED · ALLOW LOCATION', tip: 'Location permission is off for this site. Allow it in your browser\'s site settings, then tap to retry.' },
  nofix:    { cls: 'warn',  txt: '◎ NO GPS FIX · TAP TO RETRY', tip: 'Couldn\'t get a GPS fix — using London, KY for now. Tap to try again.' },
};

// Short labels for tight headers — color carries the state, the tooltip/title explains it
// (pin: amber "◎ GPS" = not using GPS right now, tap to turn it on — user preferred GPS over PIN)
export const GPS_SHORT = { on: '◉ GPS', locating: '◎ GPS…', pin: '◎ GPS', off: '◎ GPS OFF', blocked: '⚠ GPS', nofix: '◎ NO GPS' };

export function renderGpsBtn(el, state, accuracyM) {
  if (!el) return;
  const l = LOOK[state] || LOOK.off;
  const compact = el.dataset.compact === '1';
  el.className = `gpsbtn ${l.cls}${compact ? ' compact' : ''}`;
  el.textContent = compact ? GPS_SHORT[state] || GPS_SHORT.off
    : l.txt + (state === 'on' && Number.isFinite(accuracyM) && accuracyM < 1000 ? ` ±${Math.round(accuracyM)} m` : '');
  el.title = l.tip;
  el.setAttribute('aria-pressed', String(state === 'on'));
  el.dataset.state = state;
}
