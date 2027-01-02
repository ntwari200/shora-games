'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildGameJoinWalletUpdate } = require('./game-join-wallet');

const join = { gameId: 'flappy', roundId: 'round_flappy_123', entryFee: 100, joinId: '42', joinedAt: '2026-12-31T12:00:00.000Z' };

test('deducts the fee and writes its idempotency receipt in one user update', () => {
    const result = buildGameJoinWalletUpdate({ balance: 1000, username: 'Player' }, join);
    assert.equal(result.status, 'applied');
    assert.equal(result.user.balance, 900);
    assert.equal(result.receipt.joinId, '42');
    assert.equal(result.receipt.currency, 'TEST_CREDIT');
});

test('retries with the same join receipt do not deduct twice', () => {
    const first = buildGameJoinWalletUpdate({ balance: 1000 }, join);
    const retry = buildGameJoinWalletUpdate(first.user, join);
    assert.equal(retry.status, 'already-applied');
    assert.equal(retry.user.balance, 900);
});

test('rejects a receipt collision belonging to another join reservation', () => {
    const first = buildGameJoinWalletUpdate({ balance: 1000 }, join);
    const collision = buildGameJoinWalletUpdate(first.user, { ...join, joinId: '43' });
    assert.equal(collision.status, 'receipt-conflict');
    assert.equal(first.user.balance, 900);
});

test('does not change the balance when the player has insufficient testing credits', () => {
    const result = buildGameJoinWalletUpdate({ balance: 99 }, join);
    assert.equal(result.status, 'insufficient-balance');
});

test('does not accept missing users or invalid fees', () => {
    assert.equal(buildGameJoinWalletUpdate(null, join).status, 'missing-user');
    assert.throws(() => buildGameJoinWalletUpdate({ balance: 500 }, { ...join, entryFee: -1 }), /Invalid game join/);
});
