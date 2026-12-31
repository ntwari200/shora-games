# Authoritative game-round clock contract

## Why this is required before attempt APIs

The current lobby computes round boundaries with the browser's local `Date` and uses two ID formats:

- Before pending settings activate: `round_1`, `round_2`, etc.
- After pending settings activate: `round_<gameId>_<roundStartEpochMs>`.

The first format repeats every calendar day. Since participation is stored under `rounds/{gameId}/{roundId}/players/{uid}`, a later day can reuse an old path and inherit prior participation or scores. The browser's local timezone also means two players can calculate different round IDs for the same instant.

Do not implement an authenticated attempt endpoint until the round clock is shared and authoritative.

## Required rules

1. The backend is the authority for current time, round start, round end, round ID, and round status. Ignore client-supplied `roundEnd`, `roundNumber`, and status as proof.
2. Shora's round calendar uses the explicit `Africa/Kigali` timezone. Never rely on the Render host's default timezone or a player's device timezone.
3. Every new round ID must be unique across days and across games. The canonical format includes the game ID and UTC epoch millisecond of round start, for example `round_<gameId>_<startEpochMs>`. For rollout, configure `GAME_ROUND_ID_CUTOVER_AT` to the deployment instant and pass it as `legacyIdCutoverAt`: a base-settings round that began before cutover retains its legacy `round_<number>` ID until it ends; the first round starting at/after cutover uses the canonical ID. Pending-settings rounds already use the canonical format.
4. Pending settings activate at their stored `effectiveAt` instant. The round starting at or after that anchor uses the pending duration, capacity, entry fee, distribution model, and bonus settings. A later admin edit must not change a round already opened.
5. Store or derive one immutable round snapshot containing `roundId`, `startTime`, `endTime`, `entryFee`, `maxPlayers`, `platformFeePercent`, `distributionModel`, `prizeDistribution`, and `participationBonus`.
6. The lobby must consume the backend's round response instead of independently deriving the competition round. Demo mode may remain local and must not claim an attempt.
7. Deploy the clock transition at a round boundary. Preserve the current active round's legacy ID until it ends; do not silently move already joined players to a new ID during an active round.

## Migration sequence

1. Implement and test the pure backend clock resolver with explicit timezone, pending-settings, and legacy-ID cutover boundary tests. **Implemented; CI passed.**
2. Add the read-only `GET /api/games/:gameId/current-round` endpoint. **Implemented in the draft PR; not deployed or live-verified.**
3. Configure `GAME_ROUND_ID_CUTOVER_AT` on the main Render backend, deploy the backend, and verify the endpoint response. **Not yet deployed/live-verified.**
4. Update the lobby to use the endpoint, preserving the active legacy round ID through cutover. **Implemented in the draft PR; CI syntax-check passed, but live integration is pending backend deployment.**
5. Add authenticated attempt claiming and score submission using the backend-resolved round ID. **Implemented for Flappy Bird in the draft PR; Neon migration and live endpoint testing are pending.**
6. Keep Tournament Management and its round/workflow logic unchanged.

## Safety

This clock contract does not make client-reported HTML5 scores cheat-proof. It only makes round identity and deadlines consistent. One-attempt enforcement and score integrity remain separate controls. Testing credits only; no real-money settlement.
