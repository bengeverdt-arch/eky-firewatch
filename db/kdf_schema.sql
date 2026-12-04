-- KDF incident history (Cloudflare D1 / SQLite)
-- Apply:  npx wrangler d1 execute eky-kdf --remote --file=db/kdf_schema.sql
-- All timestamps are ISO-8601 UTC strings ("2026-11-26T01:47:30.000Z"), so they sort as text.

-- Current state of every incident we have ever seen (one row per KDF incident Number)
CREATE TABLE IF NOT EXISTS kdf_incidents (
  number            TEXT PRIMARY KEY,          -- KDF incident Number, e.g. "261593550"
  code              TEXT,                      -- "2026-KYKYS-261593550"
  guid              TEXT,                      -- KDF Id (GUID)
  name              TEXT,
  status            TEXT,                      -- Reported / Active / Contained / Controlled / Out / Closed
  category          TEXT,
  county            TEXT,                      -- "Martin" (" County" suffix stripped)
  branch            TEXT,                      -- KDF branch, e.g. "Morehead"
  discovered_at     TEXT,
  reported_at       TEXT,
  status_updated_at TEXT,                      -- when KDF last changed Status
  source_updated_at TEXT,                      -- when KDF last edited the record at all
  size              REAL,
  size_unit         TEXT,
  contained         REAL,
  contained_unit    TEXT,
  resources         INTEGER,
  protecting_unit   TEXT,
  lat_approx        REAL,                      -- KDF obscures location ~5 km on purpose
  lon_approx        REAL,
  radius_m          INTEGER,
  is_obscured       INTEGER,
  version_hash      TEXT NOT NULL,             -- fingerprint of the tracked fields
  in_feed           INTEGER NOT NULL DEFAULT 1,-- 1 = present in KDF's live feed right now
  first_seen_at     TEXT NOT NULL,
  last_seen_at      TEXT NOT NULL,
  dropped_at        TEXT,                      -- when it left the live feed (NULL while in_feed = 1)
  raw_json          TEXT                       -- full original properties, for anything we didn't map
);
CREATE INDEX IF NOT EXISTS idx_kdf_inc_feed    ON kdf_incidents(in_feed);
CREATE INDEX IF NOT EXISTS idx_kdf_inc_dropped ON kdf_incidents(dropped_at);

-- Append-only change log
CREATE TABLE IF NOT EXISTS kdf_events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  number            TEXT NOT NULL,
  change_type       TEXT NOT NULL CHECK (change_type IN ('new','updated','dropped','returned')),
  version_hash      TEXT NOT NULL,
  status            TEXT,
  size              REAL,
  contained         REAL,
  resources         INTEGER,
  prev_status       TEXT,
  prev_size         REAL,
  prev_contained    REAL,
  prev_resources    INTEGER,
  changed_fields    TEXT,                      -- JSON array of field names that changed
  status_updated_at TEXT,
  source_updated_at TEXT,
  seen_at           TEXT NOT NULL              -- when our poller saw the change
);
CREATE INDEX IF NOT EXISTS idx_kdf_ev_number ON kdf_events(number, seen_at);
CREATE INDEX IF NOT EXISTS idx_kdf_ev_seen   ON kdf_events(seen_at);

-- Crew response log: fires the crew marked "responded" (press-and-hold on the fire card).
-- Snapshot of the incident at the moment it was marked; current size/status come from a join.
CREATE TABLE IF NOT EXISTS kdf_responded (
  number        TEXT PRIMARY KEY,
  name          TEXT,
  code          TEXT,
  county        TEXT,
  status_at_mark TEXT,
  size_at_mark  REAL,
  discovered_at TEXT,
  marked_at     TEXT NOT NULL,
  removed_at    TEXT           -- set when un-marked (soft delete; NULL = on the list)
);
-- Added 2026-12-04 on the live DB with:
--   ALTER TABLE kdf_responded ADD COLUMN removed_at TEXT;

-- One row per poll, success or failure (pruned to 30 days)
CREATE TABLE IF NOT EXISTS kdf_poll_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at         TEXT NOT NULL,
  ok             INTEGER NOT NULL,          -- 1 ok, 0 failed, 2 running (slot claimed at poll start)
  duration_ms    INTEGER,
  feed_count     INTEGER,
  valid_count    INTEGER,
  skipped_count  INTEGER,
  new_count      INTEGER NOT NULL DEFAULT 0,
  updated_count  INTEGER NOT NULL DEFAULT 0,
  dropped_count  INTEGER NOT NULL DEFAULT 0,
  returned_count INTEGER NOT NULL DEFAULT 0,
  note           TEXT,
  error          TEXT
);
CREATE INDEX IF NOT EXISTS idx_kdf_poll_ran ON kdf_poll_log(ran_at);
CREATE INDEX IF NOT EXISTS idx_kdf_poll_ok  ON kdf_poll_log(ok, id);
