const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const admin = require('firebase-admin');
const crypto = require('crypto');
const { resolveGameRound, resolveLegacyGameRound } = require('./game-round-clock');
const { createAttemptToken, hashAttemptToken, isValidCompetitionScore, hasAttemptStarted } = require('./game-attempts');
const { buildGameJoinWalletUpdate } = require('./game-join-wallet');
const { ensurePlayerWalletProfile } = require('./player-wallet-profile');
const { calculateRoundSettlement } = require('./round-settlement');
const { buildSettlementWalletUpdate } = require('./game-settlement-wallet');
const { transactionValueOrSnapshot } = require('./firebase-transaction');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================
// MIDDLEWARE
// ============================================
app.use(cors());
app.use(express.json());

// ============================================
// FIREBASE ADMIN
// ============================================
let serviceAccount;
try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } else {
        serviceAccount = require('./serviceAccountKey.json');
    }
} catch (error) {
    console.error('❌ Firebase service account error:', error.message);
}

if (serviceAccount) {
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: process.env.FIREBASE_DATABASE_URL || 'https://shora-games-default-rtdb.firebaseio.com/'
    });
    console.log('✅ Firebase initialized');
}

const firebaseDb = admin.database ? admin.database() : null;

// ============================================
// NEON DATABASE
// ============================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

pool.on('error', (err) => {
    // A dropped idle connection must be logged and discarded by pg-pool,
    // not become an unhandled Client error that terminates the API process.
    console.error('❌ Unexpected idle Neon client error:', err.message);
});

pool.connect((err, client, release) => {
    if (err) {
        console.error('❌ Neon connection error:', err.message);
        return;
    }
    console.log('✅ Connected to Neon PostgreSQL');
    // Return the probe connection immediately; keeping it checked out
    // permanently starves the pool and makes deploy-time disconnects unsafe.
    release();
});

// ============================================
// HELPER FUNCTIONS
// ============================================

async function getUserFromFirebase(uid) {
    if (!firebaseDb) return null;
    try {
        const snapshot = await firebaseDb.ref(`users/${uid}`).once('value');
        return snapshot.exists() ? snapshot.val() : null;
    } catch (error) {
        console.error('Error fetching user:', error);
        return null;
    }
}

async function updateUserBalance(uid, newBalance) {
    if (!firebaseDb) return false;
    try {
        await firebaseDb.ref(`users/${uid}/balance`).set(newBalance);
        return true;
    } catch (error) {
        console.error('Error updating balance:', error);
        return false;
    }
}

// ===== RECALCULATE POSITIONS =====
async function recalculatePositions(tournamentId) {
    try {
        // Get all players sorted by score
        const players = await pool.query(
            `SELECT id, user_id, score, time_finished 
             FROM tournament_players 
             WHERE tournament_id = $1 AND has_played = true
             ORDER BY score DESC, time_finished ASC`,
            [tournamentId]
        );

        // Update positions
        for (let i = 0; i < players.rows.length; i++) {
            const position = i + 1;
            await pool.query(
                'UPDATE tournament_players SET position = $1 WHERE id = $2',
                [position, players.rows[i].id]
            );
        }

        // Get tournament prize distribution
        const tournament = await pool.query(
            'SELECT prize_distribution FROM tournaments WHERE id = $1',
            [tournamentId]
        );

        if (tournament.rows.length > 0) {
            const prizeDist = tournament.rows[0].prize_distribution || {};
            
            // Update prize won for each player
            for (let i = 0; i < players.rows.length; i++) {
                const position = i + 1;
                const prizeWon = prizeDist[position] || 0;
                await pool.query(
                    'UPDATE tournament_players SET prize_won = $1 WHERE id = $2',
                    [prizeWon, players.rows[i].id]
                );
            }
        }

        console.log(`✅ Positions recalculated for tournament ${tournamentId}`);
        return players.rows.length;
    } catch (error) {
        console.error('Error recalculating positions:', error);
        return 0;
    }
}

// ============================================
// API ROUTES
// ============================================

// Health Check
async function requireFirebaseUser(req, res, next) {
    const authorization = req.headers.authorization || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Firebase authentication is required' });
    try {
        if (!firebaseDb) return res.status(503).json({ error: 'Firebase authentication is unavailable' });
        req.authUser = await admin.auth().verifyIdToken(match[1]);
        return next();
    } catch (error) {
        return res.status(401).json({ error: 'Invalid or expired Firebase session' });
    }
}


app.post('/api/users/profile', requireFirebaseUser, async (req, res) => {
    if (!firebaseDb) return res.status(503).json({ success: false, error: 'Player profile service is unavailable.' });
    try {
        const { profile, created } = await ensurePlayerWalletProfile(
            firebaseDb.ref('users/' + req.authUser.uid),
            req.authUser,
            req.body || {}
        );
        return res.status(200).json({
            success: true,
            created,
            profile: {
                uid: req.authUser.uid,
                username: profile.username || '',
                email: profile.email || '',
                phone: profile.phone || '',
                balance: Number(profile.balance || 0),
                currency: profile.currency || 'TEST_CREDIT',
                verified: req.authUser.email_verified === true
            }
        });
    } catch (error) {
        console.error('Player profile initialization failed:', {
            uid: req.authUser?.uid || null,
            code: error?.code || null,
            message: error?.message || String(error)
        });
        return res.status(503).json({ success: false, error: 'Player wallet could not be initialized. Please retry.' });
    }
});

function getGameScoreSubmissionGraceSeconds() {
    const raw = process.env.GAME_SCORE_SUBMISSION_GRACE_SECONDS;
    if (raw === undefined || String(raw).trim() === '') return 15;
    const value = Number(raw);
    return Number.isFinite(value) ? Math.max(0, Math.min(60, value)) : 15;
}

async function readAuthoritativeGameRound(gameId) {
    if (!firebaseDb) throw Object.assign(new Error('Game round service is unavailable'), { statusCode: 503 });
    const snapshot = await firebaseDb.ref('games/' + gameId).once('value');
    if (!snapshot.exists()) throw Object.assign(new Error('Game not found'), { statusCode: 404 });
    const game = snapshot.val() || {};
    const now = Date.now();
    const legacy = resolveLegacyGameRound({ gameId, game, now });
    await pool.query(
        'INSERT INTO game_round_clock_state (game_id, legacy_cutover_at, schedule_anchor_at, next_round_number) VALUES ($1, $2, $2, $3) ON CONFLICT (game_id) DO NOTHING',
        [gameId, legacy.endTime, legacy.roundNumber + 1]
    );
    const stateResult = await pool.query(
        'SELECT legacy_cutover_at, schedule_anchor_at, next_round_number, break_until, previous_round_id, previous_round_number, previous_round_start_at, previous_round_end_at FROM game_round_clock_state WHERE game_id = $1',
        [gameId]
    );
    if (!stateResult.rows.length) throw Object.assign(new Error('Per-game round clock state could not be initialized'), { statusCode: 503 });
    const state = stateResult.rows[0];
    const previousRound = state.previous_round_id ? { roundId: state.previous_round_id, roundNumber: Number(state.previous_round_number || 0), startTime: state.previous_round_start_at } : null;
    let round = resolveGameRound({
        gameId, game, now, legacyIdCutoverAt: state.legacy_cutover_at,
        scheduleState: { scheduleAnchorAt: state.schedule_anchor_at, nextRoundNumber: Number(state.next_round_number), breakUntil: state.break_until, previousRound }
    });
    if (round.status === 'open') {
        const settling = await pool.query(
            "SELECT joins.round_id, MIN(joins.round_started_at) AS round_started_at, MIN(joins.round_end_at) AS round_end_at, MIN(joins.round_number) AS round_number FROM game_round_joins AS joins WHERE joins.game_id = $1 AND joins.round_end_at <= NOW() AND joins.status IN ('reserved', 'charged', 'joined') AND NOT EXISTS (SELECT 1 FROM game_round_results AS result WHERE result.game_id = joins.game_id AND result.round_id = joins.round_id) GROUP BY joins.round_id ORDER BY MIN(joins.round_end_at) ASC LIMIT 1",
            [gameId]
        );
        if (settling.rows.length) {
            const pendingRound = settling.rows[0];
            round = Object.freeze({ ...round, roundId: pendingRound.round_id,
                roundNumber: Number(pendingRound.round_number || 0), startTime: pendingRound.round_started_at,
                endTime: pendingRound.round_end_at, startTimeMs: new Date(pendingRound.round_started_at).getTime(),
                endTimeMs: new Date(pendingRound.round_end_at).getTime(), status: 'settling',
                isOpen: false, isEnded: true, nextStartTime: null });
        }
    }
    return { game, round, now, clockState: state };
}


