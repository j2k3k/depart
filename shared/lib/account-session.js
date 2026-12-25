/**
 * Shared browser-safe account session, storage, and cross-tab sync contract.
 * Pure isomorphic ESM (zero Node imports, zero bare DOM globals) — used directly
 * by Depart PWA (`web/js/*`) and served by Gate at `/__gate/session.js`.
 */

const ACCOUNT_STORAGE_KEY = 'depart_gate_account';
const DEVICE_ID_KEY = 'depart_device_id';
const DEFAULT_ACCOUNT_HANDLE = 'default-user';
const LAST_STORY_PREFIX_V2 = 'depart_last_story_v2:';
const LAST_STORY_KEY_V1 = 'depart_last_story_v1';
const LAST_STORY_KEY_V0 = 'depart_last_story';
const DRAFT_PREFIX_V2 = 'depart_draft_v2:';
const DRAFT_PREFIX_V1 = 'depart_draft_v1:';

export const SYNC_CHANNEL_NAME = 'depart-sync';
export const ACCOUNT_HEADER = 'X-Depart-Account';
export const RECONNECT_URL = '/?reconnect=1';

export const SESSION_KEYS = Object.freeze({
    ACCOUNT_STORAGE_KEY,
    DEVICE_ID_KEY,
    DEFAULT_ACCOUNT_HANDLE,
    LAST_STORY_PREFIX_V2,
    LAST_STORY_KEY_V1,
    LAST_STORY_KEY_V0,
    DRAFT_PREFIX_V2,
    DRAFT_PREFIX_V1,
    SYNC_CHANNEL_NAME,
    ACCOUNT_HEADER,
    RECONNECT_URL,
});

