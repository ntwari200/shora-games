'use strict';

async function ensurePlayerWalletProfile(profileRef, authUser, body = {}) {
    if (!profileRef || typeof profileRef.transaction !== 'function') {
        throw new TypeError('A Firebase player profile reference is required');
    }
    if (!authUser || typeof authUser.uid !== 'string' || !authUser.uid) {
        throw new TypeError('An authenticated Firebase user is required');
    }

    const requestedUsername = typeof body.username === 'string' ? body.username.trim().slice(0, 40) : '';
    const requestedPhone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 20) : '';
    if (requestedPhone && !/^\\+2507\\d{8}$/.test(requestedPhone)) {
        throw new TypeError('The phone number format is invalid');
    }

    const email = typeof authUser.email === 'string' ? authUser.email.toLowerCase() : '';
    const phone = requestedPhone || (typeof authUser.phone_number === 'string' ? authUser.phone_number : '');
    const fallbackName = email ? email.split('@')[0] : (phone ? 'Player ' + phone.slice(-4) : 'Player');
    const initialProfile = {
        uid: authUser.uid,
        username: (requestedUsername || authUser.name || fallbackName).slice(0, 40),
        email,
        phone,
        verified: authUser.email_verified === true,
        balance: 10000,
        currency: 'TEST_CREDIT',
        totalWinnings: 0,
        gamesPlayed: 0,
        createdAt: new Date().toISOString(),
        status: 'active'
    };

    const transaction = await profileRef.transaction(current => {
        // Existing wallets are immutable here: never reset or overwrite their balance.
        if (current !== null) return;
        return initialProfile;
    }, undefined, false);

    const profile = transaction && transaction.snapshot ? transaction.snapshot.val() : null;
    if (!profile || typeof profile !== 'object') {
        throw new Error('Firebase did not confirm the player wallet profile');
    }

    return { profile, created: transaction.committed === true };
}

module.exports = { ensurePlayerWalletProfile };
