-- Saved OpenStreetMap tracks/trails per listed fire (trails-worker.js). Safe to run more than once.
-- Apply:  npx wrangler d1 execute eky-kdf --remote --file=db/kdf_trails.sql
CREATE TABLE IF NOT EXISTS kdf_trails (
  number      TEXT PRIMARY KEY,            -- KDF incident Number
  lat         REAL,                        -- fire location the saved copy is for
  lon         REAL,
  bbox        TEXT,                        -- "w,s,e,n" exactly as the app asks /mapdata
  body        TEXT,                        -- raw Overpass JSON (NULL = not saved yet)
  saved_at    TEXT,
  last_try_at TEXT,
  tries       INTEGER NOT NULL DEFAULT 0   -- failed tries since the last save
);
CREATE INDEX IF NOT EXISTS idx_kdf_trails_bbox ON kdf_trails(bbox);
