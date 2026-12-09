-- The Daily Brew Café — SQLite schema
-- All DATETIME columns hold UTC ISO-8601 text: 2026-12-09T13:00:00.000Z
-- (fixed width, so string comparison equals chronological comparison).
-- Foreign keys are enabled per connection in database/db.js.

CREATE TABLE IF NOT EXISTS categories (
  id          INTEGER PRIMARY KEY,
  name        TEXT    NOT NULL UNIQUE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS menu_items (
  id              INTEGER PRIMARY KEY,
  category_id     INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  name            TEXT    NOT NULL,
  description     TEXT    NOT NULL,
  price_centavos  INTEGER NOT NULL CHECK (price_centavos >= 0),
  image_url       TEXT,
  is_available    INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  is_bestseller   INTEGER NOT NULL DEFAULT 0 CHECK (is_bestseller IN (0, 1)),
  is_featured     INTEGER NOT NULL DEFAULT 0 CHECK (is_featured IN (0, 1)),
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_menu_items_category ON menu_items(category_id);
CREATE INDEX IF NOT EXISTS idx_menu_items_name     ON menu_items(name);

CREATE TABLE IF NOT EXISTS tables (
  id            INTEGER PRIMARY KEY,
  table_number  TEXT    NOT NULL UNIQUE,
  capacity      INTEGER NOT NULL CHECK (capacity > 0),
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS reservations (
  id                INTEGER PRIMARY KEY,
  reference_number  TEXT    NOT NULL UNIQUE,
  first_name        TEXT    NOT NULL,
  last_name         TEXT    NOT NULL,
  email             TEXT    NOT NULL,
  phone             TEXT    NOT NULL,
  table_id          INTEGER NOT NULL REFERENCES tables(id) ON DELETE RESTRICT,
  guest_count       INTEGER NOT NULL CHECK (guest_count > 0),
  start_at          TEXT    NOT NULL,
  end_at            TEXT    NOT NULL,
  special_requests  TEXT,
  status            TEXT    NOT NULL
                    CHECK (status IN ('pending', 'confirmed', 'completed', 'cancelled', 'no_show')),
  source            TEXT    NOT NULL CHECK (source IN ('website', 'chatbot')),
  idempotency_key   TEXT    UNIQUE,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL,
  CHECK (end_at > start_at)
);

CREATE INDEX IF NOT EXISTS idx_reservations_start       ON reservations(start_at);
CREATE INDEX IF NOT EXISTS idx_reservations_table_time  ON reservations(table_id, start_at, end_at);
CREATE INDEX IF NOT EXISTS idx_reservations_status      ON reservations(status);
CREATE INDEX IF NOT EXISTS idx_reservations_email       ON reservations(email);

CREATE TABLE IF NOT EXISTS admins (
  id             INTEGER PRIMARY KEY,
  username       TEXT    NOT NULL UNIQUE,
  email          TEXT    NOT NULL UNIQUE,
  password_hash  TEXT    NOT NULL,
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at     TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS business_settings (
  id             INTEGER PRIMARY KEY,
  setting_key    TEXT    NOT NULL UNIQUE,
  setting_value  TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL
);

-- Persistent store for administrator sessions (express-session).
CREATE TABLE IF NOT EXISTS sessions (
  sid         TEXT    PRIMARY KEY,
  data        TEXT    NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Outgoing reservation events for the n8n reservation webhook (spreadsheet
-- record). Rows are written before sending and retried until n8n accepts them.
CREATE TABLE IF NOT EXISTS webhook_outbox (
  id               INTEGER PRIMARY KEY,
  reservation_id   INTEGER NOT NULL,
  event            TEXT    NOT NULL,
  payload          TEXT    NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT    NOT NULL,
  last_error       TEXT,
  delivered_at     TEXT,
  gave_up_at       TEXT,
  created_at       TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_outbox_pending ON webhook_outbox(delivered_at, gave_up_at, next_attempt_at);
