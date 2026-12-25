/**
 * Gate-safe, per-user partitioned opaque invalidation SSE bus (`GET /api/events`).
 *
 * Enforces event-bus security invariants structurally:
 *  1. Strictly allowlisted opaque event names only (`story-saved`, `book-saved`,
 *     `settings-saved`, `model-changed`) with scalar-only sanitized payloads —
 *     ZERO prose, ZERO titles, ZERO filenames, and ZERO Try events.
 *  2. Partitioned strictly by `userHandle` with per-user `seq` counters so event IDs
 *     and notifications never leak another account's save volume or activity.
 *     Fail-closed: `story-saved`, `book-saved`, and `settings-saved` REQUIRE a non-empty
 *     `userHandle`; only `model-changed` broadcasts globally.
 *  3. Hard concurrent stream caps (default 6 per user, 32 global, returning 429 + Retry-After).
 *  4. Shared 25s `: keepalive` heartbeat (active only while clients are connected).
 */

const ALLOWED_EVENTS = new Set(['story-saved', 'book-saved', 'settings-saved', 'model-changed']);
const ALLOWED_ACTIONS = new Set(['save', 'rename', 'delete', 'import', 'keep']);
const OPAQUE_STAMP_RE = /^[0-9:]{1,64}$/;
const OPAQUE_REV_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const DEFAULT_MAX_EVENT_STREAMS = 32;
export const DEFAULT_MAX_USER_EVENT_STREAMS = 6;
export const DEFAULT_ADMIN_EVENT_RESERVE = 6;
export const DEFAULT_KEEPALIVE_MS = 25_000;

function sanitizePayload(type, raw, seq) {
    const out = { type, seq, at: Date.now() };
    if (!raw || typeof raw !== 'object') return out;
    if (type === 'story-saved' || type === 'book-saved') {
        if (ALLOWED_ACTIONS.has(raw.action)) out.action = raw.action;
        if (typeof raw.stamp === 'string' && OPAQUE_STAMP_RE.test(raw.stamp)) out.stamp = raw.stamp;
    } else if (type === 'settings-saved') {
        if (typeof raw.stamp === 'string' && OPAQUE_STAMP_RE.test(raw.stamp)) out.stamp = raw.stamp;
        if (typeof raw.revision === 'number' && Number.isFinite(raw.revision)) {
            out.revision = raw.revision;
        } else if (typeof raw.revision === 'string' && OPAQUE_REV_RE.test(raw.revision)) {
            out.revision = raw.revision;
        }
    }
    return out;
}

