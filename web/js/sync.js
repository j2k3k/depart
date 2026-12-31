/**
 * Gate-Safe Multi-Device Push Sync (`/api/events` ReadableStream SSE),
 * Same-Browser Tab Sync (`BroadcastChannel('depart-sync')`), 30s Fallback Poll,
 * and Remote Story/Book/Settings/Model Sync Helpers.
 *
 * Privacy invariants:
 *  - NEVER uses native EventSource (so Gate 401/409 & X-Depart-Account flow through api.rawFetch).
 *  - Closes `/api/events` immediately on `document.hidden` / `pagehide` and never carries prose or Try data.
 *  - Honors `shared/lib/account-session.js` `TAB_ID` + handle contract so same-tab / same-account
 *    unlocks never trigger spurious reloads.
 */
import {
    SYNC_CHANNEL_NAME,
    RECONNECT_URL,
    TAB_ID,
    broadcastAccountChanged as broadcastAccountSessionChanged,
    shouldTriggerAccountChange,
} from '../../shared/lib/account-session.js';
import { parseSseFrames } from './api.js';
import { isAppLocked } from './gate-ui.js';

const ALLOWED_SYNC_EVENTS = new Set(['story-saved', 'book-saved', 'settings-saved', 'model-changed']);

export function parseSseEventBlock(block) {
    const frame = (block && typeof block === 'object')
        ? block
        : parseSseFrames('', block, { mode: 'block', flush: true }).events[0];
    if (!frame?.data) return null;
    try {
        const parsed = JSON.parse(frame.data);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const type = String(parsed.type || frame.event || '');
            return type ? { ...parsed, type } : null;
        }
    } catch { /* ignore malformed SSE JSON */ }
    return frame.event ? { type: frame.event } : null;
}

export function getActiveBookContext(store) {
    const { session, rawSettings } = store.state;
    const meta = session.lines.length ? store.getMeta() : {};
    const extraBooks = Array.isArray(meta.extraBooks) ? meta.extraBooks.filter(Boolean) : [];
    const wiSettings = (rawSettings?.cardScan && typeof rawSettings.cardScan === 'object') ? rawSettings.cardScan : {};
    if (session.tryId || meta.isolate) return { extraBooks, characterBooks: [], wiSettings };
    const charWorld = session.character?.data?.extensions?.world || session.character?.extensions?.world || '';
    return { extraBooks, characterBooks: charWorld ? [charWorld] : [], wiSettings };
}

export function lastNonSystemText(msgs) {
    for (let i = (msgs?.length || 0) - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && !m.is_system && typeof m.mes === 'string') return m.mes;
    }
    return '';
}

