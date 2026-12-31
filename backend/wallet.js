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

    // Tournament join changes only the wallet/entry transaction path.
    // Tournament scoring, ranking, prize rules, and lifecycle remain unchanged.
    router.post('/tournaments/:id/join', requireFirebaseUser, async (req, res) => {
        const tournamentId = req.params.id;
        const uid = req.authUser.uid;
        const client = await pool.connect();

        try {
            const profile = await readProfile(uid);
            const authUser = await admin.auth().getUser(uid);
            const username = String(
                (profile && profile.username) ||
                authUser.displayName ||
                (authUser.email ? authUser.email.split('@')[0] : 'Player')
            ).slice(0, 80);
            const phone = String(
                (profile && profile.phone) || authUser.phoneNumber || ''
            ).slice(0, 40);

            await client.query('BEGIN');

            const tournamentResult = await client.query(
                'SELECT * FROM tournaments WHERE id = $1 AND status = $2 FOR UPDATE',
                [tournamentId, 'live']
            );

            if (tournamentResult.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Tournament not available' });
            }

            const tournament = tournamentResult.rows[0];
            const existingPlayer = await client.query(
                'SELECT 1 FROM tournament_players WHERE tournament_id = $1 AND user_id = $2',
                [tournamentId, uid]
            );

            if (existingPlayer.rowCount > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'Already joined' });
            }

            const countResult = await client.query(
                'SELECT COUNT(*)::int AS count FROM tournament_players WHERE tournament_id = $1',
                [tournamentId]
            );

            if (countResult.rows[0].count >= Number(tournament.max_players)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: 'Tournament is full' });
            }

            const entryFee = safeInteger(tournament.entry_fee, 100);
            const walletResult = await client.query(
                'SELECT balance FROM wallet_accounts WHERE user_id = $1 FOR UPDATE',
                [uid]
            );

            if (walletResult.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'Testing wallet not initialized. Sign out and sign in again.' });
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
                    `INSERT INTO wallet_transactions
                     (user_id, transaction_type, direction, amount, balance_after,
                      reference_type, reference_id, idempotency_key, metadata)
                     VALUES ($1, 'tournament_entry', 'debit', $2, $3,
                             'tournament', $4, $5, $6::jsonb)`,
                    [
                        uid,
                        entryFee,
                        newBalance,
                        tournamentId,
                        'tournament-entry:' + tournamentId + ':' + uid,
                        JSON.stringify({ currency: 'TEST_CREDITS' })
                    ]
                );
            }

            const playerResult = await client.query(
                `INSERT INTO tournament_players
                 (tournament_id, user_id, username, phone, joined_at)
                 VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
                 RETURNING *`,
                [tournamentId, uid, username, phone]
            );

            await client.query('COMMIT');

            return res.json({
                success: true,
                player: playerResult.rows[0],
                balance: newBalance,
                currency: 'TEST_CREDITS'
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('Tournament wallet join failed:', error);
            return res.status(500).json({ error: 'Could not join tournament. No wallet debit was committed.' });
        } finally {
            client.release();
        }
    });

    return router;
}

module.exports = createWalletRouter;
