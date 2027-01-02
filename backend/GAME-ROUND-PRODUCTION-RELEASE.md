# Game-round production release checklist

This is a release checklist only. Do not apply migrations or change production Render settings until the release has passed review and the cutover window is approved.

## Backend environment

Required on the production `shora-backend` service before enabling the game-round API:

- `GAME_ROUND_ID_CUTOVER_AT`: an ISO-8601 timestamp with an explicit UTC offset. Choose a future time that is aligned with the end of the currently active legacy round in Africa/Kigali. Do not guess this value.
- `GAME_ROUND_WORKER_SECRET`: a newly generated random secret of at least 32 characters. Never commit it or paste it into chat.
- `DATABASE_URL`, `FIREBASE_DATABASE_URL`, and `FIREBASE_SERVICE_ACCOUNT`: existing production connection settings must be verified, not replaced.

`GAME_SCORE_SUBMISSION_GRACE_SECONDS` is optional; the backend defaults it to 15 seconds and clamps it to 0–60 seconds. Set it explicitly to `15` for predictable rollout.

## Database migration order

Apply only to the verified production Neon database, after backup and schema review:

1. `20261231_game_round_attempts.sql`
2. `20261231_game_round_joins.sql`
3. `20261231_game_round_results.sql`
4. `20270101_game_attempt_recovery.sql`
5. `20270101_game_attempt_status_lifecycle.sql`

The last migration expands allowed attempt states and changes the score column to NUMERIC(16,6), matching the API's decimal-score validation. Verify all five migrations completed before deploying the new backend.

## Scheduled finalizer

The GitHub Actions workflow `.github/workflows/game-round-finalizer.yml` runs every five minutes on `main`. Configure these repository Actions secrets before merging/enabling the workflow:

- `SHORA_GAME_ROUND_API_URL`: production API origin, e.g. `https://shora-backend.onrender.com` (do not append `/api`).
- `SHORA_GAME_ROUND_WORKER_SECRET`: exactly the same secret configured as Render's `GAME_ROUND_WORKER_SECRET`.

The workflow refuses to run without HTTPS and a 32-character secret. It is restricted to `main`.

## Release gates

- Review the backend and frontend diff independently; do not merge the 170-commit staging branch wholesale.
- Run backend unit tests and JavaScript syntax checks.
- Verify the production Neon target, take a backup, and confirm the migration plan.
- Configure the cutover timestamp only after confirming the active legacy round's end.
- Deploy backend first, verify health and authenticated round endpoints, then deploy the compatible frontend.
- Confirm one attempt per user/game/round, no-play versus unfinished-zero semantics, two-minute same-attempt recovery, round-deadline enforcement, idempotent score submission, and TEST_CREDIT-only settlement.
- Do not enable real-money deposits, withdrawals, or payouts.
