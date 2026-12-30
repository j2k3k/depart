/**
 * Fail-closed tenant identity extraction, shared multi-tenant limits,
 * and centralized per-user eviction hook registry for Depart Relay.
 */

export const TENANT_LIMITS = Object.freeze({
    // Foreground completion queue
    fgQueuedPerUser: 2,
    // Turn relay
    jobsPerUser: 6,
    jobsGlobal: 64,
    maxListenersPerJob: 2,
    maxStreamListenersPerUser: 4,
    // Ephemeral prompt cache
    promptCachePerUser: 8,
    promptCacheGlobal: 64,
    promptTtlSavedMs: 180000,
    promptTtlTryMs: 90000,
    // Voice workers & speculative look-ahead
    voiceQueueGlobal: 12,
    voicePerUser: 2,
    voiceOpenAiGlobal: 4,
    voiceAheadMaxUsers: 4,
    // Scene painting
    paintMaxItems: 8,
    paintMemberMaxItems: 4,
    paintMaxPrompt: 3000,
    paintMinSide: 256,
    paintMaxSide: 1536,
    paintMaxSteps: 30,
    paintMemberMaxSteps: 20,
    paintMaxRefs: 6,
    paintMaxRefBytes: 12 * 1024 * 1024,
    paintMaxActivePerUser: 2,
    paintMemberMaxActivePerUser: 1,
    paintMemberGpuWindowMs: 15 * 60 * 1000,
    paintMemberGpuBudgetMs: 4 * 60 * 1000,
});

export function isAdminRole(role) {
    return role === 'admin';
}

/**
 * Fail-closed tenant extractor: missing or unrecognized role ALWAYS degrades to 'member'.
 * Isolated unit tests constructing synthetic `req` without `req.user` fall back to
 * `'default-user'` with non-admin `'member'` role; an authenticated `req.user` with a
 * missing/empty handle fails closed (`user: ''`, `isAdmin: false`) rather than aliasing `'default-user'`.
 */
export function tenantContext(req) {
    if (!req?.user) {
        return {
            user: 'default-user',
            role: 'member',
            isAdmin: false,
        };
    }
    const profile = req.user.profile;
    const user = typeof profile?.handle === 'string' ? profile.handle.trim() : '';
    const isAdmin = Boolean(user) && isAdminRole(profile?.role);
    return {
        user,
        role: isAdmin ? 'admin' : 'member',
        isAdmin,
    };
}

/**
 * Returns `requireAdmin` when supplied, or a fail-closed fallback middleware
 * that allows only authenticated admins (`tenantContext(req).isAdmin`) and responds with HTTP 403 otherwise.
 */
export function createAdminGuard(requireAdmin) {
    if (typeof requireAdmin === 'function') return requireAdmin;
    return (req, res, next) => {
        if (tenantContext(req).isAdmin) return next();
        res.set?.('Cache-Control', 'no-store');
        return res.status(403).json({ error: 'Admin permission required.' });
    };
}

/**
 * Centralized hook registry so every Relay cache, queue, and per-user state map
 * cleans up automatically on user removal/eviction without manual fan-out drift.
 */
export function createEvictionRegistry() {
    const hooks = new Set();

    function onEvictUser(fn) {
        if (typeof fn !== 'function') return () => {};
        hooks.add(fn);
        return () => { hooks.delete(fn); };
    }

    async function evictUser(handle, userRoot = '') {
        const user = String(handle || '').trim();
        if (!user) return;
        const pending = [];
        for (const fn of [...hooks]) {
            try {
                const res = fn(user, userRoot);
                if (res && typeof res.then === 'function') pending.push(res.catch(() => {}));
            } catch { /* non-fatal */ }
        }
        if (pending.length) await Promise.allSettled(pending);
    }

    function clear() {
        hooks.clear();
    }

    return { onEvictUser, evictUser, clear };
}
