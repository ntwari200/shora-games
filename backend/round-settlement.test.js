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

test('all dynamic tiers match the configured admin schedule', () => {
  assert.deepEqual(dynamicDistribution(2), [70, 30]);
  assert.deepEqual(dynamicDistribution(5), [60, 25, 15]);
  assert.deepEqual(dynamicDistribution(10), [50, 25, 15, 10]);
  assert.deepEqual(dynamicDistribution(20), [40, 22, 15, 10, 8, 5]);
  assert.deepEqual(dynamicDistribution(40), [35, 20, 15, 10, 8, 6, 4, 2]);
  assert.deepEqual(dynamicDistribution(41), [30, 18, 14, 10, 8, 6, 5, 4, 3, 2]);
});

test('three-way tie shares every occupied prize position without overpaying', () => {
  const result = calculateRoundSettlement({
    entryFee: 101, platformFeePercent: 10, distributionModel: 'top3',
    participationBonus: false,
    participants: [
      { uid: 'c', hasPlayed: true, score: 99 },
      { uid: 'a', hasPlayed: true, score: 99 },
      { uid: 'b', hasPlayed: true, score: 99 },
      { uid: 'd', hasPlayed: true, score: 10 }
    ]
  });
  const tied = result.payouts.filter(p => ['a', 'b', 'c'].includes(p.uid));
  assert.ok(tied.every(p => p.rank === 1));
  assert.equal(tied.reduce((sum, p) => sum + p.prize, 0), 364);
  assert.equal(result.payouts.find(p => p.uid === 'd').rank, 4);
  assert.ok(result.totalCredited + result.platformFee <= result.totalCollected);
});

test('participation bonus is capped and total credits never exceed collected fees', () => {
  const manyPlayers = Array.from({ length: 15 }, (_, index) => ({
    uid: 'player-' + String(index).padStart(2, '0'),
    hasPlayed: true,
    score: 100 - index
  }));
  const result = calculateRoundSettlement({
    entryFee: 1, platformFeePercent: 0, distributionModel: 'winner',
    participationBonus: true, participationBonusCap: 50,
    participants: manyPlayers
  });
  assert.ok(result.payouts.every(p => p.participationBonus <= 50));
  assert.ok(result.totalCredited <= result.totalCollected);
});

test('platform fee and prize amounts use integer credits and preserve the pool invariant', () => {
  const result = calculateRoundSettlement({
    entryFee: 101, platformFeePercent: 10, distributionModel: 'top3',
    participationBonus: false,
    participants: [
      { uid: 'a', hasPlayed: true, score: 30 },
      { uid: 'b', hasPlayed: true, score: 20 },
      { uid: 'c', hasPlayed: true, score: 10 }
    ]
  });
  assert.equal(result.totalCollected, 303);
  assert.equal(result.platformFee, 30);
  assert.equal(result.prizePool, 273);
  assert.ok(result.totalCredited + result.platformFee <= result.totalCollected);
});

test('lower-score games rank the smallest score first and use that order for prizes', () => {
  const result = calculateRoundSettlement({
    entryFee: 100, platformFeePercent: 0, distributionModel: 'top3',
    participationBonus: false, rankingDirection: 'lower_wins',
    participants: [
      { uid: 'slow', hasPlayed: true, score: 90 },
      { uid: 'fast', hasPlayed: true, score: 12 },
      { uid: 'middle', hasPlayed: true, score: 40 }
    ]
  });
  assert.equal(result.rankingDirection, 'lower_wins');
  assert.equal(result.payouts.find(p => p.uid === 'fast').rank, 1);
  assert.equal(result.payouts.find(p => p.uid === 'middle').rank, 2);
  assert.equal(result.payouts.find(p => p.uid === 'slow').rank, 3);
});

test('higher-score ranking remains the default for legacy games', () => {
  const result = calculateRoundSettlement({
    entryFee: 100, platformFeePercent: 0, distributionModel: 'winner',
    participationBonus: false, participants: players.slice(0, 2)
  });
  assert.equal(result.rankingDirection, 'higher_wins');
  assert.equal(result.payouts.find(p => p.uid === 'a').rank, 1);
});

test('rejects unsupported ranking directions', () => {
  assert.throws(() => calculateRoundSettlement({
    entryFee: 1, platformFeePercent: 0, rankingDirection: 'random',
    participants: [{ uid: 'a', hasPlayed: true, score: 1 }, { uid: 'b', hasPlayed: true, score: 0 }]
  }), /rankingDirection/);
});
