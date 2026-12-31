-- Idempotent game-round entry reservations. Games-only; Tournament tables are untouched.
CREATE TABLE IF NOT EXISTS game_round_joins (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    entry_fee BIGINT NOT NULL CHECK (entry_fee >= 0),
    currency TEXT NOT NULL DEFAULT 'TEST_CREDIT',
    status TEXT NOT NULL DEFAULT 'reserved'
        CHECK (status IN ('reserved', 'charged', 'joined', 'failed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    charged_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (game_id, round_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_game_round_joins_capacity
    ON game_round_joins (game_id, round_id, status);
CREATE INDEX IF NOT EXISTS idx_game_round_joins_user
    ON game_round_joins (user_id, created_at DESC);
