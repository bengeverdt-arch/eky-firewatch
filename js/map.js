// ── Leaflet map init, fire data, RAWS markers, layer toggles ──
import { state, RAWS_STATIONS, FEMS_HOLD_MSG } from './state.js';
import { workerFetch } from './api.js';
import { DIAG, esc } from './diag.js';
import { BASEMAPS } from './basemaps.js';

let rawsGroup    = null;
let firmsGroup   = null;
let fuelLayer    = null; // LANDFIRE FBFM40 WMS overlay
let basemapLayer = null; // reference kept for light/dark swap
let imageryOn    = false;
let userMarker   = null;
let rawsMarkers  = {}; // id → L.marker

export function initLeafletMap() {
  DIAG.info('MAP', 'Initializing Leaflet map');
  state.kyMap = L.map('kyMapDiv', { center: [37.4, -83.8], zoom: 7 });
  setTimeout(() => state.kyMap?.invalidateSize(), 500);

  // Reference (roads/labels) pane — above LANDFIRE (250) so labels stay readable,
  // below vector overlays (400). Non-interactive so clicks reach the map.
  state.kyMap.createPane('refPane');
  state.kyMap.getPane('refPane').style.zIndex = 260;
  state.kyMap.getPane('refPane').style.pointerEvents = 'none';

  basemapLayer = L.layerGroup().addTo(state.kyMap);
  setBasemap(document.documentElement.classList.contains('light') ? 'light' : 'dark');

  // LANDFIRE fuel model WMS — custom pane (z-index 250) keeps it above the
  // basemap but below all vector overlays, AND outside the tile pane CSS filter
  // so fuel model colors render accurately.
  state.kyMap.createPane('landfirePave');
  state.kyMap.getPane('landfirePave').style.zIndex = 250;

  fuelLayer = L.tileLayer.wms('https://edcintl.cr.usgs.gov/geoserver/landfire/conus_2024/ows', {
    layers:      'LF2024_FBFM40_CONUS',
    format:      'image/png',
    transparent: true,
    opacity:     0.72,
    pane:        'landfirePave',
    attribution: '<a href="https://landfire.gov" target="_blank">LANDFIRE 2024 · USGS</a>',
  });
  // Not added to map yet — user toggles it on

  // Layer groups — each toggleable independently
  rawsGroup  = L.layerGroup().addTo(state.kyMap);

  firmsGroup = L.markerClusterGroup({
    maxClusterRadius: 40,
    iconCreateFunction: c => {
      const n = c.getChildCount();
      return L.divIcon({
        html: `<div style="background:rgba(200,90,0,.85);color:#fff;border-radius:50%;
               width:28px;height:28px;display:flex;align-items:center;justify-content:center;
               font-size:10px;font-weight:700;border:1.5px solid #ffaa00;
               box-shadow:0 0 8px rgba(255,140,0,.6)">${n}</div>`,
        className: '', iconSize: [28, 28], iconAnchor: [14, 14],
      });
    },
  }); // off by default


  // User location marker (starts at default, updates on GPS)
  userMarker = L.marker([state.LAT, state.LON], { icon: makeUserIcon() })
    .addTo(state.kyMap)
    .bindPopup(makeUserPopup());

  // Draw all RAWS stations
  renderRawsMarkers();

  DIAG.ok('MAP', 'Leaflet initialized');
  // Fire data is loaded by loadAll() — not here, to avoid a duplicate fetch at startup
}

// ── User location marker ──
function makeUserIcon() {
  return L.divIcon({
    html: `<div style="width:12px;height:12px;border-radius:50%;
      background:rgba(0,229,160,.4);border:2px solid #00e5a0;
      box-shadow:0 0 12px rgba(0,229,160,.6)"></div>`,
    className: '', iconAnchor: [6, 6],
  });
}

function makeUserPopup() {
  const src = state.locationSource === 'gps'    ? 'GPS location'
            : state.locationSource === 'manual' ? 'Pinned location'
            : 'London KY (default)';
  return `<div style="font-family:monospace;font-size:11px;line-height:1.5">
    <b style="color:#00e5a0">${src}</b><br>
    ${state.LAT.toFixed(4)}°N · ${Math.abs(state.LON).toFixed(4)}°W
  </div>`;
}

