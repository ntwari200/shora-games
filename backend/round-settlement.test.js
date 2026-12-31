const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateRoundSettlement } = require('./round-settlement');

test('refunds every joined player when nobody has a valid score', () => {
    const result = calculateRoundSettlement({
        entryFee: 100, platformFeePercent: 10,
        participants: [{ uid: 'a' }, { uid: 'b', hasPlayed: false }]
    });
    assert.equal(result.outcome, 'no-valid-scores-refund');
    assert.deepEqual(result.payouts.map(row => row.refund), [100, 100]);
    assert.equal(result.totalCollected, 200);
});

test('refunds every joined player when exactly one player records a valid score', () => {
    const result = calculateRoundSettlement({
        entryFee: 100, platformFeePercent: 10,
        participants: [{ uid: 'a', hasPlayed: true, score: 9 }, { uid: 'b' }]
    });
    assert.equal(result.outcome, 'single-player-refund');
    assert.deepEqual(result.payouts.map(row => row.refund), [100, 100]);
});

test('shares combined tied rank prizes equally and skips occupied positions', () => {
    const result = calculateRoundSettlement({
        entryFee: 100, platformFeePercent: 0, distributionModel: 'top3',
        participationBonus: false,
        participants: [
            { uid: 'a', hasPlayed: true, score: 50 },
            { uid: 'b', hasPlayed: true, score: 50 },
            { uid: 'c', hasPlayed: true, score: 40 }
        ]
    });
    const a = result.payouts.find(row => row.uid === 'a');
    const b = result.payouts.find(row => row.uid === 'b');
    const c = result.payouts.find(row => row.uid === 'c');
    assert.equal(a.rank, 1);
    assert.equal(b.rank, 1);
    assert.equal(a.prize, 128);
    assert.equal(b.prize, 127);
    assert.equal(c.rank, 3);
    assert.equal(a.prize + b.prize, 255);
});

test('participation bonus is controlled by the saved admin setting and capped', () => {
    const base = {
        entryFee: 100, platformFeePercent: 0, distributionModel: 'winner',
        participants: [
            { uid: 'a', hasPlayed: true, score: 10 },
            { uid: 'b', hasPlayed: true, score: 9 }
        ]
    };
    const enabled = calculateRoundSettlement({ ...base, participationBonus: true, participationBonusCap: 50 });
    const disabled = calculateRoundSettlement({ ...base, participationBonus: false });
    assert.equal(enabled.participationBonusTotal, 100);
    assert.equal(disabled.participationBonusTotal, 0);
    assert.ok(enabled.payouts.reduce((sum, row) => sum + row.prize + row.participationBonus + row.refund, 0) <= enabled.totalCollected);
});

test('rejects duplicate users and invalid scores', () => {
    assert.throws(() => calculateRoundSettlement({
        entryFee: 1, platformFeePercent: 0,
        participants: [{ uid: 'a' }, { uid: 'a' }]
    }), /Duplicate participant/);
    assert.throws(() => calculateRoundSettlement({
        entryFee: 1, platformFeePercent: 0,
        participants: [{ uid: 'a', hasPlayed: true, score: -1 }]
    }), /non-negative/);
});
