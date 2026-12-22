/**
 * KDF (Kentucky Division of Forestry) incident feed — poller + history API
 * ========================================================================
 * Imported by worker.js. Two jobs:
 *   1. pollKDF(env)  — runs on the Cron Trigger (every 5 min). Fetches KDF's public
 *      incident feed, validates it, and records new / changed / dropped incidents in D1.
 *   2. handleKdf*()  — HTTP routes the KDF FIRES page reads from.
 *
 * Why a poller: KDF's feed is a rolling window. Out/Closed fires vanish immediately and
 * Controlled fires after ~5 days, so history only exists if we store it ourselves.
 *
 * Why the worker at all: the feed sends "Access-Control-Allow-Origin: *" twice, which
 * browsers reject, so pages can't fetch it directly.
 *
 * Feed facts (verified 2026-12-01):
 *  - Coordinates are deliberately obscured ~5 km (Radius 5000, IsObscured true). Never
 *    treat them as precise; never try to de-obscure.
 *  - Timestamps (Discovery, StatusUpdatedTimestamp…) are UTC with no "Z". Updated is epoch ms.
 *  - StatusUpdatedTimestamp only moves when Status changes — size/containment/resource edits
 *    don't touch it, so change detection hashes the tracked fields instead.
 *
 * D1 binding: env.DB  (schema: db/kdf_schema.sql)
 */

import { trailStatus } from './trails-worker.js';

const KDF_FEED   = 'https://kdf.firesponse.com/public/api/Incident/geojson';
const KDF_UA     = 'EKY-FireWatch/2.0 (cloudflare-worker)';
const KY_BBOX    = { s: 36.3, n: 39.4, w: -89.8, e: -81.7 }; // Kentucky + small margin
const FETCH_TIMEOUT_MS = 20000;
const RETRY_WAITS_MS   = [0, 2000, 6000];                     // 3 attempts
const POLL_LOG_KEEP_DAYS = 30;
const STALE_AFTER_MIN    = 20; // /kdf serves the DB only if a poll succeeded this recently
const MIN_POLL_GAP_MS    = 3 * 60e3; // cron is every 5 min; a poll closer than this to the last is a duplicate
                                     // (3 not 4 min: a late cron run must not make the next on-time one look like a dup)

// Fields that define a "change". Anything else (raw_json, source_updated_at…) is refreshed
// silently without creating an event.
const TRACKED = ['name', 'status', 'county', 'branch', 'size', 'contained', 'resources',
                 'lat_approx', 'lon_approx', 'discovered_at', 'status_updated_at'];

// Columns written to kdf_incidents from a normalized record
const REC_COLS = ['number', 'code', 'guid', 'name', 'status', 'category', 'county', 'branch',
  'discovered_at', 'reported_at', 'status_updated_at', 'source_updated_at',
  'size', 'size_unit', 'contained', 'contained_unit', 'resources', 'protecting_unit',
  'lat_approx', 'lon_approx', 'radius_m', 'is_obscured', 'raw_json'];

// Columns returned by the API (everything except raw_json)
const PUBLIC_COLS = REC_COLS.filter(c => c !== 'raw_json')
  .concat(['in_feed', 'first_seen_at', 'last_seen_at', 'dropped_at']);

export class FeedError extends Error {}

// ─────────────────────────────────────────────
// Normalization helpers
// ─────────────────────────────────────────────
function toUtcIso(v) {
  if (v == null || v === '') return null;
  const d = typeof v === 'number'
    ? new Date(v)
    : new Date(/([zZ]|[+-]\d\d:?\d\d)$/.test(String(v).trim()) ? String(v).trim() : String(v).trim() + 'Z');
  return isNaN(d) ? null : d.toISOString();
}

const num = v => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(+v)) ? null : +v;
const str = v => (v == null ? null : (String(v).trim() || null));

function normNumber(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.trunc(v)) : null;
  const s = String(v).trim().replace(/\.0+$/, ''); // "260113556.0" → "260113556"
  return /^[\w-]{1,40}$/.test(s) ? s : null;
}

