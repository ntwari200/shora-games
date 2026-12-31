'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAttemptToken, hashAttemptToken, isValidCompetitionScore } = require('./game-attempts');

test('creates unique 256-bit attempt tokens and stores only a deterministic hash', () => {
    const first = createAttemptToken();
    const second = createAttemptToken();

    assert.match(first, /^[a-f0-9]{64}$/);
    assert.notEqual(first, second);
    assert.equal(hashAttemptToken(first), hashAttemptToken(first));
    assert.notEqual(hashAttemptToken(first), hashAttemptToken(second));
});

test('rejects malformed attempt tokens before hashing', () => {
    assert.throws(() => hashAttemptToken(''), /Invalid attempt token/);
    assert.throws(() => hashAttemptToken('not-a-token'), /Invalid attempt token/);
    assert.throws(() => hashAttemptToken('z'.repeat(64)), /Invalid attempt token/);
});

test('accepts only non-negative safe integer scores within the documented ceiling', () => {
    assert.equal(isValidCompetitionScore(0), true);
    assert.equal(isValidCompetitionScore(1000000000), true);
    assert.equal(isValidCompetitionScore(-1), false);
    assert.equal(isValidCompetitionScore(1.5), false);
    assert.equal(isValidCompetitionScore(Number.MAX_SAFE_INTEGER), false);
    assert.equal(isValidCompetitionScore('100'), false);
});
