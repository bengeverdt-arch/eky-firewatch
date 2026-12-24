// ── FEMS RAWS fuel moisture fetch + FM bar rendering ──
import { state, RAWS_STATIONS, FEMS_HOLD_MSG, BAD_KBDI, femsHeld, scrubObs } from './state.js';
import { workerFetch } from './api.js';
import { DIAG, esc } from './diag.js';
import { recalc, idxColor, RF_10HR } from './calc.js';
import { rerenderForecast } from './forecast.js';
import { setFemsForecast } from './forecast.js';
import { saveFuel, loadFuel, FUEL_FAST_MS } from './lastgood.js';

function prevDay(ymd) {
  const d = new Date(ymd + 'T12:00:00');
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-CA');
}

// Worker's check of this station (femsCheck in worker.js) → why values are hidden, or null when none are.
// A worker older than 2.5 sends no check: shown as before.
const monthDay = iso => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
function checkWhy(check) {
  if (!check || check.ok) return null;
  const d = check.date ? monthDay(check.date) : '';
  return {
    jump:   `FEMS data error at this station (sudden jump on ${d})`,
    gap:    `this station's FEMS record starts over on ${d} and needs six weeks to settle`,
    range:  `FEMS sent an impossible value for this station (${d})`,
    frozen: `FEMS has repeated the same values for this station since ${d}`,
    old:    `no new FEMS daily values for this station since ${d}`,
    none:   'FEMS has no daily values for this station',
  }[check.why] || 'could not check this station for FEMS errors';
}

const titleCase = s => s ? s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : null;

// 20-yr station history around today's date (worker caches 24 hr)
async function fetchClim(station) {
  const now  = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
  if (state.clim?.station === station && state.clim?.date === date && !state.clim.failed) return;
  state.clim = { station, date, data: null };
  const data = await workerFetch(`/fems-clim?station=${station}&date=${date}`, 'FEMS-CLIM', 30000);
  if (state.clim.station !== station) return; // user switched stations meanwhile
  if (data?.erc?.length) {
    state.clim.data = data;
    DIAG.ok('FEMS-CLIM', `${data.erc.length} days of history ${data.firstYear}–${data.lastYear}`);
  } else {
    state.clim.failed = true;
  }
  updateFMBars();
  rerenderForecast();
}