export const TAB_ID = globalThis.crypto?.randomUUID?.()
    || `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function resolveStorage(storage) {
    if (storage !== undefined) return storage;
    try { return globalThis.localStorage ?? null; } catch { return null; }
}

function cleanHandle(handle) {
    return String(handle || '').trim();
}

export function lastStoryKey(handle = DEFAULT_ACCOUNT_HANDLE) {
    return `${LAST_STORY_PREFIX_V2}${cleanHandle(handle) || DEFAULT_ACCOUNT_HANDLE}`;
}

export function draftKey(handle, avatar, file) {
    return `${DRAFT_PREFIX_V2}${cleanHandle(handle) || DEFAULT_ACCOUNT_HANDLE}:${avatar}::${file}`;
}

export function readSavedAccount(storage) {
    const store = resolveStorage(storage);
    if (!store) return null;
    try {
        const raw = store.getItem(ACCOUNT_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.handle === 'string' && parsed.handle.trim()) {
            return { handle: parsed.handle.trim() };
        }
    } catch { /* ignore storage restrictions */ }
    return null;
}

export function writeSavedAccount(info, storage) {
    const handle = cleanHandle(typeof info === 'string' ? info : info?.handle);
    const store = resolveStorage(storage);
    if (!handle || !store) return;
    try {
        store.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify({ handle, at: Date.now() }));
    } catch { /* ignore storage restrictions */ }
}

export function clearSavedAccount(storage) {
    const store = resolveStorage(storage);
    if (!store) return;
    try { store.removeItem(ACCOUNT_STORAGE_KEY); } catch { /* ignore */ }
}

export function purgeAccountStorage(handle = '', storage) {
    const store = resolveStorage(storage);
    if (!store) return;
    const clean = cleanHandle(handle);
    try {
        store.removeItem?.(DEVICE_ID_KEY);
        if (!clean) return;
        store.removeItem?.(lastStoryKey(clean));
        if (clean === DEFAULT_ACCOUNT_HANDLE) {
            store.removeItem?.(LAST_STORY_KEY_V1);
            store.removeItem?.(LAST_STORY_KEY_V0);
        }
        if (typeof store.length !== 'number' || typeof store.key !== 'function') return;
        const draftPrefix = `${DRAFT_PREFIX_V2}${clean}:`;
        const keys = [];
        for (let i = 0; i < store.length; i++) {
            const k = store.key(i);
            if (!k) continue;
            if (k.startsWith(draftPrefix)) keys.push(k);
            else if (clean === DEFAULT_ACCOUNT_HANDLE && k.startsWith(DRAFT_PREFIX_V1)) keys.push(k);
        }
        for (const k of keys) store.removeItem(k);
    } catch { /* ignore storage restrictions */ }
}

function openSyncChannel(broadcastChannelFactory = null) {
    const ch = typeof broadcastChannelFactory === 'function'
        ? broadcastChannelFactory(SYNC_CHANNEL_NAME)
        : (typeof globalThis.BroadcastChannel === 'function' ? new globalThis.BroadcastChannel(SYNC_CHANNEL_NAME) : null);
    ch?.unref?.();
    return ch;
}

export function broadcastAccountChanged({
    handle = '',
    reason = '',
    tabId = TAB_ID,
    broadcastChannelFactory = null,
} = {}) {
    try {
        const ch = openSyncChannel(broadcastChannelFactory);
        if (!ch) return;
        try {
            ch.postMessage({
                type: 'account-changed',
                tabId: String(tabId || TAB_ID),
                handle: cleanHandle(handle),
                reason: String(reason || ''),
                at: Date.now(),
            });
        } finally {
            try { ch.close?.(); } catch { /* ignore */ }
        }
    } catch { /* ignore */ }
}

/**
 * Evaluates whether a `BroadcastChannel` `account-changed` message requires reloading this tab.
 * Ignores same-tab self-delivery (`msg.tabId === selfTabId`) and same-account re-auth,
 * while always triggering on sign-out (`!msg.handle`) or a switch to a different account.
 */
export function shouldTriggerAccountChange(msg, expectedHandle, { selfTabId = TAB_ID } = {}) {
    if (!msg || typeof msg !== 'object' || msg.type !== 'account-changed') return false;
    if (msg.tabId && selfTabId && msg.tabId === selfTabId) return false;
    const next = cleanHandle(msg.handle);
    if (!next) return true;
    const expected = cleanHandle(expectedHandle);
    if (expected && next === expected) return false;
    return true;
}

export function watchAccountSwitch({
    getExpectedHandle,
    onChanged,
    win = globalThis.window,
    broadcastChannelFactory = null,
    selfTabId = TAB_ID,
    once = true,
} = {}) {
    if (typeof getExpectedHandle !== 'function' || typeof onChanged !== 'function') return () => {};
    let fired = false;
    const fire = () => {
        if (once && fired) return;
        fired = true;
        onChanged();
    };
    const onStorage = (e) => {
        if (e?.key !== ACCOUNT_STORAGE_KEY) return;
        const expected = cleanHandle(getExpectedHandle());
        if (!expected) return;
        if (!e.newValue) { fire(); return; }
        try {
            const parsed = JSON.parse(e.newValue);
            const next = cleanHandle(parsed?.handle);
            if (!next || next !== expected) fire();
        } catch {
            fire();
        }
    };
    win?.addEventListener?.('storage', onStorage);

    let ch = null;
    const onMessage = (e) => {
        const expected = cleanHandle(getExpectedHandle());
        if (!expected) return;
        if (shouldTriggerAccountChange(e?.data, expected, { selfTabId })) fire();
    };
    try {
        ch = openSyncChannel(broadcastChannelFactory);
        if (ch) {
            if (typeof ch.addEventListener === 'function') ch.addEventListener('message', onMessage);
            else ch.onmessage = onMessage;
        }
    } catch { /* ignore */ }

    return () => {
        win?.removeEventListener?.('storage', onStorage);
        if (ch) {
            try { ch.removeEventListener?.('message', onMessage); } catch { /* ignore */ }
            try { ch.close?.(); } catch { /* ignore */ }
            ch = null;
        }
    };
}

export function validGateStatus(status) {
    return status?.gate === true && typeof status.locked === 'boolean';
}

export async function fetchGateStatus({
    attempt = 0,
    fresh = false,
    timeoutMs = 4000,
    signal: outerSignal = null,
    fetchImpl = globalThis.fetch,
} = {}) {
    if (typeof fetchImpl !== 'function') return null;
    const ctl = new AbortController();
    const abort = () => { try { ctl.abort(); } catch { /* ignore */ } };
    const timer = timeoutMs > 0 ? setTimeout(abort, timeoutMs) : null;
    outerSignal?.addEventListener?.('abort', abort, { once: true });
    if (outerSignal?.aborted) abort();
    const suffix = fresh ? `?fresh=${attempt || 1}` : (attempt > 1 ? `?retry=${attempt}` : '');
    try {
        const req = (async () => {
            const res = await fetchImpl(`/__gate/status${suffix}`, {
                cache: 'no-store',
                credentials: 'same-origin',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                signal: ctl.signal,
            });
            const status = res?.ok ? await res.json().catch(() => null) : null;
            return validGateStatus(status) ? status : null;
        })().catch(() => null);
        const aborted = new Promise((resolve) => {
            if (ctl.signal.aborted) resolve(null);
            else ctl.signal.addEventListener('abort', () => resolve(null), { once: true });
        });
        return await Promise.race([req, aborted]);
    } catch {
        return null;
    } finally {
        if (timer) clearTimeout(timer);
        outerSignal?.removeEventListener?.('abort', abort);
    }
}

export async function signOutGateSession({
    accountHandle = '',
    timeoutMs = 8000,
    fetchImpl = globalThis.fetch,
    storage,
    broadcastChannelFactory = null,
} = {}) {
    const handle = cleanHandle(accountHandle) || cleanHandle(readSavedAccount(storage)?.handle);
    if (typeof fetchImpl !== 'function') return { ok: false, status: 0 };
    const ctl = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => { try { ctl.abort(); } catch { /* ignore */ } }, timeoutMs) : null;
    let ok = false;
    let status = 0;
    try {
        const res = await fetchImpl('/__gate/lock', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(handle ? { [ACCOUNT_HEADER]: handle } : {}),
            },
            body: '{}',
            credentials: 'same-origin',
            cache: 'no-store',
            signal: ctl.signal,
        });
        status = Number(res?.status) || 0;
        ok = Boolean(res?.ok || status === 401 || status === 409);
    } catch {
        ok = false;
    } finally {
        if (timer) clearTimeout(timer);
    }
    if (!ok) return { ok: false, status };
    purgeAccountStorage(handle, storage);
    clearSavedAccount(storage);
    broadcastAccountChanged({ handle: '', reason: 'signout', broadcastChannelFactory });
    return { ok: true, status };
}
