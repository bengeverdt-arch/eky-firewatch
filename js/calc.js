// ── Fire danger indices panel + shared UI color helpers ──
// No invented rating: this panel shows official NFDRS values from FEMS,
// how they compare with the same time of year at the station, and a
// plain check of current readings against NWS Jackson's Red Flag criteria.
import { state } from './state.js';
import { esc } from './diag.js';

// ── Color helpers ──
// Temperature has no official fire threshold here, so it is never colored
export const c_T  = () => 'var(--text)';
// RH and wind: colored only at the NWS Jackson Red Flag numbers (RH ≤ 25%, wind ≥ 15 mph); neutral otherwise
export const RF_RH = 25, RF_WIND = 15, RF_10HR = 8;
export const c_RH = v => v<=RF_RH?'var(--red)':'var(--text)';
export const c_W  = v => v>=RF_WIND?'var(--red)':'var(--text)';
export const d2c  = d => {
  if(d==null) return '—';
  return ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'][Math.round(d/22.5)%16];
};

export function setV(id, val, fn) {
  const el = document.getElementById(id); if(!el) return;
  el.textContent = val != null ? val : '—';
  // Reset the color on "no data" so a "—" never keeps the red/orange of an earlier reading
  if (val == null) el.style.color = 'var(--muted)';
  else if (fn) el.style.color = fn(val);
}

// ── Station history comparison ──
// Percent of same-time-of-year days at this station with a LOWER value.
export function pctOf(kind, v) {
  const arr = state.clim?.data?.[kind];
  if (v == null || !arr?.length) return null;
  let below = 0, equal = 0;
  for (const x of arr) { if (x < v) below++; else if (x === v) equal++; }
  return Math.round(100 * (below + equal / 2) / arr.length);
}

const pctColor = p => p==null ? 'var(--text)' : p>=90 ? 'var(--red)' : p>=75 ? 'var(--orange)' : 'var(--text)';
// Color an ERC/BI value by where it falls in station history (neutral if no history)
export const idxColor = (kind, v) => v==null ? 'var(--muted)' : pctColor(pctOf(kind, v));

function pctPhrase(p) {
  if (p >= 97) return 'Near the highest on record for this time of year';
  if (p >= 90) return 'Top 10% for this time of year';
  if (p >= 75) return 'Higher than usual for this time of year';
  if (p >= 25) return 'Typical for this time of year';
  return 'Lower than usual for this time of year';
}

function windowLabel(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  const f = off => new Date(d.getTime() + off*86400000).toLocaleDateString('en-US',{month:'short',day:'numeric'});
  return `${f(-15)} – ${f(15)}`;
}

function renderIndex(kind, v) {
  const valEl = document.getElementById(`${kind}Val`);
  const mark  = document.getElementById(`${kind}Mark`);
  const cmp   = document.getElementById(`${kind}Cmp`);
  if (!valEl || !mark || !cmp) return;

  valEl.textContent = v != null ? Math.round(v) : '—';
  valEl.style.color = state.fm.saved ? 'var(--muted)' : idxColor(kind, v);

  const p = pctOf(kind, v);
  const c = state.clim;
  if (p == null) {
    mark.style.display = 'none';
    cmp.textContent = v == null && state.fm.held ? 'Hidden. The reason is under Dead Fuel Moisture.'
      : v == null ? 'No FEMS value for this station today.'
      : c?.failed ? 'Station history unavailable — no comparison possible.'
      : 'Loading station history…';
    return;
  }
  mark.style.display = 'block';
  mark.style.left = `${Math.min(98, Math.max(2, p))}%`;
  mark.style.background = pctColor(p);
  cmp.innerHTML = `<b style="color:${pctColor(p)}">${pctPhrase(p)}.</b> `
    + `Higher than ${p}% of ${windowLabel(c.date)} days at ${esc(state.fm.station || 'this station')}, ${esc(c.data.firstYear)}–${esc(c.data.lastYear)}.`;
}