export function updateUserMarker(lat, lon) {
  if (!userMarker) return;
  userMarker.setLatLng([lat, lon]);
  userMarker.setPopupContent(makeUserPopup());
}

// ── RAWS station markers ──
function haverMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
    Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

// Station-FM mode (set by fmlayer.js): id → { day, obs, iso, color(v) } or null
let rawsFm = null;

function makeRawsFmIcon(isActive, fm) {
  const v = fm?.now?.fm10 ?? fm?.day?.fm10;   // TODAY: latest hourly reading when fresh
  const bg = v != null ? fm.color(v) : '#555';
  const ring = isActive ? '2.5px solid #fff' : '1.5px solid rgba(0,0,0,.55)';
  const txt = v != null ? Math.round(v) : '—';
  return L.divIcon({
    html: `<div style="width:26px;height:26px;border-radius:50%;background:${bg};border:${ring};
      display:flex;align-items:center;justify-content:center;font:700 11px monospace;color:#111;
      box-shadow:0 0 6px rgba(0,0,0,.6)">${txt}</div>`,
    className: '', iconSize: [26, 26], iconAnchor: [13, 13],
  });
}

function makeRawsIcon(isActive, id) {
  if (rawsFm) return makeRawsFmIcon(isActive, rawsFm[id]);
  return isActive
    ? L.divIcon({
        html: `<div style="width:14px;height:14px;border-radius:50%;
          background:#ffab00;border:2px solid #ff4500;
          box-shadow:0 0 14px rgba(255,171,0,.9)"></div>`,
        className: '', iconAnchor: [7, 7],
      })
    : L.divIcon({
        html: `<div style="width:9px;height:9px;border-radius:50%;
          background:#3d3000;border:1.5px solid #ffab00;
          box-shadow:0 0 5px rgba(255,171,0,.35)"></div>`,
        className: '', iconAnchor: [4, 4],
      });
}

function makeRawsPopup(s) {
  const isActive = state.FEMS_STATION === s.id;
  const distStr  = (state.locationSource !== 'default')
    ? `${haverMi(state.LAT, state.LON, s.lat, s.lon).toFixed(1)} mi from you · ` : '';
  const action   = isActive
    ? `<span style="color:#00e5a0">✓ Currently selected</span>`
    : `<a href="#" data-act="station" data-arg="${s.id}"
         style="color:#ff4500;text-decoration:none">▶ Use as fuel moisture source</a>`;
  return `<div style="font-family:monospace;font-size:11px;line-height:1.7">
    <b style="color:#ffab00">${s.name}</b><br>
    ${s.agency} · ${s.region}<br>
    <span style="color:#888">${distStr}${s.elev.toLocaleString()} ft elev</span><br>
    ${rawsFm ? makeRawsFmBlock(rawsFm[s.id]) : ''}
    ${action}
  </div>`;
}

