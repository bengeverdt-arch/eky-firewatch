// ── KDF FIRES page: Leaflet map ──
import { kstate } from './state.js';
import { BASEMAPS } from '../basemaps.js';
import { statusColor, esc, fetchJSON, fmtAcres } from './util.js';

let basemap, incLayer, meMarker, firmsLayer = null, imageryOn = false;
let onSelect = () => {}, onBackground = () => {}, onPin = () => {};
const LABEL_ZOOM = 10; // at z10 a 5 km circle is ~70 px across — room for a name

export function initMap({ select, background, pin }) {
  onSelect = select; onBackground = background; onPin = pin;
  // No zoom buttons or scale bar — pinch / scroll wheel / double-tap zoom (user's call).
  const map = L.map('kdfMap', { zoomControl: false, attributionControl: false, center: [37.6, -83.8], zoom: 8 });
  kstate.map = map;
  // Esri's terms require their credit ON the map; keep it to one faint, tiny line, no Leaflet prefix
  L.control.attribution({ position: 'bottomright', prefix: false }).addTo(map);

  map.createPane('refPane');
  map.getPane('refPane').style.zIndex = 260;
  map.getPane('refPane').style.pointerEvents = 'none';
  map.createPane('incPane');
  map.getPane('incPane').style.zIndex = 420;
  map.createPane('firmsPane'); // satellite dots sit above fire circles so they stay clickable
  map.getPane('firmsPane').style.zIndex = 430;

  basemap = L.layerGroup().addTo(map);
  setBasemap();
  // Fire names only when zoomed in enough to read them; zoomed out it's just circles
  // (the selected fire keeps its label). Keeps a busy day from turning into a pile of labels.
  const labelsByZoom = () => map.getContainer().classList.toggle('kdf-hide-labels', map.getZoom() < LABEL_ZOOM);
  map.on('zoomend', labelsByZoom); labelsByZoom();
  incLayer = L.layerGroup().addTo(map);
  map.on('click', e => (kstate.pinMode ? onPin(e.latlng) : onBackground()));
  // Map container size changes with the window AND with the health strip wrapping/unwrapping
  if (window.ResizeObserver) new ResizeObserver(() => map.invalidateSize()).observe(document.getElementById('kdfMap'));
  else window.addEventListener('resize', () => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 300);
  return map;
}

export function setBasemap() {
  if (!basemap) return;
  basemap.clearLayers();
  const key = imageryOn ? 'imagery' : document.documentElement.classList.contains('light') ? 'light' : 'dark';
  tiles = { ok: 0, bad: 0 };
  const mine = tiles; // a late answer from the basemap just replaced must not count
  BASEMAPS[key]().forEach(l => {
    l.on('tileload', () => { mine.ok++; if (mine === tiles) mapNote(); });
    l.on('tileerror', () => { mine.bad++; if (mine === tiles) mapNote(); });
    basemap.addLayer(l);
  });
  mapNote();
}

// The background map is not stored on the phone (sw.js leaves tiles alone), so with no signal
// it is just black/blank. Say so, and point to the saved maps, which do open offline (maps/sw.js).
let tiles = { ok: 0, bad: 0 };
export function mapNote() {
  const el = document.getElementById('mapNote'), off = navigator.onLine === false;
  const show = tiles.bad > 0 && (off || !tiles.ok);
  el.hidden = !show;
  if (!show) return;
  const n = kstate.savedMapCount || 0;
  const what = tiles.ok ? "some of the background map can't load." : "background map can't load.";
  el.textContent = (off ? 'No signal: ' + what : what[0].toUpperCase() + what.slice(1)) +
    (n ? ` Your saved map${n === 1 ? ' still opens' : 's still open'} from the ☰ list.` : '');
}
// Signal back → Leaflet doesn't retry failed tiles by itself, so ask for the background again
addEventListener('online', () => { if (tiles.bad) setBasemap(); });
addEventListener('offline', () => mapNote());

export function toggleImagery(btn) {
  imageryOn = !imageryOn;
  btn.classList.toggle('act', imageryOn);
  setBasemap();
}

export function drawMe() {
  const { me, map } = kstate;
  if (!map) return;
  if (meMarker) meMarker.remove();
  meMarker = L.marker([me.lat, me.lon], {
    icon: L.divIcon({ className: 'kdf-me', iconSize: [18, 18], iconAnchor: [9, 9], html: '<span></span>' }),
    zIndexOffset: 1000, keyboard: false,
  }).bindTooltip(me.source === 'gps' ? 'You (GPS)' : `Distances from ${esc(me.label)}`, { direction: 'top', offset: [0, -8] })
    .addTo(map);
}

