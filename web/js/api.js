/**
 * Standalone Depart Client API.
 *
 * Key privacy invariant:
 *  - No window.fetch monkey-patching (no memoryFetch).
 *  - Every read/write explicitly checks `tryId`: Try operations go ONLY to
 *    /api/relay/memory/* and NEVER touch saved-story endpoints.
 *  - Disk-mutating routes send X-Depart-Try: 1 as defense-in-depth whenever a Try is active.
 *  - Handles Depart Gate 401 unlock retries, /__gate/touch, and Wake Lock cleanly.
 */
import { RELAY_PREFIX, MEMORY_PICTURE_PREFIX, PROTOCOL_VERSION } from '../../shared/lib/constants.js';
import { ACCOUNT_HEADER, fetchGateStatus } from '../../shared/lib/account-session.js';
import { anySignal } from '../../shared/lib/text.js';

const RELAY = RELAY_PREFIX;
const MEMORY_PIC_PREFIX = MEMORY_PICTURE_PREFIX;

export { anySignal };

export function sleep(ms, signal = undefined, { rejectOnAbort = false } = {}) {
    const abortError = () => (signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    if (signal?.aborted) {
        return rejectOnAbort ? Promise.reject(abortError()) : Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
            if (rejectOnAbort) reject(abortError());
            else resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

function parseSseBlockFields(block) {
    let event = '';
    const dataLines = [];
    for (const rawLine of block.split('\n')) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) event = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
    }
    if (!dataLines.length) return null;
    return { event, data: dataLines.join('\n') };
}

/**
 * Canonical incremental SSE parser shared by `/api/events` (`mode: 'block'`)
 * and Relay `/start` & `/stream` (`mode: 'line'`).
 * Normalizes `\r\n` / `\r` safely across chunk boundaries and returns
 * `{ events: Array<{ event, data }>, carry }`.
 */
export function parseSseFrames(carry, chunkText, { mode = 'block', flush = false } = {}) {
    let text = (String(carry || '') + String(chunkText || '')).replace(/\r\n/g, '\n');
    let trailingCr = '';
    if (!flush && text.endsWith('\r')) {
        trailingCr = '\r';
        text = text.slice(0, -1);
    }
    text = text.replace(/\r/g, '\n');

    const events = [];
    if (mode === 'line') {
        const lastNl = text.lastIndexOf('\n');
        const complete = flush ? text : (lastNl >= 0 ? text.slice(0, lastNl + 1) : '');
        const nextCarry = (flush ? '' : (lastNl >= 0 ? text.slice(lastNl + 1) : text)) + trailingCr;
        if (complete) {
            for (const rawLine of complete.split('\n')) {
                const line = rawLine.trim();
                if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
                events.push({ event: '', data: line.slice(5).trim() });
            }
        }
        return { events, carry: nextCarry };
    }

    let sep = text.indexOf('\n\n');
    while (sep !== -1) {
        const frame = parseSseBlockFields(text.slice(0, sep));
        if (frame) events.push(frame);
        text = text.slice(sep + 2);
        sep = text.indexOf('\n\n');
    }
    if (flush && text.trim()) {
        const frame = parseSseBlockFields(text);
        if (frame) events.push(frame);
        text = '';
    }
    return { events, carry: text + trailingCr };
}

export function createApi({ fetchImpl: customFetch = null, onLocked = null, onAccountChanged = null, onNeedFresh = null, onActivity = null, isTryActive = () => false } = {}) {
    const isNativeFetch = !customFetch;
    const fetchImpl = customFetch || globalThis.fetch.bind(globalThis);
    let lastTouch = 0;
    let gateEnabled = false;
    let accountHandle = '';
    let wakeLock = null;
    let swRescueInFlight = null;
    let swFreshSeq = 0;
    const diskTryHdrs = () => (isTryActive() ? { 'X-Depart-Try': '1' } : {});

    function withAccountHeader(url, headers) {
        if (!accountHandle) return headers;
        const u = String(url || '');
        const lower = u.toLowerCase();
        if (lower === '/api/ping') return headers;
        const sendClaim = lower.startsWith('/api/')
            || lower.startsWith('/user/images/')
            || lower.startsWith('/characters/')
            || lower.startsWith('/__gate/');
        if (!sendClaim) return headers;
        if (headers instanceof Headers) {
            const next = new Headers(headers);
            if (!next.has(ACCOUNT_HEADER)) next.set(ACCOUNT_HEADER, accountHandle);
            return next;
        }
        return { [ACCOUNT_HEADER]: accountHandle, ...(headers || {}) };
    }

    function withTimeout(signal, ms) {
        if (!ms || typeof AbortSignal?.timeout !== 'function') return signal;
        const t = AbortSignal.timeout(ms);
        return signal ? anySignal([signal, t]) : t;
    }

    async function rescueSwTransport() {
        if (!gateEnabled || !globalThis.navigator?.serviceWorker?.controller) return null;
        if (swRescueInFlight) return swRescueInFlight;
        swRescueInFlight = (async () => {
            // Confirm direct window.fetch is broken before re-arming SW forwarding so we
            // never replay a non-idempotent POST that dropped mid-flight on a live transport.
            const direct = await fetchGateStatus({ attempt: 1, fresh: false, timeoutMs: 2500, fetchImpl }).catch(() => null);
            if (direct) return { deadWindowFetch: false, status: direct };
            const rescued = await fetchGateStatus({ attempt: ++swFreshSeq, fresh: true, timeoutMs: 4000, fetchImpl }).catch(() => null);
            if (rescued) return { deadWindowFetch: true, status: rescued };
            return null;
        })().finally(() => { swRescueInFlight = null; });
        return swRescueInFlight;
    }

    async function rawFetch(url, opts = {}, { retryAfterUnlock = true, retryAfterSwRescue = true, retryAfterFresh = true, timeoutMs = 0 } = {}) {
        const mergedHeaders = withAccountHeader(url, opts.headers);
        let res;
        try {
            res = await fetchImpl(url, {
                cache: 'no-store',
                credentials: 'same-origin',
                ...opts,
                ...(mergedHeaders ? { headers: mergedHeaders } : {}),
                ...(timeoutMs ? { signal: withTimeout(opts.signal, timeoutMs) } : {}),
            });
        } catch (err) {
            if (
                retryAfterSwRescue
                && gateEnabled
                && !opts.signal?.aborted
                && err instanceof TypeError
                && (!opts.body || typeof opts.body === 'string' || opts.body instanceof Uint8Array)
                && globalThis.navigator?.serviceWorker?.controller
            ) {
                const probe = await rescueSwTransport();
                if (opts.signal?.aborted) throw err;
                if (probe?.status?.locked === true && retryAfterUnlock && typeof onLocked === 'function') {
                    const sameAccount = await onLocked();
                    if (sameAccount === false) {
                        throw Object.assign(new Error('Account changed'), { status: 409, code: 'account-changed' });
                    }
                    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                    return rawFetch(url, opts, { retryAfterUnlock: false, retryAfterSwRescue: false, timeoutMs });
                }
                if (probe?.deadWindowFetch && probe.status?.locked === false) {
                    const liveHandle = String(probe.status.account?.handle || '').trim();
                    if (accountHandle && liveHandle && liveHandle !== accountHandle) {
                        onAccountChanged?.();
                        throw Object.assign(new Error('Account changed'), { status: 409, code: 'account-changed' });
                    }
                    return rawFetch(url, opts, { retryAfterUnlock, retryAfterSwRescue: false, timeoutMs });
                }
            }
            throw err;
        }
        if (res.status === 409) {
            const peek = typeof res.clone === 'function' ? await res.clone().json().catch(() => null) : null;
            if (peek?.code === 'account-changed') {
                onAccountChanged?.();
                throw Object.assign(new Error('Account changed'), { status: 409, code: 'account-changed', data: peek });
            }
        }
        if (res.status === 401 && res.headers.get('x-depart-gate') === 'locked') {
            gateEnabled = true;
            if (retryAfterUnlock && !opts.signal?.aborted && typeof onLocked === 'function') {
                const sameAccount = await onLocked();
                if (sameAccount === false) {
                    throw Object.assign(new Error('Account changed'), { status: 409, code: 'account-changed' });
                }
                if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                return rawFetch(url, opts, { retryAfterUnlock: false, retryAfterSwRescue: false, retryAfterFresh, timeoutMs });
            }
        }
        if (res.status === 403 && retryAfterFresh && !opts.signal?.aborted && typeof onNeedFresh === 'function') {
            const peek = typeof res.clone === 'function' ? await res.clone().json().catch(() => null) : null;
            if (peek?.needFresh || peek?.code === 'reauth-required') {
                const ok = await onNeedFresh(peek?.error || '');
                if (ok === false) return res;
                if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                return rawFetch(url, opts, { retryAfterUnlock: false, retryAfterSwRescue: false, retryAfterFresh: false, timeoutMs });
            }
        }
        return res;
    }

    async function gzipString(str) {
        if (typeof globalThis.CompressionStream !== 'function' || typeof globalThis.Response !== 'function' || typeof globalThis.Blob !== 'function') return null;
        try {
            const stream = new globalThis.Blob([str]).stream().pipeThrough(new globalThis.CompressionStream('gzip'));
            return new Uint8Array(await new globalThis.Response(stream).arrayBuffer());
        } catch {
            return null;
        }
    }

    async function jsonRequest(method, url, { body, rawBody, headers, signal, timeoutMs, retryAfterUnlock = true } = {}) {
        const reqOpts = { method, signal };
        if (rawBody !== undefined || body !== undefined) {
            const reqHeaders = { 'Content-Type': 'application/json', ...(headers || {}) };
            const str = rawBody !== undefined ? String(rawBody) : JSON.stringify(body);
            const canCompress = str.length > 65_536
                && typeof globalThis.window !== 'undefined'
                && isNativeFetch;
            const gz = canCompress ? await gzipString(str) : null;
            if (gz && gz.byteLength < str.length) {
                reqHeaders['Content-Encoding'] = 'gzip';
                reqOpts.body = gz;
            } else {
                reqOpts.body = str;
            }
            reqOpts.headers = reqHeaders;
        } else if (headers) {
            reqOpts.headers = headers;
        }
        const res = await rawFetch(url, reqOpts, { retryAfterUnlock, timeoutMs: timeoutMs ?? (method === 'POST' ? 25_000 : 20_000) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data, headers: res.headers });
        }
        return { data, headers: res.headers };
    }

    const jsonPost = (url, body = {}, headers = {}, signal = undefined, timeoutMs = 25_000, retryAfterUnlock = true) =>
        jsonRequest('POST', url, { body, headers, signal, timeoutMs, retryAfterUnlock });
    const jsonGet = (url, signal = undefined, timeoutMs = 20_000) =>
        jsonRequest('GET', url, { signal, timeoutMs });
    const jsonDelete = (url, signal = undefined, timeoutMs = 20_000, headers = {}) =>
        jsonRequest('DELETE', url, { headers, signal, timeoutMs });

    async function checkGate() {
        const status = await fetchGateStatus({ timeoutMs: 4000, fetchImpl });
        if (status?.gate === true) {
            gateEnabled = true;
            return status;
        }
        return null;
    }

    function touchGate({ force = false } = {}) {
        if (!gateEnabled) return;
        const now = Date.now();
        if (!force && now - lastTouch < 60_000) return;
        lastTouch = now;
        const headers = withAccountHeader('/__gate/touch', { 'Content-Type': 'application/json' });
        fetchImpl('/__gate/touch', {
            method: 'POST',
            headers,
            body: '{}',
            cache: 'no-store',
            credentials: 'same-origin',
        }).then(async (res) => {
            if (res?.status === 409) {
                const body = await res.json().catch(() => null);
                if (body?.code === 'account-changed') onAccountChanged?.();
            }
        }).catch(() => {});
        onActivity?.();
    }

    async function acquireWakeLock() {
        try {
            if (!wakeLock && globalThis.navigator?.wakeLock && !globalThis.document?.hidden) {
                wakeLock = await globalThis.navigator.wakeLock.request('screen');
                wakeLock.addEventListener?.('release', () => { wakeLock = null; });
            }
        } catch { /* unsupported or blocked */ }
    }

    async function releaseWakeLock() {
        try { await wakeLock?.release?.(); } catch { /* ignore */ }
        wakeLock = null;
    }

    return {
        RELAY,
        PROTOCOL_VERSION,
        rawFetch,
        checkGate,
        touchGate,
        acquireWakeLock,
        releaseWakeLock,
        get gateEnabled() { return gateEnabled; },
        get accountHandle() { return accountHandle; },
        setAccountHandle(handle) { accountHandle = typeof handle === 'string' ? handle.trim() : ''; },

        // Health, Relay & Gate-safe opaque sync SSE stream (NEVER native EventSource, NEVER X-Depart-Try!)
        ping: (signal) => jsonGet('/api/ping', signal).then(r => r.data),
        pingNoRetry: (signal) => rawFetch('/api/ping', { method: 'GET', signal }, { retryAfterUnlock: false, timeoutMs: 4000 }),
        relayPing: (signal) => jsonGet(`${RELAY}/ping`, signal).then(r => r.data),
        relayHealth: (signal) => jsonGet(`${RELAY}/health`, signal).then(r => r.data),
        openEvents: (signal) => rawFetch('/api/events', {
            method: 'GET',
            headers: { Accept: 'text/event-stream' },
            signal,
        }),

        // Characters
        getCharacter: (avatar, signal) => jsonPost('/api/characters/get', { avatar_url: avatar }, {}, signal).then(r => r.data),
        createCharacter: (payload, signal) => jsonPost('/api/characters/create', payload, diskTryHdrs(), signal).then(r => r.data),
        editCharacter: (payload, signal) => jsonPost('/api/characters/edit', payload, diskTryHdrs(), signal).then(r => r.data),

        // Stories (Try-aware routing — NEVER mixes Try and disk endpoints)
        listStories: (signal) => jsonGet('/api/stories', signal).then(r => r.data),
        searchStories: (query, signal) => jsonPost('/api/stories/search', { query }, {}, signal).then(r => r.data),
        renameChat: (avatar, originalFile, renamedFile, signal) =>
            jsonPost('/api/chats/rename', { avatar_url: avatar, original_file: originalFile, renamed_file: renamedFile }, diskTryHdrs(), signal).then(r => r.data),
        deleteChat: (avatar, file, signal) =>
            jsonPost('/api/chats/delete', { avatar_url: avatar, file_name: file }, diskTryHdrs(), signal).then(r => r.data),
        chatStamp: (avatar, file, keys = false, signal = undefined) =>
            jsonGet(`${RELAY}/chat-stamp?avatar=${encodeURIComponent(avatar)}&file=${encodeURIComponent(file)}${keys ? '&keys=1' : ''}`, signal).then(r => r.data),

        async loadStory({ avatar, file, tryId = '' }, signal) {
            if (tryId) {
                const { data, headers } = await jsonPost(`${RELAY}/memory/chats/get`, {
                    avatar_url: avatar, file_name: file, tryId,
                }, {}, signal);
                return { lines: Array.isArray(data) ? data : [], stamp: headers.get('x-depart-stamp') || '' };
            }
            const { data, headers } = await jsonPost('/api/chats/get', {
                avatar_url: avatar, file_name: file,
            }, {}, signal);
            return { lines: Array.isArray(data) ? data : [], stamp: headers.get('x-depart-stamp') || '' };
        },

        async saveStory({ avatar, file, tryId = '', lines, rawChatJson = '', expectedStamp = '' }, signal) {
            if (tryId) {
                const payload = { avatar_url: avatar, file_name: file, tryId, chat: lines };
                if (expectedStamp) payload.expected = expectedStamp;
                const { headers } = await jsonPost(`${RELAY}/memory/chats/save`, payload, {}, signal);
                return { stamp: headers.get('x-depart-stamp') || '' };
            }
            const hdrs = { ...diskTryHdrs(), ...(expectedStamp ? { 'X-Depart-If-Stamp': expectedStamp } : {}) };
            const req = rawChatJson
                ? { rawBody: `{"avatar_url":${JSON.stringify(avatar)},"file_name":${JSON.stringify(file)},"chat":${rawChatJson}}`, headers: hdrs, signal }
                : { body: { avatar_url: avatar, file_name: file, chat: lines }, headers: hdrs, signal };
            const { data, headers } = await jsonRequest('POST', '/api/chats/save', req);
            return { stamp: headers.get('x-depart-stamp') || data.stamp || '' };
        },

        // Story Cards Books (Try-aware routing)
        listBooks: (signal) => jsonPost('/api/books/list', {}, {}, signal).then(r => r.data),

        async loadBook({ name, avatar = '', file = '', tryId = '' }, signal) {
            if (tryId) {
                const { data, headers } = await jsonPost(`${RELAY}/memory/books/get`, {
                    name, avatar_url: avatar, file, tryId,
                }, {}, signal);
                return { data, rev: Number(headers.get('x-depart-book') || 0), stamp: '' };
            }
            const { data, headers } = await jsonPost('/api/books/get', { name }, {}, signal);
            return { data, rev: 0, stamp: headers.get('x-depart-book-stamp') || '' };
        },

        async saveBook({ name, data, avatar = '', file = '', tryId = '', expectedStamp = '', expectedRev = undefined }, signal) {
            if (tryId) {
                const body = { name, data, avatar_url: avatar, file, tryId };
                if (expectedRev !== undefined) body.expected = expectedRev;
                const { headers } = await jsonPost(`${RELAY}/memory/books/edit`, body, {}, signal);
                return { rev: Number(headers.get('x-depart-book') || 0), stamp: '' };
            }
            const hdrs = { ...diskTryHdrs(), ...(expectedStamp ? { 'X-Depart-Book-Stamp': expectedStamp } : {}) };
            const { headers } = await jsonPost('/api/books/edit', { name, data }, hdrs, signal);
            return { rev: 0, stamp: headers.get('x-depart-book-stamp') || '' };
        },

        // Private Tries & Forks
        listTries: (signal) => jsonGet(`${RELAY}/memory/list`, signal).then(r => r.data),
        createTry: ({ avatar, file, parent = '', book = '', character = 'Depart' }, signal) =>
            jsonPost(`${RELAY}/memory/create`, {
                avatar, file, parent, book, character, isolated: true, protocol: PROTOCOL_VERSION,
            }, {}, signal).then(r => r.data),
        reviewTry: ({ avatar, file, tryId, expected }, signal) =>
            jsonPost(`${RELAY}/memory/review`, { avatar_url: avatar, file, tryId, expected }, {}, signal).then(r => r.data),
        keepTry: ({ avatar, file, tryId, expected, revision, title, share = false, resolve = '' }, signal) =>
            jsonPost(`${RELAY}/memory/keep`, {
                avatar_url: avatar, file, tryId, expected, revision, title, share, resolve,
            }, {}, signal).then(r => r.data),
        deleteFork: ({ avatar, file, tryId = '', temporary = false }, signal) =>
            jsonPost(`${RELAY}/delete-fork`, { avatar, file, tryId, temporary }, {}, signal).then(r => r.data),

        // Settings
        getSettings: (signal) => jsonPost('/api/settings/get', {}, {}, signal).then(r => r.data),
        saveSettings: (payload, signal) => jsonPost('/api/settings/save', payload, diskTryHdrs(), signal).then(r => r.data),

        // Models
        listModels: (signal) => jsonGet(`${RELAY}/models`, signal).then(r => r.data),
        switchModel: (id, signal) => jsonPost(`${RELAY}/models/switch`, { model: id }, {}, signal).then(r => r.data),
        listImageModels: (signal) => jsonGet(`${RELAY}/image-models`, signal).then(r => r.data),
        props: (signal) => jsonPost('/api/backends/text-completions/props', {}, {}, signal).then(r => r.data),
        nameBreakers: ({ names, privateTry = false }, signal) =>
            jsonPost(`${RELAY}/name-breakers`, { names, privateTry }, {}, signal).then(r => r.data),

        // Voices (JSON + binary-framed progressive PCM streaming + uncompressed WAV upload)
        voicesRaw: (payload, signal) => rawFetch(`${RELAY}/voices`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...diskTryHdrs() },
            body: JSON.stringify(payload),
            signal,
        }),
        uploadVoiceRaw: (payload, signal) => rawFetch(`${RELAY}/voices/upload`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...diskTryHdrs() },
            body: JSON.stringify(payload),
            signal,
        }, { timeoutMs: 45_000 }),

        // Scene Painting & Try-Safe Image Deletion
        // paintPing(lorasFile?, signal?) — legacy paintPing(signal) still accepted.
        paintPing: (lorasOrSignal, maybeSignal) => {
            const lorasFile = typeof lorasOrSignal === 'string' ? lorasOrSignal.trim() : '';
            const signal = typeof lorasOrSignal === 'string' ? maybeSignal : lorasOrSignal;
            return jsonGet(`${RELAY}/paint/ping${lorasFile ? `?lorasFile=${encodeURIComponent(lorasFile)}` : ''}`, signal).then(r => r.data);
        },
        paintStart: (payload, signal) => jsonPost(`${RELAY}/paint`, payload, {}, signal).then(r => r.data),
        paintStatus: ({ job, tryId = '' }, signal) =>
            jsonGet(`${RELAY}/paint/status?job=${encodeURIComponent(job)}${tryId ? `&tryId=${encodeURIComponent(tryId)}` : ''}`, signal, 10_000).then(r => r.data),
        paintCancel: (job) => jsonPost(`${RELAY}/paint/cancel`, { job }).then(r => r.data).catch(() => ({ ok: false })),
        // In-RAM staged candidates: commit writes only kept URLs to disk; discard zero-fills server RAM.
        paintCommitStaged: ({ keepUrls = [], discardUrls = [], avatar = '', chat = '' } = {}, signal) =>
            jsonPost(`${RELAY}/paint/staged/commit`, {
                keepUrls,
                discardUrls,
                ...(avatar ? { avatar } : {}),
                ...(chat ? { chat } : {}),
            }, diskTryHdrs(), signal).then(r => r.data),
        paintDiscardStaged: (urls = [], signal) => {
            const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
            if (!list.length) return Promise.resolve({ ok: true });
            return jsonPost(`${RELAY}/paint/staged/discard`, { urls: list }, {}, signal, 10_000).then(r => r.data).catch(() => ({ ok: false }));
        },
        uploadImage: ({ character = 'Depart', data }, signal) =>
            jsonPost('/api/images/upload', { character, data }, diskTryHdrs(), signal, 30_000).then(r => r.data),
        async deleteImage({ path, tryId = '' }, signal) {
            const clean = String(path || '').replace(/^\/+/, '');
            if (!clean) return { ok: true };
            if (clean.startsWith(MEMORY_PIC_PREFIX)) {
                const res = await rawFetch(`${RELAY}/memory/images/delete`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: clean, tryId }),
                    signal,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return { ok: true };
            }
            // Inside a Try, inherited disk pictures belong to the parent story and must never be unlinked.
            if (tryId) return { ok: true, inherited: true };
            return jsonPost('/api/images/delete', { path: clean }, diskTryHdrs(), signal).then(r => r.data);
        },

        // In-Process Server-Side Prompt Builder, Read-Only Pre-Read, Helper & Relay Turn Streaming
        buildPrompt: (payload, signal) => jsonPost('/api/depart/build-prompt', payload, {}, signal).then(r => r.data),
        async preRead(payload, signal) {
            try {
                const res = await rawFetch('/api/depart/pre-read', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal,
                }, { timeoutMs: 180_000 });
                if (!res || res.status === 204 || !res.ok) return null;
                return await res.json().catch(() => null);
            } catch {
                return null;
            }
        },
        helper: (payload, signal) => jsonPost('/api/depart/helper', payload, {}, signal, 180_000).then(r => r.data),
        startTurn: ({ id, avatar, chat, type = 'normal', len = 0, device = '', read = 'off', prediction = '', params }, signal) =>
            rawFetch(`${RELAY}/start?id=${encodeURIComponent(id)}&avatar=${encodeURIComponent(avatar)}&chat=${encodeURIComponent(chat)}&type=${encodeURIComponent(type)}&len=${len}&device=${encodeURIComponent(device)}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Depart-Read': read,
                    ...(prediction ? { 'X-Depart-Prediction': prediction } : {}),
                },
                body: JSON.stringify(params),
                signal,
            }),
        predictRaw: (subpath, body, signal) => rawFetch(`${RELAY}${subpath}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        }),
        streamTurn: (id, from, signal) => rawFetch(`${RELAY}/stream?id=${encodeURIComponent(id)}&from=${from}`, { method: 'GET', signal }),
        async statusTurn(id, signal) {
            const res = await rawFetch(`${RELAY}/status?id=${encodeURIComponent(id)}`, { method: 'GET', signal }, { timeoutMs: 8000 });
            if (res.status === 404) return { state: 'missing' };
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
            return data;
        },
        ackTurn: (id, received) => {
            const url = `${RELAY}/ack?id=${encodeURIComponent(id)}&received=${received}`;
            const headers = withAccountHeader(url);
            return fetchImpl(url, {
                method: 'POST', keepalive: true, cache: 'no-store', credentials: 'same-origin',
                ...(headers ? { headers } : {}),
                signal: withTimeout(undefined, 5000),
            }).then(r => r?.text?.()).catch(() => {});
        },
        abortTurn: (id) => jsonPost(`${RELAY}/abort?id=${encodeURIComponent(id)}`, {}, {}, undefined, 5000).catch(() => ({})),
        pendingTurn: (avatar, chat, signal) =>
            jsonGet(`${RELAY}/pending?avatar=${encodeURIComponent(avatar)}&chat=${encodeURIComponent(chat)}`, signal, 8000).then(r => r.data),

        // Native Importer, Optional Importers Add-on & Per-Story World Rules
        importStory: (payload, signal) => jsonPost('/api/import/story', payload, diskTryHdrs(), signal).then(r => r.data),
        importBook: (payload, signal) => jsonPost('/api/import/book', payload, diskTryHdrs(), signal).then(r => r.data),
        importCharacter: (payload, signal) => jsonPost('/api/import/character', payload, diskTryHdrs(), signal).then(r => r.data),
        getImportersAddonStatus: (signal) => jsonGet('/api/addons/importers/status', signal, 10_000).then(r => r.data),
        installImportersAddon: (signal) => jsonPost('/api/addons/importers/install', {}, diskTryHdrs(), signal, 45_000).then(r => r.data),
        removeImportersAddon: (signal) => jsonDelete('/api/addons/importers', signal, 15_000, diskTryHdrs()).then(r => r.data),
        previewExternalImport: (payload, signal) => jsonPost('/api/import/external/preview', payload, diskTryHdrs(), signal).then(r => r.data),
        commitExternalImport: (payload, signal) => jsonPost('/api/import/external/commit', payload, diskTryHdrs(), signal).then(r => r.data),
        listWorldRuleSources: (signal) => jsonGet('/api/depart/world-rules/sources', signal).then(r => r.data),
        importWorldRules: (payload, signal) => jsonPost('/api/depart/world-rules/import', payload, {}, signal).then(r => r.data),
        saveWorldRulesPack: (payload, signal) => jsonPost('/api/depart/world-rules/packs', payload, diskTryHdrs(), signal).then(r => r.data),
        deleteWorldRulesPack: (id, signal) => jsonDelete(`/api/depart/world-rules/packs/${encodeURIComponent(id)}`, signal, 20_000, diskTryHdrs()).then(r => r.data),

        // Guided First-Run, Local AI & Remote API Setup
        listRemoteModels: ({ refresh = false } = {}, signal) =>
            jsonGet(`${RELAY}/remote-models${refresh ? '?refresh=1' : ''}`, signal, 20_000).then(r => r.data),
        updateRouting: (payload, signal, retryAfterUnlock = false) =>
            jsonPost(`${RELAY}/routing`, payload, diskTryHdrs(), signal, 12_000, retryAfterUnlock).then(r => r.data),
        getSetupStatus: (signal) => jsonGet('/api/setup/status', signal, 10_000).then(r => r.data),
        probeSetup: (payload, signal) => jsonPost('/api/setup/probe', payload, {}, signal, 10_000).then(r => r.data),
        applySetup: (payload, signal, retryAfterUnlock = false) => jsonPost('/api/setup/apply', payload, diskTryHdrs(), signal, 15_000, retryAfterUnlock).then(r => r.data),
        probeRemoteApi: (payload, signal, retryAfterUnlock = false) =>
            jsonPost('/api/setup/probe-api', payload, {}, signal, 20_000, retryAfterUnlock).then(r => r.data),
        applyRemoteApi: (payload, signal, retryAfterUnlock = false) =>
            jsonPost('/api/setup/apply-api', payload, diskTryHdrs(), signal, 20_000, retryAfterUnlock).then(r => r.data),
        probeAddon: (payload, signal) => jsonPost('/api/setup/probe-addon', payload, {}, signal, 10_000).then(r => r.data),
        applyAddon: (payload, signal, retryAfterUnlock = false) => jsonPost('/api/setup/apply-addon', payload, diskTryHdrs(), signal, 15_000, retryAfterUnlock).then(r => r.data),
        previewVoice: (payload, signal) => rawFetch('/api/setup/preview-voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload || {}),
            signal,
        }, { timeoutMs: 20_000, retryAfterUnlock: false }),
        downloadStatus: (signal) => jsonGet('/api/setup/download', signal, 10_000).then(r => r.data),
        startDownload: (payload, signal, retryAfterUnlock = false) => jsonPost('/api/setup/download', payload, diskTryHdrs(), signal, 15_000, retryAfterUnlock).then(r => r.data),
        startLocalEngine: (signal, retryAfterUnlock = false) => jsonPost('/api/setup/start-engine', {}, diskTryHdrs(), signal, 15_000, retryAfterUnlock).then(r => r.data),

        // On-demand & Opt-in Daily Updates (never connects to GitHub unless triggered or opted in)
        getUpdateStatus: (signal) => jsonGet('/api/update/status', signal, 10_000).then(r => r.data),
        setUpdatePreferences: (payload, signal) => jsonPost('/api/update/preferences', payload, diskTryHdrs(), signal, 10_000).then(r => r.data),
        checkForUpdates: (signal) => jsonPost('/api/update/check', {}, diskTryHdrs(), signal, 25_000).then(r => r.data),
        applyUpdate: (planId, signal) => jsonPost('/api/update/apply', { planId }, diskTryHdrs(), signal, 180_000, false).then(r => r.data),
    };
}
