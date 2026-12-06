-- Only hashes of randomly generated device credentials are persisted.
CREATE TABLE IF NOT EXISTS owner_device_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  owner_login TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS owner_device_sessions_expiry ON owner_device_sessions(expires_at);
