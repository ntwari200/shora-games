const express = require('express');

function createWalletRouter({ pool, admin, firebaseDb }) {
    const router = express.Router();

    async function requireFirebaseUser(req, res, next) {
        try {
            if (!admin || !admin.apps || admin.apps.length === 0) {
                return res.status(503).json({ error: 'Authentication service unavailable' });
            }

            const header = req.headers.authorization || '';
            const match = header.match(/^Bearer\s+(.+)$/i);
            if (!match) {
                return res.status(401).json({ error: 'A Firebase ID token is required' });
            }

            const decoded = await admin.auth().verifyIdToken(match[1]);
            if (decoded.email && decoded.email_verified !== true) {
                return res.status(403).json({ error: 'Verify your email before accessing the testing wallet.' });
            }
            req.authUser = decoded;
            next();
        } catch (error) {
            console.warn('Firebase token verification failed:', error.message);
            return res.status(401).json({ error: 'Invalid or expired authentication token' });
        }
    }

    async function readProfile(uid) {
        if (!firebaseDb) return null;

        const [primary, legacy] = await Promise.all([
            firebaseDb.ref('users/' + uid).once('value'),
            firebaseDb.ref('shora-games/users/' + uid).once('value')
        ]);

        if (primary.exists()) return primary.val();
        if (legacy.exists()) return legacy.val();
        return null;
    }

    function safeInteger(value, fallback = 0) {
        const number = Number(value);
        return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
    }

    // Authenticated profile bootstrap. The wallet row and opening-credit ledger
    // entry are created in one PostgreSQL transaction and can happen only once.
    router.post('/users/bootstrap', requireFirebaseUser, async (req, res) => {
        const uid = req.authUser.uid;
        const client = await pool.connect();

        try {
            const authUser = await admin.auth().getUser(uid);
            const profile = await readProfile(uid);
            const profileBalance = safeInteger(profile && profile.balance, 0);
            const createdAt = new Date(authUser.metadata.creationTime);

            await client.query('BEGIN');

            const settingsResult = await client.query(
                'SELECT wallet_cutover_at, starter_credit_amount FROM wallet_system_settings WHERE singleton_id = 1'
            );

            if (settingsResult.rows.length === 0) {
                throw new Error('Wallet system settings are missing. Apply migration 001 first.');
            }

            const settings = settingsResult.rows[0];
            const isNewAuthAccount = Number.isFinite(createdAt.getTime()) &&
                createdAt.getTime() > new Date(settings.wallet_cutover_at).getTime();

            // Existing accounts inherit their existing profile balance once.
            // Accounts created after the cutover receive the starter credits once.
            const openingBalance = isNewAuthAccount
                ? safeInteger(settings.starter_credit_amount, 10000)
                : profileBalance;

            const insertAccount = await client.query(
                `INSERT INTO wallet_accounts (user_id, balance, currency, account_type)
                 VALUES ($1, $2, 'TEST_CREDITS', 'testing')
                 ON CONFLICT (user_id) DO NOTHING
                 RETURNING user_id, balance, currency, account_type`,
                [uid, openingBalance]
            );

            if (insertAccount.rowCount === 1 && openingBalance > 0) {
                await client.query(
                    `INSERT INTO wallet_transactions
                     (user_id, transaction_type, direction, amount, balance_after,
                      reference_type, reference_id, idempotency_key, metadata)
                     VALUES ($1, 'opening_credit', 'credit', $2, $2,
                             'account', $1, $3, $4::jsonb)
                     ON CONFLICT (idempotency_key) DO NOTHING`,
                    [
                        uid,
                        openingBalance,
                        'opening-credit:' + uid,
                        JSON.stringify({
                            reason: isNewAuthAccount ? 'new_account_testing_credit' : 'existing_balance_migration',
                            firebaseProfileFound: !!profile
                        })
                    ]
                );
            }

            const walletResult = await client.query(
                'SELECT balance, currency, account_type FROM wallet_accounts WHERE user_id = $1',
                [uid]
            );

            await client.query('COMMIT');

            return res.json({
                success: true,
                wallet: walletResult.rows[0],
                starterCreditGranted: insertAccount.rowCount === 1 && isNewAuthAccount,
                message: 'Testing wallet is ready'
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('Wallet bootstrap failed:', error);
            return res.status(500).json({ error: 'Could not initialize testing wallet' });
        } finally {
            client.release();
        }
    });

    // Wallet balance is read from PostgreSQL, never from a browser-supplied amount.
    router.get('/wallet/me', requireFirebaseUser, async (req, res) => {
        try {
            const result = await pool.query(
                'SELECT balance, currency, account_type, updated_at FROM wallet_accounts WHERE user_id = $1',
                [req.authUser.uid]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({ error: 'Wallet not initialized. Call /api/users/bootstrap first.' });
            }

            return res.json({ success: true, wallet: result.rows[0] });
        } catch (error) {
            console.error('Wallet read failed:', error);
            return res.status(500).json({ error: 'Could not load wallet' });
        }
    });

    // Tournament entry keeps Firebase as the tournament catalogue/player display,
    // while PostgreSQL is authoritative for the shared testing wallet.
    // A durable operation record makes the cross-database join retryable.
    async function addTournamentPlayerInFirebase(tournamentId, uid, playerData, operationKey) {
        if (!firebaseDb) throw new Error('Firebase database unavailable');

        const tournamentRef = firebaseDb.ref('tournaments/' + tournamentId);
        const result = await tournamentRef.transaction((current) => {
            if (!current || current.status !== 'live' || current.locked === true) return;

            const players = current.players && typeof current.players === 'object'
                ? current.players
                : {};
            const existing = players[uid];

            if (existing) {
                if (existing.walletOperationId === operationKey) return current;
                return;
            }

            const capacity = safeInteger(current.maxPlayers, 50);
            if (Object.keys(players).length >= capacity) return;

            players[uid] = playerData;
            current.players = players;
            current.currentPlayers = Object.keys(players).length;
            current.updatedAt = playerData.joinedAt;
            return current;
        }, undefined, false);

        const latest = result.snapshot && result.snapshot.val();
        const savedPlayer = latest && latest.players && latest.players[uid];

        return {
            success: !!savedPlayer && savedPlayer.walletOperationId === operationKey,
            tournament: latest
        };
    }

    async function refundPendingTournamentJoin(uid, tournamentId, operationKey) {
        const refundClient = await pool.connect();

        try {
            await refundClient.query('BEGIN');

            const operationResult = await refundClient.query(
                "SELECT * FROM wallet_operations WHERE idempotency_key = $1 FOR UPDATE",
                [operationKey]
            );

            if (operationResult.rows.length === 0 || operationResult.rows[0].status !== 'pending') {
                await refundClient.query('ROLLBACK');
                return;
            }

            const operation = operationResult.rows[0];
            const amount = Number(operation.amount);

            if (amount > 0) {
                const walletResult = await refundClient.query(
                    'SELECT balance FROM wallet_accounts WHERE user_id = $1 FOR UPDATE',
                    [uid]
                );

                if (walletResult.rows.length === 0) {
                    throw new Error('Wallet account missing during compensation');
                }

                const newBalance = Number(walletResult.rows[0].balance) + amount;

                await refundClient.query(
                    'UPDATE wallet_accounts SET balance = $1, updated_at = CURRENT_TIMESTAMP WHERE user_id = $2',
                    [newBalance, uid]
                );

                await refundClient.query(
                    "INSERT INTO wallet_transactions (user_id, transaction_type, direction, amount, balance_after, reference_type, reference_id, idempotency_key, metadata) VALUES ($1, 'tournament_refund', 'credit', $2, $3, 'tournament', $4, $5, $6::jsonb) ON CONFLICT (idempotency_key) DO NOTHING",
                    [
                        uid,
                        amount,
                        newBalance,
                        tournamentId,
                        'tournament-refund:' + tournamentId + ':' + uid,
                        JSON.stringify({ reason: 'tournament_entry_reservation_failed' })
                    ]
                );
            }

            await refundClient.query(
                "UPDATE wallet_operations SET status = 'refunded', updated_at = CURRENT_TIMESTAMP WHERE idempotency_key = $1",
                [operationKey]
            );

            await refundClient.query('COMMIT');
        } catch (error) {
            await refundClient.query('ROLLBACK').catch(() => {});
            console.error('Tournament join compensation failed:', error);
            throw error;
        } finally {
            refundClient.release();
        }
    }

    router.post('/tournaments/:id/join', requireFirebaseUser, async (req, res) => {
        const tournamentId = req.params.id;
        const uid = req.authUser.uid;
        const operationKey = 'tournament-entry:' + tournamentId + ':' + uid;
        const client = await pool.connect();

        try {
            const existingOperation = await pool.query(
                'SELECT status FROM wallet_operations WHERE idempotency_key = $1',
                [operationKey]
            );

            if (existingOperation.rows.length > 0 && existingOperation.rows[0].status === 'completed') {
                const balanceResult = await pool.query(
                    'SELECT balance FROM wallet_accounts WHERE user_id = $1',
                    [uid]
                );
                return res.json({
                    success: true,
                    alreadyJoined: true,
                    balance: Number(balanceResult.rows[0].balance),
                    currency: 'TEST_CREDITS'
                });
            }

            if (!firebaseDb) {
                if (existingOperation.rows.length > 0 && existingOperation.rows[0].status === 'pending') {
                    await refundPendingTournamentJoin(uid, tournamentId, operationKey);
                }
                return res.status(503).json({ error: 'Tournament service unavailable' });
            }

            const [tournamentSnapshot, profile, authUser] = await Promise.all([
                firebaseDb.ref('tournaments/' + tournamentId).once('value'),
                readProfile(uid),
                admin.auth().getUser(uid)
            ]);

            if (!tournamentSnapshot.exists()) {
                if (existingOperation.rows.length > 0 && existingOperation.rows[0].status === 'pending') {
                    await refundPendingTournamentJoin(uid, tournamentId, operationKey);
                }
                return res.status(404).json({ error: 'Tournament not found' });
            }

            const tournament = tournamentSnapshot.val();
            const username = String(
                (profile && profile.username) ||
                authUser.displayName ||
                (authUser.email ? authUser.email.split('@')[0] : 'Player')
            ).slice(0, 80);
            const phone = String(
                (profile && profile.phone) || authUser.phoneNumber || ''
            ).slice(0, 40);
            const entryFee = safeInteger(tournament.entryFee, 100);
            const joinedAt = new Date().toISOString();
            const playerPayload = {
                username: username,
                joinedAt: joinedAt,
                hasPlayed: false,
                score: 0,
                rank: 0,
                paymentStatus: 'paid',
                walletOperationId: operationKey
            };

            await client.query('BEGIN');

            const operationResult = await client.query(
                'SELECT * FROM wallet_operations WHERE idempotency_key = $1 FOR UPDATE',
                [operationKey]
            );

            let operation = operationResult.rows[0];

            if (operation && operation.status === 'completed') {
                const completedBalance = await client.query(
                    'SELECT balance FROM wallet_accounts WHERE user_id = $1',
                    [uid]
                );
                await client.query('COMMIT');
                return res.json({
                    success: true,
                    alreadyJoined: true,
                    balance: Number(completedBalance.rows[0].balance),
                    currency: 'TEST_CREDITS'
                });
            }

            if (!operation) {
                if (tournament.status !== 'live' || tournament.locked === true) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ error: 'Tournament is not open for joining' });
                }

                const players = tournament.players && typeof tournament.players === 'object'
                    ? tournament.players
                    : {};

                if (players[uid]) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: 'Already joined this tournament' });
                }

                const capacity = safeInteger(tournament.maxPlayers, 50);
                if (Object.keys(players).length >= capacity) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({ error: 'Tournament is full' });
                }

                const walletResult = await client.query(
                    'SELECT balance FROM wallet_accounts WHERE user_id = $1 FOR UPDATE',
                    [uid]
                );

                if (walletResult.rows.length === 0) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: 'Testing wallet not initialized. Sign in again.' });
                }

                const balance = Number(walletResult.rows[0].balance);
                if (balance < entryFee) {
                    await client.query('ROLLBACK');
                    return res.status(400).json({
                        error: 'Insufficient testing credits',
                        required: entryFee,
                        available: balance
                    });
                }

                const newBalance = balance - entryFee;

                if (entryFee > 0) {
                    await client.query(
                        'UPDATE wallet_accounts SET balance = $1, updated_at = CURRENT_TIMESTAMP WHERE user_id = $2',
                        [newBalance, uid]
                    );

                    await client.query(
                        "INSERT INTO wallet_transactions (user_id, transaction_type, direction, amount, balance_after, reference_type, reference_id, idempotency_key, metadata) VALUES ($1, 'tournament_entry', 'debit', $2, $3, 'tournament', $4, $5, $6::jsonb)",
                        [
                            uid,
                            entryFee,
                            newBalance,
                            tournamentId,
                            operationKey,
                            JSON.stringify({ currency: 'TEST_CREDITS' })
                        ]
                    );
                }

                const insertedOperation = await client.query(
                    "INSERT INTO wallet_operations (user_id, operation_type, reference_id, idempotency_key, amount, status, payload) VALUES ($1, 'tournament_join', $2, $3, $4, 'pending', $5::jsonb) RETURNING *",
                    [
                        uid,
                        tournamentId,
                        operationKey,
                        entryFee,
                        JSON.stringify({ player: playerPayload, phone: phone })
                    ]
                );

                operation = insertedOperation.rows[0];
            }

            if (operation.status === 'refunded' || operation.status === 'failed') {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'This tournament entry was cancelled and refunded.' });
            }

            await client.query('COMMIT');

            const storedPayload = operation.payload || {};
            const storedPlayer = storedPayload.player || playerPayload;

            let firebaseJoin;
            try {
                firebaseJoin = await addTournamentPlayerInFirebase(
                    tournamentId,
                    uid,
                    storedPlayer,
                    operationKey
                );
            } catch (firebaseError) {
                console.error('Firebase tournament reservation failed:', firebaseError);
                firebaseJoin = { success: false };
            }

            if (!firebaseJoin.success) {
                // Re-check Firebase before refunding in case the transaction committed
                // but the network response was lost.
                const verifySnapshot = await firebaseDb.ref(
                    'tournaments/' + tournamentId + '/players/' + uid
                ).once('value');

                const verifiedPlayer = verifySnapshot.val();
                if (!verifiedPlayer || verifiedPlayer.walletOperationId !== operationKey) {
                    await refundPendingTournamentJoin(uid, tournamentId, operationKey);
                    return res.status(409).json({ error: 'Tournament entry could not be completed. Testing credits were refunded.' });
                }
            }

            await pool.query(
                "UPDATE wallet_operations SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE idempotency_key = $1 AND status = 'pending'",
                [operationKey]
            );

            const finalBalance = await pool.query(
                'SELECT balance FROM wallet_accounts WHERE user_id = $1',
                [uid]
            );

            return res.json({
                success: true,
                player: storedPlayer,
                balance: Number(finalBalance.rows[0].balance),
                currency: 'TEST_CREDITS'
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('Tournament wallet join failed:', error);
            return res.status(500).json({ error: 'Could not complete tournament entry.' });
        } finally {
            client.release();
        }
    });

    return router;
}

module.exports = createWalletRouter;
