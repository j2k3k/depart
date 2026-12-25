/**
 * Depart Gate: Unified LRU rate limiting & password exponential backoff.
 *
 * Replaces duplicate fixed-window maps (and removes `map.clear()` flood-wipe hazards)
 * with bounded LRU eviction and accurate `Retry-After` calculations.
 */
import { sha256hex } from './crypto-utils.mjs';
import { normalizeUsername } from './password.mjs';

const WINDOW_MS = 60_000;
const BUCKET_LRU_MAX = 1024;
const PW_USER_LRU_MAX = 1024;
const PW_BACKOFF_MINUTES = [1, 2, 4, 8, 15];
const PW_STREAK_DECAY_MS = 6 * 60 * 60 * 1000;
const PW_ACTOR_LIMIT_PER_MIN = 30;
const PW_GLOBAL_BACKSTOP_PER_MIN = 300;

function createLruWindowLimiter({ maxEntries = BUCKET_LRU_MAX, windowMs = WINDOW_MS } = {}) {
    const map = new Map();

    function check(key, max, t) {
        const entry = map.get(key);
        if (!entry) return { limited: false, retrySec: 0 };
        if (entry.resetAt <= t) {
            map.delete(key);
            return { limited: false, retrySec: 0 };
        }
        // Refresh LRU position
        map.delete(key);
        map.set(key, entry);
        if (entry.count >= max) {
            return { limited: true, retrySec: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)) };
        }
        return { limited: false, retrySec: 0 };
    }

    function hit(key, t) {
        const existing = map.get(key);
        if (existing) {
            map.delete(key);
            if (existing.resetAt > t) {
                existing.count += 1;
                map.set(key, existing);
                return;
            }
        }
        if (map.size >= maxEntries) {
            for (const [k, v] of map) {
                if (v.resetAt <= t) map.delete(k);
            }
            while (map.size >= maxEntries) {
                map.delete(map.keys().next().value);
            }
        }
        map.set(key, { count: 1, resetAt: t + windowMs });
    }

    return { check, hit };
}

export function createGateThrottle({ now = Date.now } = {}) {
    const buckets = createLruWindowLimiter({ maxEntries: BUCKET_LRU_MAX, windowMs: WINDOW_MS });
    const pwUsers = new Map(); // sha256(username) -> { streak, lockedUntil, lastSeen }

    function actorKey(login) {
        return login ? `ts:${sha256hex(login).slice(0, 16)}` : 'anon';
    }

    function pwKey(username) {
        return sha256hex(normalizeUsername(username) || '__empty__');
    }

    function checkBuckets(rules) {
        const t = now();
        let retrySec = 0;
        for (const [key, max] of rules) {
            if (!key) continue;
            const res = buckets.check(key, max, t);
            if (res.limited && res.retrySec > retrySec) retrySec = res.retrySec;
        }
        return retrySec > 0 ? { limited: true, retrySec } : { limited: false, retrySec: 0 };
    }

    function hitBuckets(keys) {
        const t = now();
        for (const key of keys) {
            if (key) buckets.hit(key, t);
        }
    }

    function checkPassword(username, actor = 'anon') {
        const t = now();
        const globalCheck = buckets.check('pw:global', PW_GLOBAL_BACKSTOP_PER_MIN, t);
        if (globalCheck.limited) return { throttled: true, retrySec: globalCheck.retrySec };
        const actorCheck = buckets.check(`pw:actor:${actor}`, PW_ACTOR_LIMIT_PER_MIN, t);
        if (actorCheck.limited) return { throttled: true, retrySec: actorCheck.retrySec };
        const key = pwKey(username);
        const entry = pwUsers.get(key);
        if (entry) {
            if (entry.lockedUntil <= t && (t - entry.lastSeen) >= PW_STREAK_DECAY_MS) {
                pwUsers.delete(key);
            } else {
                pwUsers.delete(key);
                pwUsers.set(key, entry);
                if (entry.lockedUntil > t) {
                    return { throttled: true, retrySec: Math.max(1, Math.ceil((entry.lockedUntil - t) / 1000)) };
                }
            }
        }
        return { throttled: false, retrySec: 0 };
    }

    function recordPasswordFailure(username, actor = 'anon') {
        const t = now();
        buckets.hit('pw:global', t);
        buckets.hit(`pw:actor:${actor}`, t);
        const key = pwKey(username);
        const prev = pwUsers.get(key);
        pwUsers.delete(key);
        const decayed = Boolean(prev && (t - prev.lastSeen) >= PW_STREAK_DECAY_MS);
        const streak = (decayed ? 0 : (prev?.streak || 0)) + 1;
        let lockedUntil = 0;
        if (streak >= 5) {
            const mins = PW_BACKOFF_MINUTES[Math.min(PW_BACKOFF_MINUTES.length - 1, streak - 5)];
            lockedUntil = t + mins * 60000;
        }
        pwUsers.set(key, { streak, lockedUntil, lastSeen: t });
        while (pwUsers.size > PW_USER_LRU_MAX) {
            pwUsers.delete(pwUsers.keys().next().value);
        }
    }

    function clearPassword(username) {
        if (!username) return;
        pwUsers.delete(pwKey(username));
    }

    return {
        actorKey,
        checkBuckets,
        hitBuckets,
        checkPassword,
        recordPasswordFailure,
        clearPassword,
    };
}
