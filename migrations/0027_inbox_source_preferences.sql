-- Unified inbox source preferences (04 §5/§6). Additive only: no DROP, no
-- rewrite of historical tables. Retry-safe: IF NOT EXISTS everywhere.

-- Per-user server-side source preference: {"mode":"all"|"custom","sourceIds":[...]}.
-- Stored on the users row like the other per-user preferences (translate_enabled,
-- locale), so it is isolated per account. Kept IDs may reference sources that
-- are temporarily unavailable (04 §5: they are retained, never silently reset).
ALTER TABLE users ADD COLUMN inbox_source_pref TEXT;

-- Composite source index from 04 §6: (source_type, received_at DESC, id DESC)
-- for the common source-filtered, time-ordered page query. The 0026 index on
-- (source_type, received_at) stays; indexes are never dropped here.
CREATE INDEX IF NOT EXISTS idx_messages_source_received_id
  ON messages(source_type, received_at DESC, id DESC);
