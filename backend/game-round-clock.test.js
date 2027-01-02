'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveGameRound, TIME_ZONE } = require('./game-round-clock');

test('uses the explicit Kigali timezone for the daily schedule', () => {
    const round = resolveGameRound({
        gameId: 'flappybird',
        game: { roundSettings: { duration: 15 } },
        now: Date.parse('2026-12-31T00:07:00.000Z') // 02:07 Kigali
    });

    assert.equal(TIME_ZONE, 'Africa/Kigali');
    assert.equal(round.roundId, 'round_flappybird_1798675200000');
    assert.equal(round.startTime, '2026-12-31T00:00:00.000Z');
    assert.equal(round.endTime, '2026-12-31T00:15:00.000Z');
    assert.equal(round.roundNumber, 9);
    assert.equal(round.status, 'open');
});

test('creates a new unique round ID after Kigali midnight', () => {
    const before = resolveGameRound({
        gameId: 'flappybird',
        game: { roundSettings: { duration: 60 } },
        now: Date.parse('2026-12-31T21:59:00.000Z')
    });
    const after = resolveGameRound({
        gameId: 'flappybird',
        game: { roundSettings: { duration: 60 } },
        now: Date.parse('2026-12-31T22:01:00.000Z')
    });

    assert.notEqual(before.roundId, after.roundId);
    assert.equal(before.startTime, '2026-12-31T21:00:00.000Z');
    assert.equal(after.startTime, '2026-12-31T22:00:00.000Z');
    assert.match(after.roundId, /^round_flappybird_\d+$/);
});

test('caps a non-divisor daily duration at Kigali midnight', () => {
    const beforeMidnight = resolveGameRound({
        gameId: 'g7',
        game: { roundSettings: { duration: 7 } },
        now: Date.parse('2026-12-31T21:59:00.000Z') // 23:59 Kigali
    });
    const atMidnight = resolveGameRound({
        gameId: 'g7',
        game: { roundSettings: { duration: 7 } },
        now: Date.parse('2026-12-31T22:00:00.000Z') // 00:00 Kigali next day
    });

    assert.equal(beforeMidnight.endTime, '2026-12-31T22:00:00.000Z');
    assert.equal(Date.parse(beforeMidnight.endTime) - Date.parse(beforeMidnight.startTime), 5 * 60 * 1000);
    assert.equal(atMidnight.startTime, '2026-12-31T22:00:00.000Z');
    assert.notEqual(beforeMidnight.roundId, atMidnight.roundId);
});

test('uses pending settings exactly at effectiveAt and anchors the new schedule there', () => {
    const game = {
        roundSettings: { duration: 15, entryFee: 100 },
        pendingRoundSettings: {
            duration: 30, entryFee: 200,
            effectiveAt: '2026-12-31T10:07:00.000Z'
        },
        prizeDistribution: { distributionModel: 'top3' },
        pendingPrizeDistribution: { distributionModel: 'winner' }
    };

    const before = resolveGameRound({
        gameId: 'flappybird', game,
        now: Date.parse('2026-12-31T10:06:59.999Z')
    });
    const at = resolveGameRound({
        gameId: 'flappybird', game,
        now: Date.parse('2026-12-31T10:07:00.000Z')
    });
    const next = resolveGameRound({
        gameId: 'flappybird', game,
        now: Date.parse('2026-12-31T10:37:00.000Z')
    });

    assert.equal(before.settingsSource, 'current');
    assert.equal(before.settings.entryFee, 100);
    assert.equal(at.settingsSource, 'pending');
    assert.equal(at.settings.entryFee, 200);
    assert.equal(at.roundNumber, 1);
    assert.equal(at.startTime, '2026-12-31T10:07:00.000Z');
    assert.equal(at.prizeDistribution.distributionModel, 'winner');
    assert.equal(next.roundNumber, 2);
    assert.equal(next.startTime, '2026-12-31T10:37:00.000Z');
});

test('round status changes at the exact end boundary', () => {
    const game = { roundSettings: { duration: 15 } };
    const beforeEnd = resolveGameRound({
        gameId: 'g1', game, now: Date.parse('2026-12-31T00:14:59.999Z')
    });
    const atEnd = resolveGameRound({
        gameId: 'g1', game, now: Date.parse('2026-12-31T00:15:00.000Z')
    });

    assert.equal(beforeEnd.status, 'open');
    assert.equal(atEnd.status, 'open');
    assert.notEqual(beforeEnd.roundId, atEnd.roundId);
    assert.equal(atEnd.startTime, '2026-12-31T00:15:00.000Z');
});

test('uses game ID in every round ID and rejects invalid identity/time', () => {
    const game = { roundSettings: { duration: 15 } };
    const a = resolveGameRound({ gameId: 'a', game, now: 1798675620000 });
    const b = resolveGameRound({ gameId: 'b', game, now: 1798675620000 });

    assert.notEqual(a.roundId, b.roundId);
    assert.throws(() => resolveGameRound({ gameId: '', game, now: 0 }), /gameId/);
    assert.throws(() => resolveGameRound({ gameId: 'a', game, now: 'bad' }), /timestamp/);
});

test('clamps unsafe short durations to five minutes and defaults missing duration', () => {
    const tooShort = resolveGameRound({
        gameId: 'g1', game: { roundSettings: { duration: 1 } },
        now: Date.parse('2026-12-31T00:02:00.000Z')
    });
    const missing = resolveGameRound({
        gameId: 'g1', game: { roundSettings: {} },
        now: Date.parse('2026-12-31T00:02:00.000Z')
    });

    assert.equal(Date.parse(tooShort.endTime) - Date.parse(tooShort.startTime), 300000);
    assert.equal(Date.parse(missing.endTime) - Date.parse(missing.startTime), 900000);
});

test('preserves the in-progress legacy round only until its end at rollout cutover', () => {
    const game = { roundSettings: { duration: 15 } };
    const cutover = '2026-12-31T00:07:00.000Z';

    const activeLegacy = resolveGameRound({
        gameId: 'flappybird', game, legacyIdCutoverAt: cutover,
        now: Date.parse('2026-12-31T00:07:00.000Z')
    });
    const nextCanonical = resolveGameRound({
        gameId: 'flappybird', game, legacyIdCutoverAt: cutover,
        now: Date.parse('2026-12-31T00:15:00.000Z')
    });

    assert.equal(activeLegacy.roundId, 'round_9');
    assert.equal(nextCanonical.roundId, 'round_flappybird_1798676100000');
});
