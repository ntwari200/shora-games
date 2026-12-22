
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const admin = require('firebase-admin');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

const ADMIN_UIDS = new Set(
    (process.env.ADMIN_UIDS || '')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean)
);

const ALLOWED_ORIGINS = (
    process.env.ALLOWED_ORIGINS ||
    'https://shoragames.org,https://www.shoragames.org,http://localhost:3000,http://127.0.0.1:5500'
)
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);

// ============================================
// MIDDLEWARE
// ============================================

app.use(cors({
    origin(origin, callback) {
        // Allow server-to-server requests and approved browser origins.
        if (!origin || ALLOWED_ORIGINS.includes(origin)) {
            return callback(null, true);
        }

        return callback(new Error('Origin not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false
}));

app.use(express.json({ limit: '1mb' }));

// ============================================
// FIREBASE ADMIN INITIALIZATION
// ============================================

let serviceAccount;

try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } else {
        serviceAccount = require('./serviceAccountKey.json');
    }
} catch (error) {
    console.error('Firebase service account error:', error.message);
}

try {
    if (serviceAccount && admin.apps.length === 0) {
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
            databaseURL:
                process.env.FIREBASE_DATABASE_URL ||
                'https://shora-games-default-rtdb.firebaseio.com/'
        });

        console.log('Firebase initialized successfully');
    }
} catch (error) {
    console.error('Firebase initialization failed:', error.message);
}

const firebaseReady = admin.apps.length > 0;

let firebaseDb = null;

if (firebaseReady) {
    try {
        firebaseDb = admin.database();
    } catch (error) {
        console.error(
            'Firebase Realtime Database unavailable:',
            error.message
        );
    }
}

// ============================================
// AUTHENTICATION MIDDLEWARE
// ============================================

// Verify Firebase ID token from the signed-in user.
async function requireAuth(req, res, next) {
    try {
        if (!firebaseReady) {
            return res.status(503).json({
                error: 'Authentication service unavailable'
            });
        }

        const authorization = req.headers.authorization || '';
        const match = authorization.match(/^Bearer\s+(.+)$/i);

        if (!match) {
            return res.status(401).json({
                error: 'Authentication token required'
            });
        }

        req.user = await admin.auth().verifyIdToken(match[1]);

        return next();

    } catch (error) {
        return res.status(401).json({
            error: 'Invalid or expired authentication token'
        });
    }
}

// Only approved administrator Firebase UIDs can access admin routes.
function requireAdmin(req, res, next) {
    if (!req.user || !ADMIN_UIDS.has(req.user.uid)) {
        return res.status(403).json({
            error: 'Administrator access required'
        });
    }

    return next();
}

// ============================================
// NEON POSTGRESQL DATABASE
// ============================================

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

pool.query('SELECT 1')
    .then(() => {
        console.log('Connected to Neon PostgreSQL');
    })
    .catch(error => {
        console.error('Neon connection error:', error.message);
    });

pool.on('error', error => {
    console.error('Unexpected Neon pool error:', error.message);
});

// ============================================
// HELPER FUNCTIONS
// ============================================

// Get a user profile from Firebase.
async function getUserFromFirebase(uid) {
    if (!firebaseDb) {
        return null;
    }

    try {
        const snapshot = await firebaseDb
            .ref(`users/${uid}`)
            .once('value');

        return snapshot.exists() ? snapshot.val() : null;

    } catch (error) {
        console.error('Error fetching user:', error.message);
        return null;
    }
}

// Atomically adjust a user's Firebase wallet balance.
//
// IMPORTANT:
// This protects against simultaneous balance changes in Firebase.
// It does NOT make a Firebase operation and a Neon SQL transaction
// one atomic transaction.
async function changeUserBalance(uid, delta) {
    if (!firebaseDb) {
        throw new Error('Firebase database unavailable');
    }

    const balanceRef = firebaseDb.ref(`users/${uid}/balance`);

    const result = await balanceRef.transaction(current => {
        const currentBalance = Number(current || 0);

        if (
            !Number.isFinite(currentBalance) ||
            currentBalance + delta < 0
        ) {
            return;
        }

        return currentBalance + delta;
    });

    if (!result.committed) {
        return {
            committed: false,
            balance: Number(
                (result.snapshot && result.snapshot.val()) || 0
            )
        };
    }

    return {
        committed: true,
        balance: Number(result.snapshot.val() || 0)
    };
}

