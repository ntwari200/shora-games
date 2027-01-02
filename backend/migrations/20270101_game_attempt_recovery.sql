-- Shora Games: durable attempt recovery and unfinished-result lifecycle.
-- Safe to apply more than once. Existing attempts keep their current state.
ALTER TABLE game_round_attempts
    ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS interrupted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS recovery_deadline_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS finalization_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_game_round_attempts_recovery
    ON game_round_attempts (game_id, round_id, status, recovery_deadline_at);

CREATE INDEX IF NOT EXISTS idx_game_round_attempts_round_user_status
    ON game_round_attempts (game_id, round_id, user_id, status);

-- Lifecycle values used by the API and round finalizer:
-- claimed, interrupted, score_pending, submitted, not_played,
-- unfinished_zero, expired, rejected.
