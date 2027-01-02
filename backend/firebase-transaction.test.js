'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { transactionValueOrSnapshot } = require('./firebase-transaction');

test('uses the primed server snapshot for Firebase initial null callback', () => {
    const wallet = { balance: 1900, gameJoinReceipts: { round1: { entryFee: 100 } } };
    assert.equal(transactionValueOrSnapshot(null, wallet), wallet);
});

test('uses transaction current value after Firebase has loaded it', () => {
    const cached = { balance: 1900 };
    const current = { balance: 1800, updatedAt: 'newer-server-state' };
    assert.equal(transactionValueOrSnapshot(current, cached), current);
});

test('does not invent a value when both current and snapshot are missing', () => {
    assert.equal(transactionValueOrSnapshot(null, null), null);
});
