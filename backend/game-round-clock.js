'use strict';

const TIME_ZONE = 'Africa/Kigali';
const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit'
});

function positiveDuration(value) {
    const duration = Number(value);
    if (!Number.isFinite(duration)) return 15;
    return Math.max(5, Math.min(1440, duration));
}

function kigaliMidnightUtc(nowMs) {
    const parts = Object.fromEntries(
        formatter.formatToParts(new Date(nowMs))
            .filter(part => part.type !== 'literal')
            .map(part => [part.type, Number(part.value)])
    );

    // Kigali is UTC+02:00 and does not observe daylight saving time.
    return Date.UTC(parts.year, parts.month - 1, parts.day) - 2 * 60 * 60 * 1000;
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
    const settings = pendingActive ? pending : base;
    const durationMinutes = positiveDuration(settings.duration);
    const durationMs = durationMinutes * 60_000;

    let roundStartMs;
    let roundNumber;
    if (pendingActive) {
        const elapsed = nowMs - effectiveAt;
        roundNumber = Math.floor(elapsed / durationMs) + 1;
        roundStartMs = effectiveAt + (roundNumber - 1) * durationMs;
    } else {
        const dayStartMs = kigaliMidnightUtc(nowMs);
        const elapsed = nowMs - dayStartMs;
        const index = Math.floor(elapsed / durationMs);
        roundNumber = index + 1;
        roundStartMs = dayStartMs + index * durationMs;
    }

    const roundEndMs = roundStartMs + durationMs;
    const status = nowMs >= roundStartMs && nowMs < roundEndMs ? 'open' : 'ended';
    const cutoverMs = legacyIdCutoverAt === null ? NaN : Date.parse(legacyIdCutoverAt);
    // Keep the currently active legacy daily round ID during a controlled rollout.
    // The first round whose start is at/after cutover receives the canonical unique ID.
    const preserveLegacyId = !pendingActive && Number.isFinite(cutoverMs) && roundStartMs < cutoverMs;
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
        scoreConfig: Object.freeze({
            ...(pendingActive && game.pendingScoreConfig
                ? game.pendingScoreConfig
                : (game.scoreConfig || {
                    schemaVersion: 1, metricKey: 'score', label: 'Score',
                    unit: 'points', valueType: 'integer', rankingDirection: 'higher_wins'
                }))
        }),
        playModes: Object.freeze({ demo: game.playModes?.demo !== false, competition: game.playModes?.competition !== false }),
        settingsSource: pendingActive ? 'pending' : 'current'
    });
}

module.exports = { resolveGameRound, TIME_ZONE };
