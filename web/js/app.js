/**
 * Depart PWA (by Cantos AI) - Thin Composition Root & Boot Orchestrator.
 */
import { createContinueBuffer, createTurnWork } from '../../shared/lib/prediction.js';
import { createApi } from './api.js';
import { bindViewport } from './viewport.js';
import { createStore } from './store.js';
import { createPersistenceController } from './persistence.js';
import { createSessionFlow } from './session-flow.js';
import { createTurnRunner } from './turn-runner.js';
import { createRenderer } from './render.js';
import { createComposer } from './composer.js';
import { createLibrary } from './library.js';
import { createTools } from './tools.js';
import { createSceneDrawer } from './scene-drawer.js';
import { createVoicesController } from './voices.js';
import { createPainterController } from './painter.js';
import { createContinuityController } from './continuity-ui.js';
import { createExtrasController } from './extras.js';
import { createRemoteSyncHandlers, getActiveBookContext, lastNonSystemText } from './sync.js';
import { collectShellElements, createChromeController } from './chrome.js';
import { createPassageActions } from './passage-actions.js';
import { createUiDialogs } from './modals.js';
import { createGateUiController, isAppLocked } from './gate-ui.js';
import { bindShortcuts } from './shortcuts.js';
import { readSavedThemePref } from './theme.js';

const $ = (id) => document.getElementById(id);
const els = collectShellElements();
const store = createStore();
const { toast, openModal, closeModal, confirmDialog } = createUiDialogs({
    toastStackEl: $('toastStack'), modalBackdropEl: els.modalBackdrop,
    modalTitleEl: $('modalTitle'), modalBodyEl: $('modalBody'),
    modalFooterEl: $('modalFooter'), closeBtn: $('btnCloseModal'), dialogEl: $('modalDialog'),
});

// Resolved post-construction via getter (eliminates two-phase appCtx & TDZ hacks)
const deps = {};
const getDeps = () => deps;

const gateUi = createGateUiController({
    appEl: els.app, gateCoverEl: els.gateCover, storyListEl: els.storyList, store,
    getApi: () => api,
    getControllers: () => ({ turnWork, continueBuf, voices, painter, extras, library, tools, sceneDrawer }),
    cleanupTransientStudios,
    onResume: () => {
        viewport.sync();
        voices.warmOnReturn();
        void sessionFlow.recoverPendingTurn();
        extras.startEvents();
        void extras.checkSyncNow();
    },
});
const api = createApi({
    onLocked: () => gateUi.handleGateLocked(),
    onNeedFresh: (sub) => gateUi.confirmFresh(sub),
    onAccountChanged: () => gateUi.triggerAccountChangedReload(),
    isTryActive: () => !!store.state.session.tryId,
});
const viewport = bindViewport({
    appEl: els.app,
    scrollEl: els.storyScroll,
    canPersist: () => !store.state.session.tryId,
});

const chrome = createChromeController({
    els, store, api,
    onVoiceRate: (rate) => deps.voices?.setRate?.(rate),
    onModelSwitched: () => void remoteSync.refreshNameBreakers(),
    getDeps,
});

const cancelBackgroundWork = () => { turnWork.cancel(); continueBuf.cancel(); };

function cleanupTransientStudios({ clearVoiceSession = false } = {}) {
    turnWork.cancel();
    if (clearVoiceSession) { continueBuf.reset(); voices.clear(); }
    else { continueBuf.cancel(); voices.stop(); }
    painter.clearSession();
    extras.clearSession();
    tools.clearSession();
    sceneDrawer.clearSession();
    library.clearSession();
    renderer.closeEditor?.();
    composer.close();
    if (els.turnAnnouncer) els.turnAnnouncer.textContent = '';
    if (clearVoiceSession) composer.clearInput();
}

function renderAll() {
    chrome.renderHeader();
    renderer.render();
    composer.render();
    tools.render({ preserveActiveForm: true });
    sceneDrawer.render();
    library.render();
}

const persistence = createPersistenceController({
    store, api, toast,
    onRenderAll: renderAll,
    onStopGeneration: () => turnRunner.stopGeneration(),
    cleanupTransientStudios,
    onOpenStory: (avatar, file) => sessionFlow.openStory(avatar, file),
    applyAppearance: chrome.applyAppearance,
    clearLastOpenedStoryIfMatches: (avatar, file) => store.clearLastOpenedStoryIfMatches(avatar, file),
});
const { persistCurrentStory, persistCurrentBook, persistSettings, flushPersist, deleteStoryOrFork } = persistence;

