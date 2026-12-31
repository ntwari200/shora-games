'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSettlementWalletUpdate } = require('./game-settlement-wallet');

const entry = {
    idempotencyKey: 'game:flappy:round_1:user-1:prize',
    entryId: 17,
    amount: 350,
    entryType: 'prize',
    gameId: 'flappy',
    roundId: 'round_1'
};

test('credits testing balance and writes receipt in the same user update', () => {
    const result = buildSettlementWalletUpdate({ balance: 1000 }, entry);
    assert.equal(result.status, 'applied');
    assert.equal(result.user.balance, 1350);
    assert.equal(result.receipt.entryId, '17');
    assert.equal(result.receipt.currency, 'TEST_CREDIT');
});

test('retries with the same ledger receipt never credit twice', () => {
    const first = buildSettlementWalletUpdate({ balance: 1000 }, entry);
    const retry = buildSettlementWalletUpdate(first.user, entry);
    assert.equal(retry.status, 'already-applied');
    assert.equal(retry.user.balance, 1350);
});

test('rejects a receipt collision with a different ledger entry', () => {
    const first = buildSettlementWalletUpdate({ balance: 1000 }, entry);
    const collision = buildSettlementWalletUpdate(first.user, { ...entry, entryId: 18 });
    assert.equal(collision.status, 'receipt-conflict');
    assert.equal(first.user.balance, 1350);
});

test('does not mutate missing or invalid wallet balances', () => {
    assert.equal(buildSettlementWalletUpdate(null, entry).status, 'missing-user');
    assert.equal(buildSettlementWalletUpdate({ balance: -1 }, entry).status, 'invalid-balance');
    assert.equal(buildSettlementWalletUpdate({ balance: Number.MAX_SAFE_INTEGER }, entry).status, 'invalid-balance');
});

test('rejects unsupported ledger types and invalid amounts', () => {
    assert.throws(() => buildSettlementWalletUpdate({ balance: 1 }, { ...entry, amount: 0 }), /Invalid game settlement/);
    assert.throws(() => buildSettlementWalletUpdate({ balance: 1 }, { ...entry, entryType: 'platform_fee' }), /Invalid game settlement/);
});
