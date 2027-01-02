/**
 * Pure game-round settlement calculator.
 *
 * No database or wallet writes occur here. Production callers must persist
 * the result and ledger entries atomically with a unique gameId/roundId key.
 */

const FIXED_DISTRIBUTIONS = {
    winner: [100],
    top3: [60, 25, 15],
    top5: [40, 25, 15, 10, 10]
};

function integer(value, field) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0) {
        throw new TypeError(field + ' must be a non-negative safe integer');
    }
    return n;
}

function scoreValue(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1000000000) {
        throw new TypeError('score must be a non-negative finite number within the allowed range');
    }
    return n;
}

function dynamicDistribution(playerCount) {
    if (playerCount <= 3) return [70, 30];
    if (playerCount <= 5) return [60, 25, 15];
    if (playerCount <= 10) return [50, 25, 15, 10];
    if (playerCount <= 20) return [40, 22, 15, 10, 8, 5];
    if (playerCount <= 40) return [35, 20, 15, 10, 8, 6, 4, 2];
    return [30, 18, 14, 10, 8, 6, 5, 4, 3, 2];
}

function allocateEqually(total, count) {
    if (count <= 0) return [];
    const base = Math.floor(total / count);
    let remainder = total - base * count;
    return Array.from({ length: count }, () => base + (remainder-- > 0 ? 1 : 0));
}

