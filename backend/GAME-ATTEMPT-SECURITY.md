# Game competition attempt API contract

This document defines the backend boundary required before the browser can submit a competition score or receive a testing-credit settlement. It is intentionally separate from Tournament Management.

## Current integration blockers

- `frontend/config.js` currently points production requests at `https://shora-backend.onrender.com/api`. Confirm this is the deployed main backend before wiring any client call.
- The current `backend/server.js` exposes tournament routes, but no game-round attempt or game-results routes.
- The current lobby writes competition scores directly to Firebase from browser code. A modified browser can bypass the one-attempt UI and submit altered scores.
- The lobby derives round boundaries in the browser's local timezone. The backend must not trust client-provided `roundEnd`, `roundId`, or round number as proof that a round is open.
- The existing wallet balance is in Firebase, while the result archive/settlement schema is proposed for Neon. Those systems do not share a transaction. Do not mark a payout applied in Neon until an idempotent wallet receipt is confirmed.

## Required authenticated endpoints

All competition endpoints must require a Firebase ID token in `Authorization: Bearer <token>`. The backend verifies it with Firebase Admin and takes the UID exclusively from the verified token. Never accept a caller-supplied UID as identity.

### Start an attempt

`POST /api/games/:gameId/rounds/:roundId/attempt`

- Resolve the round and its immutable settings snapshot on the server.
- Verify game is active, round is open, user has joined this exact round, and no attempt has already been claimed.
- Atomically claim the player's one-attempt marker in a trusted server-side store before returning a short-lived attempt token.
- A repeated request returns `409 ATTEMPT_ALREADY_USED`, including after refresh, browser reopen, or direct wrapper URL access.
- Demo mode must not call this endpoint and must never create an attempt marker.

### Submit the result

`POST /api/games/:gameId/rounds/:roundId/score`

- Require the same verified Firebase UID and the short-lived attempt token bound to UID, game, round, and attempt ID.
- Accept only one final score for the claimed attempt. Duplicate requests return the original receipt/result, not a second submission.
- Check server-owned round deadline and score bounds. Do not trust a client timestamp or client round-end value.
- Persist the score and consumed-attempt receipt before acknowledging success.
- The server must reject late submissions and scores for another player's attempt.

### Read results

`GET /api/games/:gameId/rounds/:roundId/results`

- Return only finalized, immutable results.
- `GET /api/games/:gameId/results/latest` returns the latest finalized round.
- `GET /api/games/:gameId/results/history` returns archived rounds with pagination.
- A newer round result updates the latest pointer; it never deletes prior round results.

## Wallet and settlement constraints

1. The server snapshots entry fee, platform fee, distribution model, participation-bonus toggle, and round boundaries when a round is opened.
2. Round finalization is idempotent, keyed by `gameId + roundId`, and protected against concurrent workers.
3. Settlement rows are unique per round, user, and payout type.
4. Firebase wallet changes need an atomic, idempotent receipt in the same trusted wallet record transaction. The current non-atomic read-then-set helper is not suitable.
5. Neon and Firebase cannot be treated as one ACID transaction. Use a durable outbox/retry workflow and reconcile each wallet receipt before marking the Neon entry applied.
6. The current permissive Firebase client write rules still let browser clients tamper with balances. Until wallet writes are locked to trusted backend code, this system is testing-only and must not handle real money.
7. Tournament tables, endpoints, wallet workflow, and admin pages are out of scope and must remain unchanged.

## Anti-cheat boundary

Server-side one-attempt enforcement prevents replaying the endpoint, but it does not prove that a browser-based HTML5 game score is honest. A user can modify local JavaScript or game state. Stronger integrity requires server-authoritative gameplay or a verifiable replay/event protocol. Until that exists, describe the control as replay/duplicate prevention, not cheat-proof gameplay.
