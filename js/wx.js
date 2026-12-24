// ── NWS weather fetch + wx card rendering ──
import { state } from './state.js';
import { workerFetch } from './api.js';
import { DIAG, esc } from './diag.js';
import { recalc, c_T, c_RH, c_W, d2c, setV } from './calc.js';
import { setBriefAlerts } from './firebrief.js';
import { saveWx, loadWx } from './lastgood.js';

const HOUR = 3600000;
const OLD_MS = 90 * 60000; // amber "old" flag only past 90 min (NWS hourly obs routinely arrive ~60 min late)
let obsOk = false; // last /nws call returned observations (vs. failed → cards blanked)

// "45 min old" / "3 h old" / "2 days old"
function ageText(ms) {
  const m = Math.round(ms / 60000);
  return m < 120 ? `${m} min old` : m < 48 * 60 ? `${Math.round(m / 60)} h old` : `${Math.round(m / 1440)} days old`;
}
const fmtTime = d => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const fmtDay  = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// Location heading describes WHERE the data is for, not which station reported it.
// Called right after the location is decided (so it never lags the GPS button), and again by fetchNWS.
export function showLocation() {
  const srcLbl = { gps:'GPS', manual:'Manual' }[state.locationSource] || 'Default';
  document.getElementById('wxLocName').textContent =
    state.locationSource === 'gps' ? 'YOUR LOCATION'
    : state.locationSource === 'manual' ? 'PINNED LOCATION'
    : 'LONDON, KY';
  document.getElementById('wxLocSub').textContent =
    `${state.LAT.toFixed(3)}°N ${Math.abs(state.LON).toFixed(3)}°W · ${srcLbl}`;
}

export async function fetchNWS() {
  DIAG.info('NWS', `Calling Worker /nws endpoint`);

  const { LAT, LON } = state;
  let why = '';
  const data = await workerFetch(`/nws?lat=${LAT}&lon=${LON}`, 'NWS', undefined, m => { why = m; });
  if (!data) { setWxFallback(why); return; }

  obsOk = true;
  state.wx = {
    temp:       data.temp,
    rh:         data.rh,
    wind:       data.wind,
    gust:       data.gust,
    dew:        data.dew,
    precip:     data.precip,
    windDirDeg: data.windDir,
  };
  state.wxSources = data.sources || {};
  // New worker: params left null because no station within capMi (25 mi) reported them.
  // Old worker: no `capped` field → empty.
  state.wxCapped = new Set(Array.isArray(data.capped) ? data.capped : []);
  state.wxCapMi  = data.capMi || 25;

  DIAG.ok('NWS', `temp=${state.wx.temp}°F rh=${state.wx.rh}% wind=${state.wx.wind}mph gust=${state.wx.gust}mph dew=${state.wx.dew}°F`);

  document.getElementById('stName').textContent =
    `${data.station?.name || '—'} (${data.station?.id || '—'})`;
  showLocation();

  // UPDATED badge = oldest observation actually shown. Over an hour old → say how old, in amber.
  const ts = data.timestamp ? new Date(data.timestamp) : null;
  const upd = document.getElementById('hUpdated');
  if (upd) {
    if (ts && !isNaN(ts)) {
      const age = Date.now() - ts.getTime();
      upd.textContent = `${fmtTime(ts)} ${fmtDay(ts)}${age > OLD_MS ? ` · ${ageText(age)}` : ''}`;
      upd.style.color = age > OLD_MS ? 'var(--amber)' : '';
    } else { upd.textContent = '—'; upd.style.color = ''; }
  }

  updateWxCards();
  saveWx(LAT, LON, state.wx, state.wxSources, data.timestamp);

  // Per-parameter source attribution under each wx card (cleared when the worker sends none)
  showWxSources(data.sources || {});
}

// why: the worker's reason ('' = no answer from the worker at all)
export function setWxFallback(why = '') {
  // No fake numbers — blank cards are safer than plausible-looking made-up weather
  DIAG.warn('NWS','Weather data unavailable — cards blanked');
  obsOk = false;
  state.wx = {temp:null,rh:null,wind:null,gust:null,dew:null,precip:null,windDirDeg:null};
  state.wxSources = {}; state.wxCapped = new Set();
  const reason = /no recent observations/i.test(why) ? 'No station within 25 miles has current readings'
    : /not answering/i.test(why) ? 'Weather sources are not answering right now'
    : 'Could not reach the weather service';
  document.getElementById('stName').textContent = reason;
  showLocation();
  // Don't leave the previous station names / times / UPDATED time next to blank cards
  showWxSources({});
  const upd = document.getElementById('hUpdated');
  if (upd) { upd.textContent = '—'; upd.style.color = ''; }
  updateWxCards();
  showSavedWx(reason);
}