app.get('/api/games/:gameId/current-round', async (req, res) => {
    try {
        const { game, round, now } = await readAuthoritativeGameRound(req.params.gameId);
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ gameId: req.params.gameId, roundId: round.roundId, roundNumber: round.roundNumber,
            startTime: round.startTime, endTime: round.endTime, nextStartTime: round.nextStartTime || null,
            status: round.status, isOpen: round.isOpen, serverTime: new Date(now).toISOString(),
            settings: round.settings, prizeDistribution: round.prizeDistribution, settingsSource: round.settingsSource,
            gameStatus: game.status || (game.isActive === true ? 'active' : 'inactive') });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Unable to resolve current game round:', error);
        return res.status(503).json({ error: 'Current game round is temporarily unavailable' });
    }
});

app.get('/api/games/catalog', async (req, res) => {
    if (!firebaseDb) return res.status(503).json({ success: false, error: 'Game catalogue is unavailable' });
    try {
        const snapshot = await firebaseDb.ref('games').once('value');
        const source = snapshot.val() || {};
        const games = Object.entries(source)
            .filter(([id, game]) => id && game && typeof game === 'object' && !Array.isArray(game))
            .map(([id, game]) => ({
                id,
                name: String(game.name || 'Unnamed Game').slice(0, 100),
                category: String(game.category || 'Arcade').slice(0, 60),
                description: String(game.description || '').slice(0, 500),
                image: typeof game.image === 'string' ? game.image : '',
                url: typeof game.url === 'string' ? game.url : '',
                status: ['active', 'inactive', 'maintenance'].includes(game.status)
                    ? game.status : (game.isActive === true ? 'active' : 'inactive'),
                isActive: game.isActive === true,
                locked: game.locked === true,
                createdAt: game.createdAt || null,
                updatedAt: game.updatedAt || null
            }));
        res.setHeader('Cache-Control', 'public, max-age=5, stale-while-revalidate=10');
        return res.json({ success: true, games, count: games.length, updatedAt: new Date().toISOString() });
    } catch (error) {
        console.error('Unable to load public game catalogue:', error);
        return res.status(503).json({ success: false, error: 'Unable to load games right now' });
    }
});

// Return aggregate round occupancy and only the authenticated player's own record.
// Never expose other players' UIDs, usernames, scores, or attempt metadata to the lobby.
app.get('/api/games/:gameId/rounds/:roundId/players/summary', requireFirebaseUser, async (req, res) => {
    try {
        const { gameId, roundId } = req.params;
        const { round } = await readAuthoritativeGameRound(gameId);
        if (round.roundId !== roundId) {
            return res.status(409).json({ code: 'ROUND_CHANGED', error: 'This is no longer the current round' });
        }
        const playersSnapshot = await firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players').once('value');
        const players = playersSnapshot.val() || {};
        const ownRecord = players[req.authUser.uid] || null;
        const attemptResult = await pool.query(
            `SELECT status, score FROM game_round_attempts
             WHERE game_id = $1 AND round_id = $2 AND user_id = $3
             ORDER BY created_at DESC LIMIT 1`,
            [gameId, roundId, req.authUser.uid]
        );
        const attempt = attemptResult.rows[0] || null;
        return res.json({
            gameId,
            roundId,
            playerCount: Object.keys(players).length,
            joined: ownRecord?.joinStatus === 'joined',
            attempt: attempt ? { status: attempt.status, score: attempt.score === null ? null : Number(attempt.score) } : null,
            player: ownRecord ? {
                joinStatus: ownRecord.joinStatus || 'joined',
                hasPlayed: ownRecord.hasPlayed === true,
                attemptClaimed: ownRecord.attemptClaimed === true,
                attemptStartedAt: ownRecord.attemptStartedAt || null,
                attemptStatus: ownRecord.attemptStatus || (ownRecord.hasPlayed === true ? 'completed' : (ownRecord.attemptStartedAt ? 'active' : 'not_started')),
                interruptedAt: ownRecord.interruptedAt || null,
                recoveryDeadlineAt: ownRecord.recoveryDeadlineAt || null
            } : null
        });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Unable to load round player summary:', error);
        return res.status(503).json({ error: 'Round participation is temporarily unavailable' });
    }
});

