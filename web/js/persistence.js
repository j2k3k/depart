/**
 * Depart PWA - Symmetric Transactional Persistence & Unified Deletion Controller.
 *
 * Architectural guarantees:
 *  1. Per-session serialized transactional queue + per-operation `structuredClone` rollback:
 *     UI mutators (`transactMeta`, `transactPassage`, `transactLines`, `transactBookEntry`)
 *     run synchronously when the queue is idle and serialize overlapping writes per session
 *     (and per book). Each op captures its own pre-mutation snapshot only when its turn starts,
 *     rolls back only itself on error, discards stale ops on session switch, and cancels queued
 *     siblings cleanly if an earlier op hits HTTP 409 conflict reload.
 *  2. Symmetric HTTP 409 conflict recovery for BOTH stories (`persistCurrentStory`) and
 *     Story Card books (`persistCurrentBook`), refreshing `stamp` / `bookStamp` from the
 *     host so multi-device edits never permanently brick subsequent saves.
 *  3. Try-safe privacy invariant: inside a Try (`session.tryId`), 409 disk reload branches
 *     and `settings.json` disk writes never execute.
 *  4. Unified `deleteStoryOrFork` shared by More-menu `delete-fork` and Library `[data-del]`,
 *     stopping active streams, flushing in-flight writes, and synchronously detaching the
 *     session generation before HTTP deletion so late stream handlers never resurrect Sync copies.
 */
import { localOnlyMessages } from '../../shared/lib/memory.js';

function formatToastError(errorMessage, err, fallback) {
    const detail = err?.message || String(err || fallback);
    return errorMessage ? `${errorMessage}: ${detail}` : detail;
}

const storyQueues = new WeakMap();
const bookQueues = new WeakMap();

function makeQueue() {
    return { busy: false, epoch: 0, lastConflictRes: null, waiters: [], tail: Promise.resolve() };
}

function getStoryQueue(session) {
    let q = storyQueues.get(session);
    if (!q) {
        q = makeQueue();
        storyQueues.set(session, q);
    }
    return q;
}

function getBookQueue(session, bookKey) {
    let byBook = bookQueues.get(session);
    if (!byBook) {
        byBook = new Map();
        bookQueues.set(session, byBook);
    }
    let q = byBook.get(bookKey);
    if (!q) {
        q = makeQueue();
        byBook.set(bookKey, q);
    }
    return q;
}

function markQueueConflict(queue, res) {
    if (!queue || (res && queue.lastConflictRes === res)) return;
    queue.epoch++;
    queue.lastConflictRes = res || { conflicted: true };
}

function enqueueSessionOp(queue, store, gen, runOp) {
    const myEpoch = queue.epoch;

    const advance = () => {
        while (queue.waiters.length) {
            const next = queue.waiters.shift();
            if (!store.isCurrent(next.gen)) {
                next.resolve({ status: 'stale' });
                continue;
            }
            if (next.myEpoch !== queue.epoch) {
                next.resolve({ status: 'conflicted', res: queue.lastConflictRes });
                continue;
            }
            let p;
            try {
                p = Promise.resolve(next.runOp(queue));
            } catch (err) {
                p = Promise.reject(err);
            }
            p.then(next.resolve, next.reject).finally(advance);
            return;
        }
        queue.busy = false;
    };

    if (!queue.busy) {
        queue.busy = true;
        let resultPromise;
        if (!store.isCurrent(gen)) {
            resultPromise = Promise.resolve({ status: 'stale' });
        } else {
            try {
                resultPromise = Promise.resolve(runOp(queue));
            } catch (err) {
                resultPromise = Promise.reject(err);
            }
        }
        queue.tail = resultPromise.catch(() => {}).finally(advance);
        return resultPromise;
    }

    const resultPromise = new Promise((resolve, reject) => {
        queue.waiters.push({ gen, myEpoch, runOp, resolve, reject });
    });
    const prevTail = queue.tail;
    queue.tail = Promise.all([prevTail.catch(() => {}), resultPromise.catch(() => {})]);
    return resultPromise;
}

