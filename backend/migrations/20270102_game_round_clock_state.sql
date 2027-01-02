-- Durable per-game round clock. Additive: no existing player, wallet, or tournament rows are changed.
CREATE TABLE IF NOT EXISTS game_round_clock_state (
    game_id TEXT PRIMARY KEY,
    legacy_cutover_at TIMESTAMPTZ NOT NULL,
    schedule_anchor_at TIMESTAMPTZ NOT NULL,
    next_round_number BIGINT NOT NULL CHECK (next_round_number >= 1),
    break_until TIMESTAMPTZ,
    previous_round_id TEXT,
    previous_round_number BIGINT,
    previous_round_start_at TIMESTAMPTZ,
    previous_round_end_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE game_round_joins
    ADD COLUMN IF NOT EXISTS round_number BIGINT;
