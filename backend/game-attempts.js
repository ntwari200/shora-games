'use strict';

const crypto = require('crypto');

function createAttemptToken() {
    return crypto.randomBytes(32).toString('hex');
}

function hashAttemptToken(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) {
        throw new TypeError('Invalid attempt token');
    }
    return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function isValidCompetitionScore(value) {
    return Number.isSafeInteger(value) && value >= 0 && value <= 1000000000;
}

function hasAttemptStarted(attempt) {
    if (!attempt || !attempt.started_at) return false;
    const startedAt = attempt.started_at instanceof Date
        ? attempt.started_at.getTime()
        : Date.parse(attempt.started_at);
    return Number.isFinite(startedAt);
}

module.exports = { createAttemptToken, hashAttemptToken, isValidCompetitionScore, hasAttemptStarted };
