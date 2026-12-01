// ── Esri basemaps shared by the weather map and the KDF FIRES map ──
// CARTO started requiring an API key (tiles render "API KEY REQUIRED"), so all
// basemaps come from Esri's public tile services. Each basemap is a stack:
// base tiles + optional roads/labels overlays in 'refPane' (the map must create it).
const ESRI      = 'https://server.arcgisonline.com/ArcGIS/rest/services';
const ESRI_ATTR = 'Tiles &copy; <a href="https://www.esri.com">Esri</a> — Esri, USGS, NOAA, HERE, OpenStreetMap contributors';
const esri = (svc, opts = {}) =>
  L.tileLayer(`${ESRI}/${svc}/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, attribution: ESRI_ATTR, ...opts });

export const BASEMAPS = {
  // Terrain shading + roads + labels in a single tile set
  light:   () => [esri('World_Topo_Map')],
  // Dark hillshade terrain, transportation network, and place labels on top
  dark:    () => [
    esri('Elevation/World_Hillshade_Dark',  { maxNativeZoom: 16 }),
    esri('Reference/World_Transportation',  { pane: 'refPane', opacity: 0.55 }),
    esri('Canvas/World_Dark_Gray_Reference', { pane: 'refPane', maxNativeZoom: 16 }),
  ],
  imagery: () => [
    esri('World_Imagery'),
    esri('Reference/World_Transportation',      { pane: 'refPane', opacity: 0.7 }),
    esri('Reference/World_Boundaries_and_Places', { pane: 'refPane' }),
  ],
};
