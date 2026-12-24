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
// FIREBASE ADMIN INITIALIZATION
// ========================================

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing');
}

const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});

console.log('✅ Firebase Admin connected successfully');
const app = express();
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

pool.on('error', (err) => {
    console.error('Unexpected Neon database error:', err.message);
});
const resend = new Resend(process.env.RESEND_API_KEY);

app.use(cors({
    origin: [
        'https://shoragames.org',
        'https://www.shoragames.org',
        'http://localhost:3000'
    ],
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());
// ========================================
// SECURITY HELPERS
// ========================================

// Normalize email addresses
function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

// Safely display user-provided text in HTML emails
function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[char]);
}

// Generate a cryptographically secure six-digit code
function generateVerificationCode() {
    return crypto.randomInt(100000, 1000000).toString();
}

// Hash verification codes
async function hashCode(code) {
    return bcrypt.hash(code, 12);
}

// Verify a submitted code
async function compareCode(code, hashedCode) {
    return bcrypt.compare(code, hashedCode);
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

        const idToken = authorization.split(' ')[1];

        const decodedToken = await admin.auth().verifyIdToken(idToken);

        req.firebaseUser = decodedToken;

        next();

    } catch (error) {
        return res.status(401).json({
            success: false,
            message: 'Invalid or expired authentication token.'
        });
    }
}
// Generate a secure password-reset token
function generateResetToken() {
    return crypto.randomBytes(32).toString('hex');
}

// Hash reset tokens
function hashResetToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}
app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');

        res.json({
            status: 'ok',
            message: 'Shora Email Service running',
            database: 'connected'
        });

    } catch (error) {
        console.error('Neon connection failed:', error.message);

        res.status(503).json({
            status: 'error',
            message: 'Email service running, but database connection failed'
        });
    }
});

app.post('/api/send-verification', authenticateFirebase, async (req, res) => {
    try {
        const uid = req.firebaseUser.uid;
        const email = normalizeEmail(req.firebaseUser.email);
        const username = escapeHtml(req.body.username || 'Player');

        if (!email || req.firebaseUser.email_verified) {
            return res.status(400).json({
                success: false,
                message: 'A valid, unverified Firebase email account is required.'
            });
        }

        // Confirm the email belongs to this Firebase account.
        const firebaseUser = await admin.auth().getUser(uid);

        if (
            !firebaseUser.email ||
            normalizeEmail(firebaseUser.email) !== email ||
            firebaseUser.emailVerified
        ) {
            return res.status(400).json({
                success: false,
                message: 'This account cannot request verification.'
            });
        }

        // Limit code requests to one every 60 seconds.
        const recentRequest = await pool.query(
            `SELECT id FROM email_verification_codes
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

        // Invalidate previous unused registration codes.
        await pool.query(
            `UPDATE email_verification_codes
             SET used = TRUE
             WHERE email = $1
             AND purpose = 'registration'
             AND used = FALSE`,
            [email]
        );

        // Generate and hash a new code.
        const code = generateVerificationCode();
        const codeHash = await hashCode(code);

        await pool.query(
            `INSERT INTO email_verification_codes
             (email, firebase_uid, code_hash, purpose, expires_at)
             VALUES ($1, $2, $3, 'registration', NOW() + INTERVAL '15 minutes')`,
            [email, uid, codeHash]
        );

        // Deliver the code through Resend.
        const { error } = await resend.emails.send({
            from: process.env.FROM_EMAIL,
            to: [email],
            subject: '🎮 Verify your Shora Games account',
            html: `
                <div style="font-family:Arial;background:#0b0f17;color:white;padding:35px;border-radius:15px;max-width:550px;margin:auto">
                    <h1 style="color:#00BFFF;text-align:center">🎮 SHORA GAMES</h1>
                    <h2>Welcome, ${username}!</h2>
                    <p>Enter this verification code on Shora Games:</p>
                    <div style="background:#14202e;padding:25px;text-align:center;border-radius:12px">
                        <strong style="font-size:36px;letter-spacing:8px;color:#00BFFF">${code}</strong>
                    </div>
                    <p>This code expires in 15 minutes.</p>
                    <p>If you did not create an account, ignore this email.</p>
                </div>
            `
        });

        if (error) {
            // Invalidate the code if delivery fails.
            await pool.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE email = $1
                 AND purpose = 'registration'
                 AND used = FALSE`,
                [email]
            );

            throw error;
        }

        return res.json({
            success: true,
            message: 'Verification code sent successfully.'
        });

    } } catch (error) {

    if (client && transactionStarted) {
        await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Code verification error:', error.message);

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

app.post('/api/verify-code', authenticateFirebase, async (req, res) => {
    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();
        const uid = req.firebaseUser.uid;
        const email = normalizeEmail(req.firebaseUser.email);
        const code = String(req.body.code || '').trim();

        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid six-digit verification code.'
            });
        }

     await client.query('BEGIN');
transactionStarted = true;

        // Lock the newest unused registration code.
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

        // Confirm the Firebase account is still eligible.
        const firebaseUser = await admin.auth().getUser(uid);

        if (
            !firebaseUser.email ||
            normalizeEmail(firebaseUser.email) !== email
        ) {
            throw new Error('Firebase account email mismatch.');
        }

        if (!firebaseUser.emailVerified) {
            await admin.auth().updateUser(uid, {
                emailVerified: true
            });
        }

        // Consume the code permanently.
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
        await client.query('ROLLBACK').catch(() => {});

        console.error('Code verification error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to verify your email. Please try again.'
        });

    } finally {
        client.release();
    }
});


