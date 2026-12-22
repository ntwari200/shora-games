
'use strict';

const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { Resend } = require('resend');
const admin = require('firebase-admin');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

const EMAIL_FROM =
    process.env.FROM_EMAIL ||
    'Shora Games <noreply@shoragames.org>';

const FRONTEND_ORIGINS = [
    'https://shoragames.org',
    'https://www.shoragames.org',
    'https://shora-frontend.onrender.com',
    'http://localhost:3000',
    'http://localhost:5000'
];

// ============================================
// REQUIRED ENVIRONMENT VARIABLES
// ============================================

if (!process.env.RESEND_API_KEY) {
    console.error('FATAL: RESEND_API_KEY is missing.');
    process.exit(1);
}

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.error('FATAL: FIREBASE_SERVICE_ACCOUNT is missing.');
    process.exit(1);
}

// ============================================
// FIREBASE ADMIN INITIALIZATION
// ============================================

let serviceAccount;

try {
    serviceAccount = JSON.parse(
        process.env.FIREBASE_SERVICE_ACCOUNT
    );
} catch (error) {
    console.error(
        'FATAL: FIREBASE_SERVICE_ACCOUNT is not valid JSON.'
    );
    process.exit(1);
}

try {
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });

    console.log('Firebase Admin initialized successfully.');
} catch (error) {
    console.error(
        'FATAL: Firebase Admin initialization failed:',
        error.message
    );
    process.exit(1);
}

// ============================================
// RESEND INITIALIZATION
// ============================================

const resend = new Resend(process.env.RESEND_API_KEY);

// ============================================
// MIDDLEWARE
// ============================================