export function createRemoteSyncHandlers({
    store,
    api,
    persistence,
    storyScrollEl,
    applyAppearance,
    cancelBackgroundWork,
    getDeps,
}) {
    let breakersInFlight = null;
    let breakersSeq = 0;

    async function refreshNameBreakers() {
        const { session } = store.state;
        const gen = session.generation;
        const cardNames = store.getAllBookEntries()
            .map(r => r.entry)
            .filter(e => e && !e.disable && e.comment)
            .map(e => String(e.comment).trim());
        const names = [...new Set([store.activeSettings().userName, store.getMeta().playerName, ...cardNames].filter(Boolean))].slice(0, 40);
        if (!names.length) {
            session.nameBreakers = [];
            session.nameBreakersKey = '';
            return;
        }
        const cacheKey = `${store.state.models.current || ''}|${names.slice().sort().join('|')}`;
        if (session.nameBreakersKey === cacheKey && Array.isArray(session.nameBreakers)) return;
        if (breakersInFlight && breakersInFlight.gen === gen && breakersInFlight.key === cacheKey) {
            return breakersInFlight.promise;
        }
        const seq = ++breakersSeq;
        const promise = (async () => {
            try {
                const res = await api.nameBreakers({ names, privateTry: !!session.tryId }, session.controller.signal);
                if (seq === breakersSeq && store.isCurrent(gen) && Array.isArray(res?.breakers)) {
                    session.nameBreakers = res.breakers;
                    session.nameBreakersKey = cacheKey;
                }
            } catch { /* non-fatal */ }
        })().finally(() => {
            if (breakersInFlight?.promise === promise) breakersInFlight = null;
        });
        breakersInFlight = { gen, key: cacheKey, promise };
        return promise;
    }

    async function loadExtraBooksForSession(gen, { refreshBreakers = true } = {}) {
        const { session } = store.state;
        if (!store.isCurrent(gen)) return;
        const bookCtx = getActiveBookContext(store);
        const names = [...new Set([...(bookCtx.extraBooks || []), ...(bookCtx.characterBooks || [])])].filter(n => n && n !== session.book);
        const nextMap = new Map();
        await Promise.all(names.map(async (name) => {
            try {
                const loaded = await api.loadBook({ name }, session.controller.signal);
                if (!store.isCurrent(gen)) return;
                nextMap.set(name, { data: loaded?.data?.entries ? loaded.data : { entries: {} }, stamp: loaded?.stamp || '' });
            } catch { /* missing or unreadable book */ }
        }));
        if (!store.isCurrent(gen)) return;
        session.extraBooksData = nextMap;
        const { tools, sceneDrawer } = getDeps();
        tools?.render?.({ preserveActiveForm: true });
        sceneDrawer?.render?.();
        if (refreshBreakers) void refreshNameBreakers();
    }

    async function reloadCurrentStory() {
        const { session } = store.state;
        if (!session.avatar || !session.file || session.tryId) return;
        const gen = session.generation;
        cancelBackgroundWork?.();
        const nearBottom = (storyScrollEl.scrollHeight - storyScrollEl.scrollTop - storyScrollEl.clientHeight) < 120;
        const prevTop = storyScrollEl.scrollTop;
        const { lines, stamp } = await api.loadStory({ avatar: session.avatar, file: session.file }, session.controller.signal);
        if (!store.isCurrent(gen) || store.state.generating.active || session.editingPassage !== null || persistence.isSaving()) return;
        const { voices, chrome, renderer, composer, sceneDrawer, tools } = getDeps();
        voices?.stop?.();
        Object.assign(session, {
            lines,
            stamp,
            undoStack: [],
            redoStack: [],
            windowStats: store.getMeta().windowStats || null,
            cardPosition: null,
        });
        const book = lines[0]?.chat_metadata?.book || session.book;
        if (book) {
            const loaded = await api.loadBook({ name: book }, session.controller.signal).catch(() => null);
            if (!store.isCurrent(gen)) return;
            if (loaded?.data?.entries) {
                session.book = book;
                session.bookData = loaded.data;
                session.bookStamp = loaded.stamp || '';
            }
        }
        chrome?.renderHeader?.();
        renderer?.render?.();
        composer?.render?.();
        sceneDrawer?.render?.();
        tools?.render?.({ preserveActiveForm: true, onlyTab: 'memory' });
        if (nearBottom) renderer?.scrollToBottom?.(false);
        else storyScrollEl.scrollTop = prevTop;
    }

    async function syncBooksFromRemote() {
        const { session, generating } = store.state;
        if (session.tryId || generating.active || persistence.isSaving()) return;
        const gen = session.generation;
        if (session.book) {
            const loaded = await api.loadBook({ name: session.book }, session.controller.signal).catch(() => null);
            if (!store.isCurrent(gen) || store.state.generating.active || persistence.isSaving()) return;
            if (loaded?.data?.entries && (!loaded.stamp || loaded.stamp !== session.bookStamp)) {
                session.bookData = loaded.data;
                session.bookStamp = loaded.stamp || session.bookStamp;
            }
        }
        await loadExtraBooksForSession(gen);
    }

    async function syncSettingsFromRemote() {
        const { session, generating } = store.state;
        if (session.tryId || generating.active || persistence.isSaving()) return;
        const seqBefore = persistence.settingsSaveSeq();
        const setRes = await api.getSettings(session.controller.signal).catch(() => null);
        if (!setRes || store.state.session.tryId || store.state.generating.active
            || persistence.isSaving() || persistence.settingsSaveSeq() !== seqBefore) {
            return;
        }
        store.applyServerSettings(setRes);
        applyAppearance?.();
        getDeps().tools?.render?.({ preserveActiveForm: true });
    }

    async function handleRemoteModelChanged() {
        const { session } = store.state;
        session.lastStoryPromptToken = '';
        session.nameBreakersKey = '';
        await getDeps().turnRunner?.refreshModels?.();
        void refreshNameBreakers();
    }

    return {
        refreshNameBreakers,
        loadExtraBooksForSession,
        reloadCurrentStory,
        syncBooksFromRemote,
        syncSettingsFromRemote,
        handleRemoteModelChanged,
    };
}