// ── NWS Jackson (JKL) Red Flag criteria — check against current readings ──
// Each row says what it actually compares: the criteria are afternoon-min RH and 20-ft wind,
// while the readings are the latest airport obs (10 m wind) or RAWS obs (20-ft wind), whichever station is nearer, and the FEMS daily-min 10-hr.
function renderRedFlag() {
  const {wx, fm} = state;
  const wsrc = state.wxSources?.wind;
  const femsOk = fm.fm10 != null && !fm.estimated;
  const rows = [
    { id:'rf10', val: femsOk ? fm.fm10 : null, ok: v => v <= RF_10HR, fmt: v => `${v.toFixed(1)}%`,
      none: 'no FEMS data',
      lbl: femsOk ? (fm.hourly
                      ? `10-hr now at ${fm.station || 'RAWS'} (FEMS hourly, ${fm.nowAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}) (criterion is afternoon min ≤ ${RF_10HR}%)`
                      : `10-hr ${fm.station || 'RAWS'} FEMS daily min${fm.obsDate ? ` ${fm.obsDate}` : ''} (criterion ≤ ${RF_10HR}%)`)
                  : `10-hr fuels (criterion ≤ ${RF_10HR}%)` },
    { id:'rfRH', val: wx.rh, ok: v => v <= RF_RH, fmt: v => `${v}%`, none: 'no data',
      lbl: wx.rh != null ? `RH now ${wx.rh}% (criterion is afternoon min ≤ ${RF_RH}%)` : `RH (criterion is afternoon min ≤ ${RF_RH}%)` },
    { id:'rfWind', val: wx.wind, ok: v => v >= RF_WIND, fmt: v => `${v} mph`, none: 'no data',
      lbl: wx.wind != null ? `Wind now ${wx.wind} mph at ${wsrc?.source === 'RAWS' ? `${wsrc.name} 20 ft` : `${wsrc?.id || 'airport'} 10 m`} (criterion 20-ft ≥ ${RF_WIND} mph)`
                           : `Wind (criterion 20-ft ≥ ${RF_WIND} mph)` },
  ];
  let met = 0, known = 0;
  for (const r of rows) {
    const el = document.getElementById(r.id); if (!el) continue;
    const has = r.val != null, hit = has && r.ok(r.val);
    if (has) known++;
    if (hit) met++;
    el.classList.toggle('met', hit);
    // No data → no ✓/✗ at all (a "?" or ✗ would read as a check that was made)
    el.querySelector('.rfmark').textContent = !has ? '' : hit ? '✓' : '✗';
    el.querySelector('.rflbl').textContent  = r.lbl;
    el.querySelector('.rfval').textContent  = has ? r.fmt(r.val) : r.none;
  }
  const sum = document.getElementById('rfSum'); if (!sum) return;
  const lead = known < 3 ? `${met} of 3 met (${3-known} unknown).` : `${met} of 3 met.`;
  sum.innerHTML = `<b>${lead}</b> NWS considers a Red Flag Warning when all three line up. `
    + `This only checks current readings — official warnings appear in the alert box under Live Conditions.`;
}

// Name kept from the old rating code: fems.js / wx.js / main.js call recalc() when data changes
export function recalc() {
  const intro = document.getElementById('dIntro');
  if (intro) intro.textContent = state.fm.station
    ? `Official NFDRS values from ${state.fm.station} RAWS${state.fm.obsDate ? ` (${state.fm.obsDate}${state.fm.saved ? ', saved, not current' : ''})` : ''}, compared with the same time of year in past seasons.`
    : 'Official NFDRS values from the selected RAWS, compared with the same time of year in past seasons.';
  renderIndex('erc', state.fm.erc);
  renderIndex('bi',  state.fm.bi);

  const fl = document.getElementById('biFlame');
  if (fl) fl.textContent = state.fm.bi != null
    ? `Rough guide: BI ÷ 10 ≈ ${(state.fm.bi/10).toFixed(1)} ft flames at the head of a fire — for NFDRS fuel model Y, not local litter.`
    : '';
  renderRedFlag();
}
