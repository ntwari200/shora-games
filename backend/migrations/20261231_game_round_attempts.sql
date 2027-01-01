-- One server-authoritative competition attempt per user/game/round.
-- Apply this migration before enabling the attempt or score endpoints.
-- This is additive and does not modify Tournament Management tables.

CREATE TABLE IF NOT EXISTS game_round_attempts (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    attempt_token_hash TEXT NOT NULL CHECK (length(attempt_token_hash) = 64),
    round_end_at TIMESTAMPTZ NOT NULL,
    started_at TIMESTAMPTZ,
    token_expires_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'claimed'
        CHECK (status IN ('claimed', 'score_pending', 'submitted', 'rejected', 'expired')),
    score BIGINT CHECK (score IS NULL OR score >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    submitted_at TIMESTAMPTZ,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (game_id, round_id, user_id),
    UNIQUE (attempt_token_hash)
);

CREATE INDEX IF NOT EXISTS idx_game_round_attempts_round
    ON game_round_attempts (game_id, round_id, status);

CREATE INDEX IF NOT EXISTS idx_game_round_attempts_user
    ON game_round_attempts (user_id, created_at DESC);
ALTER TABLE game_round_attempts ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
