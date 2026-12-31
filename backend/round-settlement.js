/**
 * Pure round settlement calculator.
 *
 * This module intentionally performs no database or wallet writes. The caller
 * must persist its output inside an idempotent transaction/settlement workflow.
 */

const DEFAULT_PRIZE_SHARES = {
    winner: [100],
    top3: [60, 25, 15],
    top5: [40, 25, 15, 10, 10],
    dynamic: [60, 25, 15]
};

function toNonNegativeInteger(value, field) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0) {
        throw new TypeError(field + ' must be a non-negative safe integer');
    }
    return number;
}

function allocateByWeights(total, weights) {
    if (!weights.length || total <= 0) return weights.map(() => 0);
    const weightTotal = weights.reduce((sum, value) => sum + value, 0);
    if (weightTotal <= 0) return weights.map(() => 0);

    const exact = weights.map(weight => (total * weight) / weightTotal);
    const allocated = exact.map(Math.floor);
    let remainder = total - allocated.reduce((sum, value) => sum + value, 0);

    // Largest-remainder allocation. Stable index ordering makes reruns identical.
    const order = exact
        .map((value, index) => ({ index, fraction: value - allocated[index] }))
        .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
    for (let i = 0; i < remainder; i++) allocated[order[i].index] += 1;
    return allocated;
}

function calculateRoundSettlement(input) {
    if (!input || typeof input !== 'object') throw new TypeError('Settlement input is required');

    const entryFee = toNonNegativeInteger(input.entryFee, 'entryFee');
    const platformFeePercent = Number(input.platformFeePercent);
    if (!Number.isFinite(platformFeePercent) || platformFeePercent < 0 || platformFeePercent > 100) {
        throw new TypeError('platformFeePercent must be between 0 and 100');
    }

    const participants = Array.isArray(input.participants) ? input.participants : [];
    const seen = new Set();
    const joined = participants.map((player) => {
        if (!player || typeof player.uid !== 'string' || !player.uid.trim()) {
            throw new TypeError('Every participant requires a uid');
        }
        if (seen.has(player.uid)) throw new TypeError('Duplicate participant uid: ' + player.uid);
        seen.add(player.uid);
        const score = player.score === null || player.score === undefined
            ? null : toNonNegativeInteger(player.score, 'score');
        return {
            uid: player.uid,
            username: String(player.username || 'Player'),
            score,
            hasPlayed: player.hasPlayed === true && score !== null
        };
    });

    const validPlayers = joined.filter(player => player.hasPlayed);
    const totalCollected = entryFee * joined.length;
    if (!Number.isSafeInteger(totalCollected)) throw new RangeError('Collected entry fees exceed safe integer range');

    // Existing Shora policy: fewer than two valid players means full entry-fee refund.
    if (validPlayers.length < 2) {
        return {
            outcome: validPlayers.length === 1 ? 'single-player-refund' : 'no-valid-scores-refund',
            totalJoined: joined.length,
            totalPlayed: validPlayers.length,
            totalCollected,
            platformFee: 0,
            prizePool: 0,
            participationBonusTotal: 0,
            payouts: joined.map(player => ({
                uid: player.uid,
                username: player.username,
                score: player.score,
                rank: null,
                prize: 0,
                refund: entryFee,
                reason: 'round-refund'
            })),
            unallocatedRemainder: 0
        };
    }

    const platformFee = Math.floor((totalCollected * platformFeePercent) / 100);
    const prizePool = totalCollected - platformFee;
    const bonusEnabled = input.participationBonus === true;
    const bonusCap = toNonNegativeInteger(input.participationBonusCap ?? 50, 'participationBonusCap');
    const bonusPerPlayer = bonusEnabled ? Math.min(bonusCap, Math.floor(prizePool / validPlayers.length)) : 0;
    const participationBonusTotal = bonusPerPlayer * validPlayers.length;
    const winnerPool = prizePool - participationBonusTotal;

    const model = String(input.distributionModel || 'dynamic');
    const configuredShares = Array.isArray(input.prizeShares)
        ? input.prizeShares.map(value => Number(value))
        : (DEFAULT_PRIZE_SHARES[model] || DEFAULT_PRIZE_SHARES.dynamic);
    if (!configuredShares.length || configuredShares.some(value => !Number.isFinite(value) || value < 0)) {
        throw new TypeError('Prize shares must be a non-empty array of non-negative numbers');
    }

    const ranked = validPlayers.slice().sort((a, b) => b.score - a.score || a.uid.localeCompare(b.uid));
    const rankGroups = [];
    for (const player of ranked) {
        const last = rankGroups[rankGroups.length - 1];
        if (last && last.score === player.score) last.players.push(player);
        else rankGroups.push({ score: player.score, players: [player] });
    }

    let position = 1;
    let remainingWinnerPool = winnerPool;
    const rankPayouts = [];
    for (const group of rankGroups) {
        const occupiedWeights = [];
        for (let offset = 0; offset < group.players.length; offset++) {
            occupiedWeights.push(configuredShares[position - 1 + offset] || 0);
        }
        const combinedWeight = occupiedWeights.reduce((sum, value) => sum + value, 0);
        const allConfiguredWeight = configuredShares.reduce((sum, value) => sum + value, 0);
        const groupPrize = allConfiguredWeight > 0
            ? Math.floor((winnerPool * combinedWeight) / allConfiguredWeight)
            : 0;
        const perPlayer = allocateByWeights(groupPrize, group.players.map(() => 1));
        group.players.forEach((player, index) => {
            rankPayouts.push({
                uid: player.uid,
                username: player.username,
                score: player.score,
                rank: position,
                prize: perPlayer[index],
                refund: 0,
                participationBonus: bonusPerPlayer,
                reason: 'competition-prize'
            });
        });
        remainingWinnerPool -= groupPrize;
        position += group.players.length;
    }

    // Unawarded configured tiers remain explicitly visible; never fabricate payouts.
    const payoutByUid = new Map(rankPayouts.map(row => [row.uid, row]));
    const payouts = joined.map(player => {
        const rankedPayout = payoutByUid.get(player.uid);
        if (rankedPayout) return rankedPayout;
        return {
            uid: player.uid,
            username: player.username,
            score: player.score,
            rank: null,
            prize: 0,
            refund: 0,
            participationBonus: 0,
            reason: 'no-valid-score'
        };
    });

    return {
        outcome: 'competition',
        totalJoined: joined.length,
        totalPlayed: validPlayers.length,
        totalCollected,
        platformFee,
        prizePool,
        participationBonusTotal,
        participationBonusPerPlayer: bonusPerPlayer,
        distributionModel: model,
        tieRule: 'shared-prize',
        payouts,
        unallocatedRemainder: Math.max(0, remainingWinnerPool)
    };
}

module.exports = { calculateRoundSettlement };