const remoteSync = createRemoteSyncHandlers({
    store, api, persistence, storyScrollEl: els.storyScroll,
    applyAppearance: chrome.applyAppearance, cancelBackgroundWork, getDeps,
});

const extras = createExtrasController({
    store, api, toast, openModal,
    closeModal: (opts) => closeModal({ force: true, ...opts }),
    isSaving: () => persistence.isSaving(),
    getViewportSnapshot: () => viewport.getLastFocusSnapshot?.() || null,
    onReloadCurrentStory: remoteSync.reloadCurrentStory,
    onBookChanged: remoteSync.syncBooksFromRemote,
    onSettingsChanged: remoteSync.syncSettingsFromRemote,
    onModelChanged: remoteSync.handleRemoteModelChanged,
    onAccountChanged: () => gateUi.triggerAccountChangedReload(),
    onEventsOpen: () => {
        const activeTryId = store.state.session.tryId;
        if (activeTryId) {
            void api.listTries().then((res) => {
                if (store.state.session.tryId !== activeTryId) return;
                const list = Array.isArray(res?.tries) ? res.tries : (Array.isArray(res) ? res : null);
                if (list && !list.some(t => t?.id === activeTryId)) {
                    const msg = 'This Try expired after a server restart — discard it to return to your saved story.';
                    store.state.ui.offlineMessage = msg;
                    chrome.renderHeader();
                    toast(msg, 'error', 6000);
                }
            }).catch(() => {});
        }
        if (store.state.account?.isAdmin !== false) {
            void chrome.checkRelayRecovery({ allowRecent: true });
        }
    },
    onEventsDropped: () => gateUi.verifySessionAfterStreamDrop(),
    onLibraryChanged: () => {
        if (store.state.ui.libraryOpen && store.state.ui.libraryView === 'list') void library.refresh().catch(() => {});
    },
});

const flowCtx = {
    store, api, toast, openModal,
    applyAppearance: chrome.applyAppearance, renderAll, renderHeader: chrome.renderHeader,
    cleanupTransientStudios, persistCurrentStory, flushPersist,
    saveLastOpenedStory: (avatar, file) => store.saveLastOpenedStory(avatar, file),
    getActiveBookContext: () => getActiveBookContext(store),
    lastNonSystemText,
    refreshNameBreakers: remoteSync.refreshNameBreakers,
    loadExtraBooks: remoteSync.loadExtraBooksForSession,
    onReloadCurrentStory: remoteSync.reloadCurrentStory,
};

const turnRunner = createTurnRunner({
    ctx: flowCtx, getDeps,
    readProgressEl: els.readProgress, readProgressLabelEl: els.readProgressLabel,
    readProgressTimeEl: els.readProgressTime, turnAnnouncerEl: els.turnAnnouncer,
});
const sessionFlow = createSessionFlow({ ctx: flowCtx, getDeps, storyListEl: els.storyList });

const voices = createVoicesController({
    store, api, toast, openModal, confirmDialog, flush: flushPersist, persistBook: persistCurrentBook,
    playerEl: $('voicePlayer'), readAloudBtn: $('btnReadAloud'),
    moreListenBtn: document.querySelector('#moreMenu [data-menu="listen"]'),
    getActiveBooks: () => {
        const ctx = getActiveBookContext(store);
        return [...new Set([...(ctx.extraBooks || []), ...(ctx.characterBooks || [])].filter(Boolean))];
    },
    onOpening: (after, ready) => continueBuf.opening(after, ready),
    getDepth: () => continueBuf.depth(),
    onAutoModeChange: () => continueBuf.reset(),
    onCardCreated: () => { void remoteSync.refreshNameBreakers(); tools.refreshCardsList(); sceneDrawer.render(); },
    onSpeakingPassage: (idx) => renderer.setSpeakingPassage?.(idx),
    onSaveRate: (rate) => { store.updateSetting('voiceRate', rate); void persistSettings(); },
    onFixVoice: (info) => {
        const cardMatch = info.cardUid !== undefined
            ? store.getAllBookEntries().find(r =>
                r.entry?.uid === info.cardUid
                && r.entry?.depart_type === 'character'
                && (!info.cardBook || (r.book || store.state.session.book) === info.cardBook))
            : null;
        const cardRef = cardMatch
            ? { book: cardMatch.book || store.state.session.book, uid: cardMatch.entry.uid, name: cardMatch.entry.comment }
            : null;
        void voices.openFixVoiceModal(info, { cardRef, cardEntry: cardMatch?.entry || null }).then((opened) => {
            if (opened) return;
            if (info.kind === 'player' || info.kind === 'narrator') { tools.open('ai'); voices.openSettingsDetails(); }
            else if (cardMatch) tools.openCard(info.cardUid, { bookName: cardRef?.book || '', focusVoice: true });
            else tools.openRecentVoices();
            chrome.renderHeader();
        });
    },
    reportEvent: extras.reportEvent,
});

