/**
 * Core Generation Loop, Streaming Turn Runner, Background Faithful Helper,
 * and Local Story Model Switching.
 */
import { formatInput, trimToLastSentence } from '../../shared/lib/text.js';
import { openingFilter, ideasPrompt, expandRequest, readExpansion, parseMoves } from '../../shared/lib/gameplay.js';
import { transactLines } from './persistence.js';
import { anySignal, sleep } from './api.js';
import { isAppLocked } from './gate-ui.js';
import { streamRelayTurn, resumePendingTurn, waitForForeground } from './stream.js';

const PENDING_TURN_PREFIX = 'depart_pending_turn_v1:';
const PENDING_TURN_TTL_MS = 10 * 60 * 1000;
const MAX_BACKGROUND_RECOVERIES = 2;

function makeTurnJobId() {
    return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function isRecoverableBackgroundError(err, signal) {
    if (!err || signal?.aborted) return false;
    if (err.fatalSseError || err.alreadyDelivered || err.relayAborted) return false;
    if (err.code === 'account-changed') return false;
    const status = Number(err.status);
    if (status >= 400 && status < 500) return false;
    return true;
}

/**
 * Shared turn slot helpers used by both live `runGeneration` and `recoverPendingTurn`.
 * Keeps transient state (`prevSwipeId`, `existingPrefix`) strictly off serialized message objects.
 */
export function createTurnSlot(store, { isSwipe = false, isExtend = false, retryNote = '', jobId = '', pushUndo = false } = {}) {
    const { session } = store.state;
    const msgs = store.getMessages();
    if (isSwipe || isExtend) {
        const targetMsgIdx = msgs.length - 1;
        const msg = session.lines[targetMsgIdx + 1];
        if (!msg || msg.is_user || msg.is_system) return null;
        if (pushUndo) store.pushUndoSnapshot();
        let prevSwipeId = null;
        let existingPrefix = '';
        if (isSwipe) {
            if (!Array.isArray(msg.swipes)) msg.swipes = [String(msg.mes || '')];
            if (!Array.isArray(msg.swipe_info)) msg.swipe_info = msg.swipes.map(() => ({}));
            prevSwipeId = Number.isInteger(msg.swipe_id)
                ? Math.max(0, Math.min(msg.swipes.length - 1, msg.swipe_id))
                : Math.max(0, msg.swipes.length - 1);
            msg.swipes.push('');
            msg.swipe_info.push({ send_date: new Date().toISOString(), extra: retryNote ? { retry_note: retryNote } : {} });
            msg.swipe_id = msg.swipes.length - 1;
            msg.mes = '';
        } else {
            existingPrefix = String(msg.mes || '').trimEnd();
        }
        return { targetMsgIdx, msg, existingPrefix, prevSwipeId, isSwipe, isExtend, pushedUndo: Boolean(pushUndo) };
    }
    if (pushUndo) store.pushUndoSnapshot();
    const msg = {
        name: session.character?.name || 'Depart Narrator',
        is_user: false,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: '',
        swipe_id: 0,
        swipes: [''],
        swipe_info: [{ send_date: new Date().toISOString(), extra: {} }],
        extra: { depart_voice_turn: crypto.randomUUID?.() || jobId },
    };
    session.lines.push(msg);
    return { targetMsgIdx: session.lines.length - 2, msg, existingPrefix: '', prevSwipeId: null, isSwipe: false, isExtend: false, pushedUndo: Boolean(pushUndo) };
}

export function applyTurnDelta(slot, text) {
    const combined = slot.isExtend ? `${slot.existingPrefix}\n\n${text}` : text;
    if (slot.msg) {
        slot.msg.mes = combined;
        if (Array.isArray(slot.msg.swipes)) slot.msg.swipes[slot.msg.swipe_id ?? 0] = combined;
    }
    return combined;
}

export function rollbackTurnSlot(session, slot, { restoreExtend = false } = {}) {
    if (!slot || slot.targetMsgIdx < 0) return;
    if (slot.pushedUndo && Array.isArray(session.undoStack) && session.undoStack.length) {
        session.undoStack.pop();
        slot.pushedUndo = false;
    }
    const target = session.lines[slot.targetMsgIdx + 1] || slot.msg;
    if (!target) return;
    if (slot.isExtend) {
        if (restoreExtend) {
            target.mes = slot.existingPrefix;
            if (Array.isArray(target.swipes)) target.swipes[target.swipe_id ?? 0] = slot.existingPrefix;
        }
        return;
    }
    if (slot.isSwipe && Array.isArray(target.swipes) && target.swipes.length > 1) {
        target.swipes.pop();
        target.swipe_info?.pop();
        target.swipe_id = slot.prevSwipeId !== null
            ? Math.min(slot.prevSwipeId, target.swipes.length - 1)
            : target.swipes.length - 1;
        target.mes = target.swipes[target.swipe_id] || '';
    } else if (!slot.isSwipe) {
        const idx = session.lines.indexOf(target);
        if (idx >= 1) session.lines.splice(idx, 1);
    }
}

export async function finalizeTurnOnError(session, slot, { renderer, persistCurrentStory, alreadyDelivered = false } = {}) {
    if (!slot) return;
    if (alreadyDelivered) {
        rollbackTurnSlot(session, slot, { restoreExtend: true });
        return;
    }
    const target = session.lines[slot.targetMsgIdx + 1] || slot.msg;
    if (slot.isExtend && target) {
        const fullRaw = String(target.mes || '');
        const addedRaw = fullRaw.startsWith(slot.existingPrefix)
            ? fullRaw.slice(slot.existingPrefix.length).trim()
            : fullRaw.trim();
        if (!addedRaw) {
            rollbackTurnSlot(session, slot, { restoreExtend: true });
        } else {
            const cleaned = `${slot.existingPrefix}\n\n${trimToLastSentence(addedRaw) || addedRaw}`;
            target.mes = cleaned;
            if (Array.isArray(target.swipes)) target.swipes[target.swipe_id ?? 0] = cleaned;
            renderer?.finishLiveReveal?.(cleaned);
            await persistCurrentStory?.().catch(() => {});
        }
        return;
    }
    const rawMes = String(target?.mes || '').trim();
    if (!slot.isExtend && target && !rawMes) {
        rollbackTurnSlot(session, slot);
    } else if (target && rawMes) {
        const cleaned = trimToLastSentence(rawMes) || rawMes;
        target.mes = cleaned;
        if (Array.isArray(target.swipes)) target.swipes[target.swipe_id ?? 0] = cleaned;
        renderer?.finishLiveReveal?.(cleaned);
        await persistCurrentStory?.().catch(() => {});
    }
}

export function createTurnRunner({
    ctx,
    getDeps = null,
    readProgressEl,
    readProgressLabelEl,
    readProgressTimeEl,
    turnAnnouncerEl = null,
}) {
    const {
        store, api, toast, renderAll, persistCurrentStory, flushPersist,
        getActiveBookContext, lastNonSystemText, refreshNameBreakers, onReloadCurrentStory,
    } = ctx;
    const deps = () => (typeof getDeps === 'function' ? getDeps() : ctx);
    let progressTimer = null;
    let activeRunPromise = null;
    let inMemoryPendingTurn = null;
    const activeHelpers = new Set();

    function pendingTurnStorageKey() {
        const handle = String(store.state.account?.handle || 'default-user').trim() || 'default-user';
        return `${PENDING_TURN_PREFIX}${handle}`;
    }

    function recordPendingUserTurn(userMsg) {
        const { session } = store.state;
        if (!session.avatar || !session.file || !userMsg) return;
        const msgs = store.getMessages();
        const mesIndex = msgs.lastIndexOf(userMsg);
        if (mesIndex < 0) return;
        const rec = {
            handle: String(store.state.account?.handle || 'default-user').trim() || 'default-user',
            avatar: session.avatar,
            file: session.file,
            tryId: session.tryId || '',
            mesIndex,
            sendDate: String(userMsg.send_date || ''),
            at: Date.now(),
        };
        inMemoryPendingTurn = rec;
        // Privacy invariant: NEVER write Try metadata to sessionStorage or localStorage.
        if (session.tryId) return;
        try {
            globalThis.sessionStorage?.setItem?.(pendingTurnStorageKey(), JSON.stringify({
                avatar: rec.avatar,
                file: rec.file,
                mesIndex: rec.mesIndex,
                sendDate: rec.sendDate,
                at: rec.at,
            }));
        } catch { /* ignore storage restrictions */ }
    }

    function clearPendingUserTurn() {
        inMemoryPendingTurn = null;
        try {
            globalThis.sessionStorage?.removeItem?.(pendingTurnStorageKey());
        } catch { /* ignore storage restrictions */ }
    }

    function consumeMatchingPendingUserTurn() {
        const { session } = store.state;
        if (!session.avatar || !session.file) return false;
        const msgs = store.getMessages();
        let lastIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i] && !msgs[i].is_system) { lastIdx = i; break; }
        }
        const lastMsg = lastIdx >= 0 ? msgs[lastIdx] : null;
        if (!lastMsg?.is_user) return false;

        const handle = String(store.state.account?.handle || 'default-user').trim() || 'default-user';
        let rec = null;
        if (inMemoryPendingTurn && inMemoryPendingTurn.handle === handle) {
            rec = inMemoryPendingTurn;
        } else if (!session.tryId) {
            try {
                const raw = globalThis.sessionStorage?.getItem?.(pendingTurnStorageKey());
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') rec = { ...parsed, handle, tryId: '' };
                }
            } catch { /* ignore malformed storage */ }
        }
        if (!rec) return false;
        if ((Date.now() - Number(rec.at || 0)) > PENDING_TURN_TTL_MS) {
            clearPendingUserTurn();
            return false;
        }
        const matched = rec.avatar === session.avatar
            && rec.file === session.file
            && String(rec.tryId || '') === String(session.tryId || '')
            && rec.mesIndex === lastIdx
            && String(rec.sendDate || '') === String(lastMsg.send_date || '');
        if (!matched) return false;
        clearPendingUserTurn();
        return true;
    }

    function beginProgress(label = 'Reading…') {
        const start = performance.now();
        readProgressLabelEl.textContent = label;
        readProgressTimeEl.textContent = '0.0s';
        readProgressEl.hidden = false;
        clearInterval(progressTimer);
        progressTimer = setInterval(() => {
            readProgressTimeEl.textContent = `${((performance.now() - start) / 1000).toFixed(1)}s`;
        }, 100);
    }

    function endProgress() {
        clearInterval(progressTimer);
        progressTimer = null;
        readProgressEl.hidden = true;
    }

    async function stopGeneration() {
        clearPendingUserTurn();
        const g = store.state.generating;
        if (!g.active) return;
        const pendingRun = g.done || activeRunPromise;
        let abortReq = null;
        if (g.jobId && g.relayStarted && typeof api.abortTurn === 'function') {
            try {
                abortReq = Promise.resolve(api.abortTurn(g.jobId)).catch(() => {});
            } catch { /* ignore */ }
        }
        try { g.controller?.abort(); } catch { /* ignore */ }
        try { deps().renderer?.stopLiveReveal?.(); } catch { /* ignore */ }
        const abortRace = abortReq ? new AbortController() : null;
        try {
            await Promise.all([
                pendingRun ? pendingRun.catch(() => {}) : null,
                abortReq ? Promise.race([
                    abortReq,
                    sleep(1500, abortRace.signal),
                ]) : null,
            ]);
        } finally {
            abortRace?.abort();
        }
    }

    function isEffectiveStoryRemote() {
        const r = store.state.models?.routing;
        if (!r?.apiEnabled) return false;
        if (store.state.session?.tryId) {
            if (store.state.session.tryLocalOnly) return false;
            return r.remoteTries === 'allow' ? r.storyRoute === 'api' : !r.localAvailable;
        }
        return r.storyRoute === 'api';
    }

    function isEffectiveHelperRemote() {
        const r = store.state.models?.routing;
        if (!r?.apiEnabled) return false;
        if (store.state.session?.tryId) {
            if (store.state.session.tryLocalOnly) return false;
            return r.remoteTries === 'allow' ? r.helperRoute === 'api' : !r.localAvailable;
        }
        return r.helperRoute === 'api';
    }

    function waitingLabelForCurrentRoute() {
        if (isEffectiveStoryRemote()) {
            const label = store.state.models?.routing?.providerLabel || 'remote API';
            return `Waiting for ${label}…`;
        }
        return "Waiting for the host's GPU…";
    }

    async function buildTurnPromptPayload({ chatForPrompt, generationType, retryNote = '', signal, coldStoryOverride = null, includeChat = false }) {
        if (!includeChat) {
            await flushPersist();
        }
        const { session } = store.state;
        const s = store.activeSettings();
        const modelName = store.state.models.loadedName || store.state.models.current || '';
        const bookCtx = getActiveBookContext();
        const coldStory = coldStoryOverride !== null ? !!coldStoryOverride : !!session.coldOpen;

        return api.buildPrompt({
            tryId: session.tryId || undefined,
            avatar: session.avatar,
            file: session.file,
            ...(includeChat ? {
                chat: chatForPrompt,
                chatMetadata: store.getHeader().chat_metadata,
            } : {}),
            character: session.character || { name: 'Depart Narrator' },
            user: store.getMeta().playerName || s.userName || 'Traveler',
            characterBooks: bookCtx.characterBooks,
            wiSettings: bookCtx.wiSettings,
            generationType,
            coldStory,
            settings: s,
            nCtx: store.state.nCtx,
            modelName,
            ...(store.state.models.capabilities && !store.state.models.switching ? { capabilities: store.state.models.capabilities } : {}),
            nameBreakers: session.nameBreakers,
            retryNote,
            windowStats: session.windowStats,
            memorizedThrough: deps().continuity.memorizedThrough(),
            previousCardPosition: session.cardPosition,
            storyGeneration: session.generation,
            apiType: store.state.models.backend === 'openai-compat' ? 'openai-compat' : 'koboldcpp',
            usePromptToken: true,
            stream: true,
        }, signal);
    }

    async function runGeneration({ type = 'normal', retryNote = '', extend = false, fromContinue = false } = {}) {
        const { session } = store.state;
        if (!session.avatar || !session.file || store.state.generating.active || store.state.generating.submitting) return;

        const msgsBefore = store.getMessages();
        const isSwipe = type === 'swipe';
        const isExtend = extend && msgsBefore.length > 0;
        if (isSwipe) {
            const last = msgsBefore.at(-1);
            if (!last || last.is_user || last.is_system) {
                toast('Retry works on the last narrator passage.', 'info');
                return;
            }
        }
        if (isExtend) {
            const last = msgsBefore.at(-1);
            if (!last || last.is_user || last.is_system) {
                toast('Extend works on the last narrator passage.', 'info');
                return;
            }
        }

        const gen = session.generation;
        const s = store.activeSettings();
        const { turnWork, continueBuf, voices, renderer, painter, continuity } = deps();
        voices?.primeGesture?.();

        const abortCtrl = new AbortController();
        const combinedSignal = anySignal([session.controller.signal, abortCtrl.signal]);
        let activeJobId = makeTurnJobId();
        let slot = null;
        let alreadyDeliveredReload = false;
        let resolveRun;
        const runDone = new Promise((r) => { resolveRun = r; });
        activeRunPromise = runDone;

        let sawBackground = Boolean(globalThis.document?.hidden || isAppLocked());
        const onVisTrack = () => {
            if (globalThis.document?.hidden || isAppLocked()) sawBackground = true;
        };
        const onPageHideTrack = () => { sawBackground = true; };
        globalThis.document?.addEventListener?.('visibilitychange', onVisTrack);
        globalThis.window?.addEventListener?.('pagehide', onPageHideTrack);

        store.state.generating = { active: true, submitting: false, jobId: activeJobId, relayStarted: false, startedAt: Date.now(), controller: abortCtrl, liveIndex: -1, done: runDone };
        renderAll();
        beginProgress('Reading…');
        if (s.keepAwake !== false) api.acquireWakeLock();

        try {
            turnWork?.cancel();
            voices?.stop();
            const runningHelpers = [...activeHelpers];
            for (const h of runningHelpers) {
                if (h.ctrl) {
                    try { h.ctrl.abort(); } catch { /* ignore */ }
                }
            }
            if (runningHelpers.length && !combinedSignal.aborted) {
                let onAbort = null;
                try {
                    await Promise.race([
                        Promise.allSettled(runningHelpers.map(h => h.promise)),
                        new Promise((resolve) => {
                            onAbort = resolve;
                            combinedSignal.addEventListener('abort', onAbort, { once: true });
                        }),
                    ]);
                } finally {
                    if (onAbort) combinedSignal.removeEventListener('abort', onAbort);
                }
            }
            if (!store.isCurrent(gen) || combinedSignal.aborted) return;

            // Flush any queued persistence BEFORE mutating session.lines with a blank placeholder
            // so a pending save never writes an empty assistant turn to disk before buildPrompt reads it.
            await flushPersist().catch(() => {});
            if (!store.isCurrent(gen) || combinedSignal.aborted) return;

            voices?.bindTurn(activeJobId);

            const owner = { avatar: session.avatar, file: session.file, tryId: session.tryId || '', generation: gen };
            let predictionKey = '';
            if (fromContinue && type === 'normal' && !extend) {
                continueBuf?.bind(combinedSignal, owner);
                predictionKey = continueBuf?.take(combinedSignal) || '';
            } else {
                continueBuf?.cancel();
            }

            slot = createTurnSlot(store, { isSwipe, isExtend, retryNote, jobId: activeJobId, pushUndo: true });
            if (!slot) {
                toast(isSwipe ? 'Retry works on the last narrator passage.' : 'Extend works on the last narrator passage.', 'info');
                return;
            }

            const followBottom = renderer.isNearBottom ? renderer.isNearBottom(80) : true;
            store.state.generating.liveIndex = slot.targetMsgIdx;
            renderAll();
            if (followBottom) renderer.scrollToBottom(false);
            const chatForPrompt = isSwipe
                ? session.lines.slice(1)
                : (isExtend ? session.lines.slice(1) : session.lines.slice(1, -1));

            const echoFilter = s.freshPhrasing !== false && !retryNote ? openingFilter(chatForPrompt, isExtend ? 'continue' : type) : null;
            let gotFirstToken = false;
            let reconnecting = false;
            let announcedQueued = false;

            const onQueued = () => {
                if (!store.isCurrent(gen) || gotFirstToken) return;
                const waitMsg = waitingLabelForCurrentRoute();
                readProgressLabelEl.textContent = waitMsg;
                readProgressEl.hidden = false;
                if (!announcedQueued && turnAnnouncerEl) {
                    announcedQueued = true;
                    turnAnnouncerEl.textContent = waitMsg.replace(/…$/, '.');
                }
            };
            const onToken = ({ text, inThought }) => {
                if (!store.isCurrent(gen)) return;
                if ((!gotFirstToken || reconnecting) && text.trim()) {
                    gotFirstToken = true;
                    reconnecting = false;
                    endProgress();
                } else if (inThought) {
                    readProgressLabelEl.textContent = 'Thinking…';
                }
                const clean = echoFilter ? echoFilter(text, false) : text;
                renderer.updateLiveText(applyTurnDelta(slot, clean));
            };
            const onReconnecting = (attempt) => {
                reconnecting = true;
                beginProgress(`Reconnecting (${attempt})…`);
            };

            const checkPendingOnWake = async () => {
                if (typeof api.pendingTurn !== 'function') return null;
                try {
                    return await api.pendingTurn(session.avatar, session.file, combinedSignal);
                } catch (pendingErr) {
                    if (combinedSignal.aborted || pendingErr?.code === 'account-changed') throw pendingErr;
                    await sleep(300, combinedSignal);
                    if (combinedSignal.aborted) return null;
                    return api.pendingTurn(session.avatar, session.file, combinedSignal).catch(() => null);
                }
            };

            let result = null;
            let recoveryAttempt = 0;
            let routeRebuildAttempt = 0;
            const prevColdOpen = session.coldOpen;
            const prevCardPosition = session.cardPosition;
            const metaBeforeAttempt = store.getMeta();
            const prevWindowPin = metaBeforeAttempt.windowPin;
            const prevPromptSummary = metaBeforeAttempt.promptSummary;
            const prevWindowStats = session.windowStats;
            while (true) {
                try {
                    const built = await buildTurnPromptPayload({
                        chatForPrompt,
                        generationType: isExtend ? 'normal' : type,
                        retryNote,
                        signal: combinedSignal,
                        includeChat: isSwipe,
                    });

                    if (!store.isCurrent(gen)) return;
                    session.coldOpen = false;
                    session.cardPosition = built.cardPosition;
                    if (built.promptToken) {
                        session.lastStoryPromptToken = built.promptToken;
                        session.lastStoryText = lastNonSystemText(chatForPrompt);
                    }

                    const meta = store.getMeta();
                    if (built.windowStats) {
                        session.windowStats = built.windowStats;
                        meta.windowStats = built.windowStats;
                    }
                    if (built.steady?.updatedPin != null) meta.windowPin = built.steady.updatedPin;
                    if (built.steady?.updatedPromptSummary != null) meta.promptSummary = built.steady.updatedPromptSummary;

                    if (combinedSignal.aborted) throw new DOMException('Aborted', 'AbortError');
                    store.state.generating.relayStarted = true;

                    result = await streamRelayTurn({
                        api,
                        id: activeJobId,
                        avatar: session.avatar,
                        chat: session.file,
                        type: isSwipe ? 'swipe' : (isExtend ? 'continue' : 'normal'),
                        len: chatForPrompt.length,
                        device: store.state.deviceId,
                        read: voices?.autoMode() || 'off',
                        prediction: predictionKey,
                        params: built.params,
                        signal: combinedSignal,
                        onJobId: (serverJobId) => {
                            if (store.isCurrent(gen) && store.state.generating.active) {
                                activeJobId = serverJobId;
                                store.state.generating.jobId = serverJobId;
                                voices?.bindTurn(serverJobId);
                            }
                        },
                        onQueued,
                        onToken,
                        onReconnecting,
                    });
                    break;
                } catch (err) {
                    // Seamless 1x silent rebuild when an admin toggled AI route in the 100ms window between build-prompt and /start.
                    if (!gotFirstToken && routeRebuildAttempt < 1 && (err?.status === 410 || err?.code === 'prompt_expired')) {
                        routeRebuildAttempt++;
                        session.coldOpen = prevColdOpen;
                        session.cardPosition = prevCardPosition;
                        session.windowStats = prevWindowStats;
                        const metaRestore = store.getMeta();
                        metaRestore.windowPin = prevWindowPin;
                        metaRestore.promptSummary = prevPromptSummary;
                        metaRestore.windowStats = prevWindowStats;
                        predictionKey = '';
                        store.state.generating.relayStarted = false;
                        await refreshModels().catch(() => {});
                        if (combinedSignal.aborted || !store.isCurrent(gen)) throw err;
                        activeJobId = makeTurnJobId();
                        store.state.generating.jobId = activeJobId;
                        voices?.bindTurn(activeJobId);
                        continue;
                    }
                    const interruptedByBackground = Boolean(
                        globalThis.document?.hidden || isAppLocked() || sawBackground,
                    );
                    if (
                        !interruptedByBackground
                        || gotFirstToken
                        || recoveryAttempt >= MAX_BACKGROUND_RECOVERIES
                        || !isRecoverableBackgroundError(err, combinedSignal)
                    ) {
                        throw err;
                    }
                    recoveryAttempt++;
                    sawBackground = false;
                    predictionKey = '';
                    reconnecting = true;
                    beginProgress('Waiting to reconnect…');
                    await waitForForeground(combinedSignal);
                    if (!store.isCurrent(gen)) return;
                    if (combinedSignal.aborted) throw new DOMException('Aborted', 'AbortError');

                    // Deduplicate before retrying: if /api/relay/start already landed on the host,
                    // attach to that exact job instead of starting a second generation.
                    const pending = await checkPendingOnWake();
                    if (!store.isCurrent(gen)) return;
                    if (combinedSignal.aborted) throw new DOMException('Aborted', 'AbortError');
                    if (pending?.id && ['queued', 'running', 'done'].includes(pending.state)) {
                        activeJobId = pending.id;
                        store.state.generating.jobId = pending.id;
                        store.state.generating.relayStarted = true;
                        voices?.bindTurn(pending.id);
                        beginProgress(pending.state === 'queued' ? waitingLabelForCurrentRoute() : 'Catching up…');
                        const resumed = await resumePendingTurn({
                            api,
                            id: pending.id,
                            signal: combinedSignal,
                            onQueued,
                            onToken,
                            onReconnecting,
                        });
                        result = { ...resumed, prepared: false, relayJobId: pending.id };
                        break;
                    }
                    activeJobId = makeTurnJobId();
                    store.state.generating.jobId = activeJobId;
                    store.state.generating.relayStarted = false;
                    voices?.bindTurn(activeJobId);
                    beginProgress('Reconnecting…');
                }
            }

            if (!store.isCurrent(gen) || !result) return;
            let finalText = echoFilter ? echoFilter(result.text, true) : result.text;
            finalText = (trimToLastSentence(finalText) || finalText).trim();
            if (!finalText) {
                rollbackTurnSlot(session, slot, { restoreExtend: true });
                clearPendingUserTurn();
                if (!combinedSignal.aborted) {
                    toast('The story model returned an empty reply — try again.', 'error');
                }
                return;
            }
            const combined = applyTurnDelta(slot, finalText);
            if (slot.msg && result.reasoning) {
                slot.msg.extra ||= {};
                slot.msg.extra.reasoning = result.reasoning;
            }
            store.getMeta().lastPlayedAt = Date.now();
            const revealDone = renderer.finishLiveReveal(combined);
            voices?.onTurnReceived(slot.targetMsgIdx, isSwipe ? 'swipe' : (isExtend ? 'continue' : type), combinedSignal.aborted);
            const voiceOwner = voices?.currentOwner();
            const voiceTag = slot.msg?.extra?.depart_voice_turn || '';
            const saved = await persistCurrentStory();
            clearPendingUserTurn();
            if (saved?.conflicted) {
                renderer.stopLiveReveal?.();
                voices?.stop?.();
                return;
            }
            const remoteStoryNow = isEffectiveStoryRemote();
            const canSchedulePostTurn = store.isCurrent(gen) && !combinedSignal.aborted && !isSwipe && !isExtend && combined.trim();
            if (canSchedulePostTurn && !remoteStoryNow) {
                continueBuf?.completed(result.relayJobId || activeJobId, owner, combinedSignal, result.prepared, 'normal');
            }
            if (voiceOwner && voiceTag && store.isCurrent(gen)) {
                voices?.onStorySaved(voiceOwner, voiceTag);
            }
            await revealDone;

            if (canSchedulePostTurn) {
                session.kvDirty = false;
                turnWork?.schedule({
                    current: () => store.isCurrent(gen) && !store.state.generating.active && !painter.isPainting,
                    refresh: async () => {
                        if (!isEffectiveStoryRemote()) await refreshNameBreakers();
                    },
                    remember: async () => {
                        await continuity.runAutoMemory({
                            maxBlocks: 2,
                            isLive: () => store.isCurrent(gen) && !store.state.generating.active && !painter.isPainting,
                            background: true,
                        });
                    },
                    preRead: async () => {
                        if (isEffectiveStoryRemote() || !session.lastStoryPromptToken) return;
                        const res = await api.preRead({
                            promptToken: session.lastStoryPromptToken,
                            lastStoryText: session.lastStoryText || '',
                            lastReplyLength: combined.length,
                            windowStats: session.windowStats,
                            memorizedThrough: continuity.memorizedThrough(),
                            steadyWindow: s.steadyWindow !== false,
                            kvDirty: !!session.kvDirty,
                            respectSkipWarm: true,
                            tryId: session.tryId || '',
                            avatar: session.avatar,
                            file: session.file,
                        }, session.controller.signal);
                        if (res?.jumped && store.isCurrent(gen)) {
                            const curMeta = store.getMeta();
                            if (res.windowPin != null) curMeta.windowPin = res.windowPin;
                            if (res.promptSummary != null) curMeta.promptSummary = res.promptSummary;
                            if (res.windowStats) {
                                session.windowStats = res.windowStats;
                                curMeta.windowStats = res.windowStats;
                            }
                            void persistCurrentStory().catch(() => {});
                        }
                    },
                    settle: async () => { await Promise.allSettled([...activeHelpers].map(h => h.promise)); },
                    predict: async (live) => {
                        if (isEffectiveStoryRemote()) return;
                        const eligible = (o) => live()
                            && !isEffectiveStoryRemote()
                            && !store.state.generating.active
                            && !painter.isPainting
                            && (!store.state.composerOpen || store.activeSettings().mode === '')
                            && !store.state.draftText.trim()
                            && !document.hidden
                            && store.state.session.generation === o.generation;
                        await continueBuf?.prepare(async (still) => {
                            if (!still() || isEffectiveStoryRemote()) return null;
                            const nextBuilt = await buildTurnPromptPayload({
                                chatForPrompt: store.state.session.lines.slice(1),
                                generationType: 'normal',
                                signal: session.controller.signal,
                                coldStoryOverride: false,
                                includeChat: false,
                            }).catch(() => null);
                            return nextBuilt?.params || null;
                        }, eligible, store.getMessages().length);
                    },
                });
            }
        } catch (err) {
            if (err?.alreadyDelivered) {
                clearPendingUserTurn();
                if (!combinedSignal.aborted) toast('Turn finished on another device — syncing…', 'info');
                if (slot && store.isCurrent(gen)) {
                    await finalizeTurnOnError(session, slot, { alreadyDelivered: true });
                    if (!session.tryId) alreadyDeliveredReload = true;
                }
            } else {
                if (!globalThis.document?.hidden && !isAppLocked()) clearPendingUserTurn();
                if (!combinedSignal.aborted) {
                    const errCode = err?.code || err?.data?.code || '';
                    if (errCode === 'no_engine') {
                        toast(
                            store.state.account?.isAdmin !== false
                                ? 'Connect an AI in More -> Setup & Help before generating.'
                                : 'Ask the host to finish setup.',
                            'error',
                            6000,
                        );
                    } else if (errCode === 'remote-tries-blocked') {
                        toast(err.message || 'Tries are disabled while using a remote API.', 'error', 6000);
                    } else if (session.tryId && err?.status === 409) {
                        const msg = 'This Try expired after a server restart — discard it to return to your saved story.';
                        store.state.ui.offlineMessage = msg;
                        toast(msg, 'error', 6000);
                    } else {
                        toast(err.message || 'Generation failed', 'error');
                        if (err?.status === 503 && store.state.account?.isAdmin !== false && !isEffectiveStoryRemote()) {
                            void deps().chrome?.checkRelayRecovery?.();
                        }
                    }
                }
                if (slot && store.isCurrent(gen)) {
                    await finalizeTurnOnError(session, slot, { renderer, persistCurrentStory });
                }
            }
        } finally {
            globalThis.document?.removeEventListener?.('visibilitychange', onVisTrack);
            globalThis.window?.removeEventListener?.('pagehide', onPageHideTrack);
            if (store.isCurrent(gen) || !store.state.generating.active) endProgress();
            api.releaseWakeLock();
            if (store.isCurrent(gen)) {
                store.state.generating = { active: false, submitting: false, jobId: '', startedAt: 0, controller: null, liveIndex: -1 };
                renderAll();
                if (alreadyDeliveredReload) void onReloadCurrentStory?.().catch(() => {});
            }
            if (activeRunPromise === runDone) activeRunPromise = null;
            resolveRun();
        }
    }

    async function submitPlayerTurn({ mode, text, tone = '', exchange = '', seeOverrides = null }) {
        const { session } = store.state;
        if (store.state.generating.submitting || store.state.generating.active || !session.avatar || !session.file) return;
        const { turnWork, continueBuf, painter, renderer } = deps();
        turnWork?.cancel();
        continueBuf?.cancel();
        if (mode === 'see') {
            const msgs = store.getMessages();
            let targetIdx = msgs.length - 1;
            while (targetIdx >= 0 && msgs[targetIdx]?.is_user) targetIdx--;
            if (targetIdx < 0) targetIdx = msgs.length - 1;
            await painter.paintPassage(targetIdx, {
                seeText: text,
                mature: !!store.activeSettings().seeNsfw,
                ...(seeOverrides ? { seeOverrides } : {}),
            });
            return;
        }

        const formatted = formatInput(text, mode, store.getMessages(), { tone: mode === 'say' ? tone : '' });
        if (!formatted.text || !formatted.text.trim()) return;
        const gen = session.generation;
        deps().voices?.primeGesture?.();
        store.state.generating.submitting = true;
        deps().composer?.render?.();
        const userMsg = {
            name: store.getMeta().playerName || store.activeSettings().userName || 'Traveler',
            is_user: true,
            is_system: false,
            send_date: new Date().toISOString(),
            mes: formatted.text,
            extra: {
                depart: mode === 'direct' ? 'direction' : (mode === 'story' ? 'story' : 'action'),
                ...(mode === 'say' && exchange ? { depart_exchange: exchange } : {}),
            },
        };
        let out;
        try {
            out = await transactLines(store, persistCurrentStory, (cur) => {
                cur.lines.push(userMsg);
            }, {
                undoSnapshot: true,
                onMutated: () => {
                    renderAll();
                    renderer.scrollToBottom(false);
                },
                onRollback: () => {
                    store.saveDraft(text);
                    if (mode === 'say' && tone) store.state.sayTone = tone;
                },
            });
        } finally {
            if (store.isCurrent(gen)) store.state.generating.submitting = false;
        }
        if (out.status !== 'saved') {
            if (session.tryId && out.error?.status === 409) {
                const msg = 'This Try expired after a server restart — discard it to return to your saved story.';
                store.state.ui.offlineMessage = msg;
                toast(msg, 'error', 6000);
            } else if (out.status === 'error' && store.isCurrent(gen)) {
                toast(`Could not save turn: ${out.error?.message || String(out.error || 'Could not save story')}`, 'error');
            }
            if (store.isCurrent(gen)) renderAll();
            return;
        }
        recordPendingUserTurn(userMsg);
        await runGeneration({ type: 'normal' });
    }

    async function runFaithfulHelper({ systemPrompt, prompt, responseLength = 220, background = false, signal: callerSignal = null, schema = '' }) {
        const { session } = store.state;
        const helperCtrl = background ? new AbortController() : null;
        const signal = anySignal([session.controller.signal, helperCtrl?.signal, callerSignal]);
        const entry = { ctrl: helperCtrl, promise: null };
        const job = api.helper({
            systemPrompt,
            prompt,
            responseLength,
            avatar: session.avatar || '',
            file: session.file || '',
            tryId: session.tryId || '',
            modelName: store.state.models.loadedName || store.state.models.current || '',
            ...(schema ? { schema } : {}),
            ...(store.state.models.capabilities && !store.state.models.switching ? { capabilities: store.state.models.capabilities } : {}),
            apiType: store.state.models.backend === 'openai-compat' ? 'openai-compat' : 'koboldcpp',
        }, signal).then((res) => {
            if (res?.restored !== true && !isEffectiveHelperRemote()) session.kvDirty = true;
            return String(res?.text || '').trim();
        }).finally(() => {
            activeHelpers.delete(entry);
        });
        entry.promise = job.catch(() => {});
        activeHelpers.add(entry);
        return job;
    }

    function applyModelsPayload(data) {
        store.state.models = {
            list: data.models || [],
            current: data.current || data.models?.find(m => m.active)?.id || '',
            loadedName: data.loadedName || '',
            capabilities: data.capabilities || null,
            routing: data.routing || null,
            backend: data.backend || 'koboldcpp',
            canSwitch: data.canSwitch !== false,
            checked: true,
            switching: !!data.switching,
            phase: data.phase || 'idle',
        };
        if (data.nCtx) store.state.nCtx = data.nCtx;
    }

    function notifyModels() {
        store.notify?.('models');
        if (!store.notify && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') {
            deps().tools?.render?.({ preserveActiveForm: true, onlyTab: 'ai' });
        }
    }

    async function refreshModels() {
        try {
            const data = await api.listModels();
            applyModelsPayload(data);
            const skipProps = data.backend === 'none'
                || Boolean(data.routing?.apiEnabled && data.routing.storyRoute === 'api');
            if (!data.nCtx && !skipProps) {
                const p = await api.props().catch(() => null);
                if (p?.default_generation_settings?.n_ctx) store.state.nCtx = p.default_generation_settings.n_ctx;
            }
            notifyModels();
            if (store.state.account?.isAdmin !== false) {
                void deps().chrome?.checkRelayRecovery?.();
            }
        } catch {
            store.state.models.checked = true;
            notifyModels();
        }
    }

    async function switchStoryModel(id) {
        if (store.state.models.switching) return;
        store.state.models.switching = true;
        notifyModels();
        let completed = false;
        try {
            await api.switchModel(id);
            toast('Switching story model…', 'info');
            for (let i = 0; i < 60; i++) {
                await sleep(1500);
                const data = await api.listModels().catch(() => null);
                if (!data) continue;
                applyModelsPayload(data);
                notifyModels();
                if (!data.switching) {
                    completed = true;
                    if (data.phase === 'failed') toast(data.error || 'Model switch failed', 'error');
                    else toast(`Loaded ${store.state.models.current}`, 'ok');
                    break;
                }
            }
            if (!completed) {
                store.state.models.switching = false;
                store.state.models.phase = 'failed';
                toast('Model switch timed out. Click Refresh to check status.', 'error');
                notifyModels();
            }
        } catch (err) {
            store.state.models.switching = false;
            notifyModels();
            toast(err.message, 'error');
        }
    }

    async function requestIdeas() {
        try {
            const recent = store.getMessages().slice(-8).filter(m => !m.is_system).map(m => m.mes).join('\n\n').slice(-4000);
            const text = await runFaithfulHelper({
                systemPrompt: store.getMeta().essentials || 'Offer three next moves.',
                prompt: `${recent}\n\n${ideasPrompt(false)}`,
                responseLength: 160,
                background: true,
            });
            return parseMoves(text);
        } catch (err) {
            if (err?.name !== 'AbortError') toast(err.message, 'error');
            return [];
        }
    }

    async function requestExpand(draft, mode) {
        try {
            const req = expandRequest(store.getMessages(), mode, draft, false);
            if (!req) return draft;
            const text = await runFaithfulHelper({
                systemPrompt: req.systemPrompt,
                prompt: req.prompt,
                responseLength: req.responseLength || 130,
                background: true,
            });
            return readExpansion(text, mode) || draft;
        } catch (err) {
            if (err?.name !== 'AbortError') toast(err.message, 'error');
            return draft;
        }
    }

    return {
        beginProgress,
        endProgress,
        stopGeneration,
        buildTurnPromptPayload,
        runGeneration,
        submitPlayerTurn,
        runFaithfulHelper,
        requestIdeas,
        requestExpand,
        refreshModels,
        switchStoryModel,
        clearPendingUserTurn,
        consumeMatchingPendingUserTurn,
    };
}
