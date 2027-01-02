'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveGameRound, TIME_ZONE } = require('./game-round-clock');

test('uses the explicit Kigali timezone and stable continuous schedule', () => {
    const round = resolveGameRound({
        gameId: 'flappybird',
        game: { roundSettings: { duration: 15 } },
        now: Date.parse('2026-12-31T00:07:00.000Z') // 02:07 Kigali
    });

    assert.equal(TIME_ZONE, 'Africa/Kigali');
    assert.equal(round.roundId, 'round_flappybird_1798675200000');
    assert.equal(round.startTime, '2026-12-31T00:00:00.000Z');
    assert.equal(round.endTime, '2026-12-31T00:15:00.000Z');
    assert.equal(round.status, 'open');
});

test('rounds continue across Kigali midnight without resetting or shortening', () => {
    const game = { roundSettings: { duration: 7 } };
    const beforeMidnight = resolveGameRound({
        gameId: 'g7', game, now: Date.parse('2026-12-31T21:59:00.000Z')
    });
    const atMidnight = resolveGameRound({
        gameId: 'g7', game, now: Date.parse('2026-12-31T22:00:00.000Z')
    });
    const afterBoundary = resolveGameRound({
        gameId: 'g7', game, now: Date.parse('2026-12-31T22:02:00.000Z')
    });

    assert.equal(beforeMidnight.roundId, atMidnight.roundId);
    assert.equal(beforeMidnight.startTime, '2026-12-31T21:55:00.000Z');
    assert.equal(beforeMidnight.endTime, '2026-12-31T22:02:00.000Z');
    assert.equal(Date.parse(beforeMidnight.endTime) - Date.parse(beforeMidnight.startTime), 7 * 60 * 1000);
    assert.notEqual(atMidnight.roundId, afterBoundary.roundId);
    assert.equal(afterBoundary.startTime, '2026-12-31T22:02:00.000Z');
});

test('round numbering remains continuous across midnight', () => {
    const game = { roundSettings: { duration: 60 } };
    const before = resolveGameRound({
        gameId: 'flappybird', game, now: Date.parse('2026-12-31T21:59:00.000Z')
    });
    const after = resolveGameRound({
        gameId: 'flappybird', game, now: Date.parse('2026-12-31T22:01:00.000Z')
    });

    assert.equal(after.roundNumber, before.roundNumber + 1);
    assert.notEqual(before.roundId, after.roundId);
    assert.match(after.roundId, /^round_flappybird_\d+$/);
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

test('preserves the active legacy round, then anchors continuous rounds at cutover', () => {
    const game = { roundSettings: { duration: 15 } };
    const cutover = '2026-12-31T00:15:00.000Z';

    const activeLegacy = resolveGameRound({
        gameId: 'flappybird', game, legacyIdCutoverAt: cutover,
        now: Date.parse('2026-12-31T00:07:00.000Z')
    });
    const atCutover = resolveGameRound({
        gameId: 'flappybird', game, legacyIdCutoverAt: cutover,
        now: Date.parse('2026-12-31T00:15:00.000Z')
    });
    const next = resolveGameRound({
        gameId: 'flappybird', game, legacyIdCutoverAt: cutover,
        now: Date.parse('2026-12-31T00:30:00.000Z')
    });

    assert.equal(activeLegacy.roundId, 'round_9');
    assert.equal(activeLegacy.endTime, cutover);
    assert.equal(atCutover.roundId, 'round_flappybird_1798676100000');
    assert.equal(atCutover.startTime, cutover);
    assert.equal(next.roundNumber, 2);
    assert.equal(next.startTime, '2026-12-31T00:30:00.000Z');
});

test('clamps durations above the admin maximum to sixty minutes', () => {
    const tooLong = resolveGameRound({
        gameId: 'g1', game: { roundSettings: { duration: 120 } },
        now: Date.parse('2026-12-31T00:02:00.000Z')
    });

    assert.equal(tooLong.settings.duration, 60);
    assert.equal(Date.parse(tooLong.endTime) - Date.parse(tooLong.startTime), 60 * 60 * 1000);
});


test('resolves the active legacy Kigali round for a per-game cutover bootstrap', () => {
    const legacy = require('./game-round-clock').resolveLegacyGameRound({
        gameId: 'flappybird',
        game: { roundSettings: { duration: 15 } },
        now: Date.parse('2027-01-02T00:07:00.000Z')
    });
    assert.equal(legacy.roundId, 'round_9');
    assert.equal(legacy.startTime, '2027-01-02T00:00:00.000Z');
    assert.equal(legacy.endTime, '2027-01-02T00:15:00.000Z');
});

test('holds the game in a persisted settlement break and starts the next round at its anchor', () => {
    const game = { roundSettings: { duration: 5 } };
    const scheduleState = {
        scheduleAnchorAt: '2027-01-02T10:05:10.000Z',
        nextRoundNumber: 2,
        breakUntil: '2027-01-02T10:05:10.000Z',
        previousRound: {
            roundId: 'round_flappybird_1798884000000',
            roundNumber: 1,
            startTime: '2027-01-02T10:00:00.000Z'
        }
    };
    const duringBreak = resolveGameRound({
        gameId: 'flappybird', game, now: Date.parse('2027-01-02T10:05:05.000Z'),
        legacyIdCutoverAt: '2027-01-02T10:00:00.000Z', scheduleState
    });
    const next = resolveGameRound({
        gameId: 'flappybird', game, now: Date.parse('2027-01-02T10:05:10.000Z'),
        legacyIdCutoverAt: '2027-01-02T10:00:00.000Z', scheduleState
    });
    assert.equal(duringBreak.status, 'break');
    assert.equal(duringBreak.isOpen, false);
    assert.equal(duringBreak.endTime, '2027-01-02T10:05:10.000Z');
    assert.equal(next.roundNumber, 2);
    assert.equal(next.startTime, '2027-01-02T10:05:10.000Z');
});


test('pending admin settings wait for the persisted settlement break before activation', () => {
    const game = {
        roundSettings: { duration: 15 },
        pendingRoundSettings: { duration: 30, effectiveAt: '2027-01-02T10:05:00.000Z' },
        pendingPrizeDistribution: { distributionModel: 'winner' }
    };
    const scheduleState = {
        scheduleAnchorAt: '2027-01-02T10:05:10.000Z',
        nextRoundNumber: 2,
        breakUntil: '2027-01-02T10:05:10.000Z',
        previousRound: {
            roundId: 'round_flappybird_1798884000000',
            roundNumber: 1,
            startTime: '2027-01-02T10:00:00.000Z'
        }
    };
    const duringBreak = resolveGameRound({
        gameId: 'flappybird', game, now: Date.parse('2027-01-02T10:05:05.000Z'),
        legacyIdCutoverAt: '2027-01-02T10:00:00.000Z', scheduleState
    });
    const next = resolveGameRound({
        gameId: 'flappybird', game, now: Date.parse('2027-01-02T10:05:10.000Z'),
        legacyIdCutoverAt: '2027-01-02T10:00:00.000Z', scheduleState
    });
    assert.equal(duringBreak.status, 'break');
    assert.equal(duringBreak.settingsSource, 'pending');
    assert.equal(next.settings.duration, 30);
    assert.equal(next.roundNumber, 2);
    assert.equal(next.startTime, '2027-01-02T10:05:10.000Z');
    assert.equal(next.prizeDistribution.distributionModel, 'winner');
});