const painter = createPainterController({
    store, api, toast, openModal,
    bannerEl: $('paintBanner'), bannerTextEl: $('paintBannerText'), bannerCancelBtn: $('btnCancelPaint'),
    lightboxEl: $('lightbox'), runFaithfulHelper: turnRunner.runFaithfulHelper,
    persistStory: persistCurrentStory, persistBook: persistCurrentBook, persistSettings,
    onRender: (onlyIdx) => {
        if (Number.isInteger(onlyIdx)) renderer.renderPassage(onlyIdx);
        else { renderer.render(); composer.render(); }
    }, reportEvent: extras.reportEvent,
});

const continuity = createContinuityController({
    store, toast, runFaithfulHelper: turnRunner.runFaithfulHelper,
    persistStory: persistCurrentStory,
    onRenderTools: () => {
        tools.render({ preserveActiveForm: true, onlyTab: 'memory' });
        if (store.state.ui.sceneOpen) sceneDrawer.render();
    },
    reportEvent: extras.reportEvent,
});

const continueBuf = createContinueBuffer({
    send: (subpath, body, signal) => api.predictRaw(subpath, { ...body, audio: voices.autoMode() || 'off' }, signal),
    device: store.state.deviceId,
    sameStory: (o) => !!(o && store.state.session.generation === o.generation && store.state.session.avatar === o.avatar
        && store.state.session.file === o.file && (store.state.session.tryId || '') === (o.tryId || '')),
    autoAudio: () => (voices.autoMode() || 'off') !== 'off',
    audioBusy: () => !!voices.audioBusy(),
});
const turnWork = createTurnWork({
    audioBusy: () => !!voices.audioBusy(),
    autoAudio: () => (voices.autoMode() || 'off') !== 'off',
});
const passageActions = createPassageActions({
    store, toast, openModal, closeModal, persistCurrentStory, cancelBackgroundWork, getDeps,
});

const renderer = createRenderer({
    listEl: els.storyList, scrollEl: els.storyScroll, emptyEl: els.emptyState,
    latestBtn: els.btnLatest, editorEl: $('passageEditor'), viewport, store,
    onSelectPassage: (idx) => {
        const prev = store.state.session.selectedPassage;
        store.state.session.selectedPassage = idx;
        if (Number.isInteger(prev) && prev !== idx) renderer.renderPassage(prev);
        if (Number.isInteger(idx)) renderer.renderPassage(idx);
        else if (!Number.isInteger(prev)) renderer.render();
    },
    onEditSave: passageActions.editPassage, onDeletePassage: passageActions.deletePassage,
    onSwipe: passageActions.switchPassageVersion, onCompareVersions: passageActions.openCompareVersionsModal,
    onBranchTry: (idx) => sessionFlow.startTry({ atIndex: idx }), onForkHere: (idx) => sessionFlow.forkStoryHere(idx),
    onReadPassage: (idx) => voices.readPassage(idx), onToggleBookmark: passageActions.toggleBookmark,
    onPaintPassage: (idx, opts) => painter.paintPassage(idx, opts),
    onFlipImage: (idx, delta) => painter.flipPassageImage(idx, delta),
    onDeleteImage: (idx, mediaIdx) => painter.deletePassageImage(idx, mediaIdx),
    onOpenLightbox: (items, startIdx) => painter.openLightbox(items, startIdx),
    onGetReply: () => turnRunner.runGeneration({ type: 'normal' }),
    onOpenSetup: () => openLocalSetup(),
    onFocusComposer: () => composer.open(),
});

