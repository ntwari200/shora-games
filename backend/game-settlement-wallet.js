'use strict';

const ALLOWED_TYPES = new Set(['prize', 'participation_bonus', 'refund']);

function buildSettlementWalletUpdate(current, entry) {
    if (!current || typeof current !== 'object') return { status: 'missing-user' };
    const { idempotencyKey, amount, entryType, gameId, roundId, entryId } = entry || {};
    if (typeof idempotencyKey !== 'string' || !idempotencyKey ||
        !Number.isSafeInteger(amount) || amount <= 0 ||
        !ALLOWED_TYPES.has(entryType) || entryId === undefined || entryId === null) {
        throw new TypeError('Invalid game settlement wallet entry');
    }
    const receipts = current.gameSettlementReceipts || {};
    const existing = receipts[idempotencyKey];
    if (existing) {
        if (String(existing.entryId) !== String(entryId)) return { status: 'receipt-conflict' };
        return { status: 'already-applied', user: current, receipt: existing };
    }
    const balance = Number(current.balance);
    if (!Number.isSafeInteger(balance) || balance < 0 || !Number.isSafeInteger(balance + amount)) {
        return { status: 'invalid-balance' };
    }
    const receipt = {
        entryId: String(entryId),
        idempotencyKey,
        gameId,
        roundId,
        entryType,
        amount,
        currency: 'TEST_CREDIT',
        appliedAt: new Date().toISOString()
    };
    return {
        status: 'applied',
        receipt,
        user: {
            ...current,
            balance: balance + amount,
            gameSettlementReceipts: { ...receipts, [idempotencyKey]: receipt }
        }
    };
}

module.exports = { buildSettlementWalletUpdate };
