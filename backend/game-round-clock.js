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

function resolveGameRound({ gameId, game, now = Date.now(), legacyIdCutoverAt = null }) {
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

    if (pendingActive) {
        // Admin changes start a fresh, immutable schedule at their effective boundary.
        const elapsed = nowMs - effectiveAt;
        roundNumber = Math.floor(elapsed / durationMs) + 1;
        roundStartMs = effectiveAt + (roundNumber - 1) * durationMs;
    } else if (hasCutover && nowMs < cutoverMs) {
        // Before rollout, retain the old Kigali-day schedule so active players
        // continue using the exact legacy round ID until the approved cutover.
        const dayStartMs = kigaliMidnightUtc(nowMs);
        const index = Math.floor((nowMs - dayStartMs) / durationMs);
        roundNumber = index + 1;
        roundStartMs = dayStartMs + index * durationMs;
        preserveLegacyId = roundStartMs < cutoverMs;
    } else {
        // After cutover (or in isolated tests without a cutover), rounds run
        // continuously. No midnight cap and no daily round-number reset.
        const anchorMs = hasCutover ? cutoverMs : CONTINUOUS_SCHEDULE_EPOCH_MS;
        const elapsed = nowMs - anchorMs;
        roundNumber = Math.floor(elapsed / durationMs) + 1;
        roundStartMs = anchorMs + (roundNumber - 1) * durationMs;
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

module.exports = { resolveGameRound, TIME_ZONE };