const composer = createComposer({
    els: els.composerEls, store, viewport,
    onPreviewSeeShot: (opts) => painter.previewNextShot?.(opts) || null,
    onSubmit: turnRunner.submitPlayerTurn,
    onContinue: () => turnRunner.runGeneration({ type: 'normal', fromContinue: true }),
    onRetry: (note) => turnRunner.runGeneration({ type: 'swipe', retryNote: note }),
    onRetryNote: passageActions.openRetryNoteModal,
    onExtend: () => turnRunner.runGeneration({ type: 'normal', extend: true }),
    onCompareVersions: passageActions.openLatestVersions,
    onStop: turnRunner.stopGeneration,
    onTimeSkip: (label) => {
        const chosen = label || prompt('Time skip (e.g. "Two days later"):')?.trim();
        if (chosen) turnRunner.submitPlayerTurn({ mode: 'direct', text: `Skip ahead to ${chosen}.` });
    },
    onDraftActivity: () => continueBuf.cancel(),
    onOfferShown: () => { if (renderer.isNearBottom?.(60)) renderer.scrollToBottom(false); },
    onPersistSettings: () => { void persistSettings(); },
    onRequestIdeas: turnRunner.requestIdeas, onRequestExpand: turnRunner.requestExpand,
});

const openWorldPacks = (onPackSaved = null) => {
    void import('./world-rules-ui.js').then(({ openWorldRulesManager }) => {
        if (isAppLocked()) return;
        openWorldRulesManager({ store, api, toast, openModal, voices, packOnly: true, onPackSaved });
    }).catch(() => toast('Could not load World Packs editor.', 'error'));
};
const openLocalSetup = () => {
    if (store.state.account?.isAdmin === false) return;
    void import('./setup-ui.js').then(({ openSetupWizard }) => {
        if (isAppLocked()) return;
        openSetupWizard({
            api, store, openModal, toast,
            onApplied: async () => {
                await turnRunner.refreshModels();
                void painter.refreshImageModels?.().then(() => composer.render());
                if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') tools.render();
                extras.broadcastSync({ type: 'model-changed' });
            },
        });
    }).catch(() => toast('Could not load Setup Wizard.', 'error'));
};
let cachedUpdateCheck = null;
let cachedUpdateCheckAt = 0;
let updateStateSeq = 0;
const rerenderAiTab = () => { if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'ai') tools.render({ preserveActiveForm: true, onlyTab: 'ai' }); };
const syncLocalUpdateStatus = () => {
    if (isAppLocked() || store.state.account?.isAdmin === false || typeof api.getUpdateStatus !== 'function') return;
    const seq = ++updateStateSeq;
    void api.getUpdateStatus().then((st) => {
        if (seq !== updateStateSeq || isAppLocked() || !st?.ok) return;
        cachedUpdateCheck = st.cached || null;
        cachedUpdateCheckAt = cachedUpdateCheck ? Date.now() : 0;
        store.state.update = {
            version: st.version || store.state.update?.version || '',
            shortCommit: st.shortCommit || '',
            isGitCheckout: Boolean(st.isGitCheckout),
            autoCheck: Boolean(st.autoCheck),
            lastCheckedAt: st.lastCheckedAt || '',
            available: st.cached?.updateAvailable ? { title: st.cached.title || '', latestVersion: st.cached.latestVersion || '' } : null,
        };
        rerenderAiTab();
    }).catch(() => {});
};
const openDepartUpdate = () => {
    const freshCached = cachedUpdateCheck && (Date.now() - cachedUpdateCheckAt) < 14 * 60 * 1000
        && cachedUpdateCheck.updateAvailable && cachedUpdateCheck.planId
        ? cachedUpdateCheck
        : null;
    void import('./update-ui.js').then(({ openUpdateModal }) => {
        if (isAppLocked()) return;
        openUpdateModal({
            api, store, openModal, toast, gateUi,
            initialResult: freshCached,
            onUpdateState: (next) => {
                updateStateSeq++;
                cachedUpdateCheck = next?.updateAvailable && next?.planId ? next : null;
                cachedUpdateCheckAt = cachedUpdateCheck ? Date.now() : 0;
                rerenderAiTab();
            },
        });
    }).catch(() => toast('Could not load Update dialog.', 'error'));
};