// wxReady: optional promise for the NWS load running in parallel — the fallback estimate
// (useFMEstimate) needs current weather, so it waits for it.
// Hourly fuel moisture older than this → fall back to the daily summary (with its stale note)
const HOURLY_MAX_AGE_MS = 3 * 3600e3;
const fmtHour = d => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export async function fetchFEMS(wxReady) {
  const station = state.FEMS_STATION;
  DIAG.info('FEMS', `Calling Worker /fems endpoint (station ${station})`);

  const data = await workerFetch(`/fems?station=${station}`, 'FEMS');
  // The station changed while this request was out (dropdown or auto-select) —
  // this reply is for the old station; the newer request draws instead.
  const switched = () => {
    if (state.FEMS_STATION === station) return false;
    DIAG.info('FEMS', `Dropped reply for station ${station} — now showing ${state.FEMS_STATION}`);
    return true;
  };
  if (switched()) return;
  if (!data) {
    setFemsForecast(null); await wxReady?.catch(() => {});
    if (switched()) return;
    useFMEstimate(); return;
  }

  if (data.forecast?.length) DIAG.ok('FEMS', `${data.forecast.length} days of FEMS predicted NFDRS`);

  if (data.header) DIAG.info('FEMS', `CSV columns: ${data.header.join(', ')}`);

  state.fm = {
    fm1:    data.fm1hr,
    fm10:   data.fm10hr,
    fm100:  data.fm100hr,
    fm1000: data.fm1000hr,
    erc:    data.erc,
    bi:     data.bi,
    kbdi:   data.kbdi,
    station: titleCase(data.stationName),
    obsDate: data.obsDate,
  };
  // FEMS HOURLY "now" (newer worker): use it for the four fuel moistures when ≤ 3 h old.
  // ERC / BI / KBDI stay on the daily summary (the 20-yr comparison is daily values).
  const nowAt = data.now?.time ? new Date(data.now.time) : null;
  const hourly = nowAt && !isNaN(nowAt) && Date.now() - nowAt < HOURLY_MAX_AGE_MS &&
                 (data.now.fm1 != null || data.now.fm10 != null);
  if (hourly) {
    Object.assign(state.fm, { fm1: data.now.fm1, fm10: data.now.fm10, fm100: data.now.fm100, fm1000: data.now.fm1000,
                              hourly: true, nowAt });
    DIAG.ok('FEMS', `hourly ${data.now.time} 1hr=${data.now.fm1} 10hr=${data.now.fm10} 100hr=${data.now.fm100} 1000hr=${data.now.fm1000}`);
  } else DIAG.info('FEMS', data.now ? `hourly obs too old (${data.now.time}) — daily summary shown` : 'no hourly obs — daily summary shown');
  // FEMS data error: blank the wrong values (see state.js)
  state.fm = scrubObs(state.fm, hourly && !femsHeld(data.obsDate) ? data.now.time : data.obsDate);
  // The worker already blanked what its station check rejected; the page only says why
  const why = checkWhy(data.check);
  const kbdiOnly = !!why && data.check.hide === 'kbdi';
  if (why && !kbdiOnly) state.fm.held = true;
  const heldMsg = why && !kbdiOnly ? `unavailable: ${why}` : FEMS_HOLD_MSG;
  if (state.fm.held) DIAG.warn('FEMS', `100-hr, 1000-hr, ERC, BI, KBDI ${heldMsg}`);
  setFemsForecast(data.check?.hide === 'every' ? null : data.forecast, data.stationName, why && !kbdiOnly ? why : null);
  const badKbdi = BAD_KBDI.has(station) || kbdiOnly;
  if (badKbdi) { state.fm.kbdi = null; DIAG.warn('FEMS', `KBDI at this station ${FEMS_HOLD_MSG} (FEMS sent ${data.kbdi})`); }
  fetchClim(station); // non-blocking — fills in the ERC/BI comparison

  DIAG.ok('FEMS', `station="${data.stationName}" date="${data.obsDate}" 1hr=${state.fm.fm1} 10hr=${state.fm.fm10} 100hr=${state.fm.fm100} ERC=${state.fm.erc} BI=${state.fm.bi} KBDI=${state.fm.kbdi}`);

  if (state.fm.fm1==null && state.fm.fm10==null && state.fm.fm100==null) {
    DIAG.warn('FEMS','All FM values null — check Worker CSV parsing');
    await wxReady?.catch(() => {});
    if (switched()) return;
    useFMEstimate(why); return;
  }

  // Local calendar date (en-CA formats as YYYY-MM-DD) — UTC flips to tomorrow in the evening
  const todayLocal = new Date().toLocaleDateString('en-CA');
  const isStale    = !hourly && data.obsDate && data.obsDate < todayLocal;
  const srcLabel = hourly
    ? `<span style="color:var(--green);font-weight:600">✓ FEMS RAWS HOURLY — fuel moisture as of ${esc(fmtHour(nowAt))}</span>`
    : isStale
    ? `<span style="color:var(--amber);font-weight:600">⚠ FEMS RAWS — ${data.obsDate === prevDay(todayLocal) ? "YESTERDAY'S" : 'OLDER'} DATA</span>`
    : `<span style="color:var(--green);font-weight:600">✓ LIVE FEMS RAWS DATA</span>`;
  const todayFx = data.forecast?.find(f => f.date === todayLocal);
  const staleNote = isStale
    ? `<br><span style="color:var(--muted2);font-size:0.85em">FEMS posts a full day's observation after the day ends — showing ${esc(data.obsDate)}.` +
      // ERC checked on its own: 0 is a real ERC, and a row can have 1-hr without ERC
      (todayFx?.fm1 != null ? ` FEMS predicts today's 1-hr at <b style="color:var(--text)">${esc(todayFx.fm1)}%</b>${todayFx.erc != null ? `, ERC ${Math.round(todayFx.erc)}` : ''}.` : '') +
      `</span>`
    : '';
  const hRaws = document.getElementById('hRaws');
  if (hRaws) hRaws.textContent = data.stationName || station;

  document.getElementById('fmSrc').innerHTML =
    `${srcLabel}<br>` +
    `<span style="color:var(--amber)">${esc(data.stationName)}</span> · Station ${esc(station)} · ${esc(data.obsDate)}${staleNote}` +
    (state.fm.held ? `<br><span style="color:var(--amber)">100-hr, 1000-hr, ERC, BI and KBDI ${esc(heldMsg)}.</span>`
     : hourly ? `<br><span style="color:var(--muted2);font-size:0.85em">ERC, BI${badKbdi ? '' : ' and KBDI'}: FEMS daily summary for ${esc(data.obsDate)}.</span>` : '') +
    (badKbdi && !state.fm.held ? `<br><span style="color:var(--amber)">KBDI ${kbdiOnly ? `unavailable: ${esc(why)}` : `${FEMS_HOLD_MSG} at this station`}.</span>` : '') +
    // FEMS holds fuels at fixed values while its snow flag is on: they look like stuck readings
    (data.snow ? `<br><span style="color:var(--muted2);font-size:0.85em">FEMS counts this station as snow-covered, so its fuel moistures are fixed snow values, not readings.</span>` : '');

  updateFMBars();
  saveFuel(station, state.fm);
}

