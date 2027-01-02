# Game competition attempt API

This document describes the first server-enforced competition attempt flow. It is Games-only and does not change Tournament Management.

## Implemented in the draft PR
## Authenticated round join

`POST /api/games/:gameId/rounds/:roundId/join`

- Requires a verified Firebase ID token; the UID comes from the token, never the request body.
- Resolves the current round and entry fee on the backend.
- Uses a Postgres advisory lock for the game+round capacity check and a unique join row for each player/game/round.
- Debits the shared Firebase testing-credit balance using a Firebase transaction that writes a per-round join receipt in the same atomic user update.
- A retry after a timeout or process crash sees the receipt and does not debit twice.
- Writes the round player record and updates the Neon join reservation state.
- The lobby no longer directly deducts balances or creates competition player records; it calls this endpoint.

The Neon reservation and Firebase wallet cannot share a single distributed ACID transaction. The reservation + Firebase receipt make the common crash/retry paths recoverable, but an operations/reconciliation job is still required to detect and repair stale `reserved` or `charged` rows. The existing permissive Firebase client rules also mean this is testing-only, not real-money-safe.


### Claim one attempt

`POST /api/games/:gameId/rounds/:roundId/attempt`

- Requires `Authorization: Bearer <Firebase ID token>`; Firebase Admin verifies the token and obtains the UID from the verified claims.
- Resolves the round using backend time and the `Africa/Kigali` round resolver. It ignores caller-supplied time, round number, and user ID.
- Requires an active game, an open current round, and an existing joined-player record for that exact round.
- Creates one row in `game_round_attempts`, protected by a database unique constraint on `game_id + round_id + user_id`.
- Returns a cryptographically random, one-attempt token. Only its SHA-256 hash is stored in Neon.
- A second claim is rejected, even after page refresh or direct wrapper reopening.
- The Firebase `attemptClaimed` field is only a display marker. The Neon unique constraint is the actual duplicate-attempt protection.

### Submit one final score

`POST /api/games/:gameId/rounds/:roundId/score`

- Requires the same verified Firebase identity and the attempt token bound to that user, game, and round.
- Accepts one final non-negative integer score, with a generic ceiling of 1,000,000,000.
- Stores the score in Neon as `score_pending` before updating the Firebase player record through Firebase Admin.
- Uses the attempt ID in the Firebase record to make retries safe if the backend fails after the Firebase write.
- A repeated identical submission returns the original receipt; a different score is rejected.
- Default submission grace is 15 seconds after the round deadline; `GAME_SCORE_SUBMISSION_GRACE_SECONDS` may tune it from 0 to 60 seconds.
- Neon `game_round_attempts.score` is the authoritative accepted score for later ranking/settlement. Do not calculate winners from client-editable Firebase score fields.

## Frontend behavior

- Flappy Bird is the first wrapper wired to this API.
- The lobby claims the attempt before opening Flappy Bird. The attempt token is held by the lobby and is not put in the wrapper URL.
- When the player actually starts the game, Flappy Bird notifies the wrapper and the lobby confirms the start with the backend. The lobby can resume a claimed-but-not-yet-started attempt in the same tab using its session token; once the backend records a start, the lobby blocks another launch.
- Flappy Bird sends its final score to the lobby, which submits it to the authenticated backend endpoint.
- At round timeout, the wrapper sends a timeout command to the game; the game reports Game Over and blocks the replay action in competition mode.
- Demo mode does not claim an attempt, submit a score, or impose the one-attempt replay restriction.
- Competition joining/playing for other games is temporarily disabled until their wrappers use the same secure score protocol. Their Demo buttons remain available.

## Public results endpoints

- `GET /api/games/:gameId/results/latest` returns the latest finalized round result.
- `GET /api/games/:gameId/results/history?limit=20` returns up to 50 archived results, newest first.
- `GET /api/games/:gameId/results/:roundId` returns one archived round result.

These endpoints return public display fields only (player display names, scores, ranks, prizes, refunds, bonuses, and round totals). Firebase UIDs and wallet receipts are not exposed. The lobby polls the latest endpoint and lets players open earlier results from the archive.

## Round finalization worker

`POST /api/internal/game-rounds/finalize`

- Requires the `x-shora-worker-secret` header matching `GAME_ROUND_WORKER_SECRET`.
- Intended to be called periodically by a Render Cron Job.
- Waits until the configured score-submission grace period has passed after the round end.
- Reconciles stale reserved joins against the atomic Firebase wallet receipt.
- Uses a per-round Postgres advisory lock and a unique `game_round_results(game_id, round_id)` constraint.
- Uses only Neon `game_round_attempts` rows with `status = 'submitted'` or `score_pending` and a non-null score as accepted scores; Firebase score fields are not used for ranking.
- Score submission and round finalization share a Postgres advisory lock, preventing a score request from racing behind a completed result snapshot.
- Writes immutable round results and idempotent pending ledger entries for prizes, refunds, and participation bonuses.
- Updates the latest-result pointer while retaining older result rows for history.
- Applies pending prize, refund, and participation-bonus ledger entries to the shared Firebase testing-credit wallet. Each wallet transaction writes the balance increase and a matching idempotency receipt together, so a worker retry cannot credit the same entry twice.
- Updates each result's settlement status to `settled`, `processing`, or `failed` based on its ledger entries.
- Returns counts for applied, failed, and pending wallet entries. Failed entries remain retryable on the next worker run.

The join migration stores the game name, round times, round settings, prize settings, and player name so later admin changes cannot rewrite the completed round's result calculation.

## Required deployment steps

1. Review and apply the five additive Neon migrations in this order:
   - `backend/migrations/20261231_game_round_joins.sql`
   - `backend/migrations/20261231_game_round_attempts.sql`
   - `backend/migrations/20261231_game_round_results.sql`
   - `backend/migrations/20270101_game_attempt_recovery.sql`
   - `backend/migrations/20270101_game_attempt_status_lifecycle.sql` (required: expands the attempt status CHECK constraint to permit recovery and terminal lifecycle states)
2. Configure the main Render backend with:
   - `GAME_ROUND_ID_CUTOVER_AT`: ISO 8601 UTC cutover timestamp.
   - `GAME_ROUND_WORKER_SECRET`: at least 32 random characters.
   - `GAME_SCORE_SUBMISSION_GRACE_SECONDS`: 15 by default; accepted range 0–60.
3. Deploy and verify `GET /api/health`, current-round, join, attempt claim, and score submission against the actual Render service URL.
4. Configure a Render Cron Job to call `POST /api/internal/game-rounds/finalize` periodically with the `x-shora-worker-secret` header. Verify duplicate worker runs do not duplicate wallet credits.
5. Deploy the frontend only after the backend, migrations, and worker are ready. Test with testing credits only.

The draft PR has not been merged or deployed. Do not apply the migrations or configure production services until the PR is reviewed and deployment is deliberately scheduled.

## Security limits

This prevents duplicate attempt claims and duplicate score submissions. It does **not** make client-side HTML5 gameplay cheat-proof: a modified browser can still manipulate local game state or fabricate a score. Stronger anti-cheat requires server-authoritative gameplay or a verifiable replay/event protocol.

The current Firebase client rules are permissive. Users may still tamper with Firebase-visible display fields. Later result ranking and settlement must use accepted Neon attempt rows, not Firebase client-writable scores. Do not enable real-money payouts. Testing credits only.

Tournament Management routes, tables, pages, and workflows remain out of scope.
