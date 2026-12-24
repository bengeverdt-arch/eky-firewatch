// ── Shared mutable state ──
// All modules import this object and mutate its properties directly.
export const state = {
  LAT: 37.129,
  LON: -84.083,
  locationSource: 'default',
  FEMS_STATION: '157201',
  wx: { temp: null, rh: null, wind: null, gust: null, dew: null, precip: null, windDirDeg: null },
  fm: { fm1: null, fm10: null, fm100: null, fm1000: null, erc: null, bi: null, kbdi: null },
  clim: null, // { station, date, data } — 20-yr ERC/BI history from /fems-clim
  located: false, // true after first resolveLocation() — gates RAWS auto-select
};

export const RAWS_STATIONS = [
  {id:'157201', name:'Peabody',        region:'Eastern KY', agency:'USFS', elev:1473, lat:37.13769, lon:-83.57789},
  {id:'152001', name:'Triangle Mtn',   region:'Eastern KY', agency:'USFS', elev:1364, lat:38.177,   lon:-83.40681},
  {id:'154801', name:'Big Sandy',      region:'Eastern KY', agency:'S&PF', elev:1180, lat:37.74883, lon:-82.64122},
  {id:'156001', name:'Jackson Co AP',  region:'Eastern KY', agency:'S&PF', elev:1388, lat:37.59194, lon:-83.31475},
  {id:'154401', name:'Pilgrim',        region:'Eastern KY', agency:'USFS', elev:1272, lat:37.43614, lon:-83.96033},
  {id:'157002', name:'Big Swag',       region:'Eastern KY', agency:'USFS', elev:1400, lat:36.87267, lon:-84.42325},
  {id:'159801', name:'Yellow Creek',   region:'Eastern KY', agency:'NPS',  elev:1090, lat:36.60361, lon:-83.69611},
  {id:'159501', name:'Alpine',         region:'Eastern KY', agency:'S&PF', elev:853,  lat:36.79556, lon:-85.38028},
  {id:'156502', name:'Houchin Meadow', region:'Eastern KY', agency:'NPS',  elev:774,  lat:37.13167, lon:-86.14806},
  {id:'150703', name:'Crittenden',     region:'Central/Western KY', agency:'S&PF', elev:935, lat:38.76917, lon:-84.60194},
  {id:'151191', name:'Greenville',     region:'Central/Western KY', agency:'S&PF', elev:552, lat:37.2734,  lon:-87.20219},
  {id:'55522265',name:'Ft Campbell',   region:'Central/Western KY', agency:'DOD',  elev:540, lat:36.71557, lon:-87.73376},
  {id:'159901', name:'KYLBL',          region:'Central/Western KY', agency:'USFS', elev:649, lat:36.77805, lon:-88.05713},
];

// ── FEMS data error hold (user decision 2026-12-22) ──
// FEMS restarted its observed NFDRS model from defaults at 2026-12-15 00Z (KBDI 100, 100/1000-hr 30 %,
// ERC 0 at every station), so observed 100-hr, 1000-hr, ERC, BI and KBDI from then on are wrong.
// They are blanked, never replaced by forecast or estimated values. 1-hr / 10-hr stay.
// LIFTED 2026-12-24 (user OK): FEMS corrected its history, checked at all 11 reporting KY stations.
// To hide them again, set this to the first bad day, e.g. '2026-12-15'.
export const FEMS_HOLD_FROM = null;
export const FEMS_HOLD_MSG  = 'unavailable: FEMS data error';
export const femsHeld = day => !!FEMS_HOLD_FROM && !!day && String(day).slice(0, 10) >= FEMS_HOLD_FROM;
// Stations whose KBDI alone is wrong in FEMS (user decision 2026-12-24). Yellow Creek went 153 → 444
// between Nov 20 and Dec 1, 2026 while its fuels got wetter, then to 538 on Dec 21. Other stations: ≤ 237.
export const BAD_KBDI = new Set(['159801']);
// Observed row { fm100, fm1000, … } → copy without the wrong values
// The worker also checks each station by itself and blanks a restart there (femsCheck in worker.js, 2.5+).
export const scrubObs = (row, day) => row && femsHeld(day)
  ? { ...row, fm100: null, fm1000: null, erc: null, bi: null, kbdi: null, held: true } : row;
