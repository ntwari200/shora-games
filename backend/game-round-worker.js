'use strict';

// One-second poller for the internal finalizer endpoint. The API performs all
// locking, durable state transitions, and idempotent TEST_CREDIT settlement.
const API_URL = String(process.env.GAME_ROUND_API_URL || '').replace(/\/+$/, '');
const WORKER_SECRET = String(process.env.GAME_ROUND_WORKER_SECRET || '');
const POLL_MS = Math.max(500, Math.min(5000, Number(process.env.GAME_ROUND_WORKER_POLL_MS) || 1000));

if (!/^https:\/\//i.test(API_URL)) throw new Error('GAME_ROUND_API_URL must be an HTTPS URL');
if (WORKER_SECRET.length < 32) throw new Error('GAME_ROUND_WORKER_SECRET must contain at least 32 characters');

let stopping = false;
let inFlight = false;
let failureDelay = POLL_MS;

async function poll() {
    if (stopping || inFlight) return;
    inFlight = true;
    try {
        const response = await fetch(API_URL + '/api/internal/game-rounds/finalize', {
            method: 'POST',
            headers: {
                'x-shora-worker-secret': WORKER_SECRET,
                'content-type': 'application/json'
            },
            body: '{}',
            signal: AbortSignal.timeout(15000)
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error('Finalizer returned HTTP ' + response.status + ': ' + String(body.error || 'unknown error'));
        failureDelay = POLL_MS;
        if (Number(body.processed || 0) > 0 || Number(body.walletEntriesApplied || 0) > 0 || Number(body.walletEntriesFailed || 0) > 0) {
            console.log(JSON.stringify({
                at: new Date().toISOString(),
                processed: body.processed || 0,
                walletEntriesApplied: body.walletEntriesApplied || 0,
                walletEntriesFailed: body.walletEntriesFailed || 0,
                walletEntriesPending: body.walletEntriesPending || 0,
                results: body.results || []
            }));
        }
    } catch (error) {
        console.error('[game-round-worker]', error.message);
        failureDelay = Math.min(10000, Math.max(POLL_MS, failureDelay * 2));
    } finally {
        inFlight = false;
        if (!stopping) setTimeout(poll, failureDelay);
    }
}

function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log('[game-round-worker] received ' + signal + '; stopping after current poll');
    const wait = setInterval(() => {
        if (!inFlight) {
            clearInterval(wait);
            process.exit(0);
        }
    }, 100);
    setTimeout(() => process.exit(0), 14000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

console.log('[game-round-worker] started; poll interval ' + POLL_MS + 'ms');
poll();
