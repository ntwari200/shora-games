const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { Resend } = require('resend');
const { Pool } = require('pg');
const admin = require('firebase-admin');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

dotenv.config();

// ========================================
// ENVIRONMENT VALIDATION
// ========================================

const requiredEnvironment = [
    'FIREBASE_SERVICE_ACCOUNT',
    'DATABASE_URL',
    'RESEND_API_KEY',
    'FROM_EMAIL'
];

for (const name of requiredEnvironment) {
    if (!process.env[name]) {
        throw new Error(`${name} is missing from environment variables.`);
    }
}

// ========================================
// FIREBASE ADMIN INITIALIZATION
// ========================================

const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});

console.log('Firebase Admin connected successfully');

// ========================================
// APPLICATION INITIALIZATION
// ========================================

const app = express();

const productionOrigins = process.env.SERVICE_ENVIRONMENT === 'staging' ? [] : [
    'https://shoragames.org',
    'https://www.shoragames.org',
    'https://shora-frontend.onrender.com'
];
const allowedOrigins = new Set([
    ...productionOrigins,
    'http://localhost:3000',
    'http://127.0.0.1:5500',
    ...(process.env.EMAIL_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean)
]);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error('Origin not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '20kb' }));

// ========================================
// NEON DATABASE
// ========================================

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

pool.on('error', (error) => {
    console.error('Unexpected Neon database error:', error.message);
});

// ========================================
// DATABASE SCHEMA / MIGRATION
// ========================================

async function ensureEmailCodeSchema() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS email_verification_codes (
            id BIGSERIAL PRIMARY KEY,
            email TEXT NOT NULL,
            firebase_uid TEXT,
            code_hash TEXT NOT NULL,
            purpose TEXT NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            used BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            reset_token_hash TEXT,
            reset_token_expires_at TIMESTAMPTZ,
            reset_completed_at TIMESTAMPTZ
        )
    `);

    await pool.query(`
        ALTER TABLE email_verification_codes
            ADD COLUMN IF NOT EXISTS email TEXT,
            ADD COLUMN IF NOT EXISTS firebase_uid TEXT,
            ADD COLUMN IF NOT EXISTS code_hash TEXT,
            ADD COLUMN IF NOT EXISTS purpose TEXT,
            ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS used BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            ADD COLUMN IF NOT EXISTS reset_token_hash TEXT,
            ADD COLUMN IF NOT EXISTS reset_token_expires_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS reset_completed_at TIMESTAMPTZ
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_email_codes_lookup
        ON email_verification_codes (email, purpose, created_at DESC)
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_email_codes_reset_token
        ON email_verification_codes (reset_token_hash)
        WHERE reset_token_hash IS NOT NULL
    `);
}

// ========================================
// RESEND EMAIL SERVICE
// ========================================

const resend = new Resend(process.env.RESEND_API_KEY);

// ========================================
// SECURITY HELPERS
// ========================================

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[char]);
}

function generateVerificationCode() {
    return crypto.randomInt(100000, 1000000).toString();
}

async function hashCode(code) {
    return bcrypt.hash(code, 12);
}

async function compareCode(code, hashedCode) {
    return bcrypt.compare(code, hashedCode);
}

function generateResetToken() {
    return crypto.randomBytes(32).toString('hex');
}

function hashResetToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function genericResetMessage() {
    return 'If an eligible account exists, a password reset code will be sent.';
}

// ========================================
// FIREBASE AUTHENTICATION MIDDLEWARE
// ========================================

async function authenticateFirebase(req, res, next) {
    try {
        const authorization = req.headers.authorization;

        if (!authorization || !authorization.startsWith('Bearer ')) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required.'
            });
        }

        const idToken = authorization.slice(7).trim();

        if (!idToken) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required.'
            });
        }

        const decodedToken = await admin.auth().verifyIdToken(idToken);

        req.firebaseUser = decodedToken;

        return next();

    } catch (error) {
        return res.status(401).json({
            success: false,
            message: 'Invalid or expired authentication token.'
        });
    }
}

// ========================================
// EMAIL DELIVERY HELPER
// ========================================

async function sendCodeEmail(email, code, purpose, username = 'Player') {
    const registration = purpose === 'registration';

    const subject = registration
        ? '🎮 Verify your Shora Games account'
        : 'Shora Games - Password Reset Code';

    const heading = registration
        ? `Welcome, ${escapeHtml(username)}!`
        : 'Password Reset';

    const description = registration
        ? 'Enter this verification code on Shora Games to verify your email.'
        : 'We received a request to reset your Shora Games password. Enter this code to continue.';

    const { error } = await resend.emails.send({
        from: process.env.FROM_EMAIL,
        to: [email],
        subject,
        html: `
            <div style="font-family:Arial;background:#0b0f17;color:white;padding:35px;border-radius:15px;max-width:550px;margin:auto">
                <h1 style="color:#00BFFF;text-align:center">
                    🎮 SHORA GAMES
                </h1>

                <h2>${heading}</h2>

                <p>${description}</p>

                <div style="background:#14202e;padding:25px;text-align:center;border-radius:12px">
                    <strong style="font-size:36px;letter-spacing:8px;color:#00BFFF">
                        ${code}
                    </strong>
                </div>

                <p>This code expires in 15 minutes.</p>

                <p>
                    ${registration
                        ? 'If you did not create an account, ignore this email.'
                        : 'If you did not request a password reset, ignore this email.'}
                </p>

                <p style="color:#999;font-size:12px">
                    Shora Games Security Team
                </p>
            </div>
        `
    });

    if (error) {
        throw new Error(error.message || 'Email delivery failed.');
    }
}

// ========================================
// HEALTH CHECK
// ========================================

app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');

        return res.json({
            status: 'ok',
            message: 'Shora Email Service running',
            environment: process.env.SERVICE_ENVIRONMENT || 'production',
            database: 'connected'
        });

    } catch (error) {
        console.error('Neon connection failed:', error.message);

        return res.status(503).json({
            status: 'error',
            message: 'Email service running, but database connection failed'
        });
    }
});

// ========================================
// REGISTRATION - SEND VERIFICATION CODE
// ========================================

app.post('/api/send-verification', authenticateFirebase, async (req, res) => {
    try {
        const uid = req.firebaseUser.uid;
        const email = normalizeEmail(req.firebaseUser.email);
        const username = String(req.body.username || 'Player').slice(0, 60);

        if (!email || !isValidEmail(email)) {
            return res.status(400).json({
                success: false,
                message: 'A valid Firebase email account is required.'
            });
        }

        const firebaseUser = await admin.auth().getUser(uid);

        if (
            !firebaseUser.email ||
            normalizeEmail(firebaseUser.email) !== email ||
            firebaseUser.emailVerified ||
            firebaseUser.disabled
        ) {
            return res.status(400).json({
                success: false,
                message: 'This account cannot request verification.'
            });
        }

        // Limit verification email requests to one every 60 seconds.
        const recentRequest = await pool.query(
            `SELECT id
             FROM email_verification_codes
             WHERE email = $1
             AND purpose = 'registration'
             AND created_at > NOW() - INTERVAL '60 seconds'
             ORDER BY created_at DESC
             LIMIT 1`,
            [email]
        );

        if (recentRequest.rowCount > 0) {
            return res.status(429).json({
                success: false,
                message: 'Please wait 60 seconds before requesting another code.'
            });
        }

        const code = generateVerificationCode();
        const codeHash = await hashCode(code);

        const inserted = await pool.query(
            `INSERT INTO email_verification_codes
             (email, firebase_uid, code_hash, purpose, expires_at)
             VALUES ($1, $2, $3, 'registration',
                     NOW() + INTERVAL '15 minutes')
             RETURNING id`,
            [email, uid, codeHash]
        );

        const recordId = inserted.rows[0].id;

        try {
            await sendCodeEmail(email, code, 'registration', username);

        } catch (emailError) {
            await pool.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [recordId]
            );

            throw emailError;
        }

        // Invalidate previous registration codes after successful delivery.
        await pool.query(
            `UPDATE email_verification_codes
             SET used = TRUE
             WHERE email = $1
             AND purpose = 'registration'
             AND used = FALSE
             AND id <> $2`,
            [email, recordId]
        );

        return res.json({
            success: true,
            message: 'Verification code sent successfully.'
        });

    } catch (error) {
        console.error('Registration email error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to send verification email. Please try again.'
        });
    }
});

// ========================================
// REGISTRATION - VERIFY CODE
// ========================================

app.post('/api/verify-code', authenticateFirebase, async (req, res) => {
    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        const uid = req.firebaseUser.uid;
        const email = normalizeEmail(req.firebaseUser.email);
        const code = String(req.body.code || '').trim();

        if (!email || !isValidEmail(email)) {
            return res.status(400).json({
                success: false,
                message: 'A valid account email is required.'
            });
        }

        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid six-digit verification code.'
            });
        }

        await client.query('BEGIN');
        transactionStarted = true;

        const result = await client.query(
            `SELECT id, code_hash, expires_at, attempts
             FROM email_verification_codes
             WHERE email = $1
             AND firebase_uid = $2
             AND purpose = 'registration'
             AND used = FALSE
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [email, uid]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'No active verification code. Request a new one.'
            });
        }

        const record = result.rows[0];

        if (new Date(record.expires_at) <= new Date()) {
            await client.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [record.id]
            );

            await client.query('COMMIT');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'Verification code expired. Request a new one.'
            });
        }

        if (record.attempts >= 5) {
            await client.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [record.id]
            );

            await client.query('COMMIT');
            transactionStarted = false;

            return res.status(429).json({
                success: false,
                message: 'Too many attempts. Request a new code.'
            });
        }

        const valid = await compareCode(code, record.code_hash);

        if (!valid) {
            await client.query(
                `UPDATE email_verification_codes
                 SET attempts = attempts + 1
                 WHERE id = $1`,
                [record.id]
            );

            await client.query('COMMIT');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'Incorrect verification code.'
            });
        }

        const firebaseUser = await admin.auth().getUser(uid);

        if (
            !firebaseUser.email ||
            normalizeEmail(firebaseUser.email) !== email ||
            firebaseUser.disabled
        ) {
            throw new Error('Firebase account email mismatch or disabled account.');
        }

        // Update the actual Firebase email verification status.
        if (!firebaseUser.emailVerified) {
            await admin.auth().updateUser(uid, {
                emailVerified: true
            });
        }

        await client.query(
            `UPDATE email_verification_codes
             SET used = TRUE
             WHERE id = $1`,
            [record.id]
        );

        await client.query('COMMIT');
        transactionStarted = false;

        return res.json({
            success: true,
            message: 'Email verified successfully.'
        });

    } catch (error) {
        if (client && transactionStarted) {
            await client.query('ROLLBACK').catch(() => {});
            transactionStarted = false;
        }

        console.error('Registration verification error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to verify your email. Please try again.'
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// ========================================
// PASSWORD RESET - SEND CODE
// ========================================

app.post('/api/send-password-reset-code', async (req, res) => {
    try {
        const email = normalizeEmail(req.body.email);

        if (!email || !isValidEmail(email)) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid email address.'
            });
        }

        const genericMessage = genericResetMessage();

        // Limit reset requests to one every 60 seconds per email.
        const recentRequest = await pool.query(
            `SELECT id
             FROM email_verification_codes
             WHERE email = $1
             AND purpose = 'password_reset'
             AND created_at > NOW() - INTERVAL '60 seconds'
             ORDER BY created_at DESC
             LIMIT 1`,
            [email]
        );

        if (recentRequest.rowCount > 0) {
            return res.json({
                success: true,
                cooldown: true,
                retryAfterSeconds: 60,
                message: 'Please wait 60 seconds before requesting another reset code.'
            });
        }

        // Find the Firebase account.
        let firebaseUser;

        try {
            firebaseUser = await admin.auth().getUserByEmail(email);

        } catch (error) {
            if (error.code === 'auth/user-not-found') {
                return res.json({
                    success: true,
                    message: genericMessage
                });
            }

            throw error;
        }

        // Only accounts with an email/password provider can reset this way.
        const hasPasswordProvider = firebaseUser.providerData.some(
            provider => provider.providerId === 'password'
        );

        if (!hasPasswordProvider || firebaseUser.disabled) {
            return res.json({
                success: true,
                message: genericMessage
            });
        }

        const code = generateVerificationCode();
        const codeHash = await hashCode(code);

        const inserted = await pool.query(
            `INSERT INTO email_verification_codes
             (email, firebase_uid, code_hash, purpose, expires_at)
             VALUES ($1, $2, $3, 'password_reset',
                     NOW() + INTERVAL '15 minutes')
             RETURNING id`,
            [email, firebaseUser.uid, codeHash]
        );

        const recordId = inserted.rows[0].id;

        try {
            await sendCodeEmail(email, code, 'password_reset');

        } catch (emailError) {
            await pool.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [recordId]
            );

            throw emailError;
        }

        // Invalidate older codes and tokens after successful delivery.
        await pool.query(
            `UPDATE email_verification_codes
             SET used = TRUE,
                 reset_token_hash = NULL,
                 reset_token_expires_at = NULL
             WHERE email = $1
             AND purpose = 'password_reset'
             AND used = FALSE
             AND id <> $2`,
            [email, recordId]
        );

        return res.json({
            success: true,
            message: genericMessage
        });

    } catch (error) {
        console.error('Password reset email error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to process your request right now. Please try again.'
        });
    }
});

