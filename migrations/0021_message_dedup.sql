ALTER TABLE messages ADD COLUMN dedup_hash_v2 TEXT;
ALTER TABLE messages ADD COLUMN dedup_key_version INTEGER;
ALTER TABLE messages ADD COLUMN client_message_id TEXT;

CREATE UNIQUE INDEX idx_messages_dedup_v2
  ON messages(dedup_hash_v2) WHERE dedup_hash_v2 IS NOT NULL AND client_message_id IS NULL;
CREATE UNIQUE INDEX idx_messages_client_message_id
  ON messages(device_id, client_message_id) WHERE client_message_id IS NOT NULL;