// Reserve capacity in Neon, then debit the shared testing wallet with a Firebase
// transaction that records an idempotency receipt in the same atomic user update.
app.post('/api/games/:gameId/rounds/:roundId/join', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    let client;
    let joinRow;
    try {
        const { game, round, now } = await readAuthoritativeGameRound(gameId);
        if (game.status !== 'active' || game.locked === true || round.settings.enabled === false) return res.status(403).json({ error: game.locked === true ? 'This game is locked by the administrator' : 'This game is not accepting competition joins' });
        if (round.roundId !== roundId) return res.status(409).json({ code: 'ROUND_CHANGED', error: 'This is not the current round' });
        if (!round.isOpen || now >= round.endTimeMs) return res.status(410).json({ code: 'ROUND_ENDED', error: 'The round has ended' });
        const entryFee = Number(round.settings.entryFee ?? 100);
        const maxPlayers = Number(round.settings.maxPlayers ?? 50);
        if (!Number.isSafeInteger(entryFee) || entryFee < 0 || !Number.isSafeInteger(maxPlayers) || maxPlayers < 1) return res.status(503).json({ error: 'Round entry settings are invalid' });
        const playerRef = firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players/' + uid);
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [gameId, roundId]);
        const existingJoin = await client.query('SELECT * FROM game_round_joins WHERE game_id = $1 AND round_id = $2 AND user_id = $3 FOR UPDATE', [gameId, roundId, uid]);
        if (existingJoin.rows.length) {
            joinRow = existingJoin.rows[0];
            if (Number(joinRow.entry_fee) !== entryFee) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'The round entry fee changed; refresh the lobby.' }); }
            if (joinRow.status === 'joined') { await client.query('COMMIT'); return res.status(200).json({ joined: true, alreadyJoined: true, roundId, entryFee }); }
        } else {
            const playersSnapshot = await firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players').once('value');
            const players = playersSnapshot.val() || {};
            const currentPlayers = Object.keys(players).length;
            const pending = await client.query(
                "SELECT user_id FROM game_round_joins WHERE game_id = $1 AND round_id = $2 AND status IN ('reserved', 'charged')",
                [gameId, roundId]
            );
            // Pending reservations with Firebase placeholders are already counted above.
            const pendingWithoutPlayer = pending.rows.filter(row => !players[row.user_id]).length;
            if (currentPlayers + pendingWithoutPlayer >= maxPlayers) {
                await client.query('ROLLBACK');
                return res.status(409).json({ code: 'ROUND_FULL', error: 'This round is full' });
            }
            const inserted = await client.query(
                `INSERT INTO game_round_joins
                    (game_id, round_id, user_id, entry_fee, game_name, round_started_at, round_end_at, settings_snapshot, prize_distribution_snapshot, round_number)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)
                 RETURNING *`,
                [gameId, roundId, uid, entryFee, String(game.name || ''), round.startTime, round.endTime,
                    JSON.stringify({ ...(round.settings || {}), scoreConfig: game.scoreConfig || {}, integrationConfig: game.integrationConfig || { recoveryGraceSeconds: 120, attemptsPerRound: 1 } }), JSON.stringify(round.prizeDistribution || {}), round.roundNumber]
            );
            joinRow = inserted.rows[0];
        }
        await client.query(
            `UPDATE game_round_joins
             SET game_name = $2, round_started_at = COALESCE(round_started_at, $3),
                 round_end_at = COALESCE(round_end_at, $4),
                 settings_snapshot = CASE WHEN settings_snapshot = '{}'::jsonb THEN $5::jsonb ELSE settings_snapshot END,
                 prize_distribution_snapshot = CASE WHEN prize_distribution_snapshot = '{}'::jsonb THEN $6::jsonb ELSE prize_distribution_snapshot END
             WHERE id = $1`,
            [joinRow.id, String(game.name || ''), round.startTime, round.endTime,
                JSON.stringify({ ...(round.settings || {}), scoreConfig: game.scoreConfig || {}, integrationConfig: game.integrationConfig || { recoveryGraceSeconds: 120, attemptsPerRound: 1 } }), JSON.stringify(round.prizeDistribution || {})]
        );
        await client.query('COMMIT');
        client.release();
        client = null;

        // Reserve the player path before wallet debit. Retries can resume this
        // reservation, while an older browser cannot create a competing record.
        const playerData = {
            username: 'Player', joinedAt: new Date().toISOString(), entryFee,
            currency: 'TEST_CREDIT', joinId: String(joinRow.id),
            joinStatus: 'joining', hasPlayed: false, score: 0
        };
        const playerTransaction = await playerRef.transaction(current => current || playerData);
        const storedPlayer = playerTransaction.snapshot.val() || {};
        if (String(storedPlayer.joinId || '') !== String(joinRow.id)) {
            return res.status(409).json({ code: 'ALREADY_JOINED', error: 'A different player record already exists for this round' });
        }

        const userRef = firebaseDb.ref('users/' + uid);
        // A Firebase Auth account may exist before its Realtime Database wallet.
        // Initialize the wallet once (without overwriting existing balances) before debit.
        await ensurePlayerWalletProfile(userRef, req.authUser);
        const receiptKey = gameId + '__' + roundId;
        const receiptAt = new Date().toISOString();
        let walletDecision;
        const walletTransaction = await userRef.transaction(current => {
            walletDecision = buildGameJoinWalletUpdate(current, {
                gameId, roundId, entryFee, joinId: String(joinRow.id), joinedAt: receiptAt
            });
            if (walletDecision.status === 'applied') return walletDecision.user;
            if (walletDecision.status === 'already-applied') return current;
            return;
        }, undefined, false);
        const walletUser = walletTransaction.snapshot.val() || {};
        const walletReceipt = walletUser.gameJoinReceipts?.[receiptKey];
        if (!walletReceipt || String(walletReceipt.joinId) !== String(joinRow.id)) {
            if (walletDecision?.status === 'insufficient-balance' || Number(walletUser.balance) < entryFee) {
                await playerRef.transaction(current =>
                    current && String(current.joinId || '') === String(joinRow.id) && current.joinStatus === 'joining' ? null : current
                );
                return res.status(402).json({ code: 'INSUFFICIENT_BALANCE', error: 'Insufficient testing credits' });
            }
            if (walletDecision?.status === 'receipt-conflict') return res.status(409).json({ error: 'Wallet join receipt conflicts with this reservation. Contact support.' });
            console.error('Game join wallet receipt not confirmed:', {
                gameId, roundId, joinId: String(joinRow.id),
                decision: walletDecision?.status || 'none',
                transactionCommitted: walletTransaction.committed === true,
                receiptFound: Boolean(walletReceipt)
            });
            return res.status(503).json({ error: 'Wallet receipt could not be confirmed. Retry safely.' });
        }
        await pool.query("UPDATE game_round_joins SET status = 'charged', charged_at = COALESCE(charged_at, NOW()) WHERE id = $1 AND status <> 'joined'", [joinRow.id]);
        await playerRef.update({ username: walletUser.username || 'Player', joinedAt: walletReceipt.joinedAt || receiptAt, joinStatus: 'joined' });
        await pool.query("UPDATE game_round_joins SET status = 'joined', username = $2, joined_at = COALESCE(joined_at, NOW()) WHERE id = $1", [joinRow.id, String(walletUser.username || 'Player')]);
        return res.status(201).json({ joined: true, alreadyJoined: false, roundId, entryFee, balance: walletUser.balance });
    } catch (error) {
        if (client) { try { await client.query('ROLLBACK'); } catch (_) {} client.release(); }
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Unable to join game round:', { gameId, roundId, name: error?.name || 'Error', code: error?.code || null, message: error?.message || String(error) });
        return res.status(503).json({ error: 'Unable to complete the round join. Retry safely; duplicate charging is prevented.' });
    }
});
// Finalize ended rounds into immutable result snapshots and pending ledger entries.
// This endpoint is intended for a Render Cron Job and never changes wallet balances.
function toPublicGameRoundResult(row) {
    if (!row) return null;
    const settlement = row.settlement_snapshot || {};
    const participants = Array.isArray(row.participants_snapshot) ? row.participants_snapshot : [];
    const payouts = Array.isArray(settlement.payouts) ? settlement.payouts : [];
    return {
        gameId: row.game_id, roundId: row.round_id, gameName: row.game_name || '',
        startedAt: row.started_at, endedAt: row.ended_at, entryFee: Number(row.entry_fee),
        totalJoined: Number(row.total_joined), totalPlayed: Number(row.total_played),
        totalCollected: Number(row.total_collected), platformFee: Number(row.platform_fee),
        prizePool: Number(row.prize_pool), outcome: row.outcome,
        settlementStatus: row.settlement_status,
        players: payouts.map(player => ({
            username: String(player.username || 'Player'),
            score: player.score === null || player.score === undefined ? null : Number(player.score),
            rank: player.rank === null || player.rank === undefined ? null : Number(player.rank),
            prize: Number(player.prize || 0), refund: Number(player.refund || 0),
            participationBonus: Number(player.participationBonus || 0), reason: player.reason || ''
        })),
        participants: participants.map(player => ({
            username: String(player.username || 'Player'),
            score: player.score === null || player.score === undefined ? null : Number(player.score),
            hasPlayed: player.hasPlayed === true
        }))
    };
}