// Each incident is a circle the size of KDF's obscuring radius — deliberately no center pin,
// because a pin would suggest a precision the data doesn't have.
export function drawIncidents(list) {
  if (!incLayer) return;
  incLayer.clearLayers();
  for (const i of list) {
    // Fires that left KDF's list: faint grey dotted outline, no fill
    const c = i.inFeed ? statusColor(i.status) : statusColor('Out');
    const sel = kstate.selected === i.number;
    const circ = L.circle([i.lat, i.lon], {
      radius: i.radius, pane: 'incPane', color: c, weight: sel ? 4 : (i.inFeed ? 2 : 1.5), opacity: i.inFeed ? 0.95 : 0.7,
      fillColor: c, fillOpacity: sel ? 0.32 : (!i.inFeed ? 0.03 : i.ongoing ? 0.2 : 0.1),
      dashArray: i.ongoing ? null : (i.inFeed ? '6 5' : '2 5'),
    });
    // Name, then KDF's current reported size underneath (left off when KDF gives no size)
    const acres = i.size != null && !isNaN(i.size) ? `<span class="kl-ac">${fmtAcres(i.size)} ac</span>` : '';
    circ.bindTooltip(`<span class="kl-nm">${esc(i.name)}</span>${acres}`, { permanent: true, direction: 'center',
      className: 'kdf-lbl' + (sel ? ' sel' : '') + (i.inFeed ? '' : ' gone') });
    // On phones, re-aim so the tapped fire isn't hidden under the drawer
    circ.on('click', e => { L.DomEvent.stopPropagation(e); if (kstate.pinMode) { onPin(e.latlng); return; } onSelect(i.number, window.matchMedia('(max-width: 760px)').matches); });
    circ.addTo(incLayer);
  }
}

export function fitAll(list) {
  const { map, me } = kstate;
  if (!map) return;
  const pts = list.map(i => [i.lat, i.lon]);
  if (!pts.length) { map.setView([me.lat, me.lon], 8); return; }
  pts.push([me.lat, me.lon]);
  map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 10 });
}

// On phones the drawer covers the bottom ~60% of the map, so aim the fire into the top part.
export function flyTo(i) {
  const { map } = kstate;
  if (!map) return;
  const zoom = Math.max(map.getZoom(), 10);
  let target = L.latLng(i.lat, i.lon);
  if (window.matchMedia('(max-width: 760px)').matches) {
    const p = map.project(target, zoom).add([0, map.getSize().y * 0.3]);
    target = map.unproject(p, zoom);
  }
  map.flyTo(target, zoom, { duration: 0.6 });
}

// ── Optional overlays from existing worker routes ──
// FIRMS detection time: acq_utc (ISO, newer worker) → local date + time; else acq_date (epoch ms at
// midnight UTC, or a date string) → the UTC date only — the hour isn't known then.
function firmsWhen(p) {
  const t = p.acq_utc ? new Date(p.acq_utc) : null;
  if (t && !isNaN(t)) return t.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const v = p.acq_date;
  if (v == null || v === '') return 'time unknown';
  const d = new Date(typeof v === 'number' || /^\d+$/.test(v) ? +v : v);
  return isNaN(d) ? 'time unknown' : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} (UTC date)`;
}

export async function toggleFirms(btn) {
  const { map } = kstate;
  if (firmsLayer) { map.removeLayer(firmsLayer); firmsLayer = null; btn.classList.remove('act'); btn.textContent = '⬤ SATELLITE HEAT'; return; }
  btn.classList.add('act'); btn.textContent = '⬤ SATELLITE HEAT…';
  try {
    const d = await fetchJSON('/firms');
    if (!btn.classList.contains('act')) return; // toggled off while loading
    const feats = (d.features || []).filter(f => Array.isArray(f.geometry?.coordinates));
    firmsLayer = L.layerGroup(feats.map(f => {
      const [lon, lat] = f.geometry.coordinates, p = f.properties || {};
      return L.circleMarker([lat, lon], { radius: 5, color: '#ffaa00', weight: 1, fillColor: '#ff8c00', fillOpacity: 0.85,
                                          pane: 'firmsPane', bubblingMouseEvents: false })
        .bindPopup(`<b>🛰️ Satellite heat detection</b><br>Detected ${esc(firmsWhen(p))} (${p.daynight === 'N' ? 'night' : 'day'} pass)<br>
                    Fire power: ${esc(p.frp ?? '—')} MW<br><span class="kdf-pnote">VIIRS, last 48 hr. Can include non-fire heat sources.</span>`);
    })).addTo(map);
    btn.textContent = `⬤ SATELLITE HEAT (${feats.length})`;
  } catch (e) {
    btn.classList.remove('act'); btn.textContent = '⬤ SATELLITE HEAT ✕';
    btn.title = `Couldn't load: ${e.message}`;
  }
}