// Errors carry the Number when we have one, so the poller knows the incident is still in the
// feed (just unreadable this time) and must not record it as dropped.
function normalizeFeature(f) {
  const p = f?.properties;
  if (!p || typeof p !== 'object') return { error: 'feature has no properties' };
  const number = normNumber(p.Number);
  if (!number) return { error: 'missing/invalid Number' };
  const status = str(p.Status);
  if (!status) return { error: `#${number} missing Status`, number };

  const g = f.geometry;
  if (!g || g.type !== 'Point' || !Array.isArray(g.coordinates)) return { error: `#${number} geometry is not a Point`, number };
  const lon = num(g.coordinates[0]), lat = num(g.coordinates[1]);
  if (lat == null || lon == null || lat < KY_BBOX.s || lat > KY_BBOX.n || lon < KY_BBOX.w || lon > KY_BBOX.e)
    return { error: `#${number} coordinates missing or outside Kentucky`, number };

  return { rec: {
    number,
    code:              str(p.Code),
    guid:              str(p.Id),
    name:              str(p.Name) || 'Unnamed',
    status,
    category:          str(p.Category),
    county:            p.AdminDivision ? str(String(p.AdminDivision).replace(/\s+County\s*$/i, '')) : null,
    branch:            str(p.AdminDivisionUpper),
    discovered_at:     toUtcIso(p.Discovery),
    reported_at:       toUtcIso(p.reporteddate),
    status_updated_at: toUtcIso(p.StatusUpdatedTimestamp),
    source_updated_at: toUtcIso(p.Updated),
    size:              num(p.Size),
    size_unit:         str(p.sizeunit),
    contained:         num(p.Contained),
    contained_unit:    str(p.containmentunit),
    resources:         num(p.Resources),
    protecting_unit:   str(p.protectingunit),
    lat_approx:        Math.round(lat * 1e5) / 1e5,
    lon_approx:        Math.round(lon * 1e5) / 1e5,
    radius_m:          num(p.Radius),
    is_obscured:       p.IsObscured === false ? 0 : 1,
    raw_json:          JSON.stringify(p),
  } };
}

// Validate the whole payload. Throws FeedError on anything that isn't a usable feed, so a
// broken response can never be mistaken for "no fires today".
export function parseFeed(data) {
  if (!data || typeof data !== 'object' || data.type !== 'FeatureCollection' || !Array.isArray(data.features))
    throw new FeedError('KDF feed is not a GeoJSON FeatureCollection');

  const byNum = new Map();
  const skipped = [];
  const skippedNumbers = new Set();
  let duplicates = 0;
  for (const f of data.features) {
    const r = normalizeFeature(f);
    if (r.error) { skipped.push(r.error); if (r.number) skippedNumbers.add(r.number); continue; }
    const prev = byNum.get(r.rec.number);
    if (prev) {
      duplicates++;
      if ((r.rec.source_updated_at || '') <= (prev.source_updated_at || '')) continue; // keep newest
    }
    byNum.set(r.rec.number, r.rec);
  }

  const total = data.features.length;
  if ((total > 0 && byNum.size === 0) || (total >= 4 && skipped.length / total > 0.5)) {
    const why = [...new Set(skipped)].slice(0, 3).join('; ');
    throw new FeedError(`KDF feed schema changed? ${skipped.length}/${total} features unusable (${why})`);
  }
  return { records: [...byNum.values()], total, skipped, skippedNumbers, duplicates };
}

