-- Shora Games: shared testing wallet and game-round engine foundation.
-- Additive migration only. Does not modify existing tournament tables or Firebase data.
-- Apply to Neon only after reviewing the migration and taking a database backup.

BEGIN;

CREATE TABLE IF NOT EXISTS wallet_accounts (
    user_id TEXT PRIMARY KEY,
    balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
    currency TEXT NOT NULL DEFAULT 'TEST_CREDITS' CHECK (currency = 'TEST_CREDITS'),
    account_type TEXT NOT NULL DEFAULT 'testing' CHECK (account_type = 'testing'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
    id BIGSERIAL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES wallet_accounts(user_id),
    transaction_type TEXT NOT NULL CHECK (transaction_type IN (
        'opening_credit', 'game_entry', 'game_refund', 'game_prize',
        'tournament_entry', 'tournament_refund', 'tournament_prize', 'admin_adjustment'
    )),
    direction TEXT NOT NULL CHECK (direction IN ('credit', 'debit')),
    amount BIGINT NOT NULL CHECK (amount > 0),
    balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
    reference_type TEXT,
    reference_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_created
    ON wallet_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_reference
    ON wallet_transactions (reference_type, reference_id);

-- Settings are immutable snapshots for each round; edits apply to future rounds.
CREATE TABLE IF NOT EXISTS game_rounds (
    id BIGSERIAL PRIMARY KEY,
    game_id TEXT NOT NULL,
    round_number INTEGER NOT NULL CHECK (round_number > 0),
    status TEXT NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'closing', 'finalizing', 'finalized', 'cancelled')
    ),
    entry_fee BIGINT NOT NULL CHECK (entry_fee >= 0),
    capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 1000),
    duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0),
    platform_fee_bps INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_bps BETWEEN 0 AND 10000),
    prize_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
    attempt_policy TEXT NOT NULL DEFAULT 'best' CHECK (attempt_policy = 'best'),
    source_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    opens_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closes_at TIMESTAMPTZ NOT NULL,
    finalized_at TIMESTAMPTZ,
    paid_entry_total BIGINT NOT NULL DEFAULT 0 CHECK (paid_entry_total >= 0),
    platform_fee_amount BIGINT NOT NULL DEFAULT 0 CHECK (platform_fee_amount >= 0),
    distributable_prize_pool BIGINT NOT NULL DEFAULT 0 CHECK (distributable_prize_pool >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (game_id, round_number),
    CHECK (closes_at > opens_at)
);

CREATE INDEX IF NOT EXISTS idx_game_rounds_status_closes ON game_rounds (status, closes_at);

CREATE TABLE IF NOT EXISTS game_round_players (
    round_id BIGINT NOT NULL REFERENCES game_rounds(id),
    user_id TEXT NOT NULL REFERENCES wallet_accounts(user_id),
    username_snapshot TEXT NOT NULL DEFAULT 'Player',
    entry_fee BIGINT NOT NULL CHECK (entry_fee >= 0),
    payment_status TEXT NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid', 'refunded')),
    participation_status TEXT NOT NULL DEFAULT 'joined'
        CHECK (participation_status IN ('joined', 'played', 'no_show', 'disqualified')),
    attempts_count INTEGER NOT NULL DEFAULT 0 CHECK (attempts_count >= 0),
    best_score BIGINT,
    best_score_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (round_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_game_round_players_round_status
    ON game_round_players (round_id, participation_status, payment_status);

CREATE TABLE IF NOT EXISTS game_attempts (
    id BIGSERIAL PRIMARY KEY,
    round_id BIGINT NOT NULL,
    user_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
    status TEXT NOT NULL DEFAULT 'issued'
        CHECK (status IN ('issued', 'started', 'submitted', 'rejected', 'expired')),
    session_token_hash TEXT NOT NULL UNIQUE,
    score BIGINT,
    started_at TIMESTAMPTZ,
    submitted_at TIMESTAMPTZ,
    validation_reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (round_id, user_id) REFERENCES game_round_players(round_id, user_id),
    UNIQUE (round_id, user_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_game_attempts_round_user
    ON game_attempts (round_id, user_id, status);

CREATE TABLE IF NOT EXISTS game_results (
    round_id BIGINT NOT NULL,
    user_id TEXT NOT NULL,
    rank INTEGER NOT NULL CHECK (rank > 0),
    best_score BIGINT NOT NULL CHECK (best_score >= 0),
    score_achieved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (round_id, user_id),
    UNIQUE (round_id, rank),
    FOREIGN KEY (round_id, user_id) REFERENCES game_round_players(round_id, user_id)
);

CREATE TABLE IF NOT EXISTS game_prizes (
    id BIGSERIAL PRIMARY KEY,
    round_id BIGINT NOT NULL REFERENCES game_rounds(id),
    user_id TEXT NOT NULL,
    rank INTEGER NOT NULL CHECK (rank > 0),
    amount BIGINT NOT NULL CHECK (amount >= 0),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
    idempotency_key TEXT NOT NULL UNIQUE,
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (round_id, user_id) REFERENCES game_round_players(round_id, user_id),
    UNIQUE (round_id, rank)
);

CREATE TABLE IF NOT EXISTS game_round_events (
    id BIGSERIAL PRIMARY KEY,
    round_id BIGINT NOT NULL REFERENCES game_rounds(id),
    event_type TEXT NOT NULL,
    actor_user_id TEXT,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_game_round_events_round_created
    ON game_round_events (round_id, created_at);


-- The migration timestamp distinguishes genuinely new Firebase Auth accounts
-- from accounts that existed before the shared-wallet cutover.
CREATE TABLE IF NOT EXISTS wallet_system_settings (
    singleton_id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
    wallet_cutover_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    starter_credit_amount BIGINT NOT NULL DEFAULT 10000 CHECK (starter_credit_amount >= 0),
    currency TEXT NOT NULL DEFAULT 'TEST_CREDITS' CHECK (currency = 'TEST_CREDITS')
);

INSERT INTO wallet_system_settings (singleton_id)
VALUES (1)
ON CONFLICT (singleton_id) DO NOTHING;

-- Durable saga record for wallet operations that must also update Firebase.
-- A retry can finish a pending operation without charging the player twice.
CREATE TABLE IF NOT EXISTS wallet_operations (
    id BIGSERIAL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES wallet_accounts(user_id),
    operation_type TEXT NOT NULL CHECK (operation_type IN ('tournament_join')),
    reference_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    amount BIGINT NOT NULL CHECK (amount >= 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'refunded', 'failed')),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, operation_type, reference_id)
);

CREATE INDEX IF NOT EXISTS idx_wallet_operations_pending
    ON wallet_operations (status, created_at)
    WHERE status = 'pending';

COMMIT;
