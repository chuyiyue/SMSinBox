-- SEC-02: persistent content-encryption protection marker.
-- Set the marker to "1" only when historical rows are already encrypted.
-- A plaintext-only (or empty) database stays unprotected so current plaintext
-- deployments keep accepting SMS until a usable CONTENT_KEY is first seen.
-- No messages are rewritten, deleted, or re-encrypted here.

INSERT INTO schema_meta (key, value)
SELECT 'content_encryption_required', '1'
WHERE EXISTS (SELECT 1 FROM messages WHERE encrypted = 1)
  AND NOT EXISTS (
    SELECT 1 FROM schema_meta WHERE key = 'content_encryption_required'
  );