// ============================================
// RECALCULATE TOURNAMENT POSITIONS
// ============================================

async function recalculatePositions(tournamentId) {
    try {
        const players = await pool.query(
            `SELECT id, user_id, score, time_finished
             FROM tournament_players
             WHERE tournament_id = $1
             AND has_played = true
             ORDER BY score DESC, time_finished ASC`,
            [tournamentId]
        );

        // Update player positions.
        for (let i = 0; i < players.rows.length; i++) {
            const position = i + 1;

            await pool.query(
                `UPDATE tournament_players
                 SET position = $1
                 WHERE id = $2`,
                [position, players.rows[i].id]
            );
        }

        // Get tournament prize distribution.
        const tournament = await pool.query(
            `SELECT prize_distribution
             FROM tournaments
             WHERE id = $1`,
            [tournamentId]
        );

        if (tournament.rows.length > 0) {
            const prizeDistribution =
                tournament.rows[0].prize_distribution || {};

            // Update prize won for each player.
            for (let i = 0; i < players.rows.length; i++) {
                const position = i + 1;

                const prizeWon =
                    prizeDistribution[position] || 0;

                await pool.query(
                    `UPDATE tournament_players
                     SET prize_won = $1
                     WHERE id = $2`,
                    [prizeWon, players.rows[i].id]
                );
            }
        }

        console.log(
            `Positions recalculated for tournament ${tournamentId}`
        );

        return players.rows.length;

    } catch (error) {
        console.error(
            'Error recalculating positions:',
            error.message
        );

        return 0;
    }
}

// ============================================
// API ROUTES
// ============================================

// ============================================
// HEALTH CHECK
// ============================================

app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');

        res.json({
            status: 'healthy',
            neon: 'connected',
            firebase: firebaseReady && !!firebaseDb,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        res.status(503).json({
            status: 'unhealthy',
            error: 'A required backend service is unavailable'
        });
    }
});

// ============================================
// GET ALL TOURNAMENTS
// ============================================

