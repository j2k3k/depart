/**
 * Unified Depart Frontend Store & StorySession lifecycle.
 *
 * Single-source StorySession AbortController: switching stories, starting a Try,
 * or discarding a Try aborts `session.controller` so no stale stream, sync poll,
 * or late save can ever leak across stories.
 */

import { clearNameSpellingCache } from '../../shared/lib/text.js';
import {
    SESSION_KEYS,
    lastStoryKey,
    draftKey,
    purgeAccountStorage as purgeStoredAccount,
} from '../../shared/lib/account-session.js';

const { DEVICE_ID_KEY, DEFAULT_ACCOUNT_HANDLE, LAST_STORY_KEY_V1, DRAFT_PREFIX_V1 } = SESSION_KEYS;

const DEFAULT_SETTINGS = Object.freeze({
    mode: 'do',
    length: 'auto',
    style: 'balanced',
    theme: 'default', // 'default' (Cantos AI) | 'dark' | 'grimoire' | 'chronicle' | 'light' | 'auto'
    font: 'book',
    fontScale: 1,
    revealMode: 'sentences', // 'sentences' | 'words' | 'instant'
    skipThinking: true,
    rulesEnabled: true,
    rules: '',
    turnReminder: true,
    adaptiveLength: true,
    freshPhrasing: true,
    eventOffers: false,
    memoryEnabled: true,
    steadyWindow: true,
    storyBuffer: true,
    stableCards: true,
    windowPreset: 'standard', // 'full' | 'standard' | 'short'
    qwen4Profile: 'default',
    keepAwake: true,
    syncEnabled: true,
    voiceRate: 1,
    seeNsfw: false,
    paintStyle: 'cinematic',
    paintSteps: 0,
    paintStandardModel: '',
    paintNsfwModel: '',
    userName: 'Traveler',
});