export async function changeStation(id) {
  state.FEMS_STATION = id;
  const station = RAWS_STATIONS.find(s => s.id === id);
  DIAG.info('RAWS', `Station changed to ${station?.name} (${id})`);
  state.fm = {fm1:null,fm10:null,fm100:null,fm1000:null,erc:null,bi:null,kbdi:null,station:null,obsDate:null};
  updateFMBars();
  const sel = document.getElementById('rawsSelect');
  if (sel) sel.value = id;
  await fetchFEMS();
}

// why: the worker rejected everything from this station (reason text)
export function useFMEstimate(why = null) {
  // FEMS down: show ONLY a 1-hr estimate (fine fuels track the air within about an hour, so an
  // equilibrium-moisture estimate from current temp/RH is meaningful). 10/100/1000-hr respond over
  // days–weeks and can't be estimated from one observation → "—" / "no FEMS data".
  // Name the selected station: the header would otherwise keep the previous one
  const hRaws = document.getElementById('hRaws');
  if (hRaws) hRaws.textContent = (RAWS_STATIONS.find(s => s.id === state.FEMS_STATION)?.name || state.FEMS_STATION).toUpperCase();
  DIAG.warn('FM-EST','FEMS unavailable — 1-hr estimate from current temp/RH only');
  const {rh, temp, precip} = state.wx;
  let fm1 = null;
  if (rh != null && temp != null) {
    let emc;
    if(rh<10)      emc = 0.03229+0.281073*rh-0.000578*temp*rh;
    else if(rh<50) emc = 2.22749+0.160107*rh-0.014784*temp;
    else           emc = 21.0606+0.005565*rh*rh-0.00035*rh*temp-0.483199*rh;
    emc = Math.max(2, Math.min(35, emc));
    const wet = Math.min((precip||0)*8, 15);
    fm1 = +((emc+wet*.9).toFixed(1));
  } else DIAG.err('FM-EST','No current temp/RH — no 1-hr estimate either');
  state.fm = { fm1, fm10: null, fm100: null, fm1000: null, erc: null, bi: null, kbdi: null,
               station: null, obsDate: null, estimated: true };
  if (fm1 != null) DIAG.ok('FM-EST',`1-hr estimate ${fm1}%`);
  // FEMS gave no answer: last good readings from this phone, marked as saved. `estimated` stays on, so the
  // Red Flag check ignores them. Not used when the worker rejected the station's values (why).
  const saved = why ? null : loadFuel(state.FEMS_STATION);
  let savedNote = '';
  if (saved) {
    const at = new Date(saved.at), fast = Date.now() - saved.at < FUEL_FAST_MS;
    const { fm100, fm1000, erc, bi, kbdi, obsDate } = saved;
    Object.assign(state.fm, { fm10: fast ? saved.fm10 : null, fm100, fm1000, erc, bi, kbdi, obsDate, station: saved.name, saved: true });
    const when = `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${fmtHour(at)}`;
    savedNote = `<br><span style="color:var(--amber);font-weight:600">SAVED, NOT CURRENT: ${fast ? '10-hr, ' : ''}100-hr, 1000-hr, ERC, BI and KBDI from ${esc(when)}.</span>`;
    fetchClim(state.FEMS_STATION); // non-blocking — the saved ERC/BI need this station's history
    DIAG.warn('FEMS', `Showing saved fuel readings from ${at.toISOString()}`);
  }
  document.getElementById('fmSrc').innerHTML =
    `<span style="color:var(--amber)">⚠ FEMS ${why ? `values hidden: ${esc(why)}` : 'unavailable'} — ${fm1 != null ? '1-hr estimate from current temp/RH' + (saved ? '.' : '; no 10/100/1000-hr data.') : (saved ? 'no current fuel moisture.' : 'no fuel moisture data (no current temp/RH for an estimate either).')}</span>${savedNote}<br>`+
    `<span style="color:var(--muted2)">Verify with RAWS or KDF field reading before any ops decision.</span>`;
  updateFMBars();
}