app.get('/api/tournaments', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT *
             FROM tournaments
             ORDER BY created_at DESC`
        );

        res.json(result.rows);

    } catch (error) {
        console.error('Error fetching tournaments:', error.message);

        res.status(500).json({
            error: 'Internal server error'
        });
    }
});

// ============================================
// GET ONE TOURNAMENT WITH PLAYERS
// ============================================

app.get('/api/tournaments/:id', async (req, res) => {
    const { id } = req.params;

    try {
        const tournament = await pool.query(
            `SELECT *
             FROM tournaments
             WHERE id = $1`,
            [id]
        );

        if (tournament.rows.length === 0) {
            return res.status(404).json({
                error: 'Tournament not found'
            });
        }

        const players = await pool.query(
            `SELECT *
             FROM tournament_players
             WHERE tournament_id = $1
             ORDER BY position ASC NULLS LAST, score DESC`,
            [id]
        );

        res.json({
            tournament: tournament.rows[0],
            players: players.rows
        });

    } catch (error) {
        console.error('Error fetching tournament:', error.message);

        res.status(500).json({
            error: 'Internal server error'
        });
    }
});

// ============================================
// GET TOURNAMENT RANKINGS
// ============================================

app.get('/api/rankings/:tournamentId', async (req, res) => {
    const { tournamentId } = req.params;

    try {
        const result = await pool.query(
            `SELECT
                user_id,
                username,
                phone,
                score,
                time_finished,
                position,
                prize_won,
                has_played,
                finished_at,
                cheated,
                cheat_reason
             FROM tournament_players
             WHERE tournament_id = $1
             ORDER BY
                position ASC NULLS LAST,
                score DESC,
                time_finished ASC`,
            [tournamentId]
        );

        res.json(result.rows);

    } catch (error) {
        console.error('Error fetching rankings:', error.message);

        res.status(500).json({
            error: 'Internal server error'
        });
    }
});

// ============================================
// CREATE OR UPDATE TOURNAMENT
// ADMIN ONLY
// ============================================

app.post(
    '/api/tournaments',
    requireAuth,
    requireAdmin,
    async (req, res) => {

        const {
            id,
            name,
            game,
            image_url,
            entry_fee,
            prize_pool,
            platform_fee_percent,
            distribution_model,
            prize_distribution,
            max_players,
            min_players,
            duration,
            status,
            locked,
            description,
            end_time,
            created_at
        } = req.body;

        if (!id || !name || !game) {
            return res.status(400).json({
                error: 'id, name, and game are required'
            });
        }

        try {
            const result = await pool.query(
                `INSERT INTO tournaments (
                    id,
                    name,
                    game,
                    image_url,
                    entry_fee,
                    prize_pool,
                    platform_fee_percent,
                    distribution_model,
                    prize_distribution,
                    max_players,
                    min_players,
                    duration,
                    status,
                    locked,
                    description,
                    end_time,
                    created_at
                )
                VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8, $9,
                    $10, $11, $12, $13, $14, $15, $16, $17
                )
                ON CONFLICT (id)
                DO UPDATE SET
                    name = EXCLUDED.name,
                    game = EXCLUDED.game,
                    image_url = EXCLUDED.image_url,
                    entry_fee = EXCLUDED.entry_fee,
                    prize_pool = EXCLUDED.prize_pool,
                    platform_fee_percent =
                        EXCLUDED.platform_fee_percent,
                    distribution_model =
                        EXCLUDED.distribution_model,
                    prize_distribution =
                        EXCLUDED.prize_distribution,
                    max_players = EXCLUDED.max_players,
                    min_players = EXCLUDED.min_players,
                    duration = EXCLUDED.duration,
                    status = EXCLUDED.status,
                    locked = EXCLUDED.locked,
                    description = EXCLUDED.description,
                    end_time = EXCLUDED.end_time,
                    updated_at = CURRENT_TIMESTAMP
                RETURNING *`,
                [
                    id,
                    name,
                    game,
                    image_url,
                    entry_fee || 100,
                    prize_pool || 0,
                    platform_fee_percent || 10,
                    distribution_model || 'dynamic',
                    JSON.stringify(prize_distribution || {}),
                    max_players || 50,
                    min_players || 2,
                    duration || 30,
                    status || 'soon',
                    locked || false,
                    description || '',
                    end_time || null,
                    created_at || new Date().toISOString()
                ]
            );

            res.json(result.rows[0]);

        } catch (error) {
            console.error('Error creating tournament:', error.message);

            res.status(500).json({
                error: 'Internal server error'
            });
        }
    }
);

// ============================================
// JOIN TOURNAMENT
// AUTHENTICATED USERS
// ============================================

app.post(
    '/api/tournaments/:id/join',
    requireAuth,
    async (req, res) => {

        const tournamentId = req.params.id;
        const userId = req.user.uid;

        const { username, phone } = req.body;

        if (
            !username ||
            typeof username !== 'string' ||
            username.trim().length < 1 ||
            username.trim().length > 40
        ) {
            return res.status(400).json({
                error: 'A valid username (1–40 characters) is required'
            });
        }

        let client;
        let walletDebited = false;
        let committed = false;
        let newBalance = null;
        let chargedEntryFee = 0;

        try {
            if (!firebaseDb) {
                return res.status(503).json({
                    error: 'Wallet service unavailable'
                });
            }

            client = await pool.connect();

            await client.query('BEGIN');

            // Lock tournament row to prevent capacity overselling.
            const tournamentResult = await client.query(
                `SELECT *
                 FROM tournaments
                 WHERE id = $1
                 AND status = $2
                 FOR UPDATE`,
                [tournamentId, 'live']
            );

            if (tournamentResult.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(400).json({
                    error: 'Tournament not available'
                });
            }

            const tournament = tournamentResult.rows[0];

            // Prevent duplicate registration.
            const existing = await client.query(
                `SELECT id
                 FROM tournament_players
                 WHERE tournament_id = $1
                 AND user_id = $2`,
                [tournamentId, userId]
            );

            if (existing.rows.length > 0) {
                await client.query('ROLLBACK');

                return res.status(409).json({
                    error: 'Already joined'
                });
            }

            // Check tournament capacity.
            const countResult = await client.query(
                `SELECT COUNT(*)::int AS count
                 FROM tournament_players
                 WHERE tournament_id = $1`,
                [tournamentId]
            );

            if (
                countResult.rows[0].count >=
                Number(tournament.max_players || 50)
            ) {
                await client.query('ROLLBACK');

                return res.status(400).json({
                    error: 'Tournament is full'
                });
            }

            const entryFee = Number(tournament.entry_fee);

            chargedEntryFee = entryFee;

            if (
                !Number.isSafeInteger(entryFee) ||
                entryFee < 0
            ) {
                await client.query('ROLLBACK');

                return res.status(500).json({
                    error: 'Tournament entry fee is misconfigured'
                });
            }

            // Debit Firebase wallet.
            const debit = await changeUserBalance(
                userId,
                -entryFee
            );

            if (!debit.committed) {
                await client.query('ROLLBACK');

                return res.status(400).json({
                    error: 'Insufficient balance',
                    required: entryFee,
                    available: debit.balance
                });
            }

            walletDebited = true;
            newBalance = debit.balance;

            // Register player in Neon.
            const insertResult = await client.query(
                `INSERT INTO tournament_players (
                    tournament_id,
                    user_id,
                    username,
                    phone,
                    joined_at
                )
                VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
                RETURNING *`,
                [
                    tournamentId,
                    userId,
                    username.trim(),
                    typeof phone === 'string'
                        ? phone.slice(0, 30)
                        : ''
                ]
            );

            await client.query('COMMIT');

            committed = true;

            return res.json({
                success: true,
                player: insertResult.rows[0],
                balance: newBalance
            });

        } catch (error) {

            if (client && !committed) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error(
                        'SQL rollback error:',
                        rollbackError.message
                    );
                }
            }

            // Attempt compensation if SQL registration failed.
            if (walletDebited && !committed) {
                try {
                    await changeUserBalance(
                        userId,
                        chargedEntryFee
                    );

                } catch (refundError) {
                    console.error(
                        'CRITICAL: wallet refund needs manual reconciliation:',
                        refundError.message
                    );
                }
            }

            console.error(
                'Error joining tournament:',
                error.message
            );

            return res.status(500).json({
                error:
                    'Could not complete tournament registration. Contact support if your balance changed.'
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ============================================
// SUBMIT TOURNAMENT SCORE
// AUTHENTICATED USERS
// ============================================

app.post(
    '/api/rankings/submit',
    requireAuth,
    async (req, res) => {

        const {
            tournament_id,
            score,
            time_finished,
            finished_at
        } = req.body;

        const user_id = req.user.uid;

        console.log('Received score submission:', {
            tournament_id,
            authenticated_uid: user_id,
            score,
            time_finished
        });

        if (
            !tournament_id ||
            !Number.isSafeInteger(score) ||
            score < 0 ||
            score > 10000000
        ) {
            return res.status(400).json({
                error:
                    'A valid tournament_id and score (0–10000000) are required'
            });
        }

        if (
            time_finished !== undefined &&
            (
                !Number.isSafeInteger(time_finished) ||
                time_finished < 0 ||
                time_finished > 86400000
            )
        ) {
            return res.status(400).json({
                error: 'Invalid time_finished value'
            });
        }

        try {
            // Check tournament exists.
            const tournamentResult = await pool.query(
                `SELECT *
                 FROM tournaments
                 WHERE id = $1`,
                [tournament_id]
            );

            if (tournamentResult.rows.length === 0) {
                return res.status(404).json({
                    error: 'Tournament not found'
                });
            }

            // Check that the authenticated user joined.
            const existingPlayer = await pool.query(
                `SELECT *
                 FROM tournament_players
                 WHERE tournament_id = $1
                 AND user_id = $2`,
                [tournament_id, user_id]
            );

            if (existingPlayer.rows.length === 0) {
                return res.status(403).json({
                    error:
                        'Join this tournament before submitting a score'
                });
            }

            // Update the registered player.
            const result = await pool.query(
                `UPDATE tournament_players
                 SET
                    score = $1,
                    time_finished = $2,
                    has_played = true,
                    finished_at = COALESCE($3, CURRENT_TIMESTAMP)
                 WHERE tournament_id = $4
                 AND user_id = $5
                 RETURNING *`,
                [
                    score,
                    time_finished || 0,
                    finished_at || null,
                    tournament_id,
                    user_id
                ]
            );

            console.log(
                'Updated player score:',
                result.rows[0].id
            );

            // Recalculate positions.
            await recalculatePositions(tournament_id);

            // Get updated position.
            const positionResult = await pool.query(
                `SELECT position
                 FROM tournament_players
                 WHERE id = $1`,
                [result.rows[0].id]
            );

            console.log(
                `Score submitted: ${score} for user ${user_id}`
            );

            res.json({
                success: true,
                player: result.rows[0],
                position:
                    positionResult.rows[0]?.position || 0
            });

        } catch (error) {
            console.error(
                'Error submitting score:',
                error.message
            );

            res.status(500).json({
                error: 'Internal server error'
            });
        }
    }
);

// ============================================
// GET PLATFORM REVENUE
// ADMIN ONLY
// ============================================

app.get(
    '/api/revenue',
    requireAuth,
    requireAdmin,
    async (req, res) => {

        try {
            const result = await pool.query(
                `SELECT
                    COALESCE(SUM(total_entry_fees), 0)
                        AS total_entry_fees,
                    COALESCE(SUM(total_prizes), 0)
                        AS total_prizes,
                    COALESCE(SUM(platform_fee), 0)
                        AS total_platform_fee,
                    COALESCE(SUM(player_count), 0)
                        AS total_players,
                    COUNT(*) AS tournament_count
                 FROM platform_revenue`
            );

            res.json(result.rows[0]);

        } catch (error) {
            console.error(
                'Error fetching revenue:',
                error.message
            );

            res.status(500).json({
                error: 'Internal server error'
            });
        }
    }
);

// ============================================
// GLOBAL ERROR HANDLER
// ============================================

app.use((error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    if (
        error &&
        error.message === 'Origin not allowed by CORS'
    ) {
        return res.status(403).json({
            error: 'Origin not allowed'
        });
    }

    if (error instanceof SyntaxError && error.status === 400) {
        return res.status(400).json({
            error: 'Invalid JSON request body'
        });
    }

    console.error(
        'Unhandled server error:',
        error && error.message
    );

    return res.status(500).json({
        error: 'Internal server error'
    });
});

// ============================================
// START SERVER
// ============================================

app.listen(PORT, () => {
    console.log(`ShoraGames API running on port ${PORT}`);

    console.log(
        `Neon: ${
            process.env.DATABASE_URL
                ? 'Configured'
                : 'Not configured'
        }`
    );

    console.log(
        `Firebase: ${
            firebaseReady
                ? 'Initialized'
                : 'Not initialized'
        }`
    );

    console.log(
        `Admin UID allowlist: ${
            ADMIN_UIDS.size
                ? 'Configured'
                : 'EMPTY — admin routes will reject everyone'
        }`
    );

    if (!process.env.ALLOWED_ORIGINS) {
        console.warn(
            'Using default CORS origins. Set ALLOWED_ORIGINS in production.'
        );
    }
});