function runTransaction({
    queue,
    store,
    gen,
    prepare,
    persist,
    toast = null,
    errorMessage = '',
    fallbackError = 'Could not save story',
    onMutated = null,
    onRollback = null,
}) {
    return enqueueSessionOp(queue, store, gen, async () => {
        const curSession = store.state.session;
        if (!store.isCurrent(gen)) return { status: 'stale' };
        const tx = prepare(curSession);
        if (!tx) return { status: 'cancelled' };
        const { mutate, restore } = tx;
        let keep;
        try {
            keep = mutate(curSession);
        } catch (err) {
            restore();
            throw err;
        }
        if (keep === false) {
            restore();
            return { status: 'cancelled' };
        }
        onMutated?.();
        try {
            const res = await persist();
            if (!store.isCurrent(gen)) return { status: 'stale', res };
            if (res?.conflicted) {
                markQueueConflict(queue, res);
                return { status: 'conflicted', res };
            }
            return { status: 'saved', res };
        } catch (err) {
            if (store.isCurrent(gen)) {
                restore();
                onRollback?.();
                if (toast) toast(formatToastError(errorMessage, err, fallbackError), 'error');
            }
            return { status: 'error', error: err };
        }
    });
}

export function transactMeta(store, persistStoryFn, mutator, {
    toast = null,
    errorMessage = '',
    onRollback = null,
} = {}) {
    const { session } = store.state;
    if (!session.lines.length) return Promise.resolve({ status: 'cancelled' });
    return runTransaction({
        queue: getStoryQueue(session),
        store,
        gen: session.generation,
        prepare: (curSession) => {
            if (!curSession.lines.length) return null;
            const prev = structuredClone(curSession.lines[0]);
            return {
                mutate: () => mutator(store.getMeta(), store.getHeader(), curSession),
                restore: () => { curSession.lines[0] = structuredClone(prev); },
            };
        },
        persist: () => persistStoryFn?.(),
        toast,
        errorMessage,
        fallbackError: 'Could not save story',
        onRollback,
    });
}

export function transactPassage(store, persistStoryFn, msgIndex, mutator, {
    targetRef = null,
    toast = null,
    errorMessage = '',
    onRollback = null,
    quietConflict = false,
} = {}) {
    const { session } = store.state;
    return runTransaction({
        queue: getStoryQueue(session),
        store,
        gen: session.generation,
        prepare: (curSession) => {
            const msg = (targetRef && curSession.lines.includes(targetRef))
                ? targetRef
                : curSession.lines[msgIndex + 1];
            if (!msg) return null;
            const prev = structuredClone(msg);
            return {
                mutate: () => {
                    const out = mutator(msg, curSession);
                    if (out !== false) curSession.linesRev = (curSession.linesRev || 0) + 1;
                    return out;
                },
                restore: () => {
                    for (const k of Object.keys(msg)) delete msg[k];
                    Object.assign(msg, structuredClone(prev));
                    curSession.linesRev = (curSession.linesRev || 0) + 1;
                },
            };
        },
        persist: () => (quietConflict ? persistStoryFn?.({ quietConflict: true }) : persistStoryFn?.()),
        toast,
        errorMessage,
        fallbackError: 'Could not save passage',
        onRollback,
    });
}

export function transactLines(store, persistStoryFn, mutator, {
    undoSnapshot = null,
    toast = null,
    errorMessage = '',
    onMutated = null,
    onRollback = null,
} = {}) {
    const { session } = store.state;
    return runTransaction({
        queue: getStoryQueue(session),
        store,
        gen: session.generation,
        prepare: (curSession) => {
            const prevLines = structuredClone(curSession.lines);
            const prevUndo = curSession.undoStack.slice();
            const prevRedo = curSession.redoStack.slice();
            return {
                mutate: () => {
                    if (undoSnapshot) {
                        const opts = undoSnapshot === true ? {} : undoSnapshot;
                        store.pushUndoSnapshot({ ...opts, preclonedMessages: prevLines.slice(1) });
                    }
                    const out = mutator(curSession);
                    if (out !== false) curSession.linesRev = (curSession.linesRev || 0) + 1;
                    return out;
                },
                restore: () => {
                    curSession.lines = prevLines;
                    curSession.undoStack = prevUndo;
                    curSession.redoStack = prevRedo;
                    curSession.linesRev = (curSession.linesRev || 0) + 1;
                },
            };
        },
        persist: () => persistStoryFn?.(),
        toast,
        errorMessage,
        fallbackError: 'Could not save story',
        onMutated,
        onRollback,
    });
}

