-- Expand the attempt lifecycle to include interruption and terminal no-play/unfinished states.
-- The original table CHECK constraint predates the recovery lifecycle and otherwise
-- rejects valid status transitions made by the API and finalization worker.
-- Safe to re-run: replace the named CHECK constraint with the complete allowed set.

ALTER TABLE game_round_attempts
    DROP CONSTRAINT IF EXISTS game_round_attempts_status_check;

ALTER TABLE game_round_attempts
    ADD CONSTRAINT game_round_attempts_status_check
    CHECK (status IN (
        'claimed',
        'interrupted',
        'score_pending',
        'submitted',
        'not_played',
        'unfinished_zero',
        'expired',
        'rejected'
    ));

-- Decimal score configurations are accepted by the API; BIGINT would reject them.
-- NUMERIC preserves fractional scores while keeping the configured 1e9 upper bound.
ALTER TABLE game_round_attempts
    ALTER COLUMN score TYPE NUMERIC(16,6)
    USING score::NUMERIC(16,6);