// Live weather failed: put the last good readings on the cards, greyed and marked. Display only.
function showSavedWx(reason) {
  const s = loadWx(state.LAT, state.LON);
  if (!s) return;
  const at = new Date(s.at), age = ageText(Date.now() - s.at);
  document.getElementById('stName').textContent = `${reason}. Showing saved readings from ${fmtTime(at)} (${age}), not current.`;
  const grey = () => 'var(--muted)';
  for (const [k, val, sub] of [['temp','wTemp','wTempSub'], ['rh','wRH','wRHSub'], ['wind','wWind','wWindDir'],
                               ['gust','wGust','wGustSub'], ['dew','wDew','wDewSub'], ['precip','wPrecip','wPrecipSub']]) {
    const v = s.wx[k];
    if (v == null) continue;
    setV(val, k === 'precip' ? v.toFixed(2) : v, grey);
    document.getElementById(sub).textContent = `Saved, not current${k === 'wind' && v > 0 && s.wx.windDirDeg != null ? ` · from ${d2c(s.wx.windDirDeg)}` : ''}`;
  }
  showWxSources(s.sources, true);
  DIAG.warn('NWS', `Showing saved weather from ${at.toISOString()}`);
}

export function updateWxCards() {
  const {wx} = state;
  const cap = state.wxCapped || new Set();
  const capTxt = `No station within ${state.wxCapMi || 25} mi`;
  const sub = (id, param, txt) => { const el = document.getElementById(id); if (el) el.textContent = cap.has(param) ? capTxt : txt; };
  setV('wTemp', wx.temp, c_T);
  sub('wTempSub', 'temp', wx.temp!=null?`${((wx.temp-32)*5/9).toFixed(1)}°C`:'—');
  setV('wRH', wx.rh, c_RH);
  // Label and color both follow the NWS Jackson Red Flag RH criterion (≤ 25%) — nothing else rated
  sub('wRHSub', 'rh', wx.rh!=null?(wx.rh<=25?'⚠ At/below Red Flag RH (≤ 25%)':'Above Red Flag RH (25%)'):'—');
  setV('wWind', wx.wind, c_W);
  sub('wWindDir', 'wind', wx.wind === 0 ? 'CALM' : wx.windDirDeg!=null ? `FROM ${d2c(wx.windDirDeg)}` : '—');
  // No gust in the observation (null) means the station reported none — say so instead of a blank/0.
  // Gust is shown neutral: the Red Flag wind criterion is sustained wind, not gusts.
  const noGust = wx.gust == null || wx.gust <= 0;
  setV('wGust', noGust ? null : wx.gust, () => 'var(--text)');
  sub('wGustSub', 'gust', noGust && obsOk && wx.wind != null ? 'No gusts reported' : 'Peak gust');
  setV('wDew', wx.dew, ()=>'var(--dewc)');
  sub('wDewSub', 'dew', wx.dew!=null?`${((wx.dew-32)*5/9).toFixed(1)}°C`:'—'); // no rating — plain °C like temp
  setV('wPrecip', wx.precip!=null?wx.precip.toFixed(2):null, ()=>'var(--precipc)');
  sub('wPrecipSub', 'precip', 'Last hour');
  recalc();
}

export function showWxSources(sources, saved = false) {
  const map = {
    temp:    'wTempSrc',
    rh:      'wRHSrc',
    wind:    'wWindSrc',
    gust:    'wGustSrc',
    dew:     'wDewSrc',
    precip:  'wPrecipSrc',
  };
  for (const [param, elId] of Object.entries(map)) {
    const el = document.getElementById(elId);
    if (!el) continue;
    const s = sources?.[param];
    const d = s?.time ? new Date(s.time) : null;
    let t = '', stale = false;
    if (d && !isNaN(d)) {
      const age = Date.now() - d.getTime();
      stale = saved || age > OLD_MS;
      // Over 90 min old: show the date too and how old it is, so an old reading can't pass as current
      t = stale ? ` · ${fmtDay(d)}, ${fmtTime(d)} (${ageText(age)})` : ` · ${fmtTime(d)}`;
    }
    el.textContent = s ? `${s.id} · ${s.distMi} mi${s.source === 'METAR' ? ' (METAR)' : s.source === 'RAWS' ? ' (RAWS)' : ''}${t}` : '';
    el.style.color = stale ? 'var(--amber)' : '';
  }
}

// ── NWS alerts — fetched on their own, so an /nws failure can't hide a Red Flag Warning ──
let alertSeq = 0;        // only the newest request may draw
let alertLoc = null;     // location the box currently shows alerts for
let lastAlertHtml = '';  // last good list for alertLoc (kept under a failure notice)
const locKey = () => `${state.LAT.toFixed(3)},${state.LON.toFixed(3)}`;
const nwsPointUrl = () => `https://forecast.weather.gov/MapClick.php?lat=${state.LAT.toFixed(4)}&lon=${state.LON.toFixed(4)}`;