// ========================================
// PASSWORD RESET - SEND VERIFICATION CODE
// ========================================

app.post('/api/send-password-reset-code', async (req, res) => {
    try {
        const email = normalizeEmail(req.body.email);

        if (
            !email ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        ) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid email address.'
            });
        }

        const genericMessage =
            'If an eligible account exists, a password reset code will be sent.';

        // Check the latest request to enforce a 60-second waiting period.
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
                message: genericMessage
            });
        }

        // Look up the account directly through Firebase Admin.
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

        // Only allow password-provider accounts to use this flow.
        const hasPasswordProvider =
            firebaseUser.providerData.some(
                provider => provider.providerId === 'password'
            );

        if (!hasPasswordProvider || firebaseUser.disabled) {
            return res.json({
                success: true,
                message: genericMessage
            });
        }

        // Invalidate previous unused password-reset codes.
        await pool.query(
            `UPDATE email_verification_codes
             SET used = TRUE,
                 reset_token_hash = NULL,
                 reset_token_expires_at = NULL
             WHERE email = $1
             AND purpose = 'password_reset'
             AND used = FALSE`,
            [email]
        );

        // Generate a new six-digit code.
        const code = generateVerificationCode();
        const codeHash = await hashCode(code);

        // Save the hashed code in Neon.
        const inserted = await pool.query(
            `INSERT INTO email_verification_codes
             (email, firebase_uid, code_hash, purpose, expires_at)
             VALUES ($1, $2, $3, 'password_reset',
                     NOW() + INTERVAL '15 minutes')
             RETURNING id`,
            [email, firebaseUser.uid, codeHash]
        );

        const recordId = inserted.rows[0].id;

        // Send the code using Resend.
        const { error } = await resend.emails.send({
            from: process.env.FROM_EMAIL,
            to: [email],
            subject: 'Shora Games - Password Reset Code',
            html: `
                <div style="font-family:Arial;background:#0b0f17;color:white;padding:35px;border-radius:15px;max-width:550px;margin:auto">
                    <h1 style="color:#00BFFF;text-align:center">
                        🎮 SHORA GAMES
                    </h1>

                    <h2>Password Reset</h2>

                    <p>We received a request to reset your Shora Games password.</p>

                    <p>Enter this verification code:</p>

                    <div style="background:#14202e;padding:25px;text-align:center;border-radius:12px">
                        <strong style="font-size:36px;letter-spacing:8px;color:#00BFFF">
                            ${code}
                        </strong>
                    </div>

                    <p>This code expires in 15 minutes.</p>

                    <p>If you did not request a password reset, you can ignore this email.</p>

                    <p style="color:#999;font-size:12px">
                        Shora Games Security Team
                    </p>
                </div>
            `
        });

        if (error) {
            // Invalidate only the code whose delivery failed.
            await pool.query(
                `UPDATE email_verification_codes
                 SET used = TRUE
                 WHERE id = $1`,
                [recordId]
            );

            throw error;
        }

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



const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`✅ Shora Email Service running on port ${PORT}`);
    console.log(`📧 Resend email service active`);
});
