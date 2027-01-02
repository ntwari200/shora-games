'use strict';

// Firebase Admin transaction update callbacks can be invoked locally with null
// before the server-side value is loaded. A preceding once('value') read is the
// authoritative fallback for that initial callback; subsequent callbacks use
// the transaction's current value so concurrent updates are not overwritten.
function transactionValueOrSnapshot(current, snapshotValue) {
    return current === null || current === undefined ? snapshotValue : current;
}

module.exports = { transactionValueOrSnapshot };
