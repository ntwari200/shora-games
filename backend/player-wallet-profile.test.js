'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ensurePlayerWalletProfile } = require('./player-wallet-profile');

function mockProfileRef(initial) {
    let value = initial;
    return {
        get value() { return value; },
        async transaction(updater) {
            const next = updater(value);
            const committed = next !== undefined;
            if (committed) value = next;
            return { committed, snapshot: { val: () => value } };
        }
    };
}

test('initializes a missing email account with 10000 TEST_CREDIT', async () => {
    const ref = mockProfileRef(null);
    const result = await ensurePlayerWalletProfile(ref, {
        uid: 'new-user', email: 'new@example.com', email_verified: true
    });
    assert.equal(result.created, true);
    assert.equal(result.profile.balance, 10000);
    assert.equal(result.profile.currency, 'TEST_CREDIT');
    assert.equal(ref.value.uid, 'new-user');
});

test('supports phone-auth accounts without an email address', async () => {
    const ref = mockProfileRef(null);
    const result = await ensurePlayerWalletProfile(ref, {
        uid: 'phone-user', phone_number: '+250788123456'
    });
    assert.equal(result.created, true);
    assert.equal(result.profile.phone, '+250788123456');
    assert.equal(result.profile.balance, 10000);
});

test('preserves an existing wallet balance and profile fields', async () => {
    const existing = { uid: 'existing', username: 'Existing', balance: 2000, currency: 'TEST_CREDIT' };
    const ref = mockProfileRef(existing);
    const result = await ensurePlayerWalletProfile(ref, { uid: 'existing', email: 'new@example.com' });
    assert.equal(result.created, false);
    assert.equal(result.profile.balance, 2000);
    assert.equal(result.profile.username, 'Existing');
    assert.equal(ref.value, existing);
});

test('rejects malformed supplied Rwandan phone numbers', async () => {
    const ref = mockProfileRef(null);
    await assert.rejects(
        ensurePlayerWalletProfile(ref, { uid: 'new-user' }, { phone: '123' }),
        /phone number format/
    );
    assert.equal(ref.value, null);
});
