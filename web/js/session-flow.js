/**
 * Story & Try Session Lifecycle:
 * - Resuming in-flight turns after phone sleep/reload (`recoverPendingTurn`)
 * - Cold-open KV cache warm-up (`warmUpColdStory`)
 * - Opening stories and Tries (`openStory`, `openTry`)
 * - Ephemeral Try start / Keep / Discard (`startTry`, `keepCurrentTry`, `discardTry`)
 * - Story forking & New Story creation (`forkStoryHere`, `createNewStory`)
 */
import { escapeHtml, trimToLastSentence } from '../../shared/lib/text.js';
import { CARD_EXTRA_FIELDS, createDefaultCardEntry } from '../../shared/lib/cards.js';
import { forkMetadata } from '../../shared/lib/memory.js';
import { isEffectiveRouteRemote } from '../../shared/lib/remote-providers.js';
import { anySignal } from './api.js';
import { resumePendingTurn } from './stream.js';
import { createTurnSlot, applyTurnDelta, rollbackTurnSlot, finalizeTurnOnError } from './turn-runner.js';

export function createSessionFlow({ ctx, getDeps = null, storyListEl }) {
    const {
        store, api, toast, openModal, applyAppearance, renderAll, renderHeader,
        cleanupTransientStudios, persistCurrentStory, flushPersist, saveLastOpenedStory,
        lastNonSystemText, refreshNameBreakers, loadExtraBooks = null, onReloadCurrentStory,
    } = ctx;
    const deps = () => (typeof getDeps === 'function' ? getDeps() : ctx);
    let openSeq = 0;
    let recoveringGen = -1;
    let savedParentHistory = null;

    async function recoverPendingTurn({ booksReady = null } = {}) {
        const { session } = store.state;
        const gen = session.generation;
        if (recoveringGen === gen || !session.avatar || !session.file) return;
        recoveringGen = gen;
        const { renderer, turnRunner } = deps();
        try {
            if (store.state.generating.active) {
                const inflight = store.state.generating.done;
                if (!inflight) return;
                await inflight.catch(() => {});
                if (!store.isCurrent(gen) || store.state.generating.active) return;
            }
            const pending = await api.pendingTurn(session.avatar, session.file, session.controller.signal).catch(() => null);
            if (!store.isCurrent(gen) || store.state.generating.active) return;
            if (!pending?.id || !['queued', 'running', 'done'].includes(pending.state)) {
                if (booksReady) await booksReady.catch(() => {});
                if (!store.isCurrent(gen) || store.state.generating.active) return;
                if (turnRunner?.consumeMatchingPendingUserTurn?.()) {
                    toast('Resuming your interrupted turn…', 'info');
                    void turnRunner.runGeneration({ type: 'normal' });
                }
                return;
            }

            const isSwipe = pending.type === 'swipe';
            const isExtend = pending.type === 'continue';
            if (!isSwipe && !isExtend && Number.isInteger(pending.chatLength) && store.getMessages().length > pending.chatLength) {
                await api.ackTurn(pending.id, pending.bytes || 0);
                return;
            }
            const slot = createTurnSlot(store, { isSwipe, isExtend, jobId: pending.id, pushUndo: false });
            if (!slot) {
                await api.ackTurn(pending.id, pending.bytes || 0);
                return;
            }

            const abortCtrl = new AbortController();
            const combinedSignal = anySignal([session.controller.signal, abortCtrl.signal]);
            let alreadyDeliveredReload = false;
            let resolveRecover;
            const recoverDone = new Promise((r) => { resolveRecover = r; });
            store.state.generating = { active: true, submitting: false, jobId: pending.id, relayStarted: true, startedAt: Date.now(), controller: abortCtrl, liveIndex: slot.targetMsgIdx, done: recoverDone };
            renderAll();
            renderer.scrollToBottom(false);
            const pendingWaitLabel = () => {
                const r = store.state.models?.routing;
                const remoteStory = isEffectiveRouteRemote(r, {
                    purpose: 'story',
                    isTry: Boolean(session.tryId),
                    tryLocalOnly: Boolean(session.tryLocalOnly),
                });
                return remoteStory
                    ? `Waiting for ${r.providerLabel || 'remote API'}…`
                    : "Waiting for the host's GPU…";
            };
            turnRunner.beginProgress(pending.state === 'queued' ? pendingWaitLabel() : 'Catching up…');
            try {
                const res = await resumePendingTurn({
                    api,
                    id: pending.id,
                    signal: combinedSignal,
                    onQueued: () => {
                        if (store.isCurrent(gen)) turnRunner.beginProgress(pendingWaitLabel());
                    },
                    onToken: ({ text }) => {
                        if (!store.isCurrent(gen)) return;
                        if (text.trim()) turnRunner.endProgress();
                        renderer.updateLiveText(applyTurnDelta(slot, text));
                    },
                    onReconnecting: (attempt) => turnRunner.beginProgress(`Reconnecting (${attempt})…`),
                });
                if (!store.isCurrent(gen)) return;
                const clean = trimToLastSentence(res.text) || res.text;
                if (clean) {
                    const full = applyTurnDelta(slot, clean);
                    if (res.reasoning && slot.msg) {
                        slot.msg.extra ||= {};
                        slot.msg.extra.reasoning = res.reasoning;
                    }
                    const revealDone = renderer.finishLiveReveal(full);
                    await persistCurrentStory().catch(() => {});
                    turnRunner?.clearPendingUserTurn?.();
                    await revealDone;
                } else {
                    rollbackTurnSlot(session, slot, { restoreExtend: true });
                }
            } catch (err) {
                if (store.isCurrent(gen)) {
                    if (err?.alreadyDelivered) {
                        await finalizeTurnOnError(session, slot, { alreadyDelivered: true });
                        if (!combinedSignal.aborted) toast('Turn finished on another device — syncing…', 'info');
                        if (!session.tryId) alreadyDeliveredReload = true;
                    } else {
                        await finalizeTurnOnError(session, slot, { renderer, persistCurrentStory });
                        if (err?.fatalSseError && err?.message && !combinedSignal.aborted) {
                            toast(err.message, 'error', 6000);
                        }
                    }
                }
            } finally {
                if (store.isCurrent(gen)) {
                    turnRunner.endProgress();
                    store.state.generating = { active: false, submitting: false, jobId: '', startedAt: 0, controller: null, liveIndex: -1 };
                    renderAll();
                    if (alreadyDeliveredReload) void onReloadCurrentStory?.().catch(() => {});
                } else if (!store.state.generating.active) {
                    turnRunner.endProgress();
                }
                resolveRecover();
            }
        } finally {
            if (recoveringGen === gen) recoveringGen = -1;
        }
    }

    async function warmUpColdStory(gen) {
        const { session } = store.state;
        const { painter, turnRunner } = deps();
        const routing = store.state.models?.routing;
        const remoteStory = isEffectiveRouteRemote(routing, {
            purpose: 'story',
            isTry: Boolean(session.tryId),
            tryLocalOnly: Boolean(session.tryLocalOnly),
        });
        if (remoteStory) return;
        if (!store.isCurrent(gen) || store.state.generating.active || painter.isPainting) return;
        const msgs = store.getMessages();
        if (msgs.length < 4) return;
        try {
            const built = await turnRunner.buildTurnPromptPayload({
                chatForPrompt: msgs,
                generationType: 'normal',
                signal: session.controller.signal,
                includeChat: false,
            });
            if (!store.isCurrent(gen) || store.state.generating.active) return;
            if (built?.cardPosition) session.cardPosition = built.cardPosition;
            const lastText = lastNonSystemText(msgs);
            if (built?.promptToken) {
                await api.preRead({
                    promptToken: built.promptToken,
                    lastStoryText: lastText,
                    tryId: session.tryId || '',
                    avatar: session.avatar,
                    file: session.file,
                }, session.controller.signal);
            }
        } catch { /* non-fatal cold warm-up */ }
    }

    function syncUnfinishedTry() {
        const cur = store.state.session;
        store.state.ui.unfinishedTry = (!cur.tryId && cur.avatar && cur.file)
            ? ((store.state.tries || []).find(t => t.avatar === cur.avatar && t.parent === cur.file) || null)
            : null;
    }

    async function openSession({
        avatar,
        file,
        tryId = '',
        tryLocalOnly = false,
        parent = '',
        bookHint = '',
        fallbackCharName = '',
        preloaded = null,
        knownTries = null,
    }) {
        const isTry = Boolean(tryId);
        const mySeq = ++openSeq;
        await flushPersist();
        if (openSeq !== mySeq) return false;
        try {
            const { lines, stamp } = preloaded || await api.loadStory({ avatar, file, ...(isTry ? { tryId } : {}) });
            if (openSeq !== mySeq) return false;
            if (!isTry && (!Array.isArray(lines) || !lines.length)) {
                toast('Story not found', 'error');
                if (!store.state.session.file) {
                    applyAppearance();
                    renderAll();
                }
                return false;
            }
            if (!isTry) savedParentHistory = null;
            cleanupTransientStudios({ clearVoiceSession: true });
            const character = store.state.characters.find(c => c.avatar === avatar)
                || { avatar, name: fallbackCharName || avatar.replace(/\.png$/i, '') };
            const book = bookHint || lines[0]?.chat_metadata?.book || '';
            const session = store.beginSession({ avatar, file, tryId, tryLocalOnly: Boolean(tryLocalOnly), parent, book, stamp, lines, character });
            session.windowStats = store.getMeta().windowStats || null;
            if (!isTry) saveLastOpenedStory(avatar, file);

            store.state.ui.libraryOpen = false;
            if (!isTry && Array.isArray(knownTries)) store.state.tries = knownTries;
            syncUnfinishedTry();
            applyAppearance();
            renderAll();
            deps().renderer.scrollToBottom(false);

            const bookTask = book
                ? api.loadBook(
                    isTry ? { name: book, avatar, file, tryId } : { name: book },
                    session.controller.signal,
                )
                    .catch(() => (isTry ? { data: { entries: {} }, rev: 0 } : { data: { entries: {} }, stamp: '' }))
                    .then((loaded) => {
                        if (!store.isCurrent(session.generation)) return;
                        session.bookData = loaded.data?.entries ? loaded.data : { entries: {} };
                        if (isTry) session.bookRev = loaded.rev || 0;
                        else session.bookStamp = loaded.stamp || '';
                        if (store.state.ui.toolsOpen) deps().tools.render({ preserveActiveForm: true });
                    })
                : Promise.resolve();
            const triesTask = (isTry || Array.isArray(knownTries))
                ? Promise.resolve()
                : api.listTries(session.controller.signal).catch(() => []).then((tries) => {
                    if (!store.isCurrent(session.generation)) return;
                    store.state.tries = Array.isArray(tries) ? tries : [];
                    syncUnfinishedTry();
                    renderHeader();
                });
            const extraTask = loadExtraBooks
                ? loadExtraBooks(session.generation, { refreshBreakers: false })
                : Promise.resolve();
            const booksReady = Promise.all([bookTask, extraTask]);
            const recoverTask = recoverPendingTurn({ booksReady });

            await Promise.all([bookTask, extraTask, triesTask, recoverTask]);
            if (!store.isCurrent(session.generation)) return false;
            void refreshNameBreakers();
            void warmUpColdStory(session.generation);
            return true;
        } catch (err) {
            toast(`Could not open ${isTry ? 'Try' : 'story'}: ${err.message}`, 'error');
            return false;
        }
    }

    function openStory(avatar, file, { preloaded = null, knownTries = null } = {}) {
        return openSession({ avatar, file, preloaded, knownTries });
    }

    function openTry(tryInfo) {
        return openSession({
            avatar: tryInfo.avatar,
            file: tryInfo.file,
            tryId: tryInfo.id,
            tryLocalOnly: Boolean(tryInfo.localOnly),
            parent: tryInfo.parent || '',
            bookHint: tryInfo.book || '',
            fallbackCharName: tryInfo.character || 'Depart Narrator',
        });
    }

    function buildBranchSnapshot(cur, { atIndex = null, book, title, temporary = false, tryId = '' }) {
        const baseTitle = store.getMeta().title || cur.file;
        const endIdx = atIndex === null ? cur.lines.length : Math.min(cur.lines.length, atIndex + 2);
        const lines = structuredClone(cur.lines.slice(0, endIdx));
        const header = lines[0] || { chat_metadata: {} };
        header.chat_metadata ||= {};
        const forkAt = lines.length >= 2 ? lines.length - 2 : null;
        const { metadata } = forkMetadata(header.chat_metadata, {
            index: forkAt,
            total: Math.max(0, cur.lines.length - 1),
            parentId: cur.file,
            parentTitle: baseTitle,
            title: title || `${baseTitle} ${temporary ? '— Try' : '(Fork)'}`,
            rootTitle: header.chat_metadata.depart?.forkOf?.rootTitle || baseTitle,
            integrity: crypto.randomUUID(),
            temporary,
        });
        metadata.book = book;
        if (temporary) {
            metadata.depart.tryId = tryId;
            metadata.depart.isolate = true;
        }
        header.chat_metadata = metadata;
        lines[0] = header;
        const bookData = structuredClone(cur.bookData?.entries ? cur.bookData : { entries: {} });
        return { lines, metadata, bookData };
    }

    async function startTry({ atIndex = null, carryDraft = '' } = {}) {
        const cur = store.state.session;
        if (!cur.avatar || !cur.file || cur.tryId) return;
        if (store.state.generating.active || store.state.generating.submitting) {
            toast('Wait for the current reply to finish before starting a Try.', 'info');
            return;
        }
        if (store.state.models?.routing?.effectiveTryMode === 'api-blocked') {
            toast('Tries are disabled while using a remote API. Allow remote Tries in Story Tools -> AI or configure a local model.', 'error', 6000);
            return;
        }
        const mySeq = ++openSeq;
        await flushPersist();
        if (openSeq !== mySeq || store.state.session !== cur) return;
        let created = null;
        let tryFile = '';
        try {
            const baseTitle = store.getMeta().title || cur.file;
            const tryUuid = crypto.randomUUID();
            tryFile = `Depart Try ${tryUuid}`;
            const tryBook = `Chat Book Depart Try ${tryUuid}`;
            created = await api.createTry({
                avatar: cur.avatar,
                file: tryFile,
                parent: cur.file,
                book: tryBook,
                character: cur.character?.name || 'Depart Narrator',
            });
            if (openSeq !== mySeq || store.state.session !== cur) {
                await api.deleteFork({ avatar: cur.avatar, file: tryFile, tryId: created.id, temporary: true }).catch(() => {});
                return;
            }

            const { lines: clonedLines, metadata, bookData: clonedBook } = buildBranchSnapshot(cur, {
                atIndex,
                book: tryBook,
                title: `${baseTitle} — Try`,
                temporary: true,
                tryId: created.id,
            });

            const savedChat = await api.saveStory({ avatar: cur.avatar, file: tryFile, tryId: created.id, lines: clonedLines });
            const savedBook = await api.saveBook({
                name: tryBook, data: clonedBook, avatar: cur.avatar, file: tryFile, tryId: created.id,
            });
            if (openSeq !== mySeq || store.state.session !== cur) {
                await api.deleteFork({ avatar: cur.avatar, file: tryFile, tryId: created.id, temporary: true }).catch(() => {});
                return;
            }

            const parentHistorySnap = !cur.tryId ? {
                avatar: cur.avatar,
                file: cur.file,
                stamp: cur.stamp || '',
                undoStack: structuredClone(cur.undoStack || []),
                redoStack: structuredClone(cur.redoStack || []),
            } : null;

            if (carryDraft) {
                deps().composer?.clearInput();
                store.clearDraft();
            }
            cleanupTransientStudios({ clearVoiceSession: true });
            const session = store.beginSession({
                avatar: cur.avatar,
                file: tryFile,
                tryId: created.id,
                tryLocalOnly: Boolean(created.localOnly),
                parent: cur.file,
                book: tryBook,
                stamp: savedChat.stamp,
                lines: clonedLines,
                character: cur.character,
            });
            savedParentHistory = parentHistorySnap;
            session.bookData = clonedBook;
            session.bookRev = savedBook.rev;
            session.windowStats = store.getMeta().windowStats || null;
            const attached = Array.isArray(metadata.depart?.extraBooks) ? metadata.depart.extraBooks : [];
            if (cur.extraBooksData instanceof Map) {
                for (const bn of attached) {
                    const rec = cur.extraBooksData.get(bn);
                    if (rec) session.extraBooksData.set(bn, structuredClone(rec));
                }
            }
            if (attached.some(bn => !session.extraBooksData.has(bn)) && loadExtraBooks) {
                void loadExtraBooks(session.generation);
            }
            if (carryDraft) store.state.draftText = carryDraft;
            applyAppearance();
            renderAll();
            deps().renderer.scrollToBottom(false);
            void refreshNameBreakers();
            toast('Started Try', 'ok');
        } catch (err) {
            if (created?.id) {
                api.deleteFork({ avatar: cur.avatar, file: tryFile, tryId: created.id, temporary: true }).catch(() => {});
            }
            toast(`Could not start Try: ${err.message}`, 'error');
        }
    }

    let keepingTry = false;
    let discardingTry = false;
    function syncTryActionButtons() {
        const busy = keepingTry || discardingTry || !!(store.state.generating.active || store.state.generating.submitting);
        const keepBtn = globalThis.document?.getElementById?.('btnTryKeep');
        const discardBtn = globalThis.document?.getElementById?.('btnTryDiscard');
        if (keepBtn) keepBtn.disabled = busy;
        if (discardBtn) discardBtn.disabled = busy;
    }

    async function keepCurrentTry() {
        const cur = store.state.session;
        if (!cur.tryId || keepingTry || discardingTry || store.state.generating.active || store.state.generating.submitting) return;
        const gen = cur.generation;
        keepingTry = true;
        syncTryActionButtons();
        let modalOpened = false;
        let submitted = false;
        try {
            await flushPersist();
            if (!store.isCurrent(gen)) return;
            const review = await api.reviewTry({ avatar: cur.avatar, file: cur.file, tryId: cur.tryId, expected: cur.stamp });
            if (!store.isCurrent(gen)) return;
            const defaultTitle = (store.getMeta().title || cur.file).replace(/\s*—\s*Try$/i, ' (Fork)');
            const hasShared = !!(review?.books?.length || (Array.isArray(review?.pictures) ? review.pictures.length : review?.pictures));
            modalOpened = true;
            openModal({
                title: 'Save Try as Fork',
                bodyHtml: `
                    <div class="dep-field">
                        <label for="keepTitleInput">Fork title</label>
                        <input id="keepTitleInput" class="dep-input" value="${escapeHtml(defaultTitle)}" />
                    </div>
                    ${hasShared ? `
                    <label class="dep-toggle-row">
                        <span>Also share Story Card / Picture Card edits back to library</span>
                        <input id="keepShareToggle" type="checkbox" ${review.blocked ? 'disabled' : ''} />
                    </label>` : ''}
                    <div class="dep-muted">Saves this Try permanently as a new fork alongside the original story.</div>`,
                onClose: () => {
                    if (!submitted) {
                        keepingTry = false;
                        syncTryActionButtons();
                    }
                },
                buttons: [
                    { label: 'Cancel', onClick: (close) => close() },
                    {
                        label: 'Save fork',
                        primary: true,
                        onClick: async (close) => {
                            if (submitted) return;
                            submitted = true;
                            const title = document.getElementById('keepTitleInput')?.value?.trim() || defaultTitle;
                            const share = !!document.getElementById('keepShareToggle')?.checked;
                            close();
                            try {
                                if (!store.isCurrent(gen)) return;
                                const kept = await api.keepTry({
                                    avatar: cur.avatar,
                                    file: cur.file,
                                    tryId: cur.tryId,
                                    expected: cur.stamp,
                                    revision: review.revision,
                                    title,
                                    share,
                                    resolve: share && review.conflicts ? 'try' : '',
                                });
                                if (kept?.pictureState && typeof kept.pictureState === 'object') {
                                    store.state.rawSettings ||= {};
                                    if (Array.isArray(kept.pictureState.pictureCards)) {
                                        store.state.rawSettings.pictureCards = structuredClone(kept.pictureState.pictureCards);
                                    }
                                    if (Array.isArray(kept.pictureState.pictureCardsRemoved)) {
                                        store.state.rawSettings.pictureCardsRemoved = structuredClone(kept.pictureState.pictureCardsRemoved);
                                    }
                                    if (kept.pictureState.pictureCardsRevision !== undefined) {
                                        store.state.rawSettings.pictureCardsRevision = kept.pictureState.pictureCardsRevision;
                                    }
                                    delete store.state.rawSettings.pictureCardsBaseRevision;
                                }
                                if (!store.isCurrent(gen)) return;
                                savedParentHistory = null;
                                toast('Saved as fork', 'ok');
                                await openStory(cur.avatar, kept.file || cur.file);
                            } catch (err) {
                                toast(err.message, 'error');
                            } finally {
                                keepingTry = false;
                                syncTryActionButtons();
                            }
                        },
                    },
                ],
            });
        } catch (err) {
            toast(`Could not prepare Keep: ${err.message}`, 'error');
        } finally {
            if (!modalOpened) {
                keepingTry = false;
                syncTryActionButtons();
            }
        }
    }

    async function discardTry(target = null) {
        if (discardingTry || keepingTry) return;
        const cur = store.state.session;
        const isActive = !target || target.id === cur.tryId;
        const info = isActive
            ? { avatar: cur.avatar, file: cur.file, id: cur.tryId, parent: cur.parent }
            : target;
        if (!info?.id) return;
        discardingTry = true;
        syncTryActionButtons();
        try {
            if (isActive) {
                deps().turnRunner?.clearPendingUserTurn?.();
                cleanupTransientStudios({ clearVoiceSession: true });
                if (store.state.generating.active) await deps().turnRunner.stopGeneration();
            }

            try {
                await api.deleteFork({ avatar: info.avatar, file: info.file, tryId: info.id, temporary: true });
                toast('Try discarded', 'ok');
            } catch (err) {
                toast(err.message, 'error');
            }
            store.state.tries = (store.state.tries || []).filter(t => t.id !== info.id);

            if (isActive) {
                const pendingHistory = savedParentHistory;
                savedParentHistory = null;
                storyListEl.innerHTML = '';
                const parent = info.parent;
                store.state.ui.offlineMessage = '';
                store.beginSession({});
                if (parent) {
                    const opened = await openStory(info.avatar, parent);
                    if (opened && pendingHistory
                        && pendingHistory.avatar === info.avatar
                        && pendingHistory.file === parent
                        && (!pendingHistory.stamp || store.state.session.stamp === pendingHistory.stamp)) {
                        store.state.session.undoStack = pendingHistory.undoStack;
                        store.state.session.redoStack = pendingHistory.redoStack;
                        renderHeader();
                    }
                    if (!opened && !store.state.session.file) {
                        store.beginSession({});
                        applyAppearance();
                        renderAll();
                    }
                } else {
                    applyAppearance();
                    renderAll();
                }
            } else {
                syncUnfinishedTry();
                renderHeader();
            }
        } finally {
            discardingTry = false;
            syncTryActionButtons();
        }
    }

    let forkingStory = false;
    async function forkStoryHere(atIndex = null) {
        const cur = store.state.session;
        if (!cur.avatar || !cur.file || cur.tryId || forkingStory) return;
        if (store.state.generating.active || store.state.generating.submitting) {
            toast('Wait for the current reply to finish before forking.', 'info');
            return;
        }
        forkingStory = true;
        const mySeq = ++openSeq;
        try {
            await flushPersist();
            if (openSeq !== mySeq) return;
            const baseTitle = store.getMeta().title || cur.file;
            const forkFile = `${cur.file} - Fork ${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
            const forkBook = `Chat Book ${forkFile}`;
            const { lines: cloned, bookData: clonedBook } = buildBranchSnapshot(cur, {
                atIndex,
                book: forkBook,
                title: `${baseTitle} (Fork)`,
                temporary: false,
            });
            await api.saveBook({ name: forkBook, data: clonedBook });
            const savedFork = await api.saveStory({ avatar: cur.avatar, file: forkFile, lines: cloned });
            if (openSeq !== mySeq) return;
            toast('Fork created', 'ok');
            await openStory(cur.avatar, forkFile, { preloaded: { lines: cloned, stamp: savedFork?.stamp || '' } });
        } catch (err) {
            toast(`Could not fork story: ${err.message}`, 'error');
        } finally {
            forkingStory = false;
        }
    }

    let creatingStory = false;
    async function createNewStory({ title, playerName, essentials, opening, worldRules = null, starterCards = null }) {
        if (creatingStory) return;
        creatingStory = true;
        try {
            let chars = store.state.characters;
            if (!chars.length) chars = (await api.listStories().catch(() => null))?.characters || [];
            let narrator = chars.find(c => c.avatar === 'Depart Narrator.png') || chars[0];
            if (!narrator) {
                await api.createCharacter({ name: 'Depart Narrator', description: 'Interactive fiction narrator.' });
                chars = (await api.listStories())?.characters || [];
                store.state.characters = chars;
                narrator = chars.find(c => c.avatar === 'Depart Narrator.png') || chars[0];
            }
            const safeBase = title.replace(/[^a-zA-Z0-9 _-]+/g, '').trim() || 'Story';
            const stampStr = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-');
            const uniq = Math.random().toString(36).slice(2, 6);
            const file = `${safeBase} - ${stampStr}-${uniq}`;
            const book = `Chat Book ${file}`;

            const seedCards = Array.isArray(starterCards) ? starterCards : (Array.isArray(worldRules?.starterCards) ? worldRules.starterCards : []);
            const embeddedRules = (worldRules && worldRules.enabled !== false)
                ? (({ scenarios: _sc, starterCards: _st, ...rest }) => structuredClone(rest))(worldRules)
                : null;
            const entries = {};
            seedCards.forEach((c, idx) => {
                const comment = typeof c?.comment === 'string' ? c.comment.trim() : '';
                if (!comment) return;
                const keys = Array.isArray(c.key) ? c.key.map(k => String(k || '').trim()).filter(Boolean) : [];
                const extras = {};
                for (const f of CARD_EXTRA_FIELDS) {
                    if (c[f]) extras[f] = String(c[f]);
                }
                entries[idx] = createDefaultCardEntry({
                    uid: idx,
                    comment,
                    depart_type: c.depart_type || 'character',
                    key: keys.length ? keys : [comment],
                    content: String(c.content || ''),
                    depart_speaker_id: crypto.randomUUID(),
                    constant: Boolean(c.constant),
                    ...extras,
                });
            });

            const lines = [{
                user_name: playerName,
                character_name: narrator.name || 'Depart Narrator',
                chat_metadata: {
                    integrity: crypto.randomUUID(),
                    book,
                    note_depth: 4,
                    depart: {
                        title,
                        playerName,
                        essentials,
                        isolate: true,
                        worldRules: embeddedRules,
                        memories: [],
                        factEdits: [],
                        lastPlayedAt: Date.now(),
                    },
                },
            }];
            if (opening) {
                lines.push({
                    name: narrator.name || 'Depart Narrator',
                    is_user: false,
                    is_system: false,
                    send_date: new Date().toISOString(),
                    mes: opening,
                    swipe_id: 0,
                    swipes: [opening],
                });
            }
            await api.saveBook({ name: book, data: { entries } });
            const savedNew = await api.saveStory({ avatar: narrator.avatar, file, lines, expectedStamp: 'missing' });
            await openStory(narrator.avatar, file, { preloaded: { lines, stamp: savedNew?.stamp || '' } });
            if (!opening) await deps().turnRunner.runGeneration({ type: 'normal' });
        } catch (err) {
            toast(`Could not start story: ${err.message}`, 'error');
        } finally {
            creatingStory = false;
        }
    }

    function handleStoryRenamed(avatar, oldFile, newFile, newTitle = '', newStamp = '', updatedForks = null) {
        for (const t of store.state.tries || []) {
            if (t && t.avatar === avatar && t.parent === oldFile) t.parent = newFile;
        }
        if (store.state.ui.unfinishedTry?.avatar === avatar && store.state.ui.unfinishedTry?.parent === oldFile) {
            store.state.ui.unfinishedTry.parent = newFile;
        }
        const s = store.state.session;
        if (!s.tryId && s.avatar === avatar && s.file === oldFile) {
            s.file = newFile;
            if (newStamp) s.stamp = newStamp;
            if (newTitle && s.lines.length) store.getMeta().title = newTitle;
            saveLastOpenedStory(avatar, newFile);
            renderHeader();
        } else if (!s.tryId && s.avatar === avatar && s.lines.length && store.getMeta().forkOf?.chat === oldFile) {
            store.getMeta().forkOf.chat = newFile;
            if (updatedForks?.[s.file]) s.stamp = updatedForks[s.file];
            renderHeader();
        } else if (s.tryId && s.avatar === avatar && s.parent === oldFile) {
            s.parent = newFile;
            if (s.lines.length && store.getMeta().forkOf?.chat === oldFile) store.getMeta().forkOf.chat = newFile;
            renderHeader();
        }
        deps().extras?.broadcastSync?.({ type: 'story-saved', action: 'rename', stamp: newStamp });
    }

    return {
        recoverPendingTurn,
        warmUpColdStory,
        openStory,
        openTry,
        startTry,
        keepCurrentTry,
        discardTry,
        forkStoryHere,
        createNewStory,
        handleStoryRenamed,
    };
}