function makeRawsFmBlock(fm) {
  const f = x => x != null ? x.toFixed(1) + '%' : '—';
  // FEMS forecast rows often carry 0 as a placeholder hour (all zeros on the
  // last days), so 0 is treated as unknown rather than shown as midnight.
  const hr = h => !h ? '' : ` <span style="color:#888">@${h % 12 || 12}${h < 12 ? 'am' : 'pm'}</span>`;
  const slow = r => r.held ? `<span style="color:#ffab00">100-hr, 1000-hr ${FEMS_HOLD_MSG}</span>`
    : `100-hr ${f(r.fm100)} · 1000-hr ${f(r.fm1000)}`;
  const row = (lbl, r) => r
    ? `<span style="color:#888">${lbl}</span><br>
       Min 1-hr ${f(r.fm1)}${hr(r.t1)} · Min 10-hr ${f(r.fm10)}${hr(r.t10)}<br>
       ${slow(r)}<br>`
    : `<span style="color:#888">${lbl}: no data</span><br>`;
  const dayLbl = fm?.iso
    ? 'FEMS forecast ' + new Date(fm.iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    : 'FEMS forecast';
  const obsLbl = fm?.obs ? `Last full day observed (${esc(fm.obs.date)})` : 'Last full day observed';
  const nowRow = fm?.now
    ? `<span style="color:#888">Now · FEMS hourly ${fm.now.at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span><br>
       1-hr ${f(fm.now.fm1)} · 10-hr ${f(fm.now.fm10)}<br>
       ${slow(fm.now)}<br>`
    : '';
  return `<div style="border-top:1px solid #444;margin:4px 0;padding-top:4px">
    ${nowRow}${row(dayLbl, fm?.day)}${row(obsLbl, fm?.obs)}</div>`;
}

export function setRawsFm(map) {
  rawsFm = map;
  updateMapRawsSelection(state.FEMS_STATION);
}

export function ensureRawsVisible() {
  if (!state.kyMap || state.kyMap.hasLayer(rawsGroup)) return;
  state.kyMap.addLayer(rawsGroup);
  document.getElementById('lyrRaws')?.classList.add('act');
}

function renderRawsMarkers() {
  rawsGroup.clearLayers();
  rawsMarkers = {};
  for (const s of RAWS_STATIONS) {
    const m = L.marker([s.lat, s.lon], { icon: makeRawsIcon(s.id === state.FEMS_STATION, s.id) })
      .bindPopup(makeRawsPopup(s));
    m.addTo(rawsGroup);
    rawsMarkers[s.id] = m;
  }
}

export function updateMapRawsSelection(id) {
  for (const [sid, marker] of Object.entries(rawsMarkers)) {
    marker.setIcon(makeRawsIcon(sid === id, sid));
    const s = RAWS_STATIONS.find(x => x.id === sid);
    if (s) marker.setPopupContent(makeRawsPopup(s));
  }
}

// ── Layer toggle (called from HTML onclick) ──
export function toggleMapLayer(name, btn) {
  if (name === 'radar') {
    if (!state.kyMap) return;
    if (btn.classList.contains('act')) {
      btn.classList.remove('act');
      unloadRadar();
    } else {
      btn.classList.add('act');
      loadRadar();
    }
    return;
  }

  const layer = name === 'raws'      ? rawsGroup
              : name === 'firms'     ? firmsGroup
              : name === 'landfire'  ? fuelLayer
              : null;
  if (!layer || !state.kyMap) return;
  if (state.kyMap.hasLayer(layer)) {
    state.kyMap.removeLayer(layer);
    btn.classList.remove('act');
    if (name === 'landfire') {
      const fl = document.getElementById('fuelLegend');
      if (fl) fl.style.display = 'none';
    }
  } else {
    // Fuel layer sits in its own pane below the vector overlays
    if (name === 'landfire') {
      layer.addTo(state.kyMap);
      const fl = document.getElementById('fuelLegend');
      if (fl) fl.style.display = 'block';
    } else {
      state.kyMap.addLayer(layer);
    }
    btn.classList.add('act');
  }
}

// ── Fire data (FIRMS satellite hotspots) ──
// National incident + perimeter layers were cut (owner: never used operationally; worker no longer serves them).

// FIRMS detection time. New worker: acq_utc (ISO, real pass time). Old worker: acq_date only
// (epoch ms at midnight UTC — the time part is meaningless), so show just the UTC calendar date.
function firmsWhen(p) {
  const word = p.daynight === 'D' ? 'day pass' : p.daynight === 'N' ? 'night pass' : '';
  const pass = word ? ` (${word})` : '';
  const t = p.acq_utc ? new Date(p.acq_utc) : null;
  if (t && !isNaN(t)) {
    return `${t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ` +
           `${t.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}${pass}`;
  }
  if (p.acq_date != null) {
    const d = new Date(typeof p.acq_date === 'number' ? p.acq_date : String(p.acq_date));
    if (!isNaN(d)) return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} (UTC date${word ? `; ${word}` : ''})`;
  }
  return `unknown time${pass}`;
}

// Counts from the last successful load of each source — kept when a refresh of that source fails
const lastCount = { firms: null };

export async function loadFireData() {
  fireStatus = 'Loading fire data...'; showMapStatus();

  const firmsData = await workerFetch('/firms', 'MAP-FIRMS');
  // Only clear and redraw when the fetch succeeded. On failure the old markers stay up and
  // the status line says the source is unavailable (not "0").
  const okFirms = Array.isArray(firmsData?.features);

  if (okFirms) {
    DIAG.ok('MAP-FIRMS', `${firmsData.count} VIIRS detections`);
    firmsGroup.clearLayers();
    const firmsMarkers = [];
    firmsData.features.forEach(f => {
      if (!f.geometry?.coordinates) return;
      const [lon, lat] = f.geometry.coordinates;
      const p = f.properties || {};
      const frp = Number(p.frp) || 0;
      const sz  = Math.min(10, 4 + frp / 15);
      const m = L.marker([lat, lon], {
        icon: L.divIcon({
          html: `<div style="width:${sz}px;height:${sz}px;border-radius:50%;
            background:rgba(255,140,0,.85);border:1px solid #ffaa00;
            box-shadow:0 0 ${sz}px rgba(255,140,0,.6)"></div>`,
          className: '', iconAnchor: [sz/2, sz/2],
        }),
      });
      m.bindPopup(`<div style="font-family:monospace;font-size:11px;line-height:1.6">
        <b style="color:#ff8c00">🛰️ VIIRS Thermal Detection</b><br>
        Detected ${esc(firmsWhen(p))}<br>
        Brightness: ${esc(p.bright_ti4 || '—')} K<br>
        Fire Power: ${esc(p.frp || '—')} MW<br>
        Confidence: ${esc(p.confidence || '—')}
      </div>`);
      firmsMarkers.push(m);
    });
    firmsGroup.addLayers(firmsMarkers);
    lastCount.firms = firmsMarkers.length;
  }

  fireStatus = (okFirms ? `${lastCount.firms} satellite hotspots (48 hr)`
    : `Satellite hotspots: unavailable${lastCount.firms != null ? ` (showing last ${lastCount.firms})` : ''}`) +
    ` · Updated ${new Date().toLocaleTimeString()}`;
  showMapStatus();
}