const library = createLibrary({
    sheetEl: els.librarySheet, titleEl: $('libraryTitle'), bodyEl: $('libraryBody'), store, api, toast,
    onOpenStory: sessionFlow.openStory, onOpenTry: sessionFlow.openTry,
    onDiscardTry: (t) => sessionFlow.discardTry(t), onCreateStory: sessionFlow.createNewStory,
    onStoryRenamed: sessionFlow.handleStoryRenamed,
    onDeleteStory: ({ avatar, file, isFork }) => deleteStoryOrFork({ avatar, file, isFork, successMessage: 'Story deleted' }),
    onOpenWorldPacks: openWorldPacks, onClose: chrome.renderHeader,
});

const tools = createTools({
    sheetEl: els.toolsSheet, tabsEl: els.toolsSheet.querySelector('.dep-sheet-tabs'), bodyEl: $('toolsBody'),
    store, api, toast, openModal, voices, painter, continuity,
    onSaveMeta: async () => {
        const res = await persistCurrentStory();
        chrome.renderHeader();
        sceneDrawer.render();
        composer.render();
        void painter.refreshImageModels?.().then(() => composer.render());
        return res;
    },
    onSaveBook: async (bookName = '') => { const res = await persistCurrentBook(bookName); void remoteSync.refreshNameBreakers(); sceneDrawer.render(); composer.render(); return res; },
    onReloadExtraBooks: () => remoteSync.loadExtraBooksForSession(store.state.session.generation),
    onSaveSettings: async () => { const res = await persistSettings(); composer.render(); return res; }, onRefreshModels: turnRunner.refreshModels,
    onSwitchModel: async (id) => { await turnRunner.switchStoryModel(id); extras.broadcastSync({ type: 'model-changed' }); },
    onOpenSetup: openLocalSetup,
    onOpenUpdate: openDepartUpdate,
    onSyncUpdateStatus: syncLocalUpdateStatus,
    onUpdatePrefsChanged: (autoCheck) => {
        updateStateSeq++;
        if (!autoCheck) { cachedUpdateCheck = null; cachedUpdateCheckAt = 0; }
    },
    onToggleOpen: chrome.syncSidePanel,
});

const sceneDrawer = createSceneDrawer({
    sheetEl: els.sceneSheet, bodyEl: $('sceneBody'), store, painter,
    onJumpPassage: (idx) => { if (!renderer.scrollToPassage(idx)) toast('Passage not currently visible', 'info'); },
    onOpenCard: (uid, bookName = '') => {
        if (uid === null || uid === undefined) tools.open('cards');
        else tools.openCard(uid, { bookName });
        chrome.renderHeader();
    },
    onOpenMemory: () => { tools.open('memory'); chrome.renderHeader(); },
    onToggleBookmark: passageActions.toggleBookmark, onToggleOpen: chrome.syncSidePanel,
});

Object.assign(deps, {
    chrome, renderer, composer, library, tools, sceneDrawer,
    voices, painter, continuity, extras, turnWork, continueBuf, turnRunner, sessionFlow, renderAll, toast,
});

store.subscribe(['session'], (st) => {
    if (st.session.avatar && st.session.file) {
        void painter.refreshImageModels?.().then(() => composer.render());
    }
});

globalThis.addEventListener?.('pagehide', () => { void painter.flushPendingFlip?.(); });

const handleMenuAction = chrome.bindShellControls({
    toast, persistCurrentStory, deleteStoryOrFork, cancelBackgroundWork,
    openLocalSetup, openWorldPacks: () => openWorldPacks(), gateUi, onRetryBoot: () => boot(),
});

bindShortcuts({
    appEl: els.app, gateCoverEl: els.gateCover, modalBackdropEl: els.modalBackdrop,
    moreMenuEl: els.moreMenu, btnMoreEl: $('btnMore'), lightboxEl: $('lightbox'),
    passageEditorEl: $('passageEditor'), sceneSheetEl: els.sceneSheet, toolsSheetEl: els.toolsSheet,
    store, composer, renderer, library, sceneDrawer, tools, voices, extras,
    closeModal, renderHeader: chrome.renderHeader,
    onToggleTools: chrome.toggleToolsPanel, onToggleScene: chrome.toggleScenePanel,
    onStepPassageVersion: passageActions.stepLatestPassageVersion, onMenuAction: handleMenuAction,
});