export function createStore({ storage = globalThis.localStorage } = {}) {
    const legacyListeners = new Set();
    const sliceListeners = new Set();
    let pendingTopics = new Set();
    let flushScheduled = false;
    let generation = 0;
    let userNameExplicit = false;

    const state = {
        deviceId: (() => {
            try {
                let id = storage?.getItem(DEVICE_ID_KEY);
                if (!id) {
                    id = 'dev-' + Math.random().toString(36).slice(2, 10);
                    storage?.setItem(DEVICE_ID_KEY, id);
                }
                return id;
            } catch {
                return 'dev-mem';
            }
        })(),
        account: {
            handle: DEFAULT_ACCOUNT_HANDLE,
            username: 'admin',
            role: 'admin',
            isAdmin: true,
            multiAccount: false,
        },
        rawSettings: {},
        defaultPlayerName: DEFAULT_SETTINGS.userName,
        settings: { ...DEFAULT_SETTINGS },
        trySettingsOverlay: null, // Isolates preference changes during a Try (never saved to disk!)
        characters: [],
        tries: [],
        availableBooks: [],
        models: { list: [], current: '', loadedName: '', capabilities: null, routing: null, backend: 'koboldcpp', canSwitch: true, checked: false, switching: false, phase: 'idle' },
        update: { version: '', shortCommit: '', isGitCheckout: false, autoCheck: false, lastCheckedAt: '', available: null },
        nCtx: 32768,

        // Active StorySession
        session: {
            generation: 0,
            controller: new AbortController(),
            avatar: '',
            file: '',
            tryId: '',
            tryLocalOnly: false,
            parent: '',
            book: '',
            stamp: '',
            lines: [], // [header, ...messages]
            linesRev: 0,
            bookData: { entries: {} },
            bookRev: 0,
            bookStamp: '',
            extraBooksData: new Map(), // bookName -> { data, stamp }
            character: null,
            nameBreakers: [],
            windowStats: null,
            cardPosition: null,
            selectedPassage: null,
            editingPassage: null,
            undoStack: [],
            redoStack: [],
        },

        // Composer / Generation transient state (RAM-only)
        composerOpen: false,
        sayTone: '',
        sayExchange: '',
        cueExact: false,
        draftText: '',
        retryNote: '',
        generating: {
            active: false,
            submitting: false,
            jobId: '',
            startedAt: 0,
            controller: null,
            liveIndex: -1,
        },
        painting: null, // { phase, etaSeconds, text, kind, label } | null
        ui: {
            toolsOpen: false,
            toolsTab: 'plot',
            sceneOpen: false,
            libraryOpen: false,
            libraryView: 'list', // 'list' | 'new' | 'import'
            offlineMessage: '',
            unfinishedTry: null,
        },
    };

    function flushSlices() {
        flushScheduled = false;
        if (!pendingTopics.size) return;
        const batch = pendingTopics;
        pendingTopics = new Set();
        const wildcard = batch.has('*');
        for (const sub of [...sliceListeners]) {
            if (sub.sync || !sliceListeners.has(sub)) continue;
            let matched = null;
            if (wildcard || sub.topics === null) {
                matched = new Set(batch);
            } else {
                for (const t of batch) {
                    if (sub.topics.has(t)) (matched ||= new Set()).add(t);
                }
            }
            if (matched) {
                try { sub.fn(state, matched); } catch { /* isolate subscriber error */ }
            }
        }
    }

    function notify(topic = '*') {
        const t = String(topic || '*');
        for (const fn of [...legacyListeners]) {
            if (!legacyListeners.has(fn)) continue;
            try { fn(state, t); } catch { /* isolate subscriber error */ }
        }
        if (!sliceListeners.size) return;
        let hasBatched = false;
        for (const sub of [...sliceListeners]) {
            if (!sliceListeners.has(sub)) continue;
            if (sub.sync) {
                if (t === '*' || sub.topics === null || sub.topics.has(t)) {
                    try { sub.fn(state, new Set([t])); } catch { /* isolate subscriber error */ }
                }
            } else {
                hasBatched = true;
            }
        }
        if (hasBatched) {
            pendingTopics.add(t);
            if (!flushScheduled) {
                flushScheduled = true;
                queueMicrotask(flushSlices);
            }
        }
    }

    function subscribe(topicsOrFn, maybeFn, opts = {}) {
        if (typeof topicsOrFn === 'function') {
            legacyListeners.add(topicsOrFn);
            return () => { legacyListeners.delete(topicsOrFn); };
        }
        if (typeof maybeFn !== 'function') {
            throw new TypeError('store.subscribe(topics, fn) requires a callback function');
        }
        let topics = new Set();
        if (topicsOrFn === '*') {
            topics = null;
        } else if (typeof topicsOrFn === 'string') {
            if (topicsOrFn.trim()) topics.add(topicsOrFn.trim());
        } else if (topicsOrFn && typeof topicsOrFn[Symbol.iterator] === 'function') {
            for (const item of topicsOrFn) {
                const s = String(item || '').trim();
                if (s === '*') { topics = null; break; }
                if (s) topics.add(s);
            }
        }
        const entry = { topics, fn: maybeFn, sync: !!opts?.sync };
        sliceListeners.add(entry);
        return () => { sliceListeners.delete(entry); };
    }

    function hydrateSettings(saved = {}, defaultPlayerName = '') {
        if (!saved || typeof saved !== 'object') return;
        const fallbackName = String(defaultPlayerName || '').trim() || state.defaultPlayerName || DEFAULT_SETTINGS.userName;
        if (defaultPlayerName) state.defaultPlayerName = fallbackName;
        for (const k of Object.keys(DEFAULT_SETTINGS)) {
            if (k !== 'userName' && Object.hasOwn(saved, k) && saved[k] !== undefined) {
                state.settings[k] = saved[k];
            }
        }
        const savedName = typeof saved.userName === 'string' ? saved.userName.trim() : '';
        userNameExplicit = Boolean(savedName && savedName !== DEFAULT_SETTINGS.userName);
        state.settings.userName = userNameExplicit ? savedName : fallbackName;
        if (state.settings.mode === 'talk') state.settings.mode = 'say';
        else if (state.settings.mode === 'direct') state.settings.mode = 'cue';
        else if (state.settings.mode === 'story') {
            state.settings.mode = 'cue';
            state.cueExact = true;
        }
    }

    function setDefaultPlayerName(name) {
        const clean = String(name || '').trim() || DEFAULT_SETTINGS.userName;
        state.defaultPlayerName = clean;
        if (!userNameExplicit) state.settings.userName = clean;
        notify('settings');
    }

    function applyServerSettings(setRes) {
        if (!setRes) return;
        const parsed = typeof setRes.settings === 'string'
            ? JSON.parse(setRes.settings || '{}')
            : (setRes.settings || {});
        state.rawSettings = parsed;
        if (setRes.stamp) state.settingsStamp = setRes.stamp;
        hydrateSettings(parsed, setRes.default_player_name);
        if (Array.isArray(setRes.world_names)) state.availableBooks = setRes.world_names;
    }

    function exportMergedSettings({ includePictureCards = true } = {}) {
        const merged = {
            ...state.rawSettings,
            ...state.settings,
        };
        if (!userNameExplicit) delete merged.userName;
        if (!includePictureCards) {
            delete merged.pictureCards;
            delete merged.pictureCardsRemoved;
            delete merged.pictureCardsRevision;
            delete merged.pictureCardsBaseRevision;
        }
        return merged;
    }

    function activeSettings() {
        return state.session.tryId && state.trySettingsOverlay
            ? { ...state.settings, ...state.trySettingsOverlay }
            : state.settings;
    }

    function updateSetting(key, value) {
        if (state.session.tryId) {
            state.trySettingsOverlay ||= {};
            state.trySettingsOverlay[key] = value;
        } else {
            if (key === 'userName') userNameExplicit = Boolean(String(value || '').trim() && value !== state.defaultPlayerName);
            state.settings[key] = value;
        }
        notify('settings');
    }

    function setAccount(acct = {}) {
        const handle = typeof acct.handle === 'string' && acct.handle.trim() ? acct.handle.trim() : DEFAULT_ACCOUNT_HANDLE;
        const role = acct.role === 'member' ? 'member' : 'admin';
        state.account = {
            handle,
            username: typeof acct.username === 'string' && acct.username.trim() ? acct.username.trim() : (role === 'admin' ? 'admin' : handle),
            role,
            isAdmin: acct.isAdmin !== undefined ? Boolean(acct.isAdmin) : role === 'admin',
            multiAccount: Boolean(acct.multiAccount),
        };
        notify('account');
    }

    function resolveHandle(handle = '') {
        return String(handle || state.account?.handle || '').trim() || DEFAULT_ACCOUNT_HANDLE;
    }

    function loadLastOpenedStory(handle = '') {
        const clean = resolveHandle(handle);
        try {
            const rawV2 = storage?.getItem(lastStoryKey(clean));
            const raw = rawV2 || (clean === DEFAULT_ACCOUNT_HANDLE ? storage?.getItem(LAST_STORY_KEY_V1) : null);
            const parsed = JSON.parse(raw || 'null');
            return (parsed?.avatar && parsed?.file) ? { avatar: parsed.avatar, file: parsed.file } : null;
        } catch {
            return null;
        }
    }

    function saveLastOpenedStory(avatar, file, handle = '') {
        if (!avatar || !file) return;
        try { storage?.setItem(lastStoryKey(resolveHandle(handle)), JSON.stringify({ avatar, file })); } catch { /* ignore */ }
    }

    function clearLastOpenedStory(handle = '') {
        const clean = resolveHandle(handle);
        try {
            storage?.removeItem(lastStoryKey(clean));
            if (clean === DEFAULT_ACCOUNT_HANDLE) storage?.removeItem(LAST_STORY_KEY_V1);
        } catch { /* ignore */ }
    }

    function clearLastOpenedStoryIfMatches(avatar, file, handle = '') {
        const last = loadLastOpenedStory(handle);
        if (last && last.avatar === avatar && last.file === file) clearLastOpenedStory(handle);
    }

    function draftStorageKey(avatar, file) {
        return draftKey(resolveHandle(), avatar, file);
    }

    function loadDraft(avatar, file, tryId) {
        if (tryId || !avatar || !file) return '';
        try {
            const v2 = storage?.getItem(draftStorageKey(avatar, file));
            if (v2) return v2;
            if (resolveHandle() === DEFAULT_ACCOUNT_HANDLE) {
                return storage?.getItem(`${DRAFT_PREFIX_V1}${avatar}::${file}`) || '';
            }
            return '';
        } catch {
            return '';
        }
    }

    function saveDraft(text) {
        state.draftText = String(text ?? '');
        // Privacy invariant: NEVER persist Try drafts to localStorage!
        if (state.session.tryId || !state.session.avatar || !state.session.file) return;
        try {
            const key = draftStorageKey(state.session.avatar, state.session.file);
            if (state.draftText.trim()) storage?.setItem(key, state.draftText);
            else {
                storage?.removeItem(key);
                if (resolveHandle() === DEFAULT_ACCOUNT_HANDLE) {
                    storage?.removeItem(`${DRAFT_PREFIX_V1}${state.session.avatar}::${state.session.file}`);
                }
            }
        } catch { /* ignore storage quota */ }
    }

    function clearDraft() {
        saveDraft('');
    }

    function purgeAccountStorage(handle = '') {
        purgeStoredAccount(String(handle || state.account?.handle || '').trim(), storage);
    }

    /**
     * Atomically ends the previous StorySession (aborting all in-flight network/timers)
     * and initializes a fresh session container.
     */
    function beginSession({
        avatar = '',
        file = '',
        tryId = '',
        tryLocalOnly = false,
        parent = '',
        book = '',
        stamp = '',
        lines = [],
        bookData = null,
        bookRev = 0,
        bookStamp = '',
        character = null,
    } = {}) {
        try { state.session.controller.abort(); } catch { /* ignore */ }
        try { state.generating.controller?.abort(); } catch { /* ignore */ }
        clearNameSpellingCache();
        generation++;
        state.trySettingsOverlay = tryId ? {} : null;
        state.generating = { active: false, submitting: false, jobId: '', startedAt: 0, controller: null, liveIndex: -1 };
        state.sayTone = '';
        state.sayExchange = '';
        state.cueExact = false;
        state.retryNote = '';
        state.session = {
            generation,
            controller: new AbortController(),
            avatar,
            file,
            tryId,
            tryLocalOnly: Boolean(tryId && tryLocalOnly),
            parent,
            book,
            stamp,
            lines,
            linesRev: 0,
            bookData: bookData?.entries ? bookData : { entries: {} },
            bookRev: Number(bookRev) || 0,
            bookStamp: String(bookStamp || ''),
            extraBooksData: new Map(),
            character,
            nameBreakers: [],
            windowStats: null,
            cardPosition: null,
            selectedPassage: null,
            editingPassage: null,
            undoStack: [],
            redoStack: [],
        };
        state.draftText = tryId ? '' : loadDraft(avatar, file, '');
        notify('session');
        return state.session;
    }

    function getBookData(bookName = '') {
        const s = state.session;
        if (!bookName || bookName === s.book) return s.bookData;
        return s.extraBooksData?.get(bookName)?.data || null;
    }

    function getAllBookEntries() {
        const s = state.session;
        const out = [];
        for (const entry of Object.values(s.bookData?.entries || {})) {
            if (entry) out.push({ book: '', isPrimary: true, entry });
        }
        if (s.extraBooksData instanceof Map) {
            for (const [bookName, rec] of s.extraBooksData.entries()) {
                for (const entry of Object.values(rec?.data?.entries || {})) {
                    if (entry) out.push({ book: bookName, isPrimary: false, entry });
                }
            }
        }
        return out;
    }

    function isCurrent(gen) {
        return state.session.generation === gen;
    }

    function getHeader() {
        if (!state.session.lines.length) {
            state.session.lines.push({
                user_name: activeSettings().userName || 'Traveler',
                character_name: state.session.character?.name || 'Depart Narrator',
                chat_metadata: { integrity: crypto.randomUUID?.() || String(Date.now()), depart: {} },
            });
        }
        const h = state.session.lines[0];
        h.chat_metadata ||= {};
        h.chat_metadata.depart ||= {};
        return h;
    }

    function getMeta() {
        return getHeader().chat_metadata.depart;
    }

    function getMessages() {
        return state.session.lines.slice(1);
    }

    const CONTINUITY_KEYS = ['memories', 'storySummary', 'promptSummary', 'arcDigest', 'summaryBase', 'factEdits', 'continuityVersion', 'windowPin'];
    function cloneContinuity(meta) {
        const out = {};
        for (const k of CONTINUITY_KEYS) {
            out[k] = meta && Object.prototype.hasOwnProperty.call(meta, k)
                ? structuredClone(meta[k])
                : undefined;
        }
        return out;
    }
    function restoreContinuity(meta, snap) {
        if (!meta || !snap) return;
        for (const k of CONTINUITY_KEYS) {
            if (snap[k] === undefined) delete meta[k];
            else meta[k] = structuredClone(snap[k]);
        }
    }

    function pushUndoSnapshot({ trackBookmarks = false, trackMemories = false, preclonedMessages = null } = {}) {
        const meta = state.session.lines[0]?.chat_metadata?.depart;
        const curCount = Math.max(0, state.session.lines.length - 1);
        if (Array.isArray(meta?.bookmarks) && meta.bookmarks.some(b => b && b.index >= curCount)) {
            meta.bookmarks = meta.bookmarks.filter(b => b && b.index < curCount);
        }
        state.session.undoStack.push({
            messages: Array.isArray(preclonedMessages) ? preclonedMessages : structuredClone(state.session.lines.slice(1)),
            bookmarks: trackBookmarks ? structuredClone(Array.isArray(meta?.bookmarks) ? meta.bookmarks : []) : null,
            continuity: trackMemories ? cloneContinuity(meta) : null,
        });
        const maxUndo = Math.max(8, Math.min(30, Math.floor(15000 / Math.max(1, curCount))));
        while (state.session.undoStack.length > maxUndo) state.session.undoStack.shift();
        state.session.redoStack = [];
    }

    function applyHistorySnapshot(fromStack, toStack) {
        if (!fromStack.length) return false;
        const snap = fromStack.pop();
        const header = state.session.lines[0];
        const meta = header?.chat_metadata?.depart;
        toStack.push({
            messages: structuredClone(state.session.lines.slice(1)),
            bookmarks: snap.bookmarks !== null ? structuredClone(Array.isArray(meta?.bookmarks) ? meta.bookmarks : []) : null,
            continuity: snap.continuity !== null ? cloneContinuity(meta) : null,
        });
        state.session.lines = header ? [header, ...snap.messages] : snap.messages;
        state.session.linesRev = (state.session.linesRev || 0) + 1;
        if (meta && snap.bookmarks !== null) meta.bookmarks = snap.bookmarks;
        if (meta && snap.continuity !== null) restoreContinuity(meta, snap.continuity);
        state.session.selectedPassage = null;
        state.session.editingPassage = null;
        notify('messages');
        return true;
    }

    function undo() {
        return applyHistorySnapshot(state.session.undoStack, state.session.redoStack);
    }

    function redo() {
        return applyHistorySnapshot(state.session.redoStack, state.session.undoStack);
    }

    return {
        state,
        subscribe,
        notify,
        setAccount,
        hydrateSettings,
        setDefaultPlayerName,
        applyServerSettings,
        exportMergedSettings,
        activeSettings,
        updateSetting,
        loadLastOpenedStory,
        saveLastOpenedStory,
        clearLastOpenedStory,
        clearLastOpenedStoryIfMatches,
        saveDraft,
        clearDraft,
        purgeAccountStorage,
        beginSession,
        isCurrent,
        getHeader,
        getMeta,
        getMessages,
        getBookData,
        getAllBookEntries,
        pushUndoSnapshot,
        undo,
        redo,
    };
}
