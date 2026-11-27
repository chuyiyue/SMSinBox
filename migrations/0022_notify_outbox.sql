CREATE TABLE notify_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES notify_channels(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'canceled')),
  locale TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error_code TEXT,
  UNIQUE (message_id, channel_id)
);

CREATE INDEX idx_notify_outbox_due
  ON notify_outbox(next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX idx_notify_outbox_channel ON notify_outbox(channel_id);
