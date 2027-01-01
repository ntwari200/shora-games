-- Shora Games round results and settlement ledger.
-- This migration is additive and does not modify tournament tables or wallet balances.
-- Apply only after review; the current Firebase client wallet is not yet safe for payouts.

CREATE TABLE IF NOT EXISTS game_round_results (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    round_number BIGINT,
    game_name TEXT NOT NULL DEFAULT '',
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ NOT NULL,
    entry_fee BIGINT NOT NULL CHECK (entry_fee >= 0),
    total_joined INTEGER NOT NULL CHECK (total_joined >= 0),
    total_played INTEGER NOT NULL CHECK (total_played >= 0),
    total_collected BIGINT NOT NULL CHECK (total_collected >= 0),
    platform_fee BIGINT NOT NULL CHECK (platform_fee >= 0),
    prize_pool BIGINT NOT NULL CHECK (prize_pool >= 0),
    outcome TEXT NOT NULL CHECK (outcome IN ('competition', 'single-player-refund', 'no-valid-scores-refund')),
    tie_rule TEXT NOT NULL DEFAULT 'shared-prize',
    settings_snapshot JSONB NOT NULL,
    participants_snapshot JSONB NOT NULL,
    settlement_snapshot JSONB NOT NULL,
    settlement_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (settlement_status IN ('pending', 'processing', 'settled', 'failed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    settled_at TIMESTAMPTZ,
    UNIQUE (game_id, round_id)
);

CREATE INDEX IF NOT EXISTS idx_game_round_results_game_ended
    ON game_round_results (game_id, ended_at DESC);

CREATE TABLE IF NOT EXISTS game_round_settlement_entries (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL,
    round_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    entry_type TEXT NOT NULL CHECK (entry_type IN ('prize', 'participation_bonus', 'refund', 'platform_fee')),
    amount BIGINT NOT NULL CHECK (amount >= 0),
    currency TEXT NOT NULL DEFAULT 'TEST_CREDIT',
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'applied', 'failed')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    applied_at TIMESTAMPTZ,
    UNIQUE (game_id, round_id, user_id, entry_type)
);

CREATE INDEX IF NOT EXISTS idx_game_settlement_entries_user
    ON game_round_settlement_entries (user_id, created_at DESC);

-- Latest result is a pointer only. Older result rows remain in game_round_results.
CREATE TABLE IF NOT EXISTS game_latest_round_results (
    game_id TEXT PRIMARY KEY,
    round_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
