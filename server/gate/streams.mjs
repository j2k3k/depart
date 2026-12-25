/**
 * Depart Gate: Active proxied request & stream tracker.
 *
 * Tracks EVERY authenticated proxied response by `session.hash`, enforces per-session
 * concurrency caps, and sweeps/destroys open streams immediately on expiry or revocation.
 */
import { sessionExpiresAt } from './store.mjs';

const MAX_INFLIGHT_PER_SESSION = 16;
const MAX_STREAMS_PER_SESSION = 6;

export function createStreamTracker({ store, now = Date.now, streamCheckMs = 5000 }) {
    const trackedStreams = new Set();
    const inFlightBySession = new Map();
    const longStreamsBySession = new Map();
    let sweepTimer = null;

    function decrementCounter(map, hash) {
        if (!hash) return;
        const next = (map.get(hash) || 0) - 1;
        if (next <= 0) map.delete(hash);
        else map.set(hash, next);
    }

    function canAccept(sessionHash, isLongStream) {
        if (!sessionHash) return { ok: true };
        if ((inFlightBySession.get(sessionHash) || 0) >= MAX_INFLIGHT_PER_SESSION) {
            return { ok: false, error: 'Too many concurrent requests for this session.' };
        }
        if (isLongStream && (longStreamsBySession.get(sessionHash) || 0) >= MAX_STREAMS_PER_SESSION) {
            return { ok: false, error: 'Too many active streams for this session.' };
        }
        return { ok: true };
    }

    function untrack(entry) {
        if (!trackedStreams.delete(entry)) return false;
        decrementCounter(inFlightBySession, entry.hash);
        if (entry.isLongStream) decrementCounter(longStreamsBySession, entry.hash);
        if (trackedStreams.size === 0) scheduleSweep(true);
        return true;
    }

    function destroyEntry(entry) {
        if (!untrack(entry)) return;
        try { entry.destroy(); } catch { /* ignore */ }
    }

    function scheduleSweep(force = false) {
        if (trackedStreams.size === 0) {
            if (sweepTimer) {
                clearTimeout(sweepTimer);
                sweepTimer = null;
            }
            return;
        }
        if (sweepTimer && !force) return;
        if (sweepTimer) {
            clearTimeout(sweepTimer);
            sweepTimer = null;
        }
        const t = now();
        const maxCheckMs = Math.max(10, Number(streamCheckMs) || 5000);
        const sessionsByHash = new Map();
        for (const s of store.sessions) sessionsByHash.set(s.hash, s);
        let minRemaining = maxCheckMs;
        for (const entry of trackedStreams) {
            const liveSession = sessionsByHash.get(entry.hash);
            const account = liveSession ? store.findAccountById(liveSession.accountId) : null;
            if (!liveSession || !account) { minRemaining = 0; break; }
            const remaining = sessionExpiresAt(liveSession, account) - t;
            if (remaining <= 0) { minRemaining = 0; break; }
            if (remaining < minRemaining) minRemaining = remaining;
        }
        const delayMs = Math.max(10, Math.min(maxCheckMs, minRemaining));
        sweepTimer = setTimeout(() => {
            sweepTimer = null;
            sweepExpired();
        }, delayMs);
        sweepTimer.unref?.();
    }

    function track(entry) {
        trackedStreams.add(entry);
        inFlightBySession.set(entry.hash, (inFlightBySession.get(entry.hash) || 0) + 1);
        if (entry.isLongStream) {
            longStreamsBySession.set(entry.hash, (longStreamsBySession.get(entry.hash) || 0) + 1);
        }
        scheduleSweep();
    }

    function sweepExpired() {
        const t = now();
        const sessionsByHash = new Map();
        for (const s of store.sessions) sessionsByHash.set(s.hash, s);
        for (const entry of [...trackedStreams]) {
            const liveSession = sessionsByHash.get(entry.hash);
            if (!liveSession || !store.sessionAlive(liveSession, t)) {
                destroyEntry(entry);
            }
        }
        scheduleSweep(true);
    }

    function destroyForSession(sessionHash = null) {
        for (const entry of [...trackedStreams]) {
            if (!sessionHash || entry.hash === sessionHash) {
                destroyEntry(entry);
            }
        }
        scheduleSweep(true);
    }

    function destroyForSessions(hashes) {
        if (!hashes || hashes.size === 0) return;
        for (const entry of [...trackedStreams]) {
            if (hashes.has(entry.hash)) destroyEntry(entry);
        }
        scheduleSweep(true);
    }

    function close() {
        if (sweepTimer) {
            clearTimeout(sweepTimer);
            sweepTimer = null;
        }
        destroyForSession(null);
    }

    return {
        canAccept,
        track,
        untrack,
        sweepExpired,
        destroyForSession,
        destroyForSessions,
        close,
    };
}
