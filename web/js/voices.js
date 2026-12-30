/**
 * Read Aloud & Voice Studio Controller.
 * Composes pure WebAudio engine (`voice-audio.js`), studio widgets (`voice-studio-ui.js`),
 * and the docked `#voicePlayer` / `#btnReadAloud` / `#moreMenu` UI controls.
 */
import { createVoiceAudio, readVoiceResponse, voiceFailure } from './voice-audio.js';
import { createVoiceStudioUi } from './voice-studio-ui.js';
import { isAppLocked } from './gate-ui.js';
import { createDefaultCardEntry, nextCardUid } from '../../shared/lib/cards.js';

const VOICE_RATES = [1, 1.1, 1.25, 0.9];
const formatVoiceRate = (r) => `${Number(r || 1)}×`;

export function createVoicesController({
    store,
    api,
    toast,
    openModal = null,
    confirmDialog = null,
    flush,
    persistBook,
    playerEl = null,
    readAloudBtn = null,
    moreListenBtn = null,
    onSpeakingPassage = null,
    onSaveRate = null,
    onFixVoice = null,
    onStateUi = null,
    onPlaybackUi = null,
    getActiveBooks = () => [],
    onOpening = null,
    getDepth = null,
    onAutoModeChange = null,
    onCardCreated = null,
    reportEvent = () => {},
}) {
    let stateText = '';
    let currentPlayback = null;

    const isLocked = () => isAppLocked({ includeHidden: true });

    function currentOwner() {
        const { session } = store.state;
        if (!session.avatar || !session.file) return null;
        const header = store.getHeader();
        const integrity = header?.chat_metadata?.integrity || '';
        if (!integrity) return null;
        const isolated = !!session.tryId || !!header?.chat_metadata?.depart?.isolate;
        return {
            avatar: session.avatar,
            file: session.file,
            tryId: session.tryId || '',
            integrity,
            generation: session.generation,
            books: isolated ? [] : (getActiveBooks?.() || []),
        };
    }

    function sameOwner(owner) {
        const { session } = store.state;
        return !!(owner
            && session.generation === owner.generation
            && session.avatar === owner.avatar
            && session.file === owner.file
            && (session.tryId || '') === (owner.tryId || ''));
    }

    function messageAt(index) {
        const msgs = store.getMessages();
        return Number.isInteger(index) && index >= 0 && index < msgs.length ? msgs[index] : null;
    }

    async function voiceRequest(owner, fields, signal, push) {
        const payload = {
            ...(owner ? {
                avatar: owner.avatar,
                file: owner.file,
                tryId: owner.tryId || '',
                integrity: owner.integrity,
                books: owner.books || [],
            } : {}),
            ...fields,
        };
        let res;
        try {
            res = await api.voicesRaw(payload, signal);
        } catch (err) {
            if (signal?.aborted) throw err;
            throw voiceFailure('voice_network');
        }
        if (res.status === 401) throw Object.assign(voiceFailure('voice_session'), { status: 401, serverCode: 'voice_session' });
        if (res.status === 403) {
            const body = await res.json().catch(() => ({}));
            const code = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : 'voice_session';
            const detail = typeof body?.detail === 'string' ? body.detail : '';
            throw Object.assign(voiceFailure(code, 'voice_session', detail), { status: 403, serverCode: code });
        }
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw Object.assign(
                voiceFailure(body?.error || (res.status === 429 ? 'voice_busy' : 'voice_speak'), 'voice_speak', body?.detail || ''),
                { status: res.status, serverCode: String(body?.error || '') },
            );
        }
        return readVoiceResponse(res, push);
    }

    async function voiceUploadRequest(owner, fields, signal) {
        const payload = {
            ...(owner ? {
                avatar: owner.avatar,
                file: owner.file,
                tryId: owner.tryId || '',
                integrity: owner.integrity,
                books: owner.books || [],
            } : {}),
            ...fields,
        };
        let res;
        try {
            res = await api.uploadVoiceRaw(payload, signal);
        } catch (err) {
            if (signal?.aborted) throw err;
            throw voiceFailure('voice_network');
        }
        if (res.status === 401 || res.status === 403) {
            const body = await res.json().catch(() => ({}));
            throw Object.assign(voiceFailure(body?.error || 'voice_session', 'voice_session', body?.detail || ''), { status: res.status, serverCode: String(body?.error || 'voice_session') });
        }
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw Object.assign(
                voiceFailure(body?.error || 'voice_upload_invalid', 'voice_upload_invalid', body?.detail || ''),
                { status: res.status, serverCode: String(body?.error || '') },
            );
        }
        return res.json();
    }

    async function createCharacterCard(name, owner) {
        if (!sameOwner(owner)) throw new Error('Story changed');
        const { session } = store.state;
        session.bookData ||= { entries: {} };
        session.bookData.entries ||= {};
        const uid = nextCardUid(session.bookData.entries);
        const speakerId = crypto.randomUUID?.() || `${Date.now()}-${uid}`;
        const cleanName = String(name || 'Character').trim();
        session.bookData.entries[uid] = createDefaultCardEntry({
            uid,
            comment: cleanName,
            depart_type: 'character',
            key: [cleanName],
            depart_speaker_id: speakerId,
        });
        await persistBook();
        onCardCreated?.(uid);
        const cardRef = { book: session.book, uid, name: session.bookData.entries[uid].comment };
        const info = await voiceRequest(owner, { action: 'info', card: cardRef });
        return info.target || cardRef;
    }

    const vpDotEl = playerEl?.querySelector('#vpDot') || null;
    const vpSpeakerEl = playerEl?.querySelector('#vpSpeaker') || null;
    const vpProgressEl = playerEl?.querySelector('#vpProgress') || null;
    const btnVpRateEl = playerEl?.querySelector('#btnVpRate') || null;
    const btnVpPauseEl = playerEl?.querySelector('#btnVpPause') || null;
    const btnVpSkipEl = playerEl?.querySelector('#btnVpSkip') || null;
    const btnVpFixEl = playerEl?.querySelector('#btnVpFix') || null;
    const btnVpStopEl = playerEl?.querySelector('#btnVpStop') || null;

    function renderMiniPlayer(info) {
        onSpeakingPassage?.(info && Number.isInteger(info.index) ? info.index : null);
        if (!playerEl) return;
        if (!info) {
            playerEl.hidden = true;
            return;
        }
        playerEl.hidden = false;
        const loading = info.status === 'loading';
        const paused = !!info.paused;
        playerEl.classList.toggle('is-loading', loading);
        playerEl.classList.toggle('is-paused', paused);
        if (vpDotEl) vpDotEl.classList.toggle('is-pulse', loading || (!paused && info.status === 'playing'));
        if (vpSpeakerEl) vpSpeakerEl.textContent = info.label || (loading ? 'Preparing audio…' : 'Narrator');
        if (vpProgressEl) {
            vpProgressEl.textContent = info.totalParts > 1
                ? `${Math.min(info.totalParts, (info.partIndex || 0) + 1)}/${info.totalParts}`
                : (loading ? 'Loading…' : '');
        }
        if (btnVpRateEl) {
            btnVpRateEl.textContent = formatVoiceRate(info.rate ?? audio.getRate() ?? 1);
        }
        if (btnVpPauseEl) {
            btnVpPauseEl.textContent = paused ? 'Resume' : 'Pause';
            btnVpPauseEl.setAttribute('aria-label', paused ? 'Resume audio' : 'Pause audio');
            btnVpPauseEl.disabled = loading && !info.totalParts;
        }
        if (btnVpSkipEl) {
            btnVpSkipEl.hidden = !(info.totalParts > 1 && (info.partIndex || 0) < info.totalParts - 1);
        }
        if (btnVpFixEl) {
            btnVpFixEl.hidden = !(info.kind === 'narrator' || info.kind === 'character' || info.kind === 'player');
        }
    }

    function syncChrome(text) {
        if (readAloudBtn) {
            readAloudBtn.classList.toggle('is-active', !!text);
            readAloudBtn.title = text || 'Read last passage';
            readAloudBtn.setAttribute('aria-label', text || 'Read last passage');
        }
        if (moreListenBtn) {
            moreListenBtn.textContent = !text ? 'Read last passage'
                : text === 'Loading audio…' ? 'Loading audio… Stop' : 'Stop reading';
        }
        studio?.syncPlaying(!!text);
    }

    let studio = null;
    const isAdmin = () => store.state.account?.isAdmin !== false;
    function offerVoiceSetup(fallbackMsg) {
        if (!openModal || !isAdmin()) {
            toast?.(
                isAdmin()
                    ? fallbackMsg
                    : 'Read Aloud isn’t set up on this host yet — ask the host admin to enable it.',
                'info',
            );
            return;
        }
        openModal({
            title: 'Set up Read Aloud?',
            bodyHtml: '<div class="dep-muted">Read Aloud is an optional local voice engine and isn’t installed or connected on this computer yet.</div>'
                + '<div class="dep-card dep-card-compact dep-mt-sm">'
                + '<strong>Guided setup on the Help page</strong>'
                + '<div class="dep-muted dep-text-xs">Walk step by step through connecting a local speech server (like Kokoro-FastAPI on Windows/Linux or Qwen3-TTS on Apple Silicon), test it live, or skip any optional features you don’t need.</div>'
                + '</div>',
            buttons: [
                { label: 'Not now', onClick: close => close() },
                {
                    label: 'Set up Read Aloud',
                    primary: true,
                    onClick: (close) => {
                        close();
                        if (globalThis.location) globalThis.location.href = '/help?step=voices#setup';
                    },
                },
            ],
        });
    }

    const notifyVoice = (msg, reason) => {
        if (reason === 'voice_missing') offerVoiceSetup(msg);
        else toast?.(msg, 'info');
    };

    const audio = createVoiceAudio({
        current: currentOwner,
        same: sameOwner,
        request: voiceRequest,
        message: messageAt,
        notify: notifyVoice,
        isLocked,
        onModeChange: () => {
            onAutoModeChange?.();
            onStateUi?.({ text: stateText, autoMode: audio.autoMode() });
        },
        ...(onOpening ? { opening: onOpening } : {}),
        ...(getDepth ? { depth: getDepth } : {}),
        onReadingChange: (reading) => {
            if (reading && store.activeSettings().keepAwake !== false) api.acquireWakeLock();
            else if (!reading && !store.state.generating.active) api.releaseWakeLock();
            if (!reading) studio?.refreshRecent?.();
            onStateUi?.({ text: stateText, reading, autoMode: audio.autoMode() });
        },
        onStateChange: (text) => {
            stateText = text || '';
            syncChrome(stateText);
            onStateUi?.({ text: stateText, autoMode: audio.autoMode() });
        },
        onPlaybackChange: (info) => {
            currentPlayback = info;
            renderMiniPlayer(info);
            onPlaybackUi?.(info);
        },
        initialRate: store.activeSettings().voiceRate || 1,
        modelBusy: () => !!store.state.generating.active || !!store.state.models.switching,
        report: (code) => reportEvent('voice', code),
    });

    const safeConfirm = async (opts) => {
        if (typeof confirmDialog === 'function') {
            return confirmDialog(typeof opts === 'string' ? { message: opts } : opts);
        }
        const msg = typeof opts === 'string' ? opts : (opts?.message || 'Are you sure?');
        return !!globalThis.confirm?.(msg);
    };

    studio = createVoiceStudioUi({
        audio,
        current: currentOwner,
        same: sameOwner,
        request: voiceRequest,
        uploadRequest: voiceUploadRequest,
        flush: async () => { await flush?.(); },
        createCard: createCharacterCard,
        openModal,
        confirm: safeConfirm,
        notify: notifyVoice,
        toast,
        isLocked,
        isAdmin,
    });

    btnVpRateEl?.addEventListener('click', () => {
        const cur = audio.getRate();
        const idx = VOICE_RATES.findIndex(r => Math.abs(r - cur) < 0.02);
        const next = VOICE_RATES[(idx + 1) % VOICE_RATES.length];
        audio.setRate(next);
        onSaveRate?.(next);
    });
    btnVpPauseEl?.addEventListener('click', () => audio.togglePause());
    btnVpSkipEl?.addEventListener('click', () => audio.skipNext());
    btnVpStopEl?.addEventListener('click', () => audio.stop());
    btnVpFixEl?.addEventListener('click', () => {
        const info = currentPlayback;
        audio.stop();
        if (info) onFixVoice?.(info);
    });

    function clear() {
        studio.clear();
        audio.clear();
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) audio.markStale();
        else if (!api?.gateEnabled) audio.warmOnReturn();
    });
    document.addEventListener('focusin', event => {
        if (event.target?.id === 'composerInput') audio.warmOnReturn();
    });
    window.addEventListener('pagehide', clear);

    function lastReadableIndex() {
        const msgs = store.getMessages();
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (!m || m.is_system || m.is_user || !String(m.mes || '').trim()) continue;
            return i;
        }
        return -1;
    }

    function readLast() {
        if (stateText) {
            audio.stop();
            return;
        }
        const idx = lastReadableIndex();
        if (idx < 0) {
            toast?.('No passage to read yet.', 'info');
            return;
        }
        audio.read(idx, true);
    }

    function readPassage(index) {
        audio.read(index, true);
    }

    function ensureSpeakerKey(entry, bookName = '') {
        return async () => {
            const targetBook = bookName && bookName !== store.state.session.book ? bookName : '';
            const entries = (typeof store.getBookData === 'function' ? store.getBookData(targetBook) : store.state.session.bookData)?.entries;
            const liveEntry = (entries && entry?.uid != null && Object.hasOwn(entries, entry.uid)) ? entries[entry.uid] : null;
            const existing = liveEntry?.depart_speaker_id || entry.depart_speaker_id;
            const key = existing || crypto.randomUUID?.() || `${Date.now()}-${entry.uid}`;
            const changed = !liveEntry?.depart_speaker_id;
            entry.depart_speaker_id = key;
            if (liveEntry) liveEntry.depart_speaker_id = key;
            if (changed) await persistBook(targetBook);
        };
    }

    return {
        readLast,
        readPassage,
        auditionArchetype: (archetypeId, subtype) => audio.audition({
            action: 'audition-archetype',
            archetypeId,
            subtype,
        }, { standalone: true }),
        stop: () => { studio.cancelBatches(); audio.stop(); },
        primeGesture: () => audio.primeGesture(),
        togglePause: () => audio.togglePause(),
        skipNext: () => audio.skipNext(),
        setRate: (r) => audio.setRate(r),
        getRate: () => audio.getRate(),
        getPlayback: () => currentPlayback,
        clear,
        warmOnReturn: () => audio.warmOnReturn(),
        onTurnReceived: (index, type, stopped) => audio.received(index, type, stopped),
        onStorySaved: (owner, tag) => audio.saved(owner, tag),
        currentOwner,
        autoMode: () => audio.autoMode() || 'off',
        bindTurn: (id) => audio.bindTurn(id),
        audioBusy: () => audio.audioBusy(),
        pruneCard: (cardId, book = '') => {
            const owner = currentOwner();
            if (owner && cardId) audio.prune(owner, cardId, book);
        },
        mountSettings: (host) => studio.mountSettings(host),
        refreshSettings: () => studio.refreshSettings?.(),
        openSettingsDetails: () => studio.openSettingsDetails(),
        mountCardEditor: (host, book, entry) => {
            if (!host || !entry || entry.depart_type !== 'character' || !entry.comment?.trim()) return;
            studio.mountCardEditor(host, book, entry, ensureSpeakerKey(entry, book));
        },
        mountRecent: (host) => studio.mountRecent(host),
        openFixVoiceModal: (info, opts = {}) => studio.openFixVoiceModal(info, {
            ...opts,
            ...(opts?.cardEntry ? { ensureCardKey: ensureSpeakerKey(opts.cardEntry, opts.cardRef?.book || '') } : {}),
        }),
        discardStagedForCard: () => studio.discardStagedForCard(),
        getStateText: () => stateText,
    };
}