// ─────────────────────────────────────────────
// Fetch with timeout + retries
// ─────────────────────────────────────────────
async function fetchFeedOnce(timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(KDF_FEED, {
      headers: { 'User-Agent': KDF_UA, 'Accept': 'application/json' },
      signal: ctl.signal,
    });
    if (!res.ok) throw new FeedError(`KDF feed returned HTTP ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text); }
    catch { throw new FeedError(`KDF feed is not JSON (starts "${text.slice(0, 60).replace(/\s+/g, ' ')}")`); }
  } catch (e) {
    if (e.name === 'AbortError') throw new FeedError(`KDF feed timed out after ${timeoutMs / 1000}s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Cron uses the patient defaults (3 tries, 20 s each). Page requests pass a quick policy so
// a hung KDF server can't make the map wait a minute.
export async function fetchKdfFeed({ waits = RETRY_WAITS_MS, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let last;
  for (const wait of waits) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try { return parseFeed(await fetchFeedOnce(timeoutMs)); }
    catch (e) { last = e; }
  }
  throw last;
}
const QUICK_FETCH = { waits: [0], timeoutMs: 8000 };
const LAST_SEEN_EVERY_MS = 3600e3; // bump last_seen_at at most hourly (keeps D1 writes low)

async function versionHash(rec) {
  const s = JSON.stringify(TRACKED.map(k => rec[k] ?? null));
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

const same = (a, b) => (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));

// ─────────────────────────────────────────────
// POLLER (Cron Trigger)
// ─────────────────────────────────────────────
// Every write for one poll goes into a single D1 batch (one transaction), and every event
// insert is conditional on the incident row still being in the state we read. So:
//  - a crash mid-poll writes nothing,
//  - re-running on an unchanged feed writes zero events,
//  - two overlapping polls can't double-record a change.
export async function pollKDF(env) {
  const t0 = Date.now();
  const now = new Date(t0).toISOString();
  let claimId = null; // id of this run's kdf_poll_log row (claimed at start)
  const log = { feed_count: null, valid_count: null, skipped_count: null,
                new_count: 0, updated_count: 0, dropped_count: 0, returned_count: 0, note: null };

  try {
    if (!env.DB) throw new Error('D1 binding "DB" is not configured in wrangler.toml');
    const db = env.DB;

    // A second cron (duplicate deploy/trigger) firing at about the same time: do nothing, log
    // nothing. Claim this run's slot up front with ONE atomic statement (ok = 2 = running), so two
    // runs that start together can't both pass; the row is filled in when the poll ends.
    const claim = await db.prepare(
      `INSERT INTO kdf_poll_log (ran_at, ok, note)
       SELECT ?, 2, 'running' WHERE NOT EXISTS (SELECT 1 FROM kdf_poll_log WHERE ran_at > ?)`
    ).bind(now, new Date(t0 - MIN_POLL_GAP_MS).toISOString()).run();
    if (!claim.meta?.changes) {
      console.log(`[KDF] skip: another poll ran in the last ${MIN_POLL_GAP_MS / 60e3} min (duplicate trigger)`);
      return { ok: true, skipped: 'duplicate' };
    }
    claimId = claim.meta.last_row_id;

    const { records, total, skipped, skippedNumbers, duplicates } = await fetchKdfFeed();
    log.feed_count = total;
    log.valid_count = records.length;
    log.skipped_count = skipped.length;
    const notes = [];
    if (skipped.length) notes.push(`skipped: ${[...new Set(skipped)].slice(0, 3).join('; ')}`);
    if (duplicates)     notes.push(`${duplicates} duplicate Number(s) in feed`);

    // Read only the rows that matter: everything currently in the feed per our DB,
    // plus anything in today's payload (catches incidents that come back).
    const nums = records.map(r => r.number);
    const { results: rows } = await db.prepare(
      `SELECT number, version_hash, in_feed, source_updated_at, ${TRACKED.join(', ')}
         FROM kdf_incidents
        WHERE in_feed = 1 OR number IN (SELECT value FROM json_each(?))`
    ).bind(JSON.stringify(nums)).all();
    const prevBy = new Map(rows.map(r => [r.number, r]));

    const stmts = [];
    const evIdx = { new: [], updated: [], returned: [], dropped: [] };
    const pushEvent = (type, stmt) => { evIdx[type].push(stmts.length); stmts.push(stmt); };
    const seenUnchanged = [];

    for (const rec of records) {
      const hash = await versionHash(rec);
      const prev = prevBy.get(rec.number);

      if (!prev) {
        pushEvent('new', db.prepare(
          `INSERT INTO kdf_events (number, change_type, version_hash, status, size, contained, resources,
                                   status_updated_at, source_updated_at, seen_at)
           SELECT ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM kdf_incidents WHERE number = ?)`
        ).bind(rec.number, hash, rec.status, rec.size, rec.contained, rec.resources,
               rec.status_updated_at, rec.source_updated_at, now, rec.number));
        stmts.push(db.prepare(
          `INSERT INTO kdf_incidents (${REC_COLS.join(', ')}, version_hash, in_feed, first_seen_at, last_seen_at)
           VALUES (${REC_COLS.map(() => '?').join(', ')}, ?, 1, ?, ?)
           ON CONFLICT(number) DO NOTHING`
        ).bind(...REC_COLS.map(c => rec[c]), hash, now, now));
        continue;
      }

      const changed = prev.version_hash !== hash;
      const returning = prev.in_feed !== 1;
      if (changed || returning) {
        const fields = TRACKED.filter(k => !same(prev[k], rec[k]));
        const type = returning ? 'returned' : 'updated';
        pushEvent(type, db.prepare(
          `INSERT INTO kdf_events (number, change_type, version_hash, status, size, contained, resources,
                                   prev_status, prev_size, prev_contained, prev_resources, changed_fields,
                                   status_updated_at, source_updated_at, seen_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM kdf_incidents WHERE number = ? AND version_hash = ? AND in_feed = ?)`
        ).bind(rec.number, type, hash, rec.status, rec.size, rec.contained, rec.resources,
               prev.status, prev.size, prev.contained, prev.resources, JSON.stringify(fields),
               rec.status_updated_at, rec.source_updated_at, now,
               rec.number, prev.version_hash, prev.in_feed));
        stmts.push(db.prepare(
          `UPDATE kdf_incidents
              SET ${REC_COLS.filter(c => c !== 'number').map(c => `${c} = ?`).join(', ')},
                  version_hash = ?, in_feed = 1, dropped_at = NULL, last_seen_at = ?
            WHERE number = ? AND version_hash = ? AND in_feed = ?`
        ).bind(...REC_COLS.filter(c => c !== 'number').map(c => rec[c]), hash, now,
               rec.number, prev.version_hash, prev.in_feed));
      } else if (!same(prev.source_updated_at, rec.source_updated_at)) {
        // Record edited but nothing we track changed — refresh silently, no event
        stmts.push(db.prepare(
          `UPDATE kdf_incidents
              SET ${REC_COLS.filter(c => c !== 'number').map(c => `${c} = ?`).join(', ')}, last_seen_at = ?
            WHERE number = ?`
        ).bind(...REC_COLS.filter(c => c !== 'number').map(c => rec[c]), now, rec.number));
      } else {
        seenUnchanged.push(rec.number);
      }
    }

    // last_seen_at is refreshed at most hourly — in_feed = 1 already means "in the feed as of
    // the last successful poll", so rewriting every row every 5 min would only burn D1 writes.
    if (seenUnchanged.length) {
      stmts.push(db.prepare(
        `UPDATE kdf_incidents SET last_seen_at = ?
          WHERE number IN (SELECT value FROM json_each(?)) AND last_seen_at < ?`
      ).bind(now, JSON.stringify(seenUnchanged), new Date(t0 - LAST_SEEN_EVERY_MS).toISOString()));
    }

    // Dropped: in our DB as in-feed, but not in today's payload. Features that were present
    // but unreadable this poll (skippedNumbers) are still in KDF's list — never drop those.
    const inFeedNow = new Set([...nums, ...skippedNumbers]);
    const gone = rows.filter(r => r.in_feed === 1 && !inFeedNow.has(r.number));
    let skipDrops = false;
    const inFeedBefore = rows.filter(r => r.in_feed === 1).length;
    const emptyFeed = total === 0 && gone.length > 0;
    // More than half of the in-feed incidents (and at least 3) vanishing at once looks like a
    // truncated/partial KDF response rather than that many fires closing in 5 minutes.
    const bigDrop = !emptyFeed && gone.length >= 3 && gone.length > 0.5 * inFeedBefore;
    if (emptyFeed || bigDrop) {
      // Could be a KDF glitch. Only accept the drops if the previous successful poll — run at least
      // MIN_POLL_GAP_MS earlier, so a near-simultaneous duplicate can't confirm it — already saw a
      // feed this small (for an empty feed: also empty).
      const lastOk = await db.prepare(
        `SELECT ran_at, feed_count FROM kdf_poll_log WHERE ok = 1 ORDER BY id DESC LIMIT 1`).first();
      const confirmed = lastOk && lastOk.feed_count != null && lastOk.feed_count <= total &&
                        t0 - Date.parse(lastOk.ran_at) >= MIN_POLL_GAP_MS;
      if (!confirmed) {
        skipDrops = true;
        notes.push(emptyFeed
          ? `feed empty — holding ${gone.length} drop(s) until confirmed by next poll`
          : `partial feed? ${gone.length} of ${inFeedBefore} in-feed incidents missing (feed ${total}) — holding drops until confirmed by next poll`);
      }
    }
    if (!skipDrops) {
      for (const r of gone) {
        pushEvent('dropped', db.prepare(
          `INSERT INTO kdf_events (number, change_type, version_hash, status, size, contained, resources, seen_at)
           SELECT ?, 'dropped', ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM kdf_incidents WHERE number = ? AND in_feed = 1)`
        ).bind(r.number, r.version_hash, r.status, r.size, r.contained, r.resources, now, r.number));
        stmts.push(db.prepare(
          `UPDATE kdf_incidents SET in_feed = 0, dropped_at = ? WHERE number = ? AND in_feed = 1`
        ).bind(now, r.number));
      }
    }

    // All incident/event writes: one transaction
    const results = stmts.length ? await db.batch(stmts) : [];
    for (const type of Object.keys(evIdx))
      log[`${type}_count`] = evIdx[type].reduce((n, i) => n + (results[i]?.meta?.changes || 0), 0);
    log.note = notes.join(' | ') || null;

    // Poll log + prune: a second, separate batch. If only this fails, the incident writes
    // above still stand (harmless — the next poll logs normally).
    await db.batch([
      db.prepare(
        `UPDATE kdf_poll_log SET ok = 1, duration_ms = ?, feed_count = ?, valid_count = ?, skipped_count = ?,
                                 new_count = ?, updated_count = ?, dropped_count = ?, returned_count = ?, note = ?
         WHERE id = ?`
      ).bind(Date.now() - t0, log.feed_count, log.valid_count, log.skipped_count,
             log.new_count, log.updated_count, log.dropped_count, log.returned_count, log.note, claimId),
      db.prepare(`DELETE FROM kdf_poll_log WHERE ran_at < ?`)
        .bind(new Date(t0 - POLL_LOG_KEEP_DAYS * 864e5).toISOString()),
    ]);

    console.log(`[KDF] ok feed=${total} valid=${records.length} new=${log.new_count} ` +
      `updated=${log.updated_count} returned=${log.returned_count} dropped=${log.dropped_count}` +
      (log.note ? ` note="${log.note}"` : ''));
    return { ok: true, ...log };

  } catch (e) {
    // Fail loudly: record the failure (if we can), log it, and rethrow so the Cron run is
    // marked failed in the Cloudflare dashboard. A fetch/validation/main-batch failure means
    // no incident writes happened (the batch is all-or-nothing).
    console.error(`[KDF] POLL FAILED: ${e.message}`);
    try {
      const errMsg = String(e.message).slice(0, 500);
      await (claimId != null
        ? env.DB.prepare(
            `UPDATE kdf_poll_log SET ok = 0, duration_ms = ?, feed_count = ?, valid_count = ?, skipped_count = ?,
                                     note = NULL, error = ? WHERE id = ?`
          ).bind(Date.now() - t0, log.feed_count, log.valid_count, log.skipped_count, errMsg, claimId)
        : env.DB?.prepare(
            `INSERT INTO kdf_poll_log (ran_at, ok, duration_ms, feed_count, valid_count, skipped_count, error)
             VALUES (?, 0, ?, ?, ?, ?, ?)`
          ).bind(now, Date.now() - t0, log.feed_count, log.valid_count, log.skipped_count, errMsg)
      )?.run();
    } catch (logErr) {
      console.error(`[KDF] could not write failure to poll log: ${logErr.message}`);
    }
    throw e;
  }
}

// ─────────────────────────────────────────────
// HTTP ROUTES
// ─────────────────────────────────────────────
async function pollStatus(db) {
  const [last, lastOk, day] = await db.batch([
    db.prepare(`SELECT ran_at, ok, feed_count, valid_count, note, error FROM kdf_poll_log ORDER BY id DESC LIMIT 1`),
    db.prepare(`SELECT ran_at, feed_count, valid_count, note FROM kdf_poll_log WHERE ok = 1 ORDER BY id DESC LIMIT 1`),
    db.prepare(`SELECT COUNT(*) AS polls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS fails
                  FROM kdf_poll_log WHERE ran_at >= ?`).bind(new Date(Date.now() - 864e5).toISOString()),
  ]);
  // Poll errors are shown on the page: keep KDF feed errors (useful), hide database internals
  const lp = last.results[0] || null;
  if (lp?.error && /D1|SQL|SQLITE|no such|constraint/i.test(lp.error)) lp.error = 'database error';
  return {
    last_poll:  lp,
    last_ok:    lastOk.results[0] || null,
    polls_24h:  day.results[0]?.polls || 0,
    fails_24h:  day.results[0]?.fails || 0,
  };
}

function toFeature(r) {
  const props = {};
  for (const c of PUBLIC_COLS) if (c in r) props[c] = r[c];
  if (!('in_feed' in props)) props.in_feed = 1;
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [r.lon_approx, r.lat_approx] }, properties: props };
}