// ========================================
// PASSWORD RESET - VERIFY CODE
// ========================================

app.post('/api/verify-password-reset-code', async (req, res) => {
    let client;
    let transactionStarted = false;

    try {
        const email = normalizeEmail(req.body.email);
        const code = String(req.body.code || '').trim();

        if (!email || !isValidEmail(email)) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid email address.'
            });
        }

        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid six-digit code.'
            });
        }

        client = await pool.connect();

        await client.query('BEGIN');
        transactionStarted = true;

        const result = await client.query(
            `SELECT id, firebase_uid, code_hash, expires_at, attempts
             FROM email_verification_codes
             WHERE email = $1
             AND purpose = 'password_reset'
             AND used = FALSE
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [email]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'Invalid or expired reset code. Request a new one.'
            });
        }

        const record = result.rows[0];

        if (new Date(record.expires_at) <= new Date()) {
            await client.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [record.id]
            );

            await client.query('COMMIT');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'Reset code expired. Request a new one.'
            });
        }

        if (record.attempts >= 5) {
            await client.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [record.id]
            );

            await client.query('COMMIT');
            transactionStarted = false;

            return res.status(429).json({
                success: false,
                message: 'Too many attempts. Request a new code.'
            });
        }

        const valid = await compareCode(code, record.code_hash);

        if (!valid) {
            await client.query(
                `UPDATE email_verification_codes
                 SET attempts = attempts + 1
                 WHERE id = $1`,
                [record.id]
            );

            await client.query('COMMIT');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'Incorrect reset code.'
            });
        }

        // Confirm the Firebase account still exists and is eligible.
        const firebaseUser = await admin.auth().getUser(record.firebase_uid);

        if (
            !firebaseUser.email ||
            normalizeEmail(firebaseUser.email) !== email ||
            firebaseUser.disabled ||
            !firebaseUser.providerData.some(
                provider => provider.providerId === 'password'
            )
        ) {
            throw new Error('Password reset account validation failed.');
        }

        // Create a random, one-time reset token.
        const resetToken = generateResetToken();
        const resetTokenHash = hashResetToken(resetToken);

        await client.query(
            `UPDATE email_verification_codes
             SET used = TRUE,
                 reset_token_hash = $1,
                 reset_token_expires_at = NOW() + INTERVAL '10 minutes',
                 reset_completed_at = NULL
             WHERE id = $2`,
            [resetTokenHash, record.id]
        );

        await client.query('COMMIT');
        transactionStarted = false;

        return res.json({
            success: true,
            message: 'Reset code verified successfully.',
            resetToken: resetToken
        });

    } catch (error) {
        if (client && transactionStarted) {
            await client.query('ROLLBACK').catch(() => {});
            transactionStarted = false;
        }

        console.error('Password reset code verification error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to verify reset code. Please try again.'
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// ========================================
// PASSWORD RESET - UPDATE FIREBASE PASSWORD
// ========================================

app.post('/api/reset-password', async (req, res) => {
    let client;
    let transactionStarted = false;

    try {
        const resetToken = String(req.body.resetToken || '').trim();
        const newPassword = String(req.body.newPassword || '');

        if (!/^[a-f0-9]{64}$/i.test(resetToken)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or expired password reset session.'
            });
        }

        // Shora requires at least 8 characters.
        if (newPassword.length < 8 || newPassword.length > 128) {
            return res.status(400).json({
                success: false,
                message: 'Password must contain between 8 and 128 characters.'
            });
        }

        const tokenHash = hashResetToken(resetToken);

        client = await pool.connect();

        await client.query('BEGIN');
        transactionStarted = true;

        // Lock the one-time reset token.
        const result = await client.query(
            `SELECT id, firebase_uid, email
             FROM email_verification_codes
             WHERE reset_token_hash = $1
             AND purpose = 'password_reset'
             AND reset_token_expires_at > NOW()
             AND reset_completed_at IS NULL
             LIMIT 1
             FOR UPDATE`,
            [tokenHash]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            transactionStarted = false;

            return res.status(400).json({
                success: false,
                message: 'Password reset session is invalid or expired. Start again.'
            });
        }

        const record = result.rows[0];

        // Recheck Firebase account eligibility.
        const firebaseUser = await admin.auth().getUser(record.firebase_uid);

        if (
            !firebaseUser.email ||
            normalizeEmail(firebaseUser.email) !== normalizeEmail(record.email) ||
            firebaseUser.disabled ||
            !firebaseUser.providerData.some(
                provider => provider.providerId === 'password'
            )
        ) {
            throw new Error('Password reset account validation failed.');
        }

        // Update the actual Firebase password.
        await admin.auth().updateUser(record.firebase_uid, {
            password: newPassword
        });

        // Revoke existing refresh tokens.
        try {
            await admin.auth().revokeRefreshTokens(record.firebase_uid);
        } catch (revokeError) {
            console.error(
                'Refresh-token revocation warning:',
                revokeError.message
            );
        }

        // Permanently consume the reset token.
        await client.query(
            `UPDATE email_verification_codes
             SET reset_completed_at = NOW(),
                 reset_token_hash = NULL,
                 reset_token_expires_at = NULL,
                 used = TRUE
             WHERE id = $1`,
            [record.id]
        );

        await client.query('COMMIT');
        transactionStarted = false;

        return res.json({
            success: true,
            message: 'Your password has been changed successfully.'
        });

    } catch (error) {
        if (client && transactionStarted) {
            await client.query('ROLLBACK').catch(() => {});
            transactionStarted = false;
        }

        console.error('Password update error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to reset your password. Please try again.'
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// ========================================
// GLOBAL ERROR HANDLER
// ========================================

app.use((error, req, res, next) => {
    console.error('Unhandled server error:', error.message);

    if (res.headersSent) {
        return next(error);
    }

    return res.status(500).json({
        success: false,
        message: 'An unexpected server error occurred.'
    });
});

// ========================================
// START SERVER
// ========================================

const PORT = process.env.PORT || 5000;

async function startServer() {
    try {
        await ensureEmailCodeSchema();

        console.log('Neon database connected and email-code schema checked.');

        app.listen(PORT, () => {
            console.log(`Shora Email Service running on port ${PORT}`);
            console.log('Resend email service active');
            console.log('Firebase Admin connected');
            console.log('Registration verification active');
            console.log('Six-digit password reset active');
        });

    } catch (error) {
        console.error(
            'Shora Email Service startup failed:',
            error.message
        );

        process.exit(1);
    }
}

startServer();
