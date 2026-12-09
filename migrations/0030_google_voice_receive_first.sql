-- Google Voice receive-first intake (Roye 2026-12-09): the email entry point
-- keeps only transport-level gates (unknown address, rate limit, size limit).
-- Content decisions move to the display layer; nothing is lost silently.
--
--   - messages gains Google Voice intake metadata (all nullable, additive):
--       gv_filter_state  NULL = shown | 'hidden' | 'released'
--       gv_filter_reason 'keyword_not_matched' | 'unverified_source'
--       gv_source_state  'trusted' | 'unverified' | 'uncertain'
--     Hidden rows stay out of the inbox, unified inbox, search, SSE and
--     notifications; the admin can see and release them in the GV panel.
--   - gv_filter_settings gains the admin display-filter toggles. Both
--     default OFF: a fresh install (and an upgraded one) hides nothing.
--   - gv_quarantine stores accepted mail that is not a Voice SMS shape
--     (non-Voice mail, MMS, voicemail, unparsable) so the admin can inspect,
--     release or delete it. Content follows the messages encryption policy.

ALTER TABLE messages ADD COLUMN gv_filter_state TEXT;
ALTER TABLE messages ADD COLUMN gv_filter_reason TEXT;
ALTER TABLE messages ADD COLUMN gv_source_state TEXT;

ALTER TABLE gv_filter_settings ADD COLUMN filter_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gv_filter_settings ADD COLUMN strict_source INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS gv_quarantine (
  id TEXT PRIMARY KEY,
  address_id TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  encrypted INTEGER NOT NULL DEFAULT 0,
  classification TEXT NOT NULL
    CHECK (classification IN ('irrelevant', 'unsupported', 'unparsed', 'no_body', 'malformed')),
  detail TEXT,
  source_state TEXT NOT NULL DEFAULT 'uncertain'
    CHECK (source_state IN ('trusted', 'unverified', 'uncertain')),
  released INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_gv_filter ON messages(gv_filter_state);
CREATE INDEX IF NOT EXISTS idx_gv_quarantine_address ON gv_quarantine(address_id, created_at DESC);