// GET /kdf[?dropped=1&days=14]
// Current KDF incidents. Served from D1 when the poller is healthy; otherwise straight from
// the live feed (validated) so the page still works before/without the database.
//
// Order of preference:
//   1. DB, when the poller succeeded within STALE_AFTER_MIN      → meta.source 'db'
//   2. Live feed (one quick try), when the poller is stale/absent → meta.source 'live'
//   3. Last-known DB rows, when the live feed also fails          → meta.source 'db', stale: true
//   4. 502 only if there is nothing at all to show.
export async function handleKdf(url, env, json, err) {
  const includeDropped = url.searchParams.get('dropped') === '1';
  const days = Math.min(90, Math.max(1, parseInt(url.searchParams.get('days') || '14', 10) || 14));
  const generated_at = new Date().toISOString();
  let status = null, dbError = null;

  const readDb = async () => {
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const { results } = await env.DB.prepare(
      `SELECT ${PUBLIC_COLS.join(', ')} FROM kdf_incidents
        WHERE in_feed = 1 ${includeDropped ? 'OR dropped_at >= ?' : ''}
        ORDER BY discovered_at DESC`
    ).bind(...(includeDropped ? [since] : [])).all();
    return results.map(toFeature);
  };

  if (env.DB) {
    try {
      status = await pollStatus(env.DB);
      const okAge = status.last_ok ? (Date.now() - Date.parse(status.last_ok.ran_at)) / 60000 : Infinity;
      if (okAge <= STALE_AFTER_MIN)
        return json({ type: 'FeatureCollection', features: await readDb(),
                      meta: { source: 'db', stale: false, generated_at, ...status } });
    } catch (e) {
      console.error(`[KDF] db read failed: ${e.message}`); dbError = 'database error';
    }
  }

  let liveError;
  try {
    const { records, total, skipped } = await fetchKdfFeed(QUICK_FETCH);
    return json({ type: 'FeatureCollection', features: records.map(toFeature),
                  meta: { source: 'live', stale: false, generated_at, feed_count: total,
                          skipped_count: skipped.length, db_error: dbError, ...(status || {}) } });
  } catch (e) {
    liveError = e.message;
  }

  // Both the poller and the live feed are down — show last-known data, clearly marked stale
  if (env.DB && status?.last_ok) {
    try {
      return json({ type: 'FeatureCollection', features: await readDb(),
                    meta: { source: 'db', stale: true, live_error: liveError, generated_at, ...status } });
    } catch (e) {
      console.error(`[KDF] db read failed: ${e.message}`); dbError = 'database error';
    }
  }
  return err('KDF feed unavailable', [liveError, dbError].filter(Boolean).join(' | '), 502);
}

