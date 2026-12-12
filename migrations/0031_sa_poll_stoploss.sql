-- Security batch 3 (audit A04): stop-loss state for HeroSMS outbound polling.
-- Additive only: no DROP, no rewrite, no historical data touched.
--
-- Per-account: consecutive poll failure count, first-failure time, the next
-- allowed provider-call time (shared exponential backoff + bounded Retry-After),
-- and the circuit breaker timestamp set when the provider rejects the API key.
ALTER TABLE sa_accounts ADD COLUMN poll_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sa_accounts ADD COLUMN poll_first_failure_at INTEGER;
ALTER TABLE sa_accounts ADD COLUMN poll_retry_after INTEGER;
ALTER TABLE sa_accounts ADD COLUMN circuit_broken_at INTEGER;

-- Per-order: consecutive poll failure count, first-failure time, the manual-
-- review flag (set at the failure-count / failure-window limit: no more
-- automatic polling, an admin handles it), and whether the provider confirmed
-- SET_STATUS.SMS_SENT (so the confirmation is never sent twice).
ALTER TABLE sa_orders ADD COLUMN poll_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sa_orders ADD COLUMN poll_first_failure_at INTEGER;
ALTER TABLE sa_orders ADD COLUMN manual_review INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sa_orders ADD COLUMN sms_sent_confirmed INTEGER NOT NULL DEFAULT 0;