app.use(cors({
    origin(origin, callback) {
        // Allow requests without an Origin header
        // such as server-to-server health checks.
        if (!origin || FRONTEND_ORIGINS.includes(origin)) {
            return callback(null, true);
        }

        return callback(
            new Error('Origin not allowed by CORS')
        );
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400
}));

app.use(express.json({ limit: '20kb' }));

// ============================================
// HTML ESCAPING
// ============================================

function escapeHtml(value = '') {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

// ============================================
// VERIFY FIREBASE USER
// ============================================

async function requireFirebaseUser(req, res, next) {
    const authorization = req.headers.authorization || '';

    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (!match) {
        return res.status(401).json({
            success: false,
            error: 'Authentication required. Please sign in again.'
        });
    }

    try {
        // Verify the Firebase ID token.
        const decodedToken = await admin
            .auth()
            .verifyIdToken(match[1]);

        // Get the real user record from Firebase.
        const userRecord = await admin
            .auth()
            .getUser(decodedToken.uid);

        if (!userRecord.email) {
            return res.status(400).json({
                success: false,
                error: 'This Firebase account does not have an email address.'
            });
        }

        req.firebaseUser = userRecord;

        return next();

    } catch (error) {
        console.error(
            'Firebase token verification failed:',
            error.code || error.message
        );

        return res.status(401).json({
            success: false,
            error: 'Your sign-in session is invalid or expired. Please sign in again.'
        });
    }
}

// ============================================
// VERIFICATION EMAIL COOLDOWN
// ============================================

// One verification email per user per 60 seconds.
// Note: this is in-memory and resets when the service restarts.

const verificationCooldowns = new Map();

const COOLDOWN_MS = 60 * 1000;

// ============================================
// HEALTH CHECK
// ============================================

app.get('/api/health', (req, res) => {
    res.json({
        status: 'ok',
        message: 'Shora Email Service running',
        resend: Boolean(process.env.RESEND_API_KEY),
        firebaseAdmin: Boolean(admin.apps.length),
        from: EMAIL_FROM
    });
});

// ============================================
// SEND FIREBASE VERIFICATION EMAIL
// ============================================

app.post(
    '/api/send-verification',
    requireFirebaseUser,
    async (req, res) => {

        const user = req.firebaseUser;

        const uid = user.uid;
        const email = user.email;

        // Never send verification email to an already verified account.
        if (user.emailVerified) {
            return res.status(409).json({
                success: false,
                alreadyVerified: true,
                error: 'This email address is already verified.'
            });
        }

        // Check cooldown.
        const now = Date.now();

        const lastSentAt =
            verificationCooldowns.get(uid) || 0;

        const waitMs =
            COOLDOWN_MS - (now - lastSentAt);

        if (waitMs > 0) {
            return res.status(429).json({
                success: false,
                error: 'Please wait before requesting another verification email.',
                retryAfterSeconds: Math.ceil(waitMs / 1000)
            });
        }

        const displayName = escapeHtml(
            user.displayName ||
            req.body?.username ||
            'Player'
        );

        try {
            // Firebase generates the real one-time verification link.
            // Configure Firebase Authentication's email verification
            // template to use:
            // https://shoragames.org/verify-email.html

            const verificationLink = await admin
                .auth()
                .generateEmailVerificationLink(email);

            const safeLink = escapeHtml(verificationLink);

            // Send the Firebase link through Resend.
            const { data, error } = await resend.emails.send({
                from: EMAIL_FROM,
                to: [email],

                subject: 'Verify your Shora Games account',

                html: `
                    <div style="
                        font-family:Arial,sans-serif;
                        max-width:600px;
                        margin:0 auto;
                        background:#0b0f17;
                        color:#ffffff;
                        padding:36px;
                        border-radius:16px;
                        border:1px solid #00BFFF;
                    ">

                        <div style="
                            text-align:center;
                            margin-bottom:28px;
                        ">
                            <h1 style="
                                color:#00BFFF;
                                font-size:28px;
                                margin:0;
                            ">
                                SHORA GAMES
                            </h1>

                            <p style="color:#94A3B8;">
                                Play · Compete · Win
                            </p>
                        </div>

                        <h2 style="color:#00BFFF;">
                            Welcome, ${displayName}!
                        </h2>

                        <p style="
                            color:#EAF4FF;
                            line-height:1.7;
                        ">
                            Thanks for creating your Shora Games
                            account. Verify your email address
                            using the button below.
                        </p>

                        <div style="
                            text-align:center;
                            margin:32px 0;
                        ">
                            <a
                                href="${safeLink}"
                                style="
                                    background:#00BFFF;
                                    color:#00111f;
                                    padding:15px 30px;
                                    border-radius:40px;
                                    text-decoration:none;
                                    font-weight:700;
                                    display:inline-block;
                                "
                            >
                                Verify my email
                            </a>
                        </div>

                        <p style="
                            color:#94A3B8;
                            font-size:13px;
                            line-height:1.6;
                        ">
                            If the button does not work, copy
                            and paste this link into your browser:
                        </p>

                        <p style="
                            color:#00BFFF;
                            font-size:12px;
                            word-break:break-all;
                        ">
                            ${safeLink}
                        </p>

                        <p style="
                            color:#94A3B8;
                            font-size:13px;
                        ">
                            If you did not create a Shora Games
                            account, you can ignore this email.
                        </p>

                        <div style="
                            border-top:1px solid rgba(0,191,255,.2);
                            margin-top:28px;
                            padding-top:18px;
                            text-align:center;
                        ">
                            <p style="
                                color:#666;
                                font-size:12px;
                            ">
                                © ${new Date().getFullYear()} Shora Games
                            </p>
                        </div>

                    </div>
                `
            });

            if (error) {
                console.error(
                    'Resend verification email error:',
                    error
                );

                return res.status(502).json({
                    success: false,
                    error: 'The verification email could not be sent. Please try again later.'
                });
            }

            // Start cooldown only after successful sending.
            verificationCooldowns.set(uid, now);

            return res.json({
                success: true,
                message: 'Verification email sent. Please check your inbox and spam folder.',
                email: email,
                emailId: data?.id || null
            });

        } catch (error) {
            console.error(
                'Send verification error:',
                error.code || error.message
            );

            return res.status(500).json({
                success: false,
                error: 'Unable to create or send the verification email. Please try again later.'
            });
        }
    }
);

// ============================================
// PASSWORD RESET
// ============================================

// Password resets remain handled by Firebase Client SDK
// in login.html using sendPasswordResetEmail().
// Do not accept arbitrary reset links from the browser.

app.post('/api/send-password-reset', (req, res) => {
    return res.status(410).json({
        success: false,
        error: 'This endpoint is disabled. Use Firebase Authentication password-reset flow.'
    });
});

// ============================================
// ERROR HANDLER
// ============================================

app.use((error, req, res, next) => {

    if (error.message === 'Origin not allowed by CORS') {
        return res.status(403).json({
            success: false,
            error: 'This website is not allowed to access the email service.'
        });
    }

    console.error(
        'Unhandled email service error:',
        error.message
    );

    return res.status(500).json({
        success: false,
        error: 'Internal server error.'
    });
});

// ============================================
// START SERVER
// ============================================

app.listen(PORT, () => {

    console.log(
        `Shora Email Service running on port ${PORT}`
    );

    console.log(
        `Resend: ${
            process.env.RESEND_API_KEY
                ? 'configured'
                : 'missing'
        }`
    );

    console.log(
        `Firebase Admin: ${
            admin.apps.length
                ? 'initialized'
                : 'not initialized'
        }`
    );

    console.log(`From: ${EMAIL_FROM}`);
});
