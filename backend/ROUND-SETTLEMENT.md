# Shora Games round result storage contract

## Scope
These tables are for Games only. Tournament tables and tournament workflows are intentionally untouched.

## Data ownership
- `game_round_results` stores one immutable snapshot per `(game_id, round_id)`.
- `game_round_settlement_entries` stores idempotent settlement instructions for each user and entry type.
- `game_round_attempts` is the authoritative record of claimed competition attempts and accepted scores. Its unique `(game_id, round_id, user_id)` key enforces one attempt per player per round.
- `game_latest_round_results` points to the most recently completed round. It never replaces archived rows.

## Required server workflow
1. Authenticate the Firebase ID token. Never trust a submitted `user_id` from the browser.
2. Lock/finalize a round using a Neon transaction and a unique `(game_id, round_id)` key.
3. Read joined-player membership from the round participation path, but read accepted scores only from Neon `game_round_attempts` rows with `status = 'submitted'`. Never use client-writable Firebase `score`, `bestScore`, or `hasPlayed` fields as the source of truth for ranking. Verify the round deadline, freeze settings and participant data, and calculate results.
4. Insert the result snapshot and settlement entries in one Neon transaction. Repeated finalization requests must return the existing result and must not create additional entries.

## Calculation rules
- All amounts are integer testing credits. Platform fee uses floor rounding; per-rank prize allocations use floor rounding, so any unused fraction remains unallocated rather than overspending.
- Each game carries a versioned `scoreConfig` snapshot: metric key, display label, unit, integer value type, and `rankingDirection`.
- `rankingDirection = higher_wins` sorts scores descending; `lower_wins` sorts scores ascending. Legacy games without a direction default to `higher_wins`.
- The accepted score remains a non-negative integer in the current API. Decimal score metrics are not supported by this version.
- Ties share the combined configured percentages of the rank positions they occupy. Any indivisible one-credit remainder is assigned deterministically in ascending UID order.
- Participation bonuses are funded from the prize pool before winner allocations. The existing admin 5% bonus-pool calculation and 50-credit per-player cap are retained, with an additional hard cap to keep total credits within collected fees.
- The score configuration is snapshotted into each joined round and then into the immutable result. Editing a game's score rules stages them for the next round; the completed round retains its original rules.
5. Apply wallet credits through a single authoritative wallet ledger. Mark each settlement entry applied only after the wallet transaction succeeds.
6. Update `game_latest_round_results` in the same result-publication transaction; preserve all previous results.

## Important wallet boundary
The existing app stores user balances in Firebase and currently has a non-atomic read-then-set helper. Neon and Firebase cannot participate in one ordinary SQL transaction. Do not simply add a Neon ledger and then call the existing balance helper: a crash between the two stores can create missing or duplicate credits.

Before enabling settlement, choose and implement one authoritative wallet transaction boundary. Preferred direction: make a transactional backend-owned wallet ledger/balance authoritative, then mirror display balances to Firebase. Do not allow browser clients to write balances or settlement paths. The current open Firebase client-write rules prevent production-grade protection.

## Scoring limitation
A browser-hosted Construct 2 game can report a score, but the browser can be modified. The server can enforce one accepted attempt, one score submission, authenticated ownership, and deadline checks; it cannot prove the score was honestly achieved without stronger game-integrity or server-simulated gameplay.

## Archive and read API
Read result rows by `game_id`, ordered by `ended_at DESC`. The latest panel reads the pointer table; history reads archived result rows. Never delete older rows when the latest pointer changes.