export function createEventBus({
    maxStreams = DEFAULT_MAX_EVENT_STREAMS,
    maxPerUser = DEFAULT_MAX_USER_EVENT_STREAMS,
    adminReserve = DEFAULT_ADMIN_EVENT_RESERVE,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
} = {}) {
    const globalCap = Math.max(1, Number(maxStreams) || DEFAULT_MAX_EVENT_STREAMS);
    const userCap = Math.max(1, Math.min(globalCap, Number(maxPerUser) || DEFAULT_MAX_USER_EVENT_STREAMS));
    const reservedForAdmin = Math.max(0, Math.min(Math.floor(globalCap / 2), Number(adminReserve) || 0));
    const memberGlobalCap = Math.max(1, globalCap - reservedForAdmin);
    const heartbeatMs = Math.max(50, Number(keepaliveMs) || DEFAULT_KEEPALIVE_MS);
    const clientsByUser = new Map(); // userHandle -> Set<res>
    const seqByUser = new Map();     // userHandle -> monotonic integer
    let totalClients = 0;
    let keepaliveTimer = null;
    let closed = false;

    function nextSeq(handle) {
        const next = (seqByUser.get(handle) || 0) + 1;
        seqByUser.set(handle, next);
        return next;
    }

    function stopKeepaliveIfEmpty() {
        if (totalClients === 0 && keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
        }
    }

    function dropClient(userHandle, res) {
        const set = clientsByUser.get(userHandle);
        if (!set || !set.delete(res)) return;
        totalClients = Math.max(0, totalClients - 1);
        if (set.size === 0) {
            clientsByUser.delete(userHandle);
            seqByUser.delete(userHandle);
        }
        stopKeepaliveIfEmpty();
    }

    function safeWrite(userHandle, res, chunk) {
        if (res.writableEnded || res.destroyed) {
            dropClient(userHandle, res);
            return;
        }
        try {
            res.write(chunk);
        } catch {
            dropClient(userHandle, res);
            try { res.destroy(); } catch { /* ignore */ }
        }
    }

    function ensureKeepalive() {
        if (keepaliveTimer || totalClients === 0 || closed) return;
        keepaliveTimer = setInterval(() => {
            if (totalClients === 0) {
                stopKeepaliveIfEmpty();
                return;
            }
            for (const [handle, set] of [...clientsByUser]) {
                for (const res of [...set]) safeWrite(handle, res, ': keepalive\n\n');
            }
        }, heartbeatMs);
        keepaliveTimer.unref?.();
    }

    function publish(type, raw = {}, opts = {}) {
        if (closed || !ALLOWED_EVENTS.has(type)) return false;
        const userHandle = String(opts?.userHandle || '');
        if (type === 'model-changed') {
            for (const [handle, set] of [...clientsByUser]) {
                const payload = sanitizePayload(type, raw, nextSeq(handle));
                const frame = `id: ${payload.seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
                for (const res of [...set]) safeWrite(handle, res, frame);
            }
            return true;
        }
        // Fail-closed: account-scoped events MUST specify a non-empty userHandle.
        if (!userHandle) return false;
        const set = clientsByUser.get(userHandle);
        if (!set || set.size === 0) return true;
        const seq = nextSeq(userHandle);
        const payload = sanitizePayload(type, raw, seq);
        const frame = `id: ${payload.seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const res of [...set]) safeWrite(userHandle, res, frame);
        return true;
    }

    function closeUser(userHandle) {
        const handle = String(userHandle || '');
        if (!handle) return 0;
        const set = clientsByUser.get(handle);
        seqByUser.delete(handle);
        if (!set) return 0;
        let dropped = 0;
        for (const res of [...set]) {
            dropClient(handle, res);
            dropped++;
            try { res.end(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
        }
        return dropped;
    }

    function register(appOrRouter, routePath = '/api/events') {
        appOrRouter.get(routePath, (req, res) => {
            if (closed) {
                res.set('Cache-Control', 'no-store');
                return res.status(503).json({ error: 'Event stream closing' });
            }
            const userHandle = String(req.user?.profile?.handle || '').trim();
            if (!userHandle) {
                res.set('Cache-Control', 'no-store');
                return res.status(403).json({ error: 'Forbidden' });
            }
            const isAdmin = req.user?.profile?.role === 'admin';
            const userSet = clientsByUser.get(userHandle);
            const effectiveGlobalCap = isAdmin ? globalCap : memberGlobalCap;
            if (totalClients >= effectiveGlobalCap || (userSet && userSet.size >= userCap)) {
                res.set({ 'Cache-Control': 'no-store', 'Retry-After': '5' });
                return res.status(429).json({ error: 'Too many event streams open' });
            }
            req.socket?.setKeepAlive?.(true, 15_000);
            res.status(200);
            res.set({
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-store, no-transform',
                'X-Accel-Buffering': 'no',
                'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'no-referrer',
            });
            res.flushHeaders?.();
            let set = clientsByUser.get(userHandle);
            if (!set) clientsByUser.set(userHandle, (set = new Set()));
            set.add(res);
            totalClients += 1;
            ensureKeepalive();
            safeWrite(userHandle, res, ': connected\n\n');

            const onClose = () => dropClient(userHandle, res);
            req.once('close', onClose);
            res.once('close', onClose);
            res.once('error', onClose);
        });
    }

    function close() {
        closed = true;
        if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
        }
        for (const [handle, set] of [...clientsByUser]) {
            for (const res of [...set]) {
                set.delete(res);
                try { res.end(); } catch { /* ignore */ }
                try { res.destroy(); } catch { /* ignore */ }
            }
            clientsByUser.delete(handle);
        }
        totalClients = 0;
        seqByUser.clear();
    }

    return {
        register,
        publish,
        closeUser,
        close,
        get clientCount() { return totalClients; },
        userClientCount(handle) { return clientsByUser.get(String(handle || ''))?.size || 0; },
    };
}