// GET /kdf/incident?n=261593550 — one incident + its full event history
export async function handleKdfIncident(url, env, json, err) {
  const n = normNumber(url.searchParams.get('n'));
  if (!n) return err('n (incident Number) is required', '', 400);
  if (!env.DB) return err('Incident history not available — database not configured', '', 503);
  const [inc, ev] = await env.DB.batch([
    env.DB.prepare(`SELECT ${PUBLIC_COLS.join(', ')} FROM kdf_incidents WHERE number = ?`).bind(n),
    env.DB.prepare(
      `SELECT change_type, status, size, contained, resources, prev_status, prev_size, prev_contained,
              prev_resources, changed_fields, status_updated_at, source_updated_at, seen_at
         FROM kdf_events WHERE number = ? ORDER BY seen_at, id`).bind(n),
  ]);
  if (!inc.results[0]) return err(`Incident ${n} not found`, '', 404);
  return json({
    incident: inc.results[0],
    events: ev.results.map(e => ({ ...e, changed_fields: e.changed_fields ? JSON.parse(e.changed_fields) : [] })),
  });
}

// ─────────────────────────────────────────────
// CREW RESPONSE LOG
// ─────────────────────────────────────────────
// GET  /kdf/responded            → every fire marked "responded", newest first, with current size/status
// POST /kdf/responded  body: n=<number>&on=1|0   (form-encoded or text/plain → no CORS preflight)
// No passcode by design (user's call); the UI makes marking a deliberate press-and-hold.
// Only incidents already recorded by the poller can be marked, so the list can't fill with junk.
export async function handleKdfResponded(request, env, json, err) {
  if (!env.DB) return err('Response log not available — database not configured', '', 503);

  if (request.method === 'POST') {
    // Writes only from the site itself (or no Origin = curl/app): blocks drive-by posts from other pages
    const origin = request.headers.get('Origin');
    if (origin && !/^https:\/\/([\w-]+\.)?firewatchv1\.pages\.dev$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
      return err('Not allowed from this site', '', 403);
    if (+(request.headers.get('Content-Length') || 0) > 1024) return err('Request too large', '', 413);
    const body = new URLSearchParams((await request.text().catch(() => '')).slice(0, 1024));
    const n = normNumber(body.get('n'));
    const on = body.get('on') === '1';
    if (!n) return err('n (incident Number) is required', '', 400);
    if (on) {
      const inc = await env.DB.prepare(
        `SELECT number, name, code, county, status, size, discovered_at FROM kdf_incidents WHERE number = ?`).bind(n).first();
      if (!inc) return err(`Incident ${n} not found`, '', 404);
      await env.DB.prepare(
        `INSERT INTO kdf_responded (number, name, code, county, status_at_mark, size_at_mark, discovered_at, marked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(number) DO UPDATE SET name = excluded.name, code = excluded.code, county = excluded.county,
           status_at_mark = excluded.status_at_mark, size_at_mark = excluded.size_at_mark,
           discovered_at = excluded.discovered_at, marked_at = excluded.marked_at, removed_at = NULL
         WHERE kdf_responded.removed_at IS NOT NULL`
      ).bind(inc.number, inc.name, inc.code, inc.county, inc.status, inc.size, inc.discovered_at, new Date().toISOString()).run();
    } else {
      // Soft delete: an un-mark (or a stranger wiping the list) can always be undone in D1
      await env.DB.prepare(`UPDATE kdf_responded SET removed_at = ? WHERE number = ? AND removed_at IS NULL`)
        .bind(new Date().toISOString(), n).run();
    }
  } else if (request.method !== 'GET') {
    return err('Method not allowed', '', 405);
  }

  const { results } = await env.DB.prepare(
    `SELECT r.number, r.name, r.code, r.county, r.status_at_mark, r.size_at_mark, r.discovered_at, r.marked_at,
            i.status AS status_now, i.size AS size_now, i.in_feed
       FROM kdf_responded r LEFT JOIN kdf_incidents i ON i.number = r.number
      WHERE r.removed_at IS NULL
      ORDER BY r.marked_at DESC`
  ).all();
  return json({ fires: results, generated_at: new Date().toISOString() });
}

// GET /kdf/health — poller status for the page's health strip
export async function handleKdfHealth(url, env, json) {
  if (!env.DB) return json({ configured: false });
  return json({ configured: true, generated_at: new Date().toISOString(), ...(await pollStatus(env.DB)), trails: await trailStatus(env.DB) });
}
