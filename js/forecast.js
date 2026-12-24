// ── 5-day fire weather forecast fetch + rendering ──
import { state } from './state.js';
import { workerFetch } from './api.js';
import { esc } from './diag.js';
import { idxColor, RF_RH, RF_WIND, d2c } from './calc.js';

// ── Front detection ──
// Cardinal/intercardinal directions → degrees
const DIR_DEG = {
  N:0,NNE:22.5,NE:45,ENE:67.5,E:90,ESE:112.5,SE:135,SSE:157.5,
  S:180,SSW:202.5,SW:225,WSW:247.5,W:270,WNW:292.5,NW:315,NNW:337.5,
};
function angDiff(a, b) { return Math.abs(((a - b + 540) % 360) - 180); }

function buildFrontNote(wx, days) {
  const { wind, gust, windDirDeg } = wx;

  // Current conditions
  const gustRatio  = (wind > 0 && gust != null) ? gust / wind : null;
  const erraticNow = gustRatio != null && gustRatio >= 1.7 && gust >= 15;

  // Wind direction shift — current vs day-1 forecast, or day-0 vs day-1
  const fDir0 = days[0]?.windDir != null ? DIR_DEG[days[0].windDir] : null;
  const fDir1 = days[1]?.windDir != null ? DIR_DEG[days[1].windDir] : null;
  // Direction changes in light/variable wind (under 8 mph) aren't operationally meaningful
  const w0 = days[0]?.wind, w1 = days[1]?.wind;
  const nowShift = windDirDeg != null && wind >= 8 && fDir1 != null && angDiff(windDirDeg, fDir1) >= 90;
  const fcShift  = fDir0 != null && w0 != null && w0 >= 8 && fDir1 != null && angDiff(fDir0, fDir1) >= 90;
  const windShift = (w1 != null && w1 >= 8) && (nowShift || fcShift);

  // Plain facts only — what NWS forecasts / the station reports, no advice (owner decision 2026-12-04)
  const when = d => d?.periodName || d?.date || '';
  if (windShift) {
    const to = `${days[1].windDir} ${when(days[1])} (${w1} mph)`;
    return {
      level: 'info',
      head:  'WIND DIRECTION CHANGE IN FORECAST',
      body:  nowShift ? `Wind now from ${d2c(windDirDeg)} (station) → NWS forecast from ${to}.`
                      : `NWS forecast wind from ${days[0].windDir} ${when(days[0])} → from ${to}.`,
    };
  }
  if (erraticNow) {
    return {
      level: 'info',
      head:  'GUSTS WELL ABOVE SUSTAINED WIND',
      body:  `Station reports gusts ${Math.round(gust)} mph with sustained wind ${Math.round(wind)} mph.`,
    };
  }

  return null;
}

function renderFrontNote(note) {
  const el = document.getElementById('frontNote');
  if (!el) return;
  if (!note) { el.style.display = 'none'; return; }
  el.className = `front-note fn-${note.level}`;
  el.innerHTML =
    `<div class="fn-head"><span class="fn-dot"></span><span class="fn-headline">${esc(note.head)}</span></div>` +
    `<div class="fn-body">${esc(note.body)}</div>`;
  el.style.display = 'block';
}

// ── FEMS predicted NFDRS values (set by fems.js) ──
// Merged into the NWS forecast cards by date. Either fetch can land first,
// so both paths re-render the cards.
let lastDays     = null;
let femsForecast = null; // { byDate: Map(date → row), station, held }

// held: why the worker rejected this station's ERC/BI (the cards leave those rows out), or null
export function setFemsForecast(rows, station, held = null) {
  femsForecast = rows?.length
    ? { byDate: new Map(rows.map(r => [r.date, r])), station, held }
    : null;
  if (lastDays) renderCards(lastDays);
}

export function rerenderForecast() { if (lastDays) renderCards(lastDays); }
// The front note compares the forecast with current NWS obs — redraw once both are in
export function refreshFrontNote() { if (lastDays) renderFrontNote(buildFrontNote(state.wx, lastDays)); }

export async function fetchForecast() {
  const data = await workerFetch(`/forecast?lat=${state.LAT}&lon=${state.LON}`, 'FCST');
  if(!data || !data.days) {
    // Don't leave the previous location's / previous hour's cards up as if they were current
    lastDays = null;
    const grid = document.getElementById('fcastGrid');
    if (grid) grid.innerHTML = `<div class="fcastday fcast-unavail">
        <span>Forecast unavailable right now — couldn't reach NWS.</span>
        <a href="https://forecast.weather.gov/MapClick.php?lat=${state.LAT.toFixed(4)}&lon=${state.LON.toFixed(4)}" target="_blank" rel="noopener">Open the NWS forecast for this location ↗</a>
      </div>`;
    const srcEl = document.getElementById('fcastFemsSrc');
    if (srcEl) srcEl.style.display = 'none';
    document.getElementById('fcastTrend').textContent = 'Forecast unavailable.';
    renderFrontNote(null);
    return;
  }

  lastDays = data.days;
  renderCards(lastDays);

  const trendEl = document.getElementById('fcastTrend');
  trendEl.innerHTML = `<span>TREND ANALYSIS:</span> ${esc(data.trend)}`;

  renderFrontNote(buildFrontNote(state.wx, lastDays));
}

