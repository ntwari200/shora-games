'use strict';

const TIME_ZONE = 'Africa/Kigali';
const KIGALI_UTC_OFFSET_MS = 2 * 60 * 60 * 1000;
// Stable historical Kigali-midnight anchor. With no rollout cutover configured,
// this keeps intervals continuous instead of restarting the schedule every day.
const CONTINUOUS_SCHEDULE_EPOCH_MS = Date.UTC(1970, 0, 1) - KIGALI_UTC_OFFSET_MS;
const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit'
});

function positiveDuration(value) {
    const duration = Number(value);
    if (!Number.isFinite(duration)) return 15;
    return Math.max(5, Math.min(60, duration));
}

function kigaliMidnightUtc(nowMs) {
    const parts = Object.fromEntries(
        formatter.formatToParts(new Date(nowMs))
            .filter(part => part.type !== 'literal')
            .map(part => [part.type, Number(part.value)])
    );
    return Date.UTC(parts.year, parts.month - 1, parts.day) - KIGALI_UTC_OFFSET_MS;
}

function resolveLegacyGameRound({ gameId, game, now = Date.now() }) {
    if (typeof gameId !== 'string' || !gameId.trim()) throw new TypeError('gameId is required');
    if (!game || typeof game !== 'object') throw new TypeError('game settings are required');
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    if (!Number.isFinite(nowMs)) throw new TypeError('now must be a valid timestamp');
    const durationMinutes = positiveDuration(game.roundSettings?.duration);
    const durationMs = durationMinutes * 60_000;
    const dayStartMs = kigaliMidnightUtc(nowMs);
    const index = Math.floor((nowMs - dayStartMs) / durationMs);
    const roundStartMs = dayStartMs + index * durationMs;
    return Object.freeze({ gameId, roundId: `round_${index + 1}`, roundNumber: index + 1,
        startTime: new Date(roundStartMs).toISOString(), endTime: new Date(roundStartMs + durationMs).toISOString(),
        startTimeMs: roundStartMs, endTimeMs: roundStartMs + durationMs, durationMinutes });
}

function resolveGameRound({ gameId, game, now = Date.now(), legacyIdCutoverAt = null, scheduleState = null }) {
    if (typeof gameId !== 'string' || !gameId.trim()) {
        throw new TypeError('gameId is required');
    }
    if (!game || typeof game !== 'object') {
        throw new TypeError('game settings are required');
    }

    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    if (!Number.isFinite(nowMs)) throw new TypeError('now must be a valid timestamp');

    const base = game.roundSettings || {};
    const pending = game.pendingRoundSettings;
    const effectiveAt = pending?.effectiveAt ? Date.parse(pending.effectiveAt) : NaN;
    const pendingActive = Number.isFinite(effectiveAt) && nowMs >= effectiveAt;
    const sourceSettings = pendingActive ? pending : base;
    const durationMinutes = positiveDuration(sourceSettings.duration);
    const settings = { ...sourceSettings, duration: durationMinutes };
    const durationMs = durationMinutes * 60_000;

    const cutoverMs = legacyIdCutoverAt === null ? NaN : Date.parse(legacyIdCutoverAt);
    const hasCutover = Number.isFinite(cutoverMs);
    let roundStartMs;
    let roundNumber;
    let preserveLegacyId = false;

    const stateAnchorMs = scheduleState?.scheduleAnchorAt ? Date.parse(scheduleState.scheduleAnchorAt) : NaN;
    const breakUntilMs = scheduleState?.breakUntil ? Date.parse(scheduleState.breakUntil) : NaN;
    if (Number.isFinite(breakUntilMs) && nowMs < breakUntilMs && scheduleState?.previousRound) {
        const previous = scheduleState.previousRound;
        return Object.freeze({
            gameId, roundId: previous.roundId, roundNumber: Number(previous.roundNumber || 0),
            timeZone: TIME_ZONE, startTime: previous.startTime, endTime: new Date(breakUntilMs).toISOString(),
            startTimeMs: Date.parse(previous.startTime), endTimeMs: breakUntilMs,
            nextStartTime: new Date(breakUntilMs).toISOString(), status: 'break', isOpen: false, isEnded: true,
            settings: Object.freeze({ ...settings }), prizeDistribution: Object.freeze({
                ...(pendingActive && game.pendingPrizeDistribution ? game.pendingPrizeDistribution : (game.prizeDistribution || {}))
            }), settingsSource: pendingActive ? 'pending' : 'current'
        });
    }

    if (pendingActive) {
        // The saved settings take effect at the next actual round start. If
        // settlement inserted a break, its durable anchor wins over effectiveAt.
        const usePersistedAnchor = Number.isFinite(stateAnchorMs) && stateAnchorMs > effectiveAt;
        const anchorMs = usePersistedAnchor ? stateAnchorMs : effectiveAt;
        const anchorRound = usePersistedAnchor && Number(scheduleState?.nextRoundNumber) > 0
            ? Number(scheduleState.nextRoundNumber) : 1;
        const elapsed = nowMs - anchorMs;
        const offset = Math.floor(elapsed / durationMs);
        roundNumber = anchorRound + offset;
        roundStartMs = anchorMs + offset * durationMs;
    } else if (hasCutover && nowMs < cutoverMs) {
        // Before rollout, retain the old Kigali-day schedule so active players
        // continue using the exact legacy round ID until the approved cutover.
        const dayStartMs = kigaliMidnightUtc(nowMs);
        const index = Math.floor((nowMs - dayStartMs) / durationMs);
        roundNumber = index + 1;
        roundStartMs = dayStartMs + index * durationMs;
        preserveLegacyId = roundStartMs < cutoverMs;
    } else {
        // A durable per-game state may move the next round anchor forward after
        // settlement, including a configured 5/10-second break.
        const anchorMs = Number.isFinite(stateAnchorMs) ? stateAnchorMs : (hasCutover ? cutoverMs : CONTINUOUS_SCHEDULE_EPOCH_MS);
        const anchorRound = Number.isSafeInteger(Number(scheduleState?.nextRoundNumber)) && Number(scheduleState?.nextRoundNumber) > 0
            ? Number(scheduleState.nextRoundNumber) : 1;
        const elapsed = nowMs - anchorMs;
        const offset = Math.floor(elapsed / durationMs);
        roundNumber = anchorRound + offset;
        roundStartMs = anchorMs + offset * durationMs;
    }

    const roundEndMs = roundStartMs + durationMs;
    const status = nowMs >= roundStartMs && nowMs < roundEndMs ? 'open' : 'ended';
    const roundId = preserveLegacyId ? `round_${roundNumber}` : `round_${gameId}_${roundStartMs}`;

    return Object.freeze({
        gameId,
        roundId,
        roundNumber,
        timeZone: TIME_ZONE,
        startTime: new Date(roundStartMs).toISOString(),
        endTime: new Date(roundEndMs).toISOString(),
        startTimeMs: roundStartMs,
        endTimeMs: roundEndMs,
        status,
        isOpen: status === 'open',
        isEnded: status === 'ended',
        settings: Object.freeze({ ...settings }),
        prizeDistribution: Object.freeze({
            ...(pendingActive && game.pendingPrizeDistribution
                ? game.pendingPrizeDistribution
                : (game.prizeDistribution || {}))
        }),
        settingsSource: pendingActive ? 'pending' : 'current'
    });
}

module.exports = { resolveGameRound, resolveLegacyGameRound, TIME_ZONE };
