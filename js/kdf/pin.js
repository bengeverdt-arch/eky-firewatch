// ── KDF FIRES page: 📍 PIN MAP — the same Avenza map as a fire, for any spot you tap ──
// Button → tap the map → card with an optional name + the MAP FOR AVENZA section (mapbtn.js).
// A pin's id carries its position ("pin371234x835678"), so saved maps can be told from fire maps.
import { kstate } from './state.js';
import { esc } from './util.js';
import { flyTo } from './map.js';
import { mapSectionHTML, renderMapSection } from './mapbtn.js';

// Where the roads/streams/trails relay answers (mapdata-worker.js parseBbox), less half a map
const AREA = { s: 35.6, n: 39.9, w: -90.4, e: -80.6 };
let pin = null, marker = null, hooks = { opened: () => {}, useForWeather: () => false, isWeatherSpot: () => false };

const btn = () => document.getElementById('bPin');
const tip = () => document.getElementById('pinTip');
const HINT = 'Zoom in, then tap where you want the center of your map';

function setMode(on, msg = HINT) {
  kstate.pinMode = on;
  btn().classList.toggle('act', on);
  btn().setAttribute('aria-pressed', String(on));
  btn().textContent = on ? '✕ CANCEL PIN' : '📍 PIN MAP';
  tip().hidden = !on;
  tip().textContent = msg;
  document.getElementById('kdfMap').classList.toggle('kdf-pinning', on);
}

export function initPin(h) {
  hooks = { ...hooks, ...h };
  btn().addEventListener('click', e => {
    e.stopPropagation();
    if (!kstate.pinMode) hooks.start?.();
    setMode(!kstate.pinMode);
  });
}

// Map or fire circle tapped while in pin mode
export function dropPin({ lat, lng }) {
  if (lat < AREA.s || lat > AREA.n || lng < AREA.w || lng > AREA.e) {
    setMode(true, 'Pin maps only cover Kentucky and nearby — tap closer in');
    return;
  }
  const la = Math.round(lat * 1e4) / 1e4, lo = Math.round(lng * 1e4) / 1e4;
  pin = { pin: true, number: `pin${Math.round(la * 1e4)}x${Math.round(-lo * 1e4)}`, name: `Pin ${la.toFixed(3)}, ${lo.toFixed(3)}`, lat: la, lon: lo };
  setMode(false);
  marker?.remove();
  marker = L.marker([la, lo], { keyboard: false, zIndexOffset: 900,
    icon: L.divIcon({ className: 'kdf-pin', iconSize: [32, 32], iconAnchor: [16, 30], html: '📍' }) }).addTo(kstate.map);
  const mine = pin;
  marker.on('click', e => { L.DomEvent.stopPropagation(e); openCard(mine); });
  openCard(pin);
  flyTo(pin);                                                        // phone: keeps the pin above the card
}

function openCard(p) {
  hooks.opened();                                                    // un-select any fire, close list/key
  const d = document.getElementById('kdfDrawer');
  const auto = `Pin ${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}`;
  d.style.setProperty('--c', 'var(--accent)');
  d.innerHTML = `
    <div class="kd-head">
      <div><div class="kd-name">📍 PIN MAP</div><div class="kd-num">${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}</div></div>
      <button class="kd-x" data-close aria-label="Close">✕</button>
    </div>
    <div class="kd-sec">
      <label class="kp-lbl" for="kpName">NAME (OPTIONAL) — shown on the map and in Avenza</label>
      <input class="kp-name" id="kpName" maxlength="40" autocomplete="off" placeholder="e.g. Smith Ridge burn" value="${p.name === auto ? '' : esc(p.name)}">
    </div>
    ${mapSectionHTML()}
    <div class="kd-sec"><h4>WEATHER</h4>
      <button class="km-sec kp-wx" id="kpWx">USE THIS SPOT FOR WEATHER</button>
      <div class="km-note" id="kpWxNote"></div></div>
    <div class="kd-foot"><a class="kd-link" href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}"
      target="_blank" rel="noopener">DIRECTIONS TO PIN ↗</a></div>
    <div class="kd-disc">This is a spot you picked, not a fire report.</div>`;
  d.dataset.num = p.number;
  d.scrollTop = 0;
  d.classList.add('open');
  document.body.classList.add('kdf-drawer-open');
  document.getElementById('kpName').addEventListener('input', e => { p.name = e.target.value.trim() || auto; });
  document.getElementById('kpWx').addEventListener('click', () => {
    const ok = hooks.useForWeather(p.lat, p.lon);
    renderWx(p, ok ? '' : "Couldn't save on this phone.");
  });
  renderWx(p);
  renderMapSection(p);
}

// Pin as "my location" for both pages (was SET LOC on the old Weather page map)
// GPS turned on/off while the card is open → keep its button honest
export function refreshPinWeather() { if (pin && document.getElementById('kpWx')) renderWx(pin); }
function renderWx(p, err) {
  const on = hooks.isWeatherSpot(p.lat, p.lon), b = document.getElementById('kpWx'), n = document.getElementById('kpWxNote');
  b.textContent = on ? '✓ WEATHER USES THIS SPOT' : 'USE THIS SPOT FOR WEATHER';
  b.disabled = on;
  if (err) n.textContent = err;
  else if (on) n.innerHTML = 'Fire distances use it too. Tap GPS at the top to go back to your own location. <a class="km-alt" href="./">See the weather →</a>';
  else n.textContent = 'Sets the Weather page and fire distances to this spot instead of your GPS.';
}

// "MAPS ON THIS PHONE" line: a pin's display name from its saved file, or null for a fire
export function pinLabel(number, fileName) {
  const m = /^pin(\d+)x(\d+)$/.exec(number || '');
  if (!m) return null;
  return '📍 ' + (/^Pin \d/.test(fileName || '') || !fileName ? `Pin ${(m[1] / 1e4).toFixed(3)}, -${(m[2] / 1e4).toFixed(3)}` : fileName);
}
