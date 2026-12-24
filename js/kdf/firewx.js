// ── KDF FIRES page: "WEATHER AT THIS FIRE" section of the fire card ──
// Uses the worker's existing /nws (nearest station obs, 25 mi cap), /alerts and /forecast routes
// at the center of KDF's circle. Official numbers only; colored only at the NWS Jackson Red Flag
// criteria (RH ≤ 25 %, wind ≥ 15 mph), same as the Weather page. Needs signal — nothing is saved.
import { esc, fetchJSON, fmtTime, cardinal } from './util.js';

const RF_RH = 25, RF_WIND = 15;
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();   // number → { at, html }

const red = (cond) => cond ? ' style="color:var(--red)"' : '';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function fireWxHTML() {
  return `<div class="kd-sec" id="kdWx"><h4><span>WEATHER AT THIS FIRE</span><span>NWS</span></h4>
    <div class="kd-note">Loading…</div></div>`;
}

function nowHTML(wx, errMsg) {
  if (!wx) return /no recent observations/i.test(errMsg || '')
    ? `<div class="kd-note">Now: no weather station within 25 mi of here has reported in the last 2 hours.</div>`
    : `<div class="kd-note">Current conditions unavailable right now.</div>`;
  const capped = new Set(Array.isArray(wx.capped) ? wx.capped : []);
  const capMi = wx.capMi || 25;
  const val = (k, v, unit) => capped.has(k) || v == null ? '—' : `${v}<small>${unit}</small>`;
  const dir = wx.windDir != null && wx.wind > 0 ? `${cardinal(wx.windDir)} ` : '';
  const wind = capped.has('wind') || wx.wind == null ? '—' : wx.wind === 0 ? 'CALM' : `${dir}${wx.wind}<small>mph</small>`;
  const gust = capped.has('gust') || wx.wind == null ? '—' : wx.gust > 0 ? `${wx.gust}<small>mph</small>` : 'none';
  // Which station(s) the numbers came from (they can differ per value)
  const src = wx.sources || {};
  const seen = new Map();
  for (const k of ['temp', 'rh', 'wind']) {
    const s = src[k];
    if (s?.id && !seen.has(s.id)) seen.set(s.id, s);
  }
  const srcTxt = [...seen.values()].map(s =>
    `${esc(s.name || s.id)} (${esc(s.id)}) · ${s.distMi != null ? `${Number(s.distMi).toFixed(1)} mi` : '?'} · ${fmtTime(new Date(s.time))}`).join('<br>');
  const capNote = ['temp', 'rh', 'wind', 'gust'].some(k => capped.has(k)) ? `<div class="kd-note">— = no station within ${capMi} mi reported it.</div>` : '';
  return `
    <div class="kw-now">
      <div><div class="k">TEMP</div><div class="v">${val('temp', wx.temp, '°F')}</div></div>
      <div><div class="k">RH</div><div class="v"${red(!capped.has('rh') && wx.rh != null && wx.rh <= RF_RH)}>${val('rh', wx.rh, '%')}</div></div>
      <div><div class="k">WIND</div><div class="v"${red(!capped.has('wind') && wx.wind >= RF_WIND)}>${wind}</div></div>
      <div><div class="k">GUST</div><div class="v">${gust}</div></div>
    </div>
    ${srcTxt ? `<div class="kd-note">Now, from ${srcTxt}</div>` : ''}${capNote}`;
}

function alertsHTML(a) {
  const fire = (a?.alerts || []).filter(x => x.isFire);
  return fire.map(x => {
    const until = x.expires ? ` — until ${DOW[new Date(x.expires).getDay()]} ${fmtTime(new Date(x.expires))}` : '';
    return `<div class="kw-alert">🚩 ${esc(x.event)}${until}</div>`;
  }).join('');
}

function fcastHTML(f) {
  const days = (f?.days || []).slice(0, 3);
  if (!days.length) return `<div class="kd-note">Forecast unavailable right now.</div>`;
  const rows = days.map(d => {
    const night = d.isDaytime === false;
    const name = night ? esc(d.periodName || 'Tonight') : DOW[new Date(d.date + 'T12:00:00').getDay()];
    return `<tr>
      <td class="kw-day">${name}</td>
      <td>${night ? 'Low' : 'High'} ${d.maxTemp ?? '—'}°</td>
      <td${red(d.rh != null && d.rh <= RF_RH)}>${night ? 'RH' : 'Min RH'} ${d.rh ?? '—'}%</td>
      <td${red(d.wind != null && d.wind >= RF_WIND)}>${esc(d.windDir || '')} ${d.wind ?? '—'} mph</td>
      <td>Rain ${d.precip ?? 0}%</td>
    </tr><tr class="kw-short"><td></td><td colspan="4">${esc(d.shortFcast || '')}</td></tr>`;
  }).join('');
  return `<table class="kw-fc">${rows}</table>
    <div class="kd-note">Forecast: NWS. Wind = top of NWS's range.</div>`;
}

// Fill the section for fire i. Skips if the card now shows a different fire.
export async function fillFireWx(i) {
  const stillThisFire = () => document.getElementById('kdfDrawer').dataset.num === i.number;
  const put = html => { const el = document.getElementById('kdWx'); if (el && stillThisFire()) el.innerHTML = html; };
  const head = `<h4><span>WEATHER AT THIS FIRE</span><span>NWS</span></h4>`;
  const hit = cache.get(i.number);
  if (hit && Date.now() - hit.at < CACHE_MS) { put(hit.html); return; }
  if (!navigator.onLine) { put(`${head}<div class="kd-note">Weather needs signal.</div>`); return; }

  const q = `lat=${i.lat.toFixed(3)}&lon=${i.lon.toFixed(3)}`;
  const [wx, al, fc] = await Promise.allSettled([
    fetchJSON(`/nws?${q}`, 12000), fetchJSON(`/alerts?${q}`, 12000), fetchJSON(`/forecast?${q}`, 12000)]);
  if (wx.status === 'rejected' && al.status === 'rejected' && fc.status === 'rejected') {
    const net = [wx, al, fc].some(r => r.reason?.network);
    put(`${head}<div class="kd-note">${net ? 'Weather needs signal.' : 'Weather unavailable right now.'}</div>`);
    return;
  }
  const html = `${head}
    ${al.status === 'fulfilled' ? alertsHTML(al.value) : ''}
    ${nowHTML(wx.status === 'fulfilled' ? wx.value : null, wx.reason?.message)}
    ${fcastHTML(fc.status === 'fulfilled' ? fc.value : null)}
    <div class="kd-note">For the center of KDF's circle — the fire itself may be a few miles away.</div>`;
  const wxOk = wx.status === 'fulfilled' || /no recent observations/i.test(wx.reason?.message || '');
  if (wxOk && fc.status === 'fulfilled') cache.set(i.number, { at: Date.now(), html });
  put(html);
}