// Status line under the map header. Pin mode borrows it for its instructions.
let fireStatus = 'Initializing fire map...';
function showMapStatus() {
  const el = document.getElementById('mapStatus'); if (!el) return;
  el.textContent = state.pinMode
    ? '📍 Tap the map to set your location · tap SET LOC again to cancel'
    : fireStatus;
  el.classList.toggle('pinmode', !!state.pinMode);
}

// ── Weather Radar (RainViewer) ──
let radarFrames  = [];
let radarLayers  = [];
let radarTimer   = null;
let radarIdx     = -1;
let radarHost    = 'https://tilecache.rainviewer.com';

async function loadRadar() {
  try {
    const data = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
    // only ever a RainViewer host (the address comes from their JSON)
    if (/^https:\/\/[a-z0-9.-]+\.rainviewer\.com$/.test(data.host || '')) radarHost = data.host;
    radarFrames = [
      ...(data.radar.past    || []).map(f => ({ ...f, kind: 'obs'  })),
      ...(data.radar.nowcast || []).map(f => ({ ...f, kind: 'fcst' })),
    ];
    radarLayers = radarFrames.map(f =>
      // RainViewer only serves radar tiles to zoom 7 — past that, Leaflet scales the z7 tile up
      // instead of requesting tiles that come back as "zoom level not supported"
      L.tileLayer(`${radarHost}${f.path}/256/{z}/{x}/{y}/6/1_1.png`, {
        opacity: 0.7, tileSize: 256, zIndex: 310, pane: 'tilePane', maxNativeZoom: 7,
      })
    );
    const ctrl = document.getElementById('radarCtrl');
    if (ctrl) ctrl.style.display = 'flex';
    showRadarFrame((data.radar.past?.length ?? 1) - 1);
    playRadar();
    DIAG.ok('RADAR', `${radarFrames.length} frames loaded (${data.radar.past?.length} obs + ${data.radar.nowcast?.length} nowcast)`);
  } catch (e) {
    DIAG.warn('RADAR', `RainViewer load failed: ${e.message}`);
  }
}

function showRadarFrame(idx) {
  if (radarIdx >= 0 && radarLayers[radarIdx]) state.kyMap.removeLayer(radarLayers[radarIdx]);
  radarIdx = Math.max(0, Math.min(idx, radarLayers.length - 1));
  if (radarLayers[radarIdx]) radarLayers[radarIdx].addTo(state.kyMap);
  updateRadarUI();
}

