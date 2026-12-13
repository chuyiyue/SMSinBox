-- Security residual batch (re-audit 2026-12-13), medium B01-B05. Additive
-- only: no DROP, no rewrite, no historical data touched.
--
-- B05: channel-level delivery guard, shared across outbox tasks. next_allowed_at
-- is the channel-wide cooldown (429 / transient failures, bounded Retry-After),
-- paused_until is set on credential-class failures (401/403) and cleared when
-- the channel config is updated, guard_failures drives the backoff and the
-- reduced "probe" concurrency after a cooldown.
ALTER TABLE notify_channels ADD COLUMN next_allowed_at INTEGER;
ALTER TABLE notify_channels ADD COLUMN paused_until INTEGER;
ALTER TABLE notify_channels ADD COLUMN guard_failures INTEGER NOT NULL DEFAULT 0;

-- B03: one local order may claim a given provider activation at most once per
-- account. NULL provider_activation_id rows (pending/unknown) are excluded, so
-- SQLite treats them as non-conflicting.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_orders_account_activation
  ON sa_orders(account_id, provider_activation_id) WHERE provider_activation_id IS NOT NULL;

-- B04: remember the pinned quote so the confirm step can re-validate it.
ALTER TABLE sa_orders ADD COLUMN quote_id TEXT;
