CREATE TABLE IF NOT EXISTS library_sync_state (
  sync_key TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL
) WITHOUT ROWID;