function playRadar() {
  if (radarTimer) clearInterval(radarTimer);
  radarTimer = setInterval(() => showRadarFrame((radarIdx + 1) % radarFrames.length), 450);
  const btn = document.getElementById('radarPlayBtn');
  if (btn) btn.textContent = '⏸';
}

function pauseRadar() {
  if (radarTimer) { clearInterval(radarTimer); radarTimer = null; }
  const btn = document.getElementById('radarPlayBtn');
  if (btn) btn.textContent = '▶';
}

function updateRadarUI() {
  const frame = radarFrames[radarIdx];
  if (!frame) return;
  const d = new Date(frame.time * 1000);
  const timeStr = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
  const kindEl = document.getElementById('radarKind');
  if (kindEl) {
    kindEl.textContent = frame.kind === 'fcst' ? 'NOWCAST' : 'OBSERVED';
    kindEl.style.color = frame.kind === 'fcst' ? '#a78bfa' : 'var(--muted)';
  }
  const timeEl = document.getElementById('radarTime');
  if (timeEl) timeEl.textContent = timeStr;
  const prog = document.getElementById('radarProg');
  if (prog) prog.style.width = `${((radarIdx + 1) / radarFrames.length) * 100}%`;
}

function unloadRadar() {
  pauseRadar();
  radarLayers.forEach(l => { try { state.kyMap.removeLayer(l); } catch {} });
  radarFrames = []; radarLayers = []; radarIdx = -1;
  const ctrl = document.getElementById('radarCtrl');
  if (ctrl) ctrl.style.display = 'none';
}

export function toggleRadarPlay() {
  radarTimer ? pauseRadar() : playRadar();
}

export function stepRadar(dir) {
  pauseRadar();
  showRadarFrame(radarIdx + dir);
}

// ── Map pin-drop mode (manual location) ──
// SET LOC is a toggle: tap → pin mode (next map tap sets the location); tap again (or Esc) → cancel.
let pinHandlers = null; // { click, key } while pin mode is on — guards against stacking handlers

export function enterPinMode(onDrop) {
  if (!state.kyMap) return;
  if (state.pinMode) { exitPinMode(); return; }   // second tap = cancel
  state.pinMode = true;
  state.kyMap.getContainer().style.cursor = 'crosshair';
  const btn = document.getElementById('setPinBtn');
  if (btn) { btn.classList.add('act'); btn.setAttribute('aria-pressed', 'true'); }

  const click = e => {
    exitPinMode();
    onDrop?.(e.latlng.lat, e.latlng.lng);
  };
  const key = e => { if (e.key === 'Escape') exitPinMode(); };
  pinHandlers = { click, key };
  state.kyMap.on('click', click);
  document.addEventListener('keydown', key);
  showMapStatus();
}

function exitPinMode() {
  state.pinMode = false;
  if (pinHandlers) {
    state.kyMap?.off('click', pinHandlers.click);
    document.removeEventListener('keydown', pinHandlers.key);
    pinHandlers = null;
  }
  if (state.kyMap) state.kyMap.getContainer().style.cursor = '';
  const btn = document.getElementById('setPinBtn');
  if (btn) { btn.classList.remove('act'); btn.setAttribute('aria-pressed', 'false'); }
  showMapStatus();
}

// ── Basemaps (Esri — no API key required; definitions shared in basemaps.js) ──
function setBasemap(key) {
  if (!basemapLayer) return;
  basemapLayer.clearLayers();
  BASEMAPS[key]().forEach(l => basemapLayer.addLayer(l));
}

// ── Basemap swap for light/dark theme ──
export function swapBasemap(light) {
  if (!basemapLayer || imageryOn) return;
  setBasemap(light ? 'light' : 'dark');
}

// ── Imagery toggle ──
export function toggleImagery(btn) {
  if (!state.kyMap || !basemapLayer) return;
  imageryOn = !imageryOn;
  if (imageryOn) {
    setBasemap('imagery');
    btn.classList.add('act');
  } else {
    setBasemap(document.documentElement.classList.contains('light') ? 'light' : 'dark');
    btn.classList.remove('act');
  }
}
