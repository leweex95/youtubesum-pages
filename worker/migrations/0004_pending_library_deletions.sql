CREATE TABLE IF NOT EXISTS pending_library_deletions (
  request_id TEXT PRIMARY KEY,
  video_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