app.get('/api/games/:gameId/results/latest', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT result.* FROM game_latest_round_results AS latest
             JOIN game_round_results AS result
               ON result.game_id = latest.game_id AND result.round_id = latest.round_id
             WHERE latest.game_id = $1`,
            [req.params.gameId]
        );
        return res.json({ result: toPublicGameRoundResult(result.rows[0] || null) });
    } catch (error) {
        console.error('Unable to load latest game round result:', error);
        return res.status(503).json({ error: 'Latest round results are temporarily unavailable' });
    }
});

app.get('/api/games/:gameId/results/history', async (req, res) => {
    const requested = Number(req.query.limit || 10);
    const limit = Number.isSafeInteger(requested) ? Math.max(1, Math.min(50, requested)) : 10;
    try {
        const result = await pool.query(
            `SELECT * FROM game_round_results
             WHERE game_id = $1
               AND round_id <> (
                   SELECT round_id FROM game_latest_round_results WHERE game_id = $1
               )
             ORDER BY ended_at DESC LIMIT $2`,
            [req.params.gameId, limit]
        );
        return res.json({ results: result.rows.map(toPublicGameRoundResult) });
    } catch (error) {
        console.error('Unable to load game round history:', error);
        return res.status(503).json({ error: 'Round history is temporarily unavailable' });
    }
});

app.get('/api/games/:gameId/results/:roundId', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT * FROM game_round_results WHERE game_id = $1 AND round_id = $2',
            [req.params.gameId, req.params.roundId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Round result not found' });
        return res.json({ result: toPublicGameRoundResult(result.rows[0]) });
    } catch (error) {
        console.error('Unable to load game round result:', error);
        return res.status(503).json({ error: 'Round result is temporarily unavailable' });
    }
});
app.post('/api/internal/game-rounds/finalize', async (req, res) => {
    const expectedSecret = process.env.GAME_ROUND_WORKER_SECRET || '';
    const suppliedSecret = String(req.headers['x-shora-worker-secret'] || '');
    const expectedBuffer = Buffer.from(expectedSecret);
    const suppliedBuffer = Buffer.from(suppliedSecret);
    if (expectedSecret.length < 32) return res.status(503).json({ error: 'Game round worker secret must be configured with at least 32 characters' });
    if (!firebaseDb) return res.status(503).json({ error: 'Firebase Admin is unavailable for wallet settlement' });
    if (expectedBuffer.length !== suppliedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
        return res.status(401).json({ error: 'Unauthorized worker request' });
    }
    const graceSeconds = getGameScoreSubmissionGraceSeconds();
    const cutoff = new Date(Date.now() - graceSeconds * 1000).toISOString();
    const client = await pool.connect();
    const finalized = [];
    try {
        // Detect vanished clients without trusting browser unload events. A stale
        // started attempt receives one bounded recovery window; the round deadline
        // remains the hard upper bound and repeated scans never extend the window.
        const interrupted = await client.query(
            `UPDATE game_round_attempts
             SET status = 'interrupted',
                 interrupted_at = COALESCE(interrupted_at, NOW()),
                 recovery_deadline_at = LEAST(round_end_at, COALESCE(recovery_deadline_at, NOW() + INTERVAL '2 minutes'))
             WHERE status = 'claimed'
               AND started_at IS NOT NULL
               AND round_end_at > NOW()
               AND last_heartbeat_at IS NOT NULL
               AND last_heartbeat_at < NOW() - INTERVAL '30 seconds'
             RETURNING id, game_id, round_id, user_id, recovery_deadline_at`
        );
        for (const attempt of interrupted.rows) {
            try {
                await firebaseDb.ref('rounds/' + attempt.game_id + '/' + attempt.round_id + '/players/' + attempt.user_id).update({
                    attemptStatus: 'interrupted',
                    interruptedAt: new Date().toISOString(),
                    recoveryDeadlineAt: attempt.recovery_deadline_at
                });
            } catch (markerError) {
                console.error('Could not mirror interrupted attempt status:', markerError);
            }
        }
        const due = await client.query(
            `SELECT game_id, round_id, MIN(round_end_at) AS round_end_at, MIN(round_number) AS round_number
             FROM game_round_joins
             WHERE round_end_at IS NOT NULL AND round_end_at <= $1 AND status IN ('reserved', 'charged', 'joined')
             GROUP BY game_id, round_id
             ORDER BY MIN(round_end_at) ASC
             LIMIT 50`,
            [cutoff]
        );
        for (const dueRound of due.rows) {
            await client.query('BEGIN');
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [dueRound.game_id, dueRound.round_id]);
            const existingResult = await client.query('SELECT id FROM game_round_results WHERE game_id = $1 AND round_id = $2', [dueRound.game_id, dueRound.round_id]);
            if (existingResult.rows.length) { await client.query('COMMIT'); continue; }
            const joinsResult = await client.query(
                `SELECT id, game_id, round_id, user_id, username, entry_fee, game_name, round_started_at, round_end_at,
                        settings_snapshot, prize_distribution_snapshot, status, round_number
                 FROM game_round_joins WHERE game_id = $1 AND round_id = $2 ORDER BY user_id FOR UPDATE`,
                [dueRound.game_id, dueRound.round_id]
            );
            const allJoins = joinsResult.rows;
            if (!allJoins.length) { await client.query('COMMIT'); continue; }

            // Recover a debit whose Firebase receipt succeeded before Neon status update.
            for (const join of allJoins) {
                if (join.status !== 'reserved') continue;
                const receiptKey = join.game_id + '__' + join.round_id;
                const receiptSnapshot = await firebaseDb.ref('users/' + join.user_id + '/gameJoinReceipts/' + receiptKey).once('value');
                const receipt = receiptSnapshot.val();
                if (receipt && String(receipt.joinId) === String(join.id)) {
                    await client.query("UPDATE game_round_joins SET status = 'charged', charged_at = COALESCE(charged_at, NOW()) WHERE id = $1", [join.id]);
                    join.status = 'charged';
                } else {
                    // A reservation without a wallet receipt was never charged; close it.
                    await client.query("UPDATE game_round_joins SET status = 'failed' WHERE id = $1 AND status = 'reserved'", [join.id]);
                    join.status = 'failed';
                }
            }
            const chargedJoins = allJoins.filter(join => ['charged', 'joined'].includes(join.status));
            if (!chargedJoins.length) { await client.query('COMMIT'); continue; }
            // Finalize started-but-unfinished attempts as zero. Players who joined
            // but never started are marked not_played and do not submit a score.
            await client.query(
                `UPDATE game_round_attempts
                 SET status = CASE WHEN started_at IS NULL THEN 'not_played' ELSE 'unfinished_zero' END,
                     score = CASE WHEN started_at IS NULL THEN NULL ELSE 0 END,
                     finalized_at = NOW(),
                     finalization_reason = CASE WHEN started_at IS NULL THEN 'round_closed_without_start' ELSE 'round_closed_unfinished' END
                 WHERE game_id = $1 AND round_id = $2 AND status IN ('claimed', 'interrupted', 'expired')
                   AND (round_end_at <= NOW() OR (status = 'interrupted' AND recovery_deadline_at <= NOW()))`,
                [dueRound.game_id, dueRound.round_id]
            );
            const attemptsResult = await client.query(
                `SELECT user_id, score, status, submitted_at FROM game_round_attempts
                 WHERE game_id = $1 AND round_id = $2
                   AND status IN ('submitted', 'score_pending', 'unfinished_zero')`,
                [dueRound.game_id, dueRound.round_id]
            );
            const scores = new Map(attemptsResult.rows.map(row => [row.user_id, { score: Number(row.score), status: row.status }]));
            const participants = chargedJoins.map(join => {
                const attempt = scores.get(join.user_id);
                return {
                    uid: join.user_id, username: join.username || 'Player',
                    score: attempt ? attempt.score : null,
                    hasPlayed: Boolean(attempt),
                    attemptStatus: attempt ? attempt.status : 'not_played',
                    completedAt: attempt ? attempt.submitted_at : null
                };
            });
            const first = chargedJoins[0];
            const prizeSettings = first.prize_distribution_snapshot || {};
            const settlement = calculateRoundSettlement({
                entryFee: Number(first.entry_fee),
                platformFeePercent: Number(prizeSettings.platformFee ?? 10),
                distributionModel: prizeSettings.distributionModel || 'dynamic',
                participationBonus: prizeSettings.participationBonus === true,
                participationBonusCap: 50,
                rankingDirection: first.settings_snapshot && first.settings_snapshot.scoreConfig && first.settings_snapshot.scoreConfig.rankingDirection,
                tieBreaker: first.settings_snapshot && first.settings_snapshot.scoreConfig && first.settings_snapshot.scoreConfig.tieBreaker,
                participants
            });
            const settingsSnapshot = {
                roundSettings: first.settings_snapshot || {},
                prizeDistribution: prizeSettings
            };
            await client.query(
                `INSERT INTO game_round_results
                    (game_id, round_id, game_name, started_at, ended_at, entry_fee, total_joined, total_played,
                     total_collected, platform_fee, prize_pool, outcome, tie_rule, settings_snapshot,
                     participants_snapshot, settlement_snapshot)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16::jsonb)
                 ON CONFLICT (game_id, round_id) DO NOTHING`,
                [dueRound.game_id, dueRound.round_id, first.game_name || '', first.round_started_at, first.round_end_at,
                    Number(first.entry_fee), settlement.totalJoined, settlement.totalPlayed, settlement.totalCollected,
                    settlement.platformFee, settlement.prizePool, settlement.outcome, settlement.tieRule || 'shared-prize',
                    JSON.stringify(settingsSnapshot), JSON.stringify(participants), JSON.stringify(settlement)]
            );
            for (const payout of settlement.payouts) {
                const entries = [
                    ['prize', Number(payout.prize || 0)],
                    ['participation_bonus', Number(payout.participationBonus || 0)],
                    ['refund', Number(payout.refund || 0)]
                ];
                for (const [entryType, amount] of entries) {
                    if (amount <= 0) continue;
                    const idempotencyKey = 'game:' + dueRound.game_id + ':' + dueRound.round_id + ':' + payout.uid + ':' + entryType;
                    await client.query(
                        `INSERT INTO game_round_settlement_entries
                            (game_id, round_id, user_id, entry_type, amount, idempotency_key, metadata)
                         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
                         ON CONFLICT (idempotency_key) DO NOTHING`,
                        [dueRound.game_id, dueRound.round_id, payout.uid, entryType, amount, idempotencyKey, JSON.stringify(payout)]
                    );
                }
            }
            await client.query(
                `INSERT INTO game_latest_round_results (game_id, round_id)
                 VALUES ($1, $2)
                 ON CONFLICT (game_id) DO UPDATE SET round_id = EXCLUDED.round_id, updated_at = NOW()
                 WHERE (SELECT ended_at FROM game_round_results WHERE game_id = EXCLUDED.game_id AND round_id = EXCLUDED.round_id)
                    >= (SELECT ended_at FROM game_round_results WHERE game_id = game_latest_round_results.game_id AND round_id = game_latest_round_results.round_id)`,
                [dueRound.game_id, dueRound.round_id]
            );
            const playedCount = participants.filter(player => player.hasPlayed === true).length;
            const roundSettings = first.settings_snapshot || {};
            const configuredBreak = Number(roundSettings.breakDuration);
            const configuredRefundBreak = Number(roundSettings.refundBreak);
            const breakSeconds = playedCount === 0 ? 0 : playedCount === 1
                ? (Number.isInteger(configuredRefundBreak) ? Math.max(2, Math.min(15, configuredRefundBreak)) : 5)
                : (Number.isInteger(configuredBreak) ? Math.max(3, Math.min(30, configuredBreak)) : 10);
            const nextStartMs = Date.now() + breakSeconds * 1000;
            const currentRoundNumber = Number(first.round_number || dueRound.round_number || 1);
            await client.query(
                'UPDATE game_round_clock_state SET schedule_anchor_at = $2::timestamptz, next_round_number = $3, break_until = CASE WHEN $4 > 0 THEN $2::timestamptz ELSE NULL END, previous_round_id = $5, previous_round_number = $6, previous_round_start_at = $7::timestamptz, previous_round_end_at = $8::timestamptz, updated_at = NOW() WHERE game_id = $1',
                [dueRound.game_id, new Date(nextStartMs).toISOString(), currentRoundNumber + 1, breakSeconds,
                    dueRound.round_id, currentRoundNumber, first.round_started_at, first.round_end_at]
            );
            await client.query('COMMIT');
            finalized.push({ gameId: dueRound.game_id, roundId: dueRound.round_id, outcome: settlement.outcome, joined: settlement.totalJoined, played: settlement.totalPlayed, breakSeconds });
        }
        // Apply pending prize/refund/bonus entries. Firebase balance and its
        // idempotency receipt are changed in one transaction, so retries cannot double-credit.
        const pendingEntries = await pool.query(
            `SELECT id, game_id, round_id, user_id, entry_type, amount, idempotency_key
             FROM game_round_settlement_entries
             WHERE status <> 'applied'
             ORDER BY created_at ASC
             LIMIT 200`
        );
        let walletEntriesApplied = 0;
        let walletEntriesFailed = 0;
        for (const entry of pendingEntries.rows) {
            try {
                await pool.query("UPDATE game_round_settlement_entries SET status = 'processing' WHERE id = $1 AND status <> 'applied'", [entry.id]);
                const settlementUserRef = firebaseDb.ref('users/' + entry.user_id);
                // Prime the Realtime Database cache before the transaction. Firebase may
                // invoke a transaction updater with null before its first server read;
                // returning undefined in that first callback would abort a valid refund.
                const existingWalletSnapshot = await settlementUserRef.once('value');
                if (!existingWalletSnapshot.exists()) {
                    await pool.query(
                        "UPDATE game_round_settlement_entries SET status = 'failed', metadata = metadata || $2::jsonb WHERE id = $1",
                        [entry.id, JSON.stringify({ lastError: 'missing-user-profile' })]
                    );
                    walletEntriesFailed++;
                    continue;
                }
                const cachedWallet = existingWalletSnapshot.val();
                let walletDecision;
                const walletTransaction = await settlementUserRef.transaction(current => {
                    const wallet = transactionValueOrSnapshot(current, cachedWallet);
                    walletDecision = buildSettlementWalletUpdate(wallet, {
                        idempotencyKey: entry.idempotency_key,
                        entryId: entry.id,
                        amount: Number(entry.amount),
                        entryType: entry.entry_type,
                        gameId: entry.game_id,
                        roundId: entry.round_id
                    });
                    if (walletDecision.status === 'applied' || walletDecision.status === 'already-applied') return walletDecision.user || wallet;
                    return;
                }, undefined, false);
                const walletUser = walletTransaction.snapshot.val() || {};
                const receipt = walletUser.gameSettlementReceipts?.[entry.idempotency_key];
                if (receipt && String(receipt.entryId) === String(entry.id)) {
                    await pool.query(
                        "UPDATE game_round_settlement_entries SET status = 'applied', applied_at = COALESCE(applied_at, NOW()) WHERE id = $1",
                        [entry.id]
                    );
                    walletEntriesApplied++;
                } else {
                    await pool.query(
                        "UPDATE game_round_settlement_entries SET status = 'failed', metadata = metadata || $2::jsonb WHERE id = $1",
                        [entry.id, JSON.stringify({ lastError: walletDecision?.status || 'wallet-receipt-missing' })]
                    );
                    walletEntriesFailed++;
                }
            } catch (walletError) {
                console.error('Game settlement wallet entry failed:', entry.id, walletError);
                try {
                    await pool.query(
                        "UPDATE game_round_settlement_entries SET status = 'failed', metadata = metadata || $2::jsonb WHERE id = $1",
                        [entry.id, JSON.stringify({ lastError: 'wallet-transaction-error' })]
                    );
                } catch (_) {}
                walletEntriesFailed++;
            }
        }
        await pool.query(
            `UPDATE game_round_results AS result
             SET settlement_status = CASE
                    WHEN EXISTS (
                        SELECT 1 FROM game_round_settlement_entries AS entry
                        WHERE entry.game_id = result.game_id AND entry.round_id = result.round_id AND entry.status = 'failed'
                    ) THEN 'failed'
                    WHEN EXISTS (
                        SELECT 1 FROM game_round_settlement_entries AS entry
                        WHERE entry.game_id = result.game_id AND entry.round_id = result.round_id AND entry.status <> 'applied'
                    ) THEN 'processing'
                    ELSE 'settled'
                 END,
                 settled_at = CASE
                    WHEN NOT EXISTS (
                        SELECT 1 FROM game_round_settlement_entries AS entry
                        WHERE entry.game_id = result.game_id AND entry.round_id = result.round_id AND entry.status <> 'applied'
                    ) THEN COALESCE(result.settled_at, NOW())
                    ELSE result.settled_at
                 END
             WHERE result.settlement_status IN ('pending', 'processing', 'failed')`
        );
        const walletEntriesPending = Math.max(0, pendingEntries.rows.length - walletEntriesApplied - walletEntriesFailed);
        return res.json({
            processed: finalized.length,
            results: finalized,
            walletEntriesApplied,
            walletEntriesFailed,
            walletEntriesPending,
            walletCreditsApplied: walletEntriesFailed === 0 && walletEntriesPending === 0
        });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error('Game round finalization failed:', error);
        return res.status(503).json({ error: 'Game round finalization failed; retry the worker safely.' });
    } finally {
        client.release();
    }
});
app.post('/api/games/:gameId/rounds/:roundId/attempt', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    try {
        const { game, round, now } = await readAuthoritativeGameRound(gameId);
        if (game.status !== 'active' || round.settings.enabled === false) {
            return res.status(403).json({ error: 'This game is not accepting competition attempts' });
        }
        if (round.roundId !== roundId) return res.status(409).json({ code: 'ROUND_CHANGED', error: 'This is not the current round' });
        if (!round.isOpen || now >= round.endTimeMs) return res.status(410).json({ code: 'ROUND_ENDED', error: 'The round has ended' });

        const playerRef = firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players/' + uid);
        const playerSnapshot = await playerRef.once('value');
        if (!playerSnapshot.exists()) return res.status(403).json({ error: 'Join this round before starting a competition attempt' });
        const player = playerSnapshot.val() || {};
        if (player.hasPlayed === true || player.attemptClaimed === true) return res.status(409).json({ code: 'ATTEMPT_ALREADY_USED', error: 'Your competition attempt has already been used or claimed' });

        const attemptToken = createAttemptToken();
        const tokenHash = hashAttemptToken(attemptToken);
        const graceSeconds = getGameScoreSubmissionGraceSeconds();
        const tokenExpiresAt = new Date(round.endTimeMs + graceSeconds * 1000).toISOString();
        const inserted = await pool.query(
            `INSERT INTO game_round_attempts
                (game_id, round_id, user_id, attempt_token_hash, round_end_at, token_expires_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (game_id, round_id, user_id) DO NOTHING
             RETURNING id, token_expires_at`,
            [gameId, roundId, uid, tokenHash, round.endTime, tokenExpiresAt]
        );
        if (!inserted.rows.length) {
            return res.status(409).json({ code: 'ATTEMPT_ALREADY_USED', error: 'Your competition attempt has already been claimed for this round' });
        }
        // This field is only a UI indicator; the Neon unique constraint is the security boundary.
        try {
            await playerRef.update({
                attemptClaimed: true,
                claimedAttemptId: String(inserted.rows[0].id),
                attemptClaimedAt: new Date(now).toISOString()
            });
        } catch (markerError) {
            console.error('Could not update the player attempt indicator:', markerError);
        }
        return res.status(201).json({
            attemptId: String(inserted.rows[0].id), attemptToken,
            roundId, expiresAt: inserted.rows[0].token_expires_at
        });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Unable to claim game attempt:', error);
        return res.status(503).json({ error: 'Unable to claim a competition attempt. Ensure the game attempt migration is applied.' });
    }
});

app.post('/api/games/:gameId/rounds/:roundId/attempt/start', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    let tokenHash;
    try { tokenHash = hashAttemptToken(req.body && req.body.attemptToken); }
    catch (_) { return res.status(401).json({ error: 'A valid attempt token is required' }); }
    try {
        const { round, now } = await readAuthoritativeGameRound(gameId);
        if (round.roundId !== roundId) return res.status(409).json({ code: 'ROUND_CHANGED', error: 'This is not the current round' });
        if (!round.isOpen || now >= round.endTimeMs) return res.status(410).json({ code: 'ROUND_ENDED', error: 'The round has ended' });
        const updated = await pool.query(
            `UPDATE game_round_attempts
             SET started_at = COALESCE(started_at, NOW()),
                 status = 'claimed', interrupted_at = NULL, recovery_deadline_at = NULL,
                 last_heartbeat_at = NOW()
             WHERE game_id = $1 AND round_id = $2 AND user_id = $3
               AND attempt_token_hash = $4
               AND (status = 'claimed' OR (status = 'interrupted' AND recovery_deadline_at > NOW()))
               AND round_end_at > NOW()
             RETURNING id, started_at`,
            [gameId, roundId, uid, tokenHash]
        );
        if (!updated.rows.length) return res.status(409).json({ error: 'Attempt is not available to start' });
        await pool.query(
            `UPDATE game_round_attempts
             SET last_heartbeat_at = NOW(), status = 'claimed'
             WHERE id = $1`,
            [updated.rows[0].id]
        );
        await firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players/' + uid).update({
            attemptStartedAt: updated.rows[0].started_at,
            attemptClaimed: true
        });
        return res.json({ started: true, startedAt: updated.rows[0].started_at });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Unable to mark game attempt as started:', error);
        return res.status(503).json({ error: 'Unable to confirm attempt start' });
    }
});


app.post('/api/games/:gameId/rounds/:roundId/attempt/heartbeat', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    let tokenHash;
    try { tokenHash = hashAttemptToken(req.body && req.body.attemptToken); }
    catch (_) { return res.status(401).json({ error: 'A valid attempt token is required' }); }
    try {
        const { round, now } = await readAuthoritativeGameRound(gameId);
        const result = await pool.query(
            `UPDATE game_round_attempts
             SET last_heartbeat_at = NOW()
             WHERE game_id = $1 AND round_id = $2 AND user_id = $3
               AND attempt_token_hash = $4 AND started_at IS NOT NULL
               AND status IN ('claimed', 'interrupted')
               AND round_end_at > NOW()
               AND (status <> 'interrupted' OR recovery_deadline_at > NOW())
             RETURNING id, status, round_end_at, recovery_deadline_at`,
            [gameId, roundId, uid, tokenHash]
        );
        if (!result.rows.length) return res.status(409).json({ code: 'ATTEMPT_NOT_RECOVERABLE', error: 'Attempt is not active or its recovery window has expired' });
        if (round.roundId !== roundId || !round.isOpen || now >= round.endTimeMs) {
            return res.status(410).json({ code: 'ROUND_ENDED', error: 'The round has ended; recovery cannot extend its deadline' });
        }
        return res.json({ heartbeat: true, attemptId: String(result.rows[0].id), roundDeadline: result.rows[0].round_end_at });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Game attempt heartbeat failed:', error);
        return res.status(503).json({ error: 'Unable to update gameplay heartbeat' });
    }
});

app.post('/api/games/:gameId/rounds/:roundId/attempt/interrupted', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    let tokenHash;
    try { tokenHash = hashAttemptToken(req.body && req.body.attemptToken); }
    catch (_) { return res.status(401).json({ error: 'A valid attempt token is required' }); }
    try {
        const result = await pool.query(
            `UPDATE game_round_attempts
             SET status = 'interrupted',
                 interrupted_at = COALESCE(interrupted_at, NOW()),
                 recovery_deadline_at = LEAST(round_end_at, COALESCE(recovery_deadline_at, NOW() + INTERVAL '2 minutes'))
             WHERE game_id = $1 AND round_id = $2 AND user_id = $3
               AND attempt_token_hash = $4 AND started_at IS NOT NULL
               AND status IN ('claimed', 'interrupted')
               AND round_end_at > NOW()
             RETURNING id, recovery_deadline_at, round_end_at`,
            [gameId, roundId, uid, tokenHash]
        );
        if (!result.rows.length) return res.status(409).json({ code: 'ATTEMPT_NOT_RECOVERABLE', error: 'Attempt cannot enter recovery' });
        await firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players/' + uid).update({
            attemptStatus: 'interrupted',
            interruptedAt: new Date().toISOString(),
            recoveryDeadlineAt: result.rows[0].recovery_deadline_at
        });
        return res.json({ interrupted: true, attemptId: String(result.rows[0].id), recoveryDeadline: result.rows[0].recovery_deadline_at, roundDeadline: result.rows[0].round_end_at });
    } catch (error) {
        console.error('Unable to mark attempt interrupted:', error);
        return res.status(503).json({ error: 'Unable to preserve interrupted attempt' });
    }
});

app.post('/api/games/:gameId/rounds/:roundId/attempt/resume', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    let tokenHash;
    try { tokenHash = hashAttemptToken(req.body && req.body.attemptToken); }
    catch (_) { return res.status(401).json({ error: 'A valid attempt token is required' }); }
    try {
        const { round, now } = await readAuthoritativeGameRound(gameId);
        if (round.roundId !== roundId || !round.isOpen || now >= round.endTimeMs) {
            return res.status(410).json({ code: 'ROUND_ENDED', error: 'The round has ended; recovery cannot extend its deadline' });
        }
        const result = await pool.query(
            `UPDATE game_round_attempts
             SET status = 'claimed', interrupted_at = NULL, recovery_deadline_at = NULL,
                 last_heartbeat_at = NOW()
             WHERE game_id = $1 AND round_id = $2 AND user_id = $3
               AND attempt_token_hash = $4 AND started_at IS NOT NULL
               AND status = 'interrupted' AND recovery_deadline_at > NOW()
               AND round_end_at > NOW()
             RETURNING id, started_at, round_end_at`,
            [gameId, roundId, uid, tokenHash]
        );
        if (!result.rows.length) return res.status(409).json({ code: 'RECOVERY_EXPIRED', error: 'The two-minute recovery window has expired or this attempt is no longer recoverable' });
        await firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players/' + uid).update({
            attemptStatus: 'active',
            interruptedAt: null,
            recoveryDeadlineAt: null
        });
        return res.json({ resumed: true, sameAttempt: true, attemptId: String(result.rows[0].id), startedAt: result.rows[0].started_at, roundDeadline: result.rows[0].round_end_at });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        console.error('Unable to resume game attempt:', error);
        return res.status(503).json({ error: 'Unable to resume the original attempt' });
    }
});

app.post('/api/games/:gameId/rounds/:roundId/score', requireFirebaseUser, async (req, res) => {
    const { gameId, roundId } = req.params;
    const uid = req.authUser.uid;
    const score = req.body && req.body.score;
    const attemptToken = req.body && req.body.attemptToken;
    let scoreValueType = 'integer';
    try {
        const gameSnapshot = await firebaseDb.ref('games/' + gameId + '/scoreConfig').once('value');
        const scoreConfig = gameSnapshot.val() || {};
        scoreValueType = ['integer', 'decimal', 'duration_ms'].includes(scoreConfig.valueType) ? scoreConfig.valueType : 'integer';
    } catch (_) {}
    if (!isValidCompetitionScore(score, scoreValueType === 'decimal' ? 'decimal' : 'integer')) {
        return res.status(400).json({ error: 'Score does not match the configured non-negative score type or allowed range' });
    }
    let tokenHash;
    try { tokenHash = hashAttemptToken(attemptToken); }
    catch (_) { return res.status(401).json({ error: 'A valid attempt token is required' }); }

    let client;
    let attempt;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        // Serialize score acceptance with the round finalizer for this game+round.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [gameId, roundId]);
        const found = await client.query(
            `SELECT id, game_id, round_id, user_id, attempt_token_hash, round_end_at, token_expires_at, started_at, status, score
             FROM game_round_attempts
             WHERE game_id = $1 AND round_id = $2 AND user_id = $3
             FOR UPDATE`,
            [gameId, roundId, uid]
        );
        if (!found.rows.length || found.rows[0].attempt_token_hash !== tokenHash) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Attempt token does not match this player and round' });
        }
        attempt = found.rows[0];
        if (!hasAttemptStarted(attempt)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'The server has not confirmed that this competition attempt started.' });
        }
        if (attempt.status === 'submitted') {
            if (Number(attempt.score) !== score) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'A different final score was already submitted for this attempt' });
            }
            await client.query('COMMIT');
            return res.json({ saved: true, idempotent: true, score, attemptId: String(attempt.id) });
        }
        if (!['claimed', 'score_pending', 'rejected'].includes(attempt.status)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'This attempt can no longer submit a score' });
        }
        if (attempt.status === 'rejected' && Number(attempt.score) !== score) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Only the original rejected score can be retried' });
        }
        if (attempt.status === 'claimed' && Date.now() > new Date(attempt.token_expires_at).getTime()) {
            await client.query("UPDATE game_round_attempts SET status = 'expired' WHERE id = $1", [attempt.id]);
            await client.query('COMMIT');
            return res.status(410).json({ error: 'The score submission window has expired' });
        }
        if (attempt.status === 'score_pending' && Number(attempt.score) !== score) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'A different final score is already being processed' });
        }
        const finalizedResult = await client.query(
            'SELECT 1 FROM game_round_results WHERE game_id = $1 AND round_id = $2',
            [gameId, roundId]
        );
        if (finalizedResult.rows.length) {
            if (attempt.status === 'score_pending' && Number(attempt.score) === score) {
                await client.query('COMMIT');
                return res.json({ saved: true, idempotent: true, score, attemptId: String(attempt.id) });
            }
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'This round has already been finalized' });
        }
        if (attempt.status === 'claimed' || attempt.status === 'rejected') {
            await client.query("UPDATE game_round_attempts SET status = 'score_pending', score = $2 WHERE id = $1", [attempt.id, score]);
        }
        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error('Unable to prepare game score receipt:', error);
        return res.status(503).json({ error: 'Unable to prepare the score receipt' });
    } finally {
        if (client) client.release();
    }

    try {
        const playerRef = firebaseDb.ref('rounds/' + gameId + '/' + roundId + '/players/' + uid);
        const existingPlayerSnapshot = await playerRef.once('value');
        if (!existingPlayerSnapshot.exists()) {
            await pool.query("UPDATE game_round_attempts SET status = 'rejected' WHERE id = $1", [attempt.id]);
            return res.status(409).json({ error: 'The joined player record is missing; the score was not accepted.' });
        }
        const cachedPlayer = existingPlayerSnapshot.val();
        const submittedAt = new Date().toISOString();
        const transaction = await playerRef.transaction(current => {
            const player = transactionValueOrSnapshot(current, cachedPlayer);
            if (!player) return;
            if (String(player.scoreAttemptId || '') === String(attempt.id)) return player;
            if (player.hasPlayed === true) return;
            return {
                ...player, score, bestScore: score, lastScore: score, hasPlayed: true, attempts: 1,
                scoreAttemptId: String(attempt.id), attemptClaimed: false, lastPlayedAt: submittedAt
            };
        });
        const storedPlayer = transaction.snapshot.val() || {};
        if (!transaction.committed && String(storedPlayer.scoreAttemptId || '') !== String(attempt.id)) {
            await pool.query("UPDATE game_round_attempts SET status = 'rejected' WHERE id = $1", [attempt.id]);
            return res.status(409).json({ error: 'The joined player record is not eligible for this attempt' });
        }
        await pool.query(
            `UPDATE game_round_attempts SET status = 'submitted', submitted_at = COALESCE(submitted_at, NOW()) WHERE id = $1`,
            [attempt.id]
        );
        return res.json({ saved: true, idempotent: false, score, attemptId: String(attempt.id) });
    } catch (error) {
        console.error('Unable to finalize game score receipt:', error);
        // Keep score_pending so the same token+score can safely retry.
        return res.status(503).json({ error: 'Score is pending confirmation. Retry the same submission.' });
    }
});



app.get('/api/games/:gameId/current-round', async (req, res) => {
    try {
        if (!firebaseDb) {
            return res.status(503).json({ error: 'Game round service is unavailable' });
        }

        // Required for a safe rollout: keep the in-progress legacy round ID
        // until its end, then issue canonical game+timestamp IDs.
        const cutoverAt = process.env.GAME_ROUND_ID_CUTOVER_AT;
        if (!cutoverAt || !Number.isFinite(Date.parse(cutoverAt))) {
            return res.status(503).json({
                error: 'Game round clock is not configured',
                requiredConfiguration: 'GAME_ROUND_ID_CUTOVER_AT'
            });
        }

        const gameId = req.params.gameId;
        const snapshot = await firebaseDb.ref('games/' + gameId).once('value');
        if (!snapshot.exists()) {
            return res.status(404).json({ error: 'Game not found' });
        }

        const game = snapshot.val() || {};
        const serverNow = Date.now();
        const round = resolveGameRound({
            gameId,
            game,
            now: serverNow,
            legacyIdCutoverAt: cutoverAt
        });

        return res.json({
            ...round,
            serverTime: new Date(serverNow).toISOString()
        });
    } catch (error) {
        console.error('Error resolving current game round:', error);
        return res.status(500).json({ error: 'Unable to resolve current game round' });
    }
});



app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ 
            status: 'healthy', 
            neon: 'connected',
            firebase: !!firebaseDb,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        res.status(500).json({ status: 'unhealthy', error: error.message });
    }
});

// Get all tournaments
app.get('/api/tournaments', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT * FROM tournaments ORDER BY created_at DESC'
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get single tournament with players
app.get('/api/tournaments/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const tournament = await pool.query(
            'SELECT * FROM tournaments WHERE id = $1',
            [id]
        );
        
        if (tournament.rows.length === 0) {
            return res.status(404).json({ error: 'Tournament not found' });
        }

        const players = await pool.query(
            `SELECT * FROM tournament_players 
             WHERE tournament_id = $1 
             ORDER BY position ASC NULLS LAST, score DESC`,
            [id]
        );

        res.json({
            tournament: tournament.rows[0],
            players: players.rows
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get tournament rankings
app.get('/api/rankings/:tournamentId', async (req, res) => {
    const { tournamentId } = req.params;
    try {
        const result = await pool.query(
            `SELECT 
                user_id, username, phone, score, time_finished,
                position, prize_won, has_played, finished_at, cheated, cheat_reason
             FROM tournament_players 
             WHERE tournament_id = $1
             ORDER BY position ASC NULLS LAST, score DESC, time_finished ASC`,
            [tournamentId]
        );
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching rankings:', err);
        res.status(500).json({ error: err.message });
    }
});

// Create tournament (from admin)
app.post('/api/tournaments', async (req, res) => {
    const {
        id, name, game, image_url, entry_fee, prize_pool,
        platform_fee_percent, distribution_model, prize_distribution,
        max_players, min_players, duration, status, locked, description, end_time, created_at
    } = req.body;

    if (!id || !name || !game) {
        return res.status(400).json({ error: 'id, name, and game required' });
    }

    try {
        const result = await pool.query(
            `INSERT INTO tournaments (
                id, name, game, image_url, entry_fee, prize_pool,
                platform_fee_percent, distribution_model, prize_distribution,
                max_players, min_players, duration, status, locked, description, end_time, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
            ON CONFLICT (id) DO UPDATE SET
                name = EXCLUDED.name, game = EXCLUDED.game,
                image_url = EXCLUDED.image_url, entry_fee = EXCLUDED.entry_fee,
                prize_pool = EXCLUDED.prize_pool,
                platform_fee_percent = EXCLUDED.platform_fee_percent,
                distribution_model = EXCLUDED.distribution_model,
                prize_distribution = EXCLUDED.prize_distribution,
                max_players = EXCLUDED.max_players, min_players = EXCLUDED.min_players,
                duration = EXCLUDED.duration, status = EXCLUDED.status,
                locked = EXCLUDED.locked, description = EXCLUDED.description,
                end_time = EXCLUDED.end_time,
                updated_at = CURRENT_TIMESTAMP
            RETURNING *`,
            [
                id, name, game, image_url, entry_fee || 100, prize_pool || 0,
                platform_fee_percent || 10, distribution_model || 'dynamic',
                JSON.stringify(prize_distribution || {}),
                max_players || 50, min_players || 2, duration || 30,
                status || 'soon', locked || false, description || '',
                end_time || null, created_at || new Date().toISOString()
            ]
        );
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error creating tournament:', err);
        res.status(500).json({ error: err.message });
    }
});

// Join tournament
app.post('/api/tournaments/:id/join', async (req, res) => {
    const { id } = req.params;
    const { user_id, username, phone } = req.body;

    if (!user_id || !username) {
        return res.status(400).json({ error: 'user_id and username required' });
    }

    try {
        const tournamentResult = await pool.query(
            'SELECT * FROM tournaments WHERE id = $1 AND status = $2',
            [id, 'live']
        );

        if (tournamentResult.rows.length === 0) {
            return res.status(400).json({ error: 'Tournament not available' });
        }

        const tournament = tournamentResult.rows[0];

        const existingPlayer = await pool.query(
            'SELECT * FROM tournament_players WHERE tournament_id = $1 AND user_id = $2',
            [id, user_id]
        );

        if (existingPlayer.rows.length > 0) {
            return res.status(400).json({ error: 'Already joined' });
        }

        const playerCount = await pool.query(
            'SELECT COUNT(*) FROM tournament_players WHERE tournament_id = $1',
            [id]
        );

        if (parseInt(playerCount.rows[0].count) >= tournament.max_players) {
            return res.status(400).json({ error: 'Tournament is full' });
        }

        // Check balance in Firebase
        const userData = await getUserFromFirebase(user_id);
        if (!userData) {
            return res.status(404).json({ error: 'User not found' });
        }

        const balance = userData.balance || 0;
        const entryFee = tournament.entry_fee || 100;

        if (balance < entryFee) {
            return res.status(400).json({ 
                error: 'Insufficient balance', 
                required: entryFee, 
                available: balance 
            });
        }

        // Deduct entry fee
        await updateUserBalance(user_id, balance - entryFee);

        // Add player
        const result = await pool.query(
            `INSERT INTO tournament_players (
                tournament_id, user_id, username, phone, joined_at
            ) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
            RETURNING *`,
            [id, user_id, username, phone || '']
        );

        res.json({
            success: true,
            player: result.rows[0],
            balance: balance - entryFee
        });

    } catch (err) {
        console.error('Error joining tournament:', err);
        res.status(500).json({ error: err.message });
    }
});

// ===== SUBMIT SCORE - CLEAN VERSION =====
app.post('/api/rankings/submit', async (req, res) => {
    const { 
        tournament_id, 
        user_id, 
        username, 
        phone, 
        score, 
        time_finished, 
        finished_at,
        cheated,
        cheat_reason,
        auto_submitted
    } = req.body;

    console.log('📥 Received score submission:', {
        tournament_id,
        user_id,
        username,
        score,
        time_finished,
        cheated
    });

    if (!tournament_id || !user_id || score === undefined) {
        return res.status(400).json({ 
            error: 'tournament_id, user_id, and score required' 
        });
    }

    try {
        // ===== 1. Check if tournament exists =====
        const tournamentResult = await pool.query(
            'SELECT * FROM tournaments WHERE id = $1',
            [tournament_id]
        );

        if (tournamentResult.rows.length === 0) {
            return res.status(404).json({ error: 'Tournament not found' });
        }

        // ===== 2. Check if player already exists =====
        const existingPlayer = await pool.query(
            'SELECT * FROM tournament_players WHERE tournament_id = $1 AND user_id = $2',
            [tournament_id, user_id]
        );

        let result;
        const finalUsername = username || 'Player_' + user_id.slice(0, 6);
        const finalPhone = phone || '';

        if (existingPlayer.rows.length > 0) {
            // ===== UPDATE existing player =====
            result = await pool.query(
                `UPDATE tournament_players 
                 SET score = $1, 
                     time_finished = $2, 
                     has_played = true,
                     finished_at = COALESCE($3, CURRENT_TIMESTAMP),
                     cheated = $4,
                     cheat_reason = $5,
                     username = $6,
                     phone = $7
                 WHERE tournament_id = $8 AND user_id = $9
                 RETURNING *`,
                [
                    score, 
                    time_finished || 0, 
                    finished_at || null,
                    cheated || false,
                    cheat_reason || null,
                    finalUsername,
                    finalPhone,
                    tournament_id, 
                    user_id
                ]
            );
            console.log('✅ Updated existing player:', result.rows[0].id);
        } else {
            // ===== INSERT new player =====
            result = await pool.query(
                `INSERT INTO tournament_players (
                    tournament_id, user_id, username, phone, score, 
                    time_finished, finished_at, has_played, cheated, cheat_reason
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9)
                RETURNING *`,
                [
                    tournament_id, 
                    user_id, 
                    finalUsername, 
                    finalPhone, 
                    score, 
                    time_finished || 0, 
                    finished_at || new Date().toISOString(),
                    cheated || false,
                    cheat_reason || null
                ]
            );
            console.log('✅ Inserted new player:', result.rows[0].id);
        }

        // ===== 3. Recalculate positions =====
        await recalculatePositions(tournament_id);

        // ===== 4. Get updated position =====
        const positionResult = await pool.query(
            'SELECT position FROM tournament_players WHERE id = $1',
            [result.rows[0].id]
        );

        console.log(`✅ Score submitted: ${score} for user ${user_id} in tournament ${tournament_id}`);

        res.json({ 
            success: true, 
            player: result.rows[0],
            position: positionResult.rows[0]?.position || 0
        });

    } catch (err) {
        console.error('❌ Error submitting score:', err);
        res.status(500).json({ error: err.message });
    }
});

// Get revenue
app.get('/api/revenue', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT 
                COALESCE(SUM(total_entry_fees), 0) as total_entry_fees,
                COALESCE(SUM(total_prizes), 0) as total_prizes,
                COALESCE(SUM(platform_fee), 0) as total_platform_fee,
                COALESCE(SUM(player_count), 0) as total_players,
                COUNT(*) as tournament_count
             FROM platform_revenue`
        );
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// START SERVER
// ============================================

app.listen(PORT, () => {
    console.log(`🚀 API Server running on port ${PORT}`);
    console.log(`📡 Neon: ${process.env.DATABASE_URL ? 'Configured' : 'Not configured'}`);
    console.log(`🔥 Firebase: ${process.env.FIREBASE_SERVICE_ACCOUNT ? 'Configured' : 'Not configured'}`);

    // Run the idempotent round finalizer from the always-on API process. This
    // avoids a five-minute cron delay that would make 5/10-second breaks false.
    const workerSecret = process.env.GAME_ROUND_WORKER_SECRET || '';
    if (workerSecret.length < 32) {
        console.warn('⚠️ Game round finalizer poller disabled: GAME_ROUND_WORKER_SECRET is not configured.');
        return;
    }
    let stopping = false;
    let inFlight = false;
    let failureDelayMs = 1000;
    const pollFinalizer = async () => {
        if (stopping || inFlight) return;
        inFlight = true;
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/api/internal/game-rounds/finalize`, {
                method: 'POST',
                headers: { 'x-shora-worker-secret': workerSecret, 'content-type': 'application/json' },
                body: '{}',
                signal: AbortSignal.timeout(15000)
            });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error('Finalizer HTTP ' + response.status + ': ' + String(body.error || 'unknown error'));
            failureDelayMs = 1000;
            if (Number(body.processed || 0) > 0 || Number(body.walletEntriesApplied || 0) > 0 || Number(body.walletEntriesFailed || 0) > 0) {
                console.log('🎮 Game round worker:', JSON.stringify({ processed: body.processed || 0, applied: body.walletEntriesApplied || 0, failed: body.walletEntriesFailed || 0, results: body.results || [] }));
            }
        } catch (error) {
            console.error('Game round finalizer poll failed:', error.message);
            failureDelayMs = Math.min(10000, Math.max(1000, failureDelayMs * 2));
        } finally {
            inFlight = false;
            if (!stopping) setTimeout(pollFinalizer, failureDelayMs);
        }
    };
    process.on('SIGTERM', () => { stopping = true; console.log('Game round finalizer poller stopping on SIGTERM'); });
    process.on('SIGINT', () => { stopping = true; console.log('Game round finalizer poller stopping on SIGINT'); });
    setTimeout(pollFinalizer, 1000);
});