function alertBox() { return document.getElementById('alertBox'); }
function clearAlerts() {
  const box = alertBox();
  if (box) { box.innerHTML = ''; box.style.display = 'none'; }
  lastAlertHtml = '';
  setBriefAlerts([]);
}

// Tap an alert row to show the full NWS text (one listener, delegated — rows are re-rendered)
function initAlertToggle() {
  const box = alertBox(); if (!box || box.dataset.wired) return;
  box.dataset.wired = '1';
  const toggle = row => {
    const full = row.querySelector('.afull'); if (!full) return;
    full.hidden = !full.hidden;
    row.setAttribute('aria-expanded', String(!full.hidden));
  };
  box.addEventListener('click', e => {
    if (e.target.closest('a') || e.target.closest('.afull')) return; // links work; selecting text doesn't collapse
    const row = e.target.closest('.aitem.aexp'); if (row) toggle(row);
  });
  box.addEventListener('keydown', e => {
    const row = e.target.closest?.('.aitem.aexp');
    if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(row); }
  });
}
function alertFull(a) {
  const meta = [a.sent && !isNaN(new Date(a.sent)) ? `Issued ${new Date(a.sent).toLocaleString('en-US', { weekday:'short', month:'short', day:'numeric', hour:'numeric', minute:'2-digit' })}` : '',
                a.areaDesc ? `Areas: ${a.areaDesc}` : ''].filter(Boolean).join('\n');
  const body = [meta, a.description, a.instruction].filter(x => x && String(x).trim()).join('\n\n');
  return body;
}

export async function fetchAlerts() {
  const key = locKey(), seq = ++alertSeq;
  // New location → the old location's alerts don't apply here; clear them right away
  if (alertLoc !== key) { clearAlerts(); alertLoc = key; }
  const data = await workerFetch(`/alerts?lat=${state.LAT}&lon=${state.LON}`, 'NWS-ALRT');
  // A slow reply for a previous location (or an older request) must not overwrite the current one
  if (seq !== alertSeq || locKey() !== key) { DIAG.info('NWS-ALRT', 'Ignored a late alert reply for a previous request/location'); return; }
  if (!data) { showAlertFailure(); return; }
  showAlerts(data);
}

function showAlertFailure() {
  const box = alertBox(); if (!box) return;
  DIAG.warn('NWS-ALRT', 'Alert check failed — showing notice');
  box.style.display = 'block';
  box.innerHTML =
    `<div class="aitem afail"><div class="ahead">⚠ Alert check failed — check weather.gov</div>` +
    `Couldn't reach NWS alerts just now — a Red Flag Warning could be in effect. ` +
    `<a href="${nwsPointUrl()}" target="_blank" rel="noopener">Open weather.gov for this location ↗</a></div>` +
    (lastAlertHtml ? `<div class="alast">Last successful check showed:</div>${lastAlertHtml}` : '');
}

export function showAlerts(data) {
  if(!data) return;
  const box = alertBox(); if (!box) return;
  const isFire = a => !!(a.isFire ?? /fire|red flag/i.test(a.event || ''));
  // Fire weather alerts first (stable sort keeps NWS order otherwise) — newer workers sort too
  const list = (data.alerts || []).slice().sort((a, b) => isFire(b) - isFire(a));
  const total = Math.max(list.length, data.count || 0);
  setBriefAlerts(list); // Fire Brief red banner follows the actual Red Flag Warning / Fire Weather Watch alerts
  if(!total){ box.style.display='none'; box.innerHTML=''; lastAlertHtml=''; DIAG.info('NWS-ALRT','No active alerts'); return; }
  DIAG.ok('NWS-ALRT',`${total} active alert(s)`);
  box.style.display = 'block';
  const more = total - Math.min(3, list.length);
  initAlertToggle();
  // Rows with full text (newer workers send description/instruction) expand on tap; older → plain rows
  lastAlertHtml = list.slice(0,3).map(a=> {
    const full = (a.description || a.instruction) ? alertFull(a) : '';
    return full
      ? `<div class="aitem aexp ${isFire(a)?'crit':''}" role="button" tabindex="0" aria-expanded="false">` +
        `<div class="ahead">🚨 ${esc(a.event)}<span class="acaret">▾ full text</span></div>${esc((a.headline||'').substring(0,150))}` +
        `<div class="afull" hidden>${esc(full)}</div></div>`
      : `<div class="aitem ${isFire(a)?'crit':''}"><div class="ahead">🚨 ${esc(a.event)}</div>${esc((a.headline||'').substring(0,150))}</div>`;
  }).join('') + (more > 0
    ? `<div class="amore">+${more} more active alert${more === 1 ? '' : 's'} — <a href="${nwsPointUrl()}" target="_blank" rel="noopener">see all on weather.gov ↗</a></div>`
    : '');
  box.innerHTML = lastAlertHtml;
}
