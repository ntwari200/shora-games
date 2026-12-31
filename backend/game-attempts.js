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

module.exports = { createAttemptToken, hashAttemptToken, isValidCompetitionScore };
