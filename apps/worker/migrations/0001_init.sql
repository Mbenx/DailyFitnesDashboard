-- All timestamps: local time Asia/Jakarta (UTC+7, no DST) as 'YYYY-MM-DD HH:MM:SS'.
-- WITHOUT ROWID on the per-minute tables halves the rows D1 bills per insert.

CREATE TABLE steps (
  ts      TEXT PRIMARY KEY,
  steps   INTEGER NOT NULL CHECK (steps >= 0),
  source  TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE heart_rate (
  ts      TEXT PRIMARY KEY,
  bpm     INTEGER NOT NULL CHECK (bpm BETWEEN 25 AND 250),
  source  TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE spo2 (
  ts      TEXT PRIMARY KEY,
  pct     REAL NOT NULL CHECK (pct BETWEEN 50 AND 100),
  source  TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE sleep_segments (
  start_ts   TEXT PRIMARY KEY,
  end_ts     TEXT NOT NULL,
  duration_s INTEGER NOT NULL CHECK (duration_s > 0),
  stage      TEXT NOT NULL CHECK (stage IN ('light','deep','rem','awake')),
  source     TEXT NOT NULL
);
CREATE INDEX idx_sleep_segments_end ON sleep_segments(end_ts);

-- Rebuilt from sleep_segments after every ingest that touches sleep.
CREATE TABLE sleep_sessions (
  start_ts   TEXT PRIMARY KEY,
  end_ts     TEXT NOT NULL,
  sleep_date TEXT NOT NULL,   -- date of end_ts (wake-up day)
  is_nap     INTEGER NOT NULL,
  light_s    INTEGER NOT NULL,
  deep_s     INTEGER NOT NULL,
  rem_s      INTEGER NOT NULL,
  awake_s    INTEGER NOT NULL,
  asleep_s   INTEGER NOT NULL
);
CREATE INDEX idx_sleep_sessions_date ON sleep_sessions(sleep_date);

CREATE TABLE activities (
  id          TEXT PRIMARY KEY,   -- TYPE_YYYYMMDDHHMMSS
  type        TEXT NOT NULL,
  name        TEXT,
  start_ts    TEXT NOT NULL,
  elapsed_s   INTEGER,
  active_s    INTEGER,
  distance_km REAL,
  kcal        REAL,
  steps       INTEGER,
  hr_avg      INTEGER,
  hr_max      INTEGER,
  source_app  TEXT,
  source      TEXT NOT NULL
);
CREATE INDEX idx_activities_start ON activities(start_ts);

-- Weight and body composition (Fitdays scale via Health Connect → Health Sync).
CREATE TABLE body_composition (
  ts           TEXT PRIMARY KEY,
  weight_kg    REAL,
  body_fat_pct REAL,
  bmi          REAL,
  muscle_kg    REAL,
  bone_kg      REAL,
  water_pct    REAL,
  source       TEXT NOT NULL
);

CREATE TABLE ingest_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL DEFAULT (datetime('now')),
  source        TEXT NOT NULL,
  file_name     TEXT,
  rows_in       INTEGER NOT NULL,
  rows_upserted INTEGER NOT NULL,
  warnings      INTEGER NOT NULL DEFAULT 0
);

-- Drive files already processed by the cron (Fase 3).
CREATE TABLE drive_files (
  file_id      TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  modified_at  TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE TABLE kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
