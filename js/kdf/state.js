// ── KDF FIRES page: shared mutable state ──
import { DEFAULT_LOC, FILTER_STATUSES, store } from './util.js';

function loadFilters() {
  try {
    const saved = JSON.parse(store.get('kdfFilters') || 'null');
    if (Array.isArray(saved)) return new Set(saved.filter(s => FILTER_STATUSES.includes(s)));
  } catch { /* fall through */ }
  return new Set(FILTER_STATUSES);
}

export const kstate = {
  allIncidents: null,     // everything /kdf sent, incl. recently dropped (map cleanup)
  incidents: [],          // normalized incidents from /kdf (see app.js normalize())
  meta: null,             // meta block from the last good /kdf response
  lastLoadOk: null,       // Date of last successful /kdf fetch
  lastLoadError: null,    // message if the most recent fetch failed
  lastLoadNet: false,     // …and it failed for lack of connection (network error / timeout)
  gpsOldFixAt: null,      // ms: "you" is a saved earlier GPS fix from then, no live fix yet (null = live)
  me: { ...DEFAULT_LOC }, // { lat, lon, label, source: 'default' | 'gps' }
  selected: null,         // incident number shown in the drawer
  filters: loadFilters(), // statuses shown
  sort: store.get('kdfSort') || 'near',
  showDropped: store.get('kdfDropped') === '1', // include fires that recently left KDF's list
  responded: new Map(),   // crew response log: number → marked_at
  respondedOk: false,     // log reachable (worker route deployed + DB up)
  map: null,
};

export function saveFilters() {
  store.set('kdfFilters', JSON.stringify([...kstate.filters]));
  store.set('kdfSort', kstate.sort);
  store.set('kdfDropped', kstate.showDropped ? '1' : '0');
}
