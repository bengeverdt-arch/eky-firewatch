// ── Saved tracks/trails per fire (offline fire maps) ──
// Public Overpass servers are often busy: on 2026-12-22, 11 of 50 simulated map builds got no
// tracks. So the cron asks for each listed fire's tracks ahead of time, retries until it gets them,
// and keeps them in D1 (kdf_trails). /mapdata?src=osm serves the saved copy first.
// Runs in its own cron invocation (see wrangler.toml), so it can never disturb the fire-list poll
// and has the free plan's 10 ms CPU to itself. Bodies are stored as TEXT, never parsed.
import { fetchOsm } from './mapdata-worker.js';

const KEEP_AFTER_DROP_MS = 48 * 3600e3;   // maps are needed 48 h at most
const TRIES_PER_RUN  = 2;                 // go easy on the public servers; stop after the first save
const FAST_TRIES     = 12;                // about an hour of 5-min retries, then hourly
const SLOW_RETRY_MS  = 55 * 60e3;
const MIN_RUN_GAP_MS = 3 * 60e3;            // runs are 5 min apart; closer than this = a duplicate start
const MAX_CHARS      = 1.8e6;             // D1 row limit is 2 MB

// The box the app asks for: whole z16 tiles around a 9 mi square.
// MUST match tileGrid() + startOverlays() in js/prep/mapkit.js, or saved copies are never found.
const Z = 16, BOX_MI = 9, MERC_HALF = 20037508.342789244;
export function fireBbox(lat, lon) {
  const W = 256 * 2 ** Z;
  const mPerPx = (2 * MERC_HALF / W) * Math.cos(lat * Math.PI / 180);
  const half = BOX_MI / 2 * 1609.344 / mPerPx;
  const r = lat * Math.PI / 180;
  const cx = (lon + 180) / 360 * W;
  const cy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * W;
  const tile = v => Math.floor(v / 256);
  const xLon = x => x / W * 360 - 180;
  const yLat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / W))) * 180 / Math.PI;
  return [xLon(tile(cx - half) * 256), yLat((tile(cy + half) + 1) * 256),
          xLon((tile(cx + half) + 1) * 256), yLat(tile(cy - half) * 256)].map(v => v.toFixed(5)).join(',');
}

// Saved copy for exactly this box, or null. Never throws: any problem → ask the public servers.
export async function savedTrails(env, bbox) {
  try {
    const r = await env.DB.prepare(`SELECT body FROM kdf_trails WHERE bbox = ? AND body IS NOT NULL LIMIT 1`).bind(bbox).first();
    return r?.body || null;
  } catch (e) { console.error(`[TRAILS] lookup: ${e.message}`); return null; }
}

export async function saveTrails(env, nowMs = Date.now()) {
  const db = env.DB, iso = ms => new Date(ms).toISOString();
  // Cloudflare was seen starting this twice per slot, ~2 s apart (2026-12-22). One atomic statement
  // claims the slot (row '_run'), so the second start stops here instead of asking the servers again.
  const claim = await db.prepare(
    `INSERT INTO kdf_trails (number, last_try_at) VALUES ('_run', ?)
     ON CONFLICT(number) DO UPDATE SET last_try_at = excluded.last_try_at WHERE last_try_at < ?`
  ).bind(iso(nowMs), iso(nowMs - MIN_RUN_GAP_MS)).run();
  if (!claim.meta?.changes) { console.log('[TRAILS] skip: duplicate start'); return { asked: 0, saved: 0, skipped: true }; }

  await db.prepare(
    `DELETE FROM kdf_trails WHERE number IN
       (SELECT number FROM kdf_incidents WHERE in_feed = 0 AND dropped_at < ?)`
  ).bind(iso(nowMs - KEEP_AFTER_DROP_MS)).run();

  // Listed fires with no saved tracks for their current location. Never-tried first (newest fire
  // first), then the longest-waiting, so one stubborn fire can't block the others.
  const { results: todo } = await db.prepare(
    `SELECT i.number, i.lat_approx AS lat, i.lon_approx AS lon
       FROM kdf_incidents i LEFT JOIN kdf_trails t ON t.number = i.number
      WHERE i.in_feed = 1 AND i.lat_approx IS NOT NULL AND i.lon_approx IS NOT NULL
        AND (t.number IS NULL OR t.body IS NULL OR t.lat <> i.lat_approx OR t.lon <> i.lon_approx)
        AND (t.last_try_at IS NULL OR t.tries < ? OR t.last_try_at < ?)
      ORDER BY t.last_try_at IS NOT NULL, t.last_try_at, i.first_seen_at DESC
      LIMIT ?`
  ).bind(FAST_TRIES, iso(nowMs - SLOW_RETRY_MS), TRIES_PER_RUN).all();

  let saved = 0;
  for (const f of todo) {
    const bbox = fireBbox(f.lat, f.lon);
    const buf = await fetchOsm(bbox.split(',').map(Number));
    const body = buf ? new TextDecoder().decode(buf) : null;
    // A 9 mi Kentucky box with no tracks at all is a bad answer, not a real one
    const good = body && body.length <= MAX_CHARS && body.includes('"way"') && body.trimEnd().endsWith('}');
    if (good) {
      await db.prepare(
        `INSERT INTO kdf_trails (number, lat, lon, bbox, body, saved_at, last_try_at, tries) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(number) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, bbox = excluded.bbox,
           body = excluded.body, saved_at = excluded.saved_at, last_try_at = excluded.last_try_at, tries = 0`
      ).bind(f.number, f.lat, f.lon, bbox, body, iso(nowMs), iso(nowMs)).run();
      console.log(`[TRAILS] saved #${f.number} ${Math.round(body.length / 1024)} KB`);
      saved++;
      break;                                                       // one large write per run (CPU limit)
    }
    // Keep any older copy (still right for its own box); only count the try
    await db.prepare(
      `INSERT INTO kdf_trails (number, last_try_at, tries) VALUES (?, ?, 1)
       ON CONFLICT(number) DO UPDATE SET last_try_at = excluded.last_try_at, tries = tries + 1`
    ).bind(f.number, iso(nowMs)).run();
    console.log(`[TRAILS] no answer for #${f.number}`);
  }
  return { asked: todo.length, saved };
}

// For /kdf/health: how many listed fires have saved tracks. null = table missing / DB problem.
export async function trailStatus(db) {
  try {
    return await db.prepare(
      `SELECT COUNT(*) AS listed, COUNT(CASE WHEN t.body IS NOT NULL AND t.lat = i.lat_approx AND t.lon = i.lon_approx THEN 1 END) AS saved,
              MAX(t.saved_at) AS last_saved_at, MAX(t.last_try_at) AS last_try_at
         FROM kdf_incidents i LEFT JOIN kdf_trails t ON t.number = i.number WHERE i.in_feed = 1`).first();
  } catch { return null; }
}