export function transactBookEntry(store, persistBookFn, uid, mutator, {
    bookName = '',
    toast = null,
    errorMessage = '',
    onRollback = null,
} = {}) {
    const { session } = store.state;
    if (uid === null || uid === undefined) return Promise.resolve({ status: 'cancelled' });
    const isExtra = Boolean(bookName && bookName !== session.book);
    return runTransaction({
        queue: getBookQueue(session, isExtra ? bookName : ''),
        store,
        gen: session.generation,
        prepare: (curSession) => {
            const getTargetBookData = () => {
                if (!isExtra) return (curSession.bookData ||= { entries: {} });
                if (!(curSession.extraBooksData instanceof Map)) curSession.extraBooksData = new Map();
                let rec = curSession.extraBooksData.get(bookName);
                if (!rec) {
                    rec = { data: { entries: {} }, stamp: '' };
                    curSession.extraBooksData.set(bookName, rec);
                }
                return (rec.data ||= { entries: {} });
            };
            const entries = (getTargetBookData().entries ||= {});
            const hadPrev = Object.prototype.hasOwnProperty.call(entries, uid);
            const prev = hadPrev ? structuredClone(entries[uid]) : undefined;
            return {
                mutate: () => mutator(entries, curSession),
                restore: () => {
                    const curEntries = (getTargetBookData().entries ||= {});
                    if (hadPrev) curEntries[uid] = structuredClone(prev);
                    else delete curEntries[uid];
                },
            };
        },
        persist: () => persistBookFn?.(isExtra ? bookName : ''),
        toast,
        errorMessage,
        fallbackError: 'Could not save Story Card',
        onRollback,
    });
}