function renderCards(days) {
  const dow  = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

  // Colored only at the NWS Jackson Red Flag numbers (RH ≤ 25%, wind ≥ 15 mph); neutral otherwise
  const c_rh   = v => v==null?'var(--muted)':v<=RF_RH?'var(--red)':'var(--text)';
  const c_wind = v => v==null?'var(--muted)':v>=RF_WIND?'var(--red)':'var(--text)';
  // Fuel moisture: neutral, like the bars — the number only, not a danger rating
  const c_fm   = v => v==null?'var(--muted)':'var(--text)';
  const femsRow = (lbl, term, val, unit, color) => `
        <div class="fcastrow">
          <span class="fcastlbl" data-term="${term}">${lbl}</span>
          <div><span class="fcastval" style="color:${color}">${esc(val ?? '—')}</span><span class="fcastunit">${unit}</span></div>
        </div>`;
  const top_color = d =>
    (d.rh!=null && d.rh<=RF_RH) || (d.wind!=null && d.wind>=RF_WIND) ? 'var(--red)' : 'var(--border2)';

  const grid = document.getElementById('fcastGrid');
  grid.innerHTML = days.map(d => {
    const date    = new Date(d.date + 'T12:00:00');
    // Newer workers mark a card built from a night period (first day after ~6 PM) → "Tonight".
    // Older workers send neither field → day-of-week as before.
    const night   = d.isDaytime === false;
    const dayName = night ? esc(d.periodName || 'Tonight') : dow[date.getDay()];
    const dateStr = (date.getMonth()+1) + '/' + date.getDate();
    const tc = top_color(d);
    return `
      <div class="fcastday${night ? ' fcast-night' : ''}" style="--fc-top:${tc}">
        <div class="fcastdate">${dateStr}</div>
        <div class="fcastdow">${dayName}</div>
        <div class="fcastrow">
          <span class="fcastlbl" data-term="RH">${night ? 'RH' : 'Min RH'}</span>
          <div><span class="fcastval" style="color:${c_rh(d.rh)}">${esc(d.rh??'—')}</span><span class="fcastunit">%</span></div>
        </div>
        <div class="fcastrow">
          <span class="fcastlbl">Wind (max)</span>
          <div><span class="fcastval" style="color:${c_wind(d.wind)}">${esc(d.wind??'—')}</span><span class="fcastunit">mph ${esc(d.windDir||'')}</span></div>
        </div>
        <div class="fcastrow">
          <span class="fcastlbl">Rain chance</span>
          <div><span class="fcastval" style="color:var(--text)">${esc(d.precip??'—')}</span><span class="fcastunit">%</span></div>
        </div>
        ${(() => {
          const fx = femsForecast?.byDate.get(d.date);
          if (!fx) return '';
          return `<div class="fcast-fems">
            <div class="fcast-fems-lbl" data-term="FEMS">FEMS PREDICTED</div>
            ${femsRow('1-hr min',  '1HR',  fx.fm1,  '%', c_fm(fx.fm1))}
            ${femsRow('10-hr min', '10HR', fx.fm10, '%', c_fm(fx.fm10))}
            ${femsForecast.held ? '' : femsRow('ERC', 'ERC', fx.erc != null ? Math.round(fx.erc) : null, '', idxColor('erc', fx.erc))
              + femsRow('BI',  'BI',  fx.bi  != null ? Math.round(fx.bi)  : null, '', idxColor('bi', fx.bi))}
          </div>`;
        })()}
        <div class="fcastshort">${esc(d.shortFcast||'')}</div>
      </div>`;
  }).join('');

  const srcEl = document.getElementById('fcastFemsSrc');
  if (srcEl) {
    srcEl.textContent = femsForecast
      ? `Predicted fuel moisture (daily minimum)${femsForecast.held ? '' : ', ERC & BI'}: FEMS NFDRS forecast for ${femsForecast.station} RAWS — model output from NWS gridded forecast, not a measurement.${femsForecast.held ? ` Predicted ERC and BI are hidden: ${femsForecast.held}.` : ''}`
      : '';
    srcEl.style.display = femsForecast ? 'block' : 'none';
  }
}
