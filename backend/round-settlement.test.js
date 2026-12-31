const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateRoundSettlement, dynamicDistribution } = require('./round-settlement');

const players = [
  { uid: 'a', hasPlayed: true, score: 100 },
  { uid: 'b', hasPlayed: true, score: 80 },
  { uid: 'c', hasPlayed: true, score: 60 },
  { uid: 'd', hasPlayed: true, score: 40 }
];

test('dynamic model follows the admin preview tiers using actual valid players', () => {
  assert.deepEqual(dynamicDistribution(3), [70, 30]);
  assert.deepEqual(dynamicDistribution(4), [60, 25, 15]);
  assert.deepEqual(dynamicDistribution(8), [50, 25, 15, 10]);
});

test('refunds all joined players when zero or one valid scores exist', () => {
  for (const participants of [
    [{ uid: 'a' }, { uid: 'b' }],
    [{ uid: 'a', hasPlayed: true, score: 12 }, { uid: 'b' }]
  ]) {
    const result = calculateRoundSettlement({ entryFee: 100, platformFeePercent: 10, participants });
    assert.equal(result.platformFee, 0);
    assert.deepEqual(result.payouts.map(p => p.refund), [100, 100]);
  }
});

test('two-way tie for first shares first and second place amounts equally', () => {
  const result = calculateRoundSettlement({
    entryFee: 100, platformFeePercent: 0, distributionModel: 'top3',
    participationBonus: false,
    participants: [
      { uid: 'a', hasPlayed: true, score: 50 },
      { uid: 'b', hasPlayed: true, score: 50 },
      { uid: 'c', hasPlayed: true, score: 40 }
    ]
  });
  const a = result.payouts.find(p => p.uid === 'a');
  const b = result.payouts.find(p => p.uid === 'b');
  const c = result.payouts.find(p => p.uid === 'c');
  assert.equal(a.rank, 1);
  assert.equal(b.rank, 1);
  assert.equal(a.prize + b.prize, 255);
  assert.equal(Math.abs(a.prize - b.prize), 1);
  assert.equal(c.rank, 3);
});

test('participation bonus follows admin toggle and is paid only outside prize ranks', () => {
  const base = {
    entryFee: 100, platformFeePercent: 0, distributionModel: 'winner',
    participants: players
  };
  const enabled = calculateRoundSettlement({ ...base, participationBonus: true, participationBonusCap: 50 });
  const disabled = calculateRoundSettlement({ ...base, participationBonus: false });
  assert.equal(enabled.participationBonusPerPlayer, 7);
  assert.equal(enabled.participationBonusTotal, 21);
  assert.equal(disabled.participationBonusTotal, 0);
  assert.ok(enabled.totalCredited <= enabled.totalCollected);
});

test('no-show is not refunded when at least two players have valid scores', () => {
  const result = calculateRoundSettlement({
    entryFee: 100, platformFeePercent: 10, distributionModel: 'winner',
    participationBonus: false,
    participants: [
      { uid: 'a', hasPlayed: true, score: 10 },
      { uid: 'b', hasPlayed: true, score: 9 },
      { uid: 'c', hasPlayed: false }
    ]
  });
  assert.equal(result.payouts.find(p => p.uid === 'c').refund, 0);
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