function calculateRoundSettlement(input) {
    if (!input || typeof input !== 'object') throw new TypeError('Settlement input is required');

    const entryFee = integer(input.entryFee, 'entryFee');
    const platformFeePercent = Number(input.platformFeePercent);
    if (!Number.isFinite(platformFeePercent) || platformFeePercent < 0 || platformFeePercent > 100) {
        throw new TypeError('platformFeePercent must be between 0 and 100');
    }

    const source = Array.isArray(input.participants) ? input.participants : [];
    const seen = new Set();
    const joined = source.map(player => {
        if (!player || typeof player.uid !== 'string' || !player.uid.trim()) {
            throw new TypeError('Every participant requires a uid');
        }
        if (seen.has(player.uid)) throw new TypeError('Duplicate participant uid: ' + player.uid);
        seen.add(player.uid);
        const score = player.score === null || player.score === undefined
            ? null : scoreValue(player.score);
        return {
            uid: player.uid,
            username: String(player.username || 'Player'),
            score,
            hasPlayed: player.hasPlayed === true && score !== null,
            attemptStatus: String(player.attemptStatus || (player.hasPlayed === true ? 'submitted' : 'not_played')),
            completedAt: player.completedAt ? new Date(player.completedAt).getTime() : null
        };
    });

    const validPlayers = joined.filter(player => player.hasPlayed && player.attemptStatus !== 'unfinished_zero');
    const unfinishedPlayers = joined.filter(player => player.hasPlayed && player.attemptStatus === 'unfinished_zero');
    const totalCollected = entryFee * joined.length;
    if (!Number.isSafeInteger(totalCollected)) throw new RangeError('Collected entry fees exceed safe integer range');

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
                uid: player.uid, username: player.username, score: player.score,
                rank: null, prize: 0, refund: entryFee, participationBonus: 0,
                reason: 'round-refund'
            })),
            unallocatedRemainder: 0
        };
    }

    const platformFee = Math.floor(totalCollected * platformFeePercent / 100);
    const prizePool = totalCollected - platformFee;
    const model = String(input.distributionModel || 'dynamic');
    const shares = model === 'dynamic'
        ? dynamicDistribution(validPlayers.length)
        : (FIXED_DISTRIBUTIONS[model] || dynamicDistribution(validPlayers.length));

    const direction = input.rankingDirection === 'lower_wins' ? 'lower_wins' : 'higher_wins';
    const tieBreaker = input.tieBreaker === 'earlier_completion' ? 'earlier_completion' : 'shared_position';
    const compareScore = (a, b) => direction === 'lower_wins' ? a.score - b.score : b.score - a.score;
    const ranked = validPlayers.slice().sort((a, b) => {
        const scoreOrder = compareScore(a, b);
        if (scoreOrder) return scoreOrder;
        if (tieBreaker === 'earlier_completion') {
            const aTime = Number.isFinite(a.completedAt) ? a.completedAt : Number.MAX_SAFE_INTEGER;
            const bTime = Number.isFinite(b.completedAt) ? b.completedAt : Number.MAX_SAFE_INTEGER;
            if (aTime !== bTime) return aTime - bTime;
        }
        return a.uid.localeCompare(b.uid);
    });
    const groups = [];
    for (const player of ranked) {
        const last = groups[groups.length - 1];
        const equalScore = last && last.score === player.score;
        const equalCompletion = tieBreaker !== 'earlier_completion' || last?.completedAt === player.completedAt;
        if (equalScore && equalCompletion) last.players.push(player);
        else groups.push({ score: player.score, completedAt: player.completedAt, players: [player] });
    }

    // Tied players occupy all affected rank positions and split those positions'
    // combined prize equally. Example: a two-way tie for first shares 1st+2nd.
    const rankGroups = [];
    let position = 1;
    for (const group of groups) {
        const occupiedShares = group.players.map((_, offset) => shares[position - 1 + offset] || 0);
        const combinedPercent = occupiedShares.reduce((sum, n) => sum + n, 0);
        rankGroups.push({ ...group, rank: position, combinedPercent });
        position += group.players.length;
    }

    const bonusEnabled = input.participationBonus === true;
    const bonusCap = integer(input.participationBonusCap ?? 50, 'participationBonusCap');
    const prizeRankedUids = new Set();
    for (const group of rankGroups) {
        if (group.combinedPercent > 0) {
            group.players.forEach(player => prizeRankedUids.add(player.uid));
        }
    }

    const rankByUid = new Map();
    for (const group of rankGroups) {
        for (const player of group.players) rankByUid.set(player.uid, group.rank);
    }

    const eligibleBonusPlayers = validPlayers.filter(player => !prizeRankedUids.has(player.uid));
    const requestedBonusPool = bonusEnabled ? Math.round(prizePool * 0.05) : 0;
    const bonusPerPlayer = eligibleBonusPlayers.length
        ? Math.min(bonusCap, Math.floor(prizePool / eligibleBonusPlayers.length), Math.round(requestedBonusPool / eligibleBonusPlayers.length))
        : 0;
    const participationBonusTotal = bonusPerPlayer * eligibleBonusPlayers.length;

    const winnerPool = prizePool - participationBonusTotal;
    const payoutRows = [];
    let distributedPrize = 0;

    for (const group of rankGroups) {
        const groupPrize = Math.floor(winnerPool * group.combinedPercent / 100);
        const perPlayer = allocateEqually(groupPrize, group.players.length);
        group.players.forEach((player, index) => {
            payoutRows.push({
                uid: player.uid, username: player.username, score: player.score,
                rank: group.rank, prize: perPlayer[index], refund: 0,
                participationBonus: 0, reason: 'competition-prize'
            });
            distributedPrize += perPlayer[index];
        });
    }

    for (const player of eligibleBonusPlayers) {
        payoutRows.push({
            uid: player.uid, username: player.username, score: player.score,
            rank: rankByUid.get(player.uid) ?? null, prize: 0, refund: 0,
            participationBonus: bonusPerPlayer, reason: 'participation-bonus'
        });
    }

    for (const player of unfinishedPlayers) {
        payoutRows.push({
            uid: player.uid, username: player.username, score: 0,
            rank: null, prize: 0, refund: 0, participationBonus: 0,
            reason: 'unfinished-zero-not-prize-eligible'
        });
    }

    const payoutByUid = new Map(payoutRows.map(row => [row.uid, row]));
    const payouts = joined.map(player => payoutByUid.get(player.uid) || ({
        uid: player.uid, username: player.username, score: player.score,
        rank: player.hasPlayed ? (rankByUid.get(player.uid) ?? null) : null,
        prize: 0, refund: 0, participationBonus: 0,
        reason: player.hasPlayed ? 'ranked-no-prize' : 'no-valid-score'
    }));

    const totalCredited = payouts.reduce(
        (sum, row) => sum + row.prize + row.refund + row.participationBonus, 0
    );
    if (totalCredited > totalCollected) {
        throw new Error('Settlement invariant failed: credits exceed collected entry fees');
    }

    return {
        outcome: 'competition',
        totalJoined: joined.length,
        totalPlayed: validPlayers.length,
        totalCollected,
        platformFee,
        prizePool,
        distributionModel: model,
        configuredPrizeShares: shares,
        tieRule: tieBreaker,
        participationBonusEnabled: bonusEnabled,
        participationBonusPerPlayer: bonusPerPlayer,
        participationBonusTotal,
        payouts,
        totalCredited,
        unallocatedRemainder: totalCollected - platformFee - totalCredited
    };
}

module.exports = { calculateRoundSettlement, dynamicDistribution };
