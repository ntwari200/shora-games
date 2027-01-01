'use strict';

function buildGameJoinWalletUpdate(current, join) {
    if (!current || typeof current !== 'object') {
        return { status: 'missing-user' };
    }
    const { gameId, roundId, entryFee, joinId, joinedAt } = join || {};
    if (typeof gameId !== 'string' || !gameId || typeof roundId !== 'string' || !roundId ||
        !Number.isSafeInteger(entryFee) || entryFee < 0 || joinId === undefined || joinId === null) {
        throw new TypeError('Invalid game join wallet update');
    }
    const receiptKey = gameId + '__' + roundId;
    const receipts = current.gameJoinReceipts || {};
    const existing = receipts[receiptKey];
    if (existing) {
        if (String(existing.joinId) !== String(joinId)) {
            return { status: 'receipt-conflict' };
        }
        return { status: 'already-applied', user: current, receipt: existing };
    }
    const balance = Number(current.balance);
    if (!Number.isSafeInteger(balance) || balance < entryFee) {
        return { status: 'insufficient-balance' };
    }
    const receipt = {
        gameId,
        roundId,
        entryFee,
        currency: 'TEST_CREDIT',
        joinedAt: joinedAt || new Date().toISOString(),
        joinId: String(joinId)
    };
    return {
        status: 'applied',
        receipt,
        user: {
            ...current,
            balance: balance - entryFee,
            gameJoinReceipts: { ...receipts, [receiptKey]: receipt }
        }
    };
}

module.exports = { buildGameJoinWalletUpdate };