export function createSyncController({
    store,
    api,
    toast,
    onReloadCurrentStory = null,
    onBookChanged = null,
    onSettingsChanged = null,
    onModelChanged = null,
    onLibraryChanged = null,
    onAccountChanged = null,
    onEventsOpen = null,
    onEventsDropped = null,
    isSaving = () => false,
    broadcastChannelFactory = null,
    reportEvent = () => {},
}) {
    const tabId = TAB_ID;
    const seenEventKeys = new Set();
    let syncTimer = null;
    let syncChecking = false;
    let destroyed = false;

    let eventsStarted = false;
    let sseCtrl = null;
    let sseConnected = false;
    let sseUnsupported = false;
    let sseReconnectTimer = null;
    let sseBackoffMs = 2000;

    let syncChannel = null;
    try {
        if (typeof broadcastChannelFactory === 'function') syncChannel = broadcastChannelFactory(SYNC_CHANNEL_NAME);
        else if (typeof globalThis.BroadcastChannel === 'function') syncChannel = new globalThis.BroadcastChannel(SYNC_CHANNEL_NAME);
        syncChannel?.unref?.();
    } catch {
        syncChannel = null;
    }

    function broadcastSync(ev) {
        if (!syncChannel || !ev || !ALLOWED_SYNC_EVENTS.has(ev.type)) return;
        // Never leak Try session activity onto cross-tab broadcast channel
        if (store.state.session.tryId && ev.type !== 'model-changed') return;
        const clean = {
            type: ev.type,
            tabId,
            handle: store.state.account?.handle || '',
            at: Number(ev.at) || Date.now(),
            ...(ev.action ? { action: String(ev.action) } : {}),
            ...(ev.stamp ? { stamp: String(ev.stamp) } : {}),
            ...(ev.revision !== undefined ? { revision: ev.revision } : {}),
            ...(Number.isInteger(ev.seq) ? { seq: ev.seq } : {}),
        };
        try { syncChannel.postMessage(clean); } catch { /* ignore closed channel */ }
    }

    function broadcastAccountChanged({ handle = '', reason = '' } = {}) {
        if (typeof broadcastChannelFactory === 'function') {
            if (!syncChannel) return;
            try {
                syncChannel.postMessage({
                    type: 'account-changed',
                    tabId,
                    handle: String(handle || '').trim(),
                    reason: String(reason || ''),
                    at: Date.now(),
                });
            } catch { /* ignore closed channel */ }
            return;
        }
        broadcastAccountSessionChanged({ handle, reason, tabId });
    }

    function handleSyncEvent(ev, { fromBroadcast = false } = {}) {
        if (destroyed || !ev || !ALLOWED_SYNC_EVENTS.has(ev.type)) return;
        if (Number.isInteger(ev.seq)) {
            const key = `${ev.type}:${ev.seq}:${ev.at ?? ''}`;
            if (seenEventKeys.has(key)) return;
            seenEventKeys.add(key);
            if (seenEventKeys.size > 64) seenEventKeys.delete(seenEventKeys.values().next().value);
        }
        const { session, generating } = store.state;

        if (ev.type === 'model-changed') {
            reportEvent('sync', 'sync_model_changed');
            void Promise.resolve(onModelChanged?.(ev)).catch(() => {});
            if (!fromBroadcast) broadcastSync(ev);
            return;
        }

        if (store.activeSettings().syncEnabled === false) return;

        if (ev.type === 'story-saved') {
            if (ev.stamp && session.stamp && ev.stamp === session.stamp) return;
            if (!fromBroadcast) broadcastSync(ev);
            if (store.state.ui.libraryOpen && store.state.ui.libraryView === 'list') {
                void Promise.resolve(onLibraryChanged?.(ev)).catch(() => {});
            }
            if (!session.tryId) void checkSyncNow();
            return;
        }

        if (ev.type === 'book-saved') {
            const matchesMain = Boolean(ev.stamp && session.bookStamp && ev.stamp === session.bookStamp);
            const matchesExtra = Boolean(ev.stamp && session.extraBooksData instanceof Map
                && [...session.extraBooksData.values()].some(b => b?.stamp && b.stamp === ev.stamp));
            if (matchesMain || matchesExtra) return;
            reportEvent('sync', 'sync_book_changed');
            if (!fromBroadcast) broadcastSync(ev);
            if (!session.tryId && !generating.active && !isSaving()) {
                void Promise.resolve(onBookChanged?.(ev)).catch(() => {});
            }
            return;
        }

        if (ev.type === 'settings-saved') {
            if (ev.stamp && store.state.settingsStamp && ev.stamp === store.state.settingsStamp) return;
            if (ev.revision !== undefined && store.state.rawSettings?.pictureCardsRevision !== undefined
                && ev.revision === store.state.rawSettings.pictureCardsRevision && ev.action === 'picture-cards') {
                return;
            }
            reportEvent('sync', 'sync_settings_changed');
            if (!fromBroadcast) broadcastSync(ev);
            if (!session.tryId && !generating.active && !isSaving()) {
                void Promise.resolve(onSettingsChanged?.(ev)).catch(() => {});
            }
        }
    }

    const onChannelMessage = (e) => {
        const msg = e?.data;
        if (!msg || typeof msg !== 'object') return;
        const localHandle = store.state.account?.handle || '';
        if (msg.type === 'account-changed') {
            if (!shouldTriggerAccountChange(msg, localHandle, { selfTabId: tabId })) return;
            if (typeof onAccountChanged === 'function') onAccountChanged();
            else if (typeof globalThis.location?.replace === 'function') globalThis.location.replace(RECONNECT_URL);
            return;
        }
        if (msg.tabId === tabId || !ALLOWED_SYNC_EVENTS.has(msg.type)) return;
        if (msg.type !== 'model-changed' && msg.handle && localHandle && msg.handle !== localHandle) return;
        reportEvent('sync', 'sync_bc_received');
        handleSyncEvent(msg, { fromBroadcast: true });
    };
    if (syncChannel) {
        if (typeof syncChannel.addEventListener === 'function') syncChannel.addEventListener('message', onChannelMessage);
        else syncChannel.onmessage = onChannelMessage;
    }

    function clearSseReconnect() {
        if (sseReconnectTimer) {
            clearTimeout(sseReconnectTimer);
            sseReconnectTimer = null;
        }
    }

    function disconnectEvents() {
        clearSseReconnect();
        const ctrl = sseCtrl;
        sseCtrl = null;
        sseConnected = false;
        if (ctrl) {
            try { ctrl.abort(); } catch { /* ignore */ }
        }
    }

    const isLockedOrHidden = () => isAppLocked({ includeHidden: true });

    function scheduleEventsReconnect(delayMs = sseBackoffMs) {
        if (destroyed || !eventsStarted || sseUnsupported || isLockedOrHidden()) return;
        clearSseReconnect();
        const jitter = Math.round(Math.random() * 400);
        sseReconnectTimer = setTimeout(() => {
            sseReconnectTimer = null;
            void connectEvents();
        }, Math.max(500, delayMs) + jitter);
        sseReconnectTimer.unref?.();
    }

    async function connectEvents() {
        if (destroyed || !eventsStarted || sseUnsupported || sseCtrl) return;
        if (isLockedOrHidden() || typeof api?.openEvents !== 'function') return;
        const ctrl = new AbortController();
        sseCtrl = ctrl;
        try {
            const res = await api.openEvents(ctrl.signal);
            if (destroyed || ctrl.signal.aborted) return;
            if (!res) {
                sseCtrl = null;
                scheduleEventsReconnect();
                return;
            }
            if (res.status === 404 || res.status === 405 || res.status === 501) {
                sseUnsupported = true;
                sseCtrl = null;
                return;
            }
            if (res.status === 429) {
                sseCtrl = null;
                const retrySec = Number(res.headers?.get?.('retry-after')) || 5;
                scheduleEventsReconnect(Math.max(2000, retrySec * 1000));
                return;
            }
            if (!res.ok || !res.body?.getReader) {
                sseCtrl = null;
                sseBackoffMs = Math.min(30_000, sseBackoffMs * 2);
                scheduleEventsReconnect();
                return;
            }
            sseConnected = true;
            sseBackoffMs = 2000;
            reportEvent('sync', 'sync_sse_open');
            try { onEventsOpen?.(); } catch { /* ignore */ }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            try {
                while (!destroyed && !ctrl.signal.aborted) {
                    const { value, done } = await reader.read();
                    const chunk = value
                        ? decoder.decode(value, { stream: !done })
                        : (done ? decoder.decode() : '');
                    if (chunk) {
                        const parsed = parseSseFrames(buf, chunk, { mode: 'block' });
                        buf = parsed.carry;
                        for (const frame of parsed.events) {
                            const ev = parseSseEventBlock(frame);
                            if (ev) handleSyncEvent(ev, { fromBroadcast: false });
                        }
                    }
                    if (done) break;
                }
            } finally {
                try { await reader.cancel(); } catch { /* ignore */ }
            }
            const wasConnected = sseConnected;
            sseConnected = false;
            if (sseCtrl === ctrl) sseCtrl = null;
            reportEvent('sync', 'sync_sse_closed');
            if (!destroyed && !ctrl.signal.aborted && !globalThis.document?.hidden) {
                if (wasConnected && api?.gateEnabled && typeof onEventsDropped === 'function') {
                    void Promise.resolve(onEventsDropped()).catch(() => {});
                }
                scheduleEventsReconnect(sseBackoffMs);
                sseBackoffMs = Math.min(30_000, sseBackoffMs * 2);
            }
        } catch (err) {
            const wasConnected = sseConnected;
            sseConnected = false;
            if (sseCtrl === ctrl) sseCtrl = null;
            if (destroyed || ctrl.signal.aborted || err?.name === 'AbortError' || globalThis.document?.hidden) {
                reportEvent('sync', 'sync_sse_closed');
                return;
            }
            reportEvent('sync', 'sync_sse_error');
            if (wasConnected && api?.gateEnabled && typeof onEventsDropped === 'function') {
                void Promise.resolve(onEventsDropped()).catch(() => {});
            }
            const delay = sseBackoffMs;
            sseBackoffMs = Math.min(30_000, sseBackoffMs * 2);
            scheduleEventsReconnect(delay);
        }
    }

    function startEvents() {
        if (destroyed) return;
        eventsStarted = true;
        if (!isLockedOrHidden()) void connectEvents();
    }

    const onVisibilityChange = () => {
        if (globalThis.document?.hidden) {
            disconnectEvents();
        } else if (eventsStarted && !api?.gateEnabled && !isLockedOrHidden()) {
            // When Gate is enabled, gate-ui.js calls startEvents() from onResume AFTER checkGate().
            void connectEvents();
        }
    };
    const onPageHide = () => { disconnectEvents(); };
    globalThis.document?.addEventListener?.('visibilitychange', onVisibilityChange);
    globalThis.window?.addEventListener?.('pagehide', onPageHide);

    async function checkSyncNow() {
        if (eventsStarted && !api?.gateEnabled && !isLockedOrHidden() && !sseCtrl && !sseUnsupported) {
            void connectEvents();
        }
        if (syncChecking || isLockedOrHidden()) return false;
        const { session, generating, composerOpen } = store.state;
        const s = store.activeSettings();
        if (s.syncEnabled === false || !session.avatar || !session.file || session.tryId || !session.stamp) return false;
        if (generating.active || composerOpen || session.editingPassage !== null || isSaving()) return false;

        syncChecking = true;
        const gen = session.generation;
        const prevStamp = session.stamp;
        try {
            const res = await api.chatStamp(session.avatar, session.file, false, session.controller.signal);
            if (!store.isCurrent(gen) || store.state.generating.active) return false;
            if (res?.exists && res.stamp && res.stamp !== prevStamp && session.stamp === prevStamp) {
                reportEvent('sync', 'sync_remote_newer');
                await onReloadCurrentStory?.();
                toast?.('Synced newer story from another device', 'info');
                return true;
            }
            return false;
        } catch {
            return false;
        } finally {
            syncChecking = false;
        }
    }

    syncTimer = setInterval(() => {
        // Skip redundant 30s polling while live SSE stream is connected (saves iPhone battery)
        if (sseConnected) return;
        void checkSyncNow();
    }, 30_000);
    syncTimer.unref?.();

    function getSyncStatus() {
        return {
            sseConnected,
            sseUnsupported,
            broadcastChannel: !!syncChannel,
        };
    }

    function destroy() {
        destroyed = true;
        eventsStarted = false;
        disconnectEvents();
        clearInterval(syncTimer);
        syncTimer = null;
        globalThis.document?.removeEventListener?.('visibilitychange', onVisibilityChange);
        globalThis.window?.removeEventListener?.('pagehide', onPageHide);
        if (syncChannel) {
            try { syncChannel.removeEventListener?.('message', onChannelMessage); } catch { /* ignore */ }
            try { syncChannel.close?.(); } catch { /* ignore */ }
            syncChannel = null;
        }
    }

    return {
        checkSyncNow,
        startEvents,
        disconnectEvents,
        broadcastSync,
        broadcastAccountChanged,
        getSyncStatus,
        destroy,
    };
}