async function boot() {
    document.body.classList.add('dep-booted');
    viewport.sync();
    chrome.applyAppearance({ themeOverride: readSavedThemePref(), persistThemeHint: false });
    if (location.search.startsWith('?reconnect=1')) {
        try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
    }
    const gateP = api.checkGate();
    const earlyPingP = typeof api.pingNoRetry === 'function'
        ? api.pingNoRetry().then(r => (r?.ok ? r.json().catch(() => null) : null)).catch(() => null)
        : Promise.resolve(null);
    const gateStatus = await gateP;
    if (api.gateEnabled) void gateUi.loadGateClient().then(mod => mod.registerOfflineWorker?.()).catch(() => {});
    if (gateStatus?.account?.handle && !gateStatus.locked) {
        gateUi.seedBootAccount(gateStatus.account, { multiAccount: gateStatus.multiAccount });
    }
    if (gateStatus?.locked) {
        const ok = await gateUi.handleGateLocked(gateStatus);
        if (ok === false) return;
    }

    try {
        const pingRes = (!gateStatus?.locked && await earlyPingP) || await api.ping();
        if (!pingRes?.user?.handle) throw new Error('Could not verify active account.');
        const bootHandle = gateUi.getBootHandle();
        if (bootHandle && pingRes.user.handle !== bootHandle) {
            gateUi.triggerAccountChangedReload();
            return;
        }
        gateUi.seedBootAccount(pingRes.user, { multiAccount: Boolean(pingRes.multiAccount) });
        if (pingRes.update && typeof pingRes.update === 'object') {
            store.state.update = { ...(store.state.update || {}), ...pingRes.update };
        } else if (pingRes.version) {
            store.state.update = { ...(store.state.update || {}), version: pingRes.version };
        }
        const remembered = store.loadLastOpenedStory();
        const modelsP = turnRunner.refreshModels().catch(() => {});
        const applyLibraryMeta = (libRes) => {
            if (!libRes) return;
            store.state.characters = Array.isArray(libRes.characters) ? libRes.characters : [];
            store.state.tries = Array.isArray(libRes.tries) ? libRes.tries : [];
        };

        if (remembered) {
            const [setRes, preloadedStory, triesRes] = await Promise.all([
                api.getSettings(),
                api.loadStory(remembered).catch((err) => ({ _error: err })),
                api.listTries().catch(() => null),
            ]);
            store.state.ui.offlineMessage = '';
            store.applyServerSettings(setRes);
            chrome.applyAppearance();
            if (preloadedStory?.lines?.length) {
                await sessionFlow.openStory(remembered.avatar, remembered.file, {
                    preloaded: preloadedStory,
                    knownTries: Array.isArray(triesRes) ? triesRes : null,
                });
            } else {
                const missing = !preloadedStory?._error || preloadedStory._error?.status === 404 || preloadedStory._error?.status === 400;
                if (missing) store.clearLastOpenedStory();
                const libRes = await api.listStories();
                applyLibraryMeta(libRes);
                const latest = Array.isArray(libRes?.stories) && libRes.stories.length ? libRes.stories[0] : null;
                if (latest) await sessionFlow.openStory(latest.avatar, latest.file, { knownTries: store.state.tries });
                else renderAll();
            }
        } else {
            const [setRes, libRes] = await Promise.all([api.getSettings(), api.listStories()]);
            store.state.ui.offlineMessage = '';
            store.applyServerSettings(setRes);
            applyLibraryMeta(libRes);
            chrome.applyAppearance();
            const latest = Array.isArray(libRes?.stories) && libRes.stories.length ? libRes.stories[0] : null;
            if (latest) await sessionFlow.openStory(latest.avatar, latest.file, { knownTries: store.state.tries });
            else renderAll();
        }
        void modelsP.then(() => { chrome.renderHeader(); });
        extras.startEvents();
        if (store.state.account?.isAdmin !== false) {
            if (store.state.update?.available) {
                toast('Depart update available — open Story Tools → AI to review patch notes.', 'info', 6000);
            }
        }
    } catch (err) {
        if (err?.code === 'account-changed') return;
        store.state.ui.offlineMessage = `Could not reach Depart server (${err.message})`;
        renderAll();
    } finally {
        els.app.dataset.ready = '1';
    }
}

globalThis.__departTest = { viewport, store, composer, renderer, voices, painter, continuity, extras, turnRunner, sessionFlow };
boot();
