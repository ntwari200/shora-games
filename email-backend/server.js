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
    origin: ['https://shora-frontend.onrender.com', 'http://localhost:3000']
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
app.post('/api/send-verification', async (req, res) => {
    const { email, username, code } = req.body;

    if (!email || !username || !code) {
        return res.status(400).json({ error: 'Email, username, and code are required' });
    }

    try {
        const { data, error } = await resend.emails.send({
            from: process.env.FROM_EMAIL || 'Shora Games <noreply@shoragames.org>',
            to: [email],
            subject: '🎮 Verify your Shora Games account',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #0b0f17; color: #ffffff; padding: 40px; border-radius: 16px; border: 1px solid #00BFFF;">
                    <div style="text-align: center; margin-bottom: 30px;">
                        <h1 style="color: #00BFFF; font-size: 28px;">🎮 SHORA GAMES</h1>
                        <p style="color: #94A3B8;">Play · Compete · Win</p>
                    </div>

                    <h2 style="color: #00BFFF;">Welcome, ${username}! 👋</h2>
                    <p style="color: #EAF4FF; line-height: 1.6;">Thank you for joining Shora Games! Please verify your email address to start competing.</p>

                    <div style="background: rgba(0, 191, 255, 0.1); border: 1px solid rgba(0, 191, 255, 0.3); border-radius: 12px; padding: 20px; margin: 30px 0; text-align: center;">
                        <p style="font-size: 14px; color: #94A3B8; margin-bottom: 10px;">Your verification code</p>
                        <div style="font-size: 36px; font-weight: 900; color: #00BFFF; letter-spacing: 8px;">${code}</div>
                    </div>

                    <p style="color: #94A3B8; font-size: 14px;">Enter this code on the website to verify your email.</p>
                    <p style="color: #94A3B8; font-size: 12px; margin-top: 20px;">This code expires in 15 minutes.</p>

                    <div style="border-top: 1px solid rgba(0, 191, 255, 0.2); margin-top: 30px; padding-top: 20px; text-align: center;">
                        <p style="color: #666; font-size: 12px;">If you didn't create an account, you can ignore this email.</p>
                        <p style="color: #666; font-size: 12px;">© 2026 Shora Games</p>
                    </div>
                </div>
            `,
        });

        if (error) throw error;

        res.json({ success: true, message: 'Verification email sent!' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/send-password-reset', async (req, res) => {
    const { email, username, resetLink } = req.body;

    if (!email || !username || !resetLink) {
        return res.status(400).json({ error: 'Email, username, and reset link are required' });
    }

    try {
        const { data, error } = await resend.emails.send({
            from: process.env.FROM_EMAIL || 'Shora Games <noreply@shora-games.com>',
            to: [email],
            subject: '🔐 Reset your Shora Games password',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #0b0f17; color: #ffffff; padding: 40px; border-radius: 16px; border: 1px solid #00BFFF;">
                    <div style="text-align: center; margin-bottom: 30px;">
                        <h1 style="color: #00BFFF; font-size: 28px;">🔐 SHORA GAMES</h1>
                    </div>

                    <h2 style="color: #00BFFF;">Password Reset Request</h2>
                    <p style="color: #EAF4FF; line-height: 1.6;">Hello ${username},</p>
                    <p style="color: #EAF4FF; line-height: 1.6;">We received a request to reset your Shora Games password.</p>

                    <div style="text-align: center; margin: 30px 0;">
                        <a href="${resetLink}" style="background: linear-gradient(135deg, #00BFFF, #0088CC); color: #000; padding: 14px 32px; border-radius: 40px; text-decoration: none; font-weight: 700; display: inline-block;">Reset Password</a>
                    </div>

                    <p style="color: #94A3B8; font-size: 14px;">Or copy this link into your browser:</p>
                    <p style="color: #00BFFF; font-size: 12px; word-break: break-all; background: rgba(0,0,0,0.3); padding: 12px; border-radius: 8px;">${resetLink}</p>

                    <p style="color: #94A3B8; font-size: 12px; margin-top: 20px;">This link expires in 1 hour.</p>

                    <div style="border-top: 1px solid rgba(0, 191, 255, 0.2); margin-top: 30px; padding-top: 20px; text-align: center;">
                        <p style="color: #666; font-size: 12px;">If you didn't request this, you can ignore this email.</p>
                        <p style="color: #666; font-size: 12px;">© 2026 Shora Games</p>
                    </div>
                </div>
            `,
        });

        if (error) throw error;

        res.json({ success: true, message: 'Password reset email sent!' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`✅ Shora Email Service running on port ${PORT}`);
    console.log(`📧 Resend email service active`);
});