export function updateFMBars() {
  const {fm} = state;
  const est = !!fm.estimated;
  [{b:'fm1b',v:'fm1v',val:fm.fm1,max:30,daily:true},{b:'fm10b',v:'fm10v',val:fm.fm10,max:35,daily:true},
   {b:'fm100b',v:'fm100v',val:fm.fm100,max:40},{b:'fm1000b',v:'fm1000v',val:fm.fm1000,max:50}
  ].forEach(({b,v,val,max,daily})=>{
    // One neutral bar color: bar length is the moisture number only, not a danger rating
    const pct = val!=null?Math.min(100,val/max*100):0;
    const bar = document.getElementById(b);
    if(bar){ bar.style.width=pct+'%'; bar.style.background = val!=null ? 'var(--fmbar)' : 'var(--muted2)'; }
    const vel = document.getElementById(v);
    if(vel){ vel.textContent=val!=null?val.toFixed(1)+'%':'—'; vel.style.color = val!=null && !(fm.saved && b !== 'fm1b') ? 'var(--text)' : 'var(--muted)'; }
    const row = bar?.closest('.fmrow');
    if (row) {
      const q = row.querySelector('.fmq');
      if (q && daily) q.textContent = est ? (b === 'fm1b' ? ' (estimate)' : fm.saved && val != null ? ' (saved)' : '') : fm.hourly ? ' (now)' : ' (daily min)';
      // FEMS down → the empty rows say why instead of showing an empty bar
      row.classList.toggle('nofems', (est || !!fm.held) && val == null);
      row.classList.toggle('heldfems', !!fm.held && val == null);
    }
  });
  const fmNote = document.getElementById('fmEstNote');
  if (fmNote) {
    fmNote.textContent = est && fm.fm1 != null ? '1-hr estimate from current temp/RH (FEMS unavailable)' : '';
    fmNote.style.display = fmNote.textContent ? 'block' : 'none';
  }
  // null → "—" in muted, so a station change / failed load never leaves the old station's numbers up
  const box = (id, v, color) => {
    const el = document.getElementById(id); if (!el) return;
    el.textContent = v != null ? v.toFixed(0) : '—';
    el.style.color = v != null && !fm.saved ? color(v) : 'var(--muted)';
  };
  box('fmERC',  fm.erc,  v => idxColor('erc', v));
  box('fmBI',   fm.bi,   v => idxColor('bi', v));
  box('fmKBDI', fm.kbdi, () => 'var(--text)'); // no official KBDI cut-offs used here → neutral

  // Fuel moisture vs. the official reference (FEMS values only — never the estimate)
  const ctx = getFMContext(state.fm);
  const ctxEl = document.getElementById('fmContext');
  if (ctxEl) {
    if (ctx) {
      ctxEl.textContent = ctx.text;
      ctxEl.className = `fmctx ${ctx.level}`;
      ctxEl.style.display = 'block';
    } else {
      ctxEl.style.display = 'none';
    }
  }

  recalc();
}

// Values against the official reference only — no tactics, no thresholds of our own.
// Reference: NWS Jackson Red Flag fuel criterion, 10-hr ≤ 8%.
function getFMContext(fm) {
  if (fm.estimated) return null;
  const {fm1, fm10} = fm;
  if (fm1 == null && fm10 == null) return null;
  const parts = [];
  const q = fm.hourly ? `now (${fmtHour(fm.nowAt)})` : '(daily min)';
  if (fm1 != null) parts.push(`1-hr ${q} ${fm1.toFixed(1)}%.`);
  if (fm10 != null) {
    parts.push(fm10 <= RF_10HR
      ? `10-hr ${q} ${fm10.toFixed(1)}% — at or below the NWS Jackson Red Flag fuel criterion (10-hr ≤ ${RF_10HR}%).`
      : `10-hr ${q} ${fm10.toFixed(1)}% — above the ${RF_10HR}% NWS Jackson Red Flag fuel criterion.`);
  }
  return { level: fm10 != null && fm10 <= RF_10HR ? 'warn' : '', text: parts.join(' ') };
}