export function createPersistenceController({
    store,
    api,
    toast = null,
    onRenderAll = null,
    onStopGeneration = null,
    cleanupTransientStudios = null,
    onOpenStory = null,
    applyAppearance = null,
    clearLastOpenedStoryIfMatches = null,
}) {
    let persistStoryInFlight = Promise.resolve();
    let persistBookInFlight = Promise.resolve();
    let persistSettingsInFlight = Promise.resolve();
    let storySavingCount = 0;
    let settingsSavingCount = 0;
    let settingsSaveCounter = 0;

    async function flushPersist() {
        const session = store.state.session;
        for (let i = 0; i < 8; i++) {
            const prevStory = persistStoryInFlight;
            const prevBook = persistBookInFlight;
            const sq = session ? storyQueues.get(session) : null;
            const prevSqTail = sq ? sq.tail : null;
            const bMap = session ? bookQueues.get(session) : null;
            const bQueues = bMap ? [...bMap.values()] : [];
            const prevBqTails = bQueues.map(q => q.tail);
            await Promise.all([
                prevStory.catch(() => {}),
                prevBook.catch(() => {}),
                prevSqTail ? prevSqTail.catch(() => {}) : null,
                ...prevBqTails.map(p => p.catch(() => {})),
            ]);
            const curBqMap = session ? bookQueues.get(session) : null;
            const curBqList = curBqMap ? [...curBqMap.values()] : [];
            const settled = persistStoryInFlight === prevStory
                && persistBookInFlight === prevBook
                && (!sq || (!sq.busy && sq.tail === prevSqTail))
                && curBqList.length === bQueues.length
                && curBqList.every((q, idx) => !q.busy && q.tail === prevBqTails[idx]);
            if (settled) break;
        }
    }

    function isSaving() {
        return storySavingCount > 0 || settingsSavingCount > 0;
    }

    function settingsSaveSeq() {
        return settingsSaveCounter;
    }

    async function persistCurrentStory({ quietConflict = false } = {}) {
        const gen = store.state.session.generation;
        const run = persistStoryInFlight.catch(() => {}).then(async () => {
            const { session } = store.state;
            if (!store.isCurrent(gen) || !session.avatar || !session.file) return;
            const rawChatJson = session.tryId ? '' : JSON.stringify(session.lines);
            storySavingCount++;
            try {
                const res = await api.saveStory({
                    avatar: session.avatar,
                    file: session.file,
                    tryId: session.tryId,
                    lines: session.lines,
                    ...(rawChatJson ? { rawChatJson } : {}),
                    expectedStamp: session.stamp,
                }, session.controller.signal);
                if (store.isCurrent(gen) && res?.stamp) session.stamp = res.stamp;
                return res;
            } catch (err) {
                // Multi-device conflict (HTTP 409): preserve local-only turns as a Sync copy and reload!
                if (err?.status === 409 && err?.code !== 'account-changed' && !session.tryId && store.isCurrent(gen)) {
                    try {
                        const localLinesSnapshot = rawChatJson ? JSON.parse(rawChatJson) : structuredClone(session.lines);
                        const server = await api.loadStory({ avatar: session.avatar, file: session.file }, session.controller.signal);
                        const serverKeys = server.lines.slice(1).map(m => ({
                            d: String(m?.send_date ?? ''),
                            u: !!m?.is_user,
                            s: Array.isArray(m?.swipes) ? m.swipes.length : 1,
                        }));
                        const localOnly = localOnlyMessages(localLinesSnapshot.slice(1), serverKeys);
                        if (localOnly.length) {
                            const ts = new Date().toISOString().slice(11, 16).replace(':', 'h');
                            const copyFile = `${session.file} (Sync copy ${ts})`;
                            const copyLines = structuredClone(localLinesSnapshot);
                            copyLines[0].chat_metadata ||= {};
                            copyLines[0].chat_metadata.integrity = crypto.randomUUID();
                            copyLines[0].chat_metadata.depart = {
                                ...(copyLines[0].chat_metadata.depart || {}),
                                title: `${copyLines[0].chat_metadata.depart?.title || session.file} (Sync copy)`,
                            };
                            await api.saveStory({ avatar: session.avatar, file: copyFile, lines: copyLines });
                            toast?.('Story changed on another device — saved your local turns as a Sync copy and reloaded.', 'info');
                        } else if (!quietConflict) {
                            toast?.('Story updated from another device — reloaded latest version.', 'info');
                        }
                        if (store.isCurrent(gen)) {
                            session.lines = server.lines;
                            session.stamp = server.stamp;
                            session.windowStats = store.getMeta().windowStats || null;
                            session.cardPosition = null;
                            session.undoStack = [];
                            session.redoStack = [];
                            onRenderAll?.();
                        }
                        const conflictRes = { stamp: server.stamp, conflicted: true };
                        markQueueConflict(storyQueues.get(session), conflictRes);
                        return conflictRes;
                    } catch { /* fall through to original conflict error */ }
                }
                throw err;
            } finally {
                storySavingCount = Math.max(0, storySavingCount - 1);
            }
        });
        persistStoryInFlight = run.catch(() => {});
        return run;
    }

    async function saveBookTarget({
        session,
        gen,
        name,
        data,
        tryId = '',
        expectedStamp = '',
        expectedRev = undefined,
        queueKey = '',
        conflictToast = '',
        applySaved,
        applyReload,
    }) {
        storySavingCount++;
        try {
            const res = await api.saveBook({
                name,
                data,
                avatar: session.avatar,
                file: session.file,
                expectedStamp,
                ...(tryId ? { tryId, expectedRev } : {}),
            }, session.controller.signal);
            if (store.isCurrent(gen)) applySaved(res);
            return res;
        } catch (err) {
            // Symmetric HTTP 409 recovery for Story Card books (never inside a RAM-only Try!)
            if (err?.status === 409 && err?.code !== 'account-changed' && !tryId && store.isCurrent(gen) && name) {
                try {
                    const serverBook = await api.loadBook({ name }, session.controller.signal);
                    if (store.isCurrent(gen) && serverBook?.data) {
                        const normalized = serverBook.data.entries ? serverBook.data : { entries: {} };
                        const nextStamp = serverBook.stamp || '';
                        applyReload(normalized, nextStamp);
                        toast?.(conflictToast, 'info');
                        onRenderAll?.();
                        const conflictRes = { stamp: nextStamp, conflicted: true };
                        markQueueConflict(bookQueues.get(session)?.get(queueKey), conflictRes);
                        return conflictRes;
                    }
                } catch { /* fall through to original conflict error */ }
            }
            throw err;
        } finally {
            storySavingCount = Math.max(0, storySavingCount - 1);
        }
    }

    async function persistCurrentBook(bookName = '') {
        const gen = store.state.session.generation;
        const run = persistBookInFlight.catch(() => {}).then(async () => {
            const { session } = store.state;
            if (!store.isCurrent(gen) || !session.avatar || !session.file) return;
            const isExtra = Boolean(bookName && bookName !== session.book);
            if (isExtra) {
                if (session.tryId) throw new Error('Shared Story Card books are read-only inside a Try.');
                const rec = session.extraBooksData?.get(bookName);
                if (!rec) return;
                return saveBookTarget({
                    session,
                    gen,
                    name: bookName,
                    data: rec.data,
                    expectedStamp: rec.stamp,
                    queueKey: bookName,
                    conflictToast: `"${bookName}" updated from another device — reloaded latest cards.`,
                    applySaved: (res) => { if (res?.stamp !== undefined) rec.stamp = res.stamp; },
                    applyReload: (data, stamp) => { rec.data = data; rec.stamp = stamp; },
                });
            }
            if (!session.book) {
                const prevBook = session.book;
                const header = store.getHeader();
                const prevHeaderBook = header?.chat_metadata?.book;
                const nextBookName = session.tryId
                    ? `Chat Book Depart Try ${crypto.randomUUID()}`
                    : `Chat Book ${session.file}`;
                session.book = nextBookName;
                header.chat_metadata.book = nextBookName;
                try {
                    const bindRes = await persistCurrentStory();
                    if (!store.isCurrent(gen)) return;
                    if (bindRes?.conflicted) {
                        session.book = store.getHeader()?.chat_metadata?.book || prevBook;
                        return bindRes;
                    }
                } catch (err) {
                    if (store.isCurrent(gen)) {
                        session.book = prevBook;
                        if (prevHeaderBook === undefined) delete header.chat_metadata.book;
                        else header.chat_metadata.book = prevHeaderBook;
                    }
                    throw err;
                }
            }
            return saveBookTarget({
                session,
                gen,
                name: session.book,
                data: session.bookData,
                tryId: session.tryId,
                expectedStamp: session.bookStamp,
                expectedRev: session.tryId ? session.bookRev : undefined,
                queueKey: '',
                conflictToast: 'Story Cards updated from another device — reloaded latest cards.',
                applySaved: (res) => {
                    if (session.tryId) session.bookRev = res?.rev;
                    else if (res?.stamp !== undefined) session.bookStamp = res.stamp;
                },
                applyReload: (data, stamp) => {
                    session.bookData = data;
                    session.bookStamp = stamp;
                },
            });
        });
        persistBookInFlight = run.catch(() => {});
        return run;
    }

    async function persistSettings({ includePictureCards = false } = {}) {
        applyAppearance?.();
        // Privacy invariant: NEVER write settings.json to disk while inside a Try!
        if (store.state.session.tryId) return { status: 'try' };
        settingsSavingCount++;
        settingsSaveCounter++;
        const run = persistSettingsInFlight.catch(() => {}).then(async () => {
            try {
                if (store.state.session.tryId) return { status: 'try' };
                const payload = store.exportMergedSettings({ includePictureCards });
                const res = await api.saveSettings(payload);
                const liveRaw = store.state.rawSettings && typeof store.state.rawSettings === 'object'
                    ? store.state.rawSettings
                    : (store.state.rawSettings = {});
                Object.assign(liveRaw, payload);
                delete liveRaw.pictureCardsBaseRevision;
                if (res?.stamp) store.state.settingsStamp = res.stamp;
                if (includePictureCards && res?.revision !== undefined) {
                    liveRaw.pictureCardsRevision = res.revision;
                }
                return { status: 'saved', ...res };
            } finally {
                settingsSavingCount = Math.max(0, settingsSavingCount - 1);
            }
        });
        persistSettingsInFlight = run.catch(() => {});
        return run;
    }

    async function deleteStoryOrFork({
        avatar,
        file,
        isFork = false,
        openParentAfter = '',
        successMessage = '',
    }) {
        if (!avatar || !file) return false;
        const s = store.state.session;
        const wasCurrent = !s.tryId && s.avatar === avatar && s.file === file;
        if (wasCurrent) {
            if (store.state.generating.active) await onStopGeneration?.();
            await flushPersist();
            store.state.ui.unfinishedTry = null;
            // Detach session generation synchronously before deleteChat/deleteFork so an
            // aborted stream or late persistence callback can never resurrect a Sync copy!
            store.beginSession({});
            cleanupTransientStudios?.({ clearVoiceSession: true });
        }
        try {
            if (isFork) await api.deleteFork({ avatar, file });
            else await api.deleteChat(avatar, file);
            clearLastOpenedStoryIfMatches?.(avatar, file);
            if (toast && successMessage) toast(successMessage, 'ok');
            if (wasCurrent) {
                if (openParentAfter && onOpenStory) {
                    const opened = await onOpenStory(avatar, openParentAfter);
                    if (!opened && !store.state.session.file) {
                        applyAppearance?.();
                        onRenderAll?.();
                    }
                } else {
                    applyAppearance?.();
                    onRenderAll?.();
                }
            }
            return true;
        } catch (err) {
            toast?.(err?.message || 'Could not delete story', 'error');
            if (wasCurrent) {
                const restored = onOpenStory ? await onOpenStory(avatar, file) : false;
                if (!restored && !store.state.session.file) {
                    applyAppearance?.();
                    onRenderAll?.();
                }
            }
            return false;
        }
    }

    return {
        persistCurrentStory,
        persistCurrentBook,
        persistSettings,
        flushPersist,
        isSaving,
        settingsSaveSeq,
        deleteStoryOrFork,
    };
}
