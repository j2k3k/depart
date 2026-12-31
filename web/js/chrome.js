/**
 * Depart PWA Shell Chrome:
 * DOM element collection, header/banner/panel sync, live turn announcer,
 * theme/typography appearance sync, and shell control / More-menu bindings.
 */
import { applyDocumentTheme, colorSchemeQuery, writeSavedThemePref } from './theme.js';
import { transactLines } from './persistence.js';
import { describeRecoveryStatus } from '../../shared/lib/engine-status.js';

const $ = (id) => document.getElementById(id);

export function collectShellElements() {
    return {
        app: $('app'), storyScroll: $('storyScroll'), storyList: $('storyList'),
        turnAnnouncer: $('turnAnnouncer'), emptyState: $('emptyState'), emptySetupBanner: $('emptySetupBanner'),
        btnLatest: $('btnLatest'), storyTitle: $('storyTitle'), btnUndo: $('btnUndo'), btnRedo: $('btnRedo'),
        btnLibNew: $('btnLibNew'), btnScene: $('btnScene'), btnTools: $('btnTools'), btnToolsBadge: $('btnToolsBadge'), btnTryKeep: $('btnTryKeep'),
        tryBar: $('tryBar'), tryTurns: $('tryTurns'), tryApiNotice: $('tryApiNotice'), unfinishedTryBanner: $('unfinishedTryBanner'),
        statusBanner: $('statusBanner'), statusBannerText: $('statusBannerText'), btnStatusStart: $('btnStatusStart'),
        readProgress: $('readProgress'), readProgressLabel: $('readProgressLabel'), readProgressTime: $('readProgressTime'),
        moreMenu: $('moreMenu'), menuParentBtn: $('menuParentBtn'), menuDeleteForkBtn: $('menuDeleteForkBtn'),
        menuAccountBadge: $('menuAccountBadge'), menuGateBtn: $('menuGateBtn'), menuSignOutBtn: $('menuSignOutBtn'),
        toolsSheet: $('toolsSheet'), sceneSheet: $('sceneSheet'), librarySheet: $('librarySheet'),
        libraryBackdrop: $('libraryBackdrop'), modalBackdrop: $('modalBackdrop'), gateCover: $('gateCover'),
        composerEls: {
            eventOffer: $('eventOffer'), btnEventOfferOpen: $('btnEventOfferOpen'), btnEventOfferDismiss: $('btnEventOfferDismiss'),
            restingBar: $('restingBar'), composer: $('composer'), btnTakeTurn: $('btnTakeTurn'),
            btnContinue: $('btnContinue'), retryGroup: $('retryGroup'), btnRetry: $('btnRetry'),
            btnRetryMore: $('btnRetryMore'), retryPopover: $('retryPopover'), btnRetryVersions: $('btnRetryVersions'),
            btnStop: $('btnStop'), draftDot: $('draftDot'), composerMirror: $('composerMirror'),
            composerLead: $('composerLead'), composerMirrorText: $('composerMirrorText'), composerTrail: $('composerTrail'),
            composerFooter: $('composerFooter'), modeTrigger: $('btnModeTrigger'), modeTriggerLabel: $('modeTriggerLabel'),
            toneToken: $('btnToneToken'), toneTokenLabel: $('toneTokenLabel'), vibeToken: $('btnVibeToken'),
            vibeTokenLabel: $('vibeTokenLabel'), btnCueExact: $('btnCueExact'), btnSeeNsfw: $('btnSeeNsfw'),
            btnSeeCast: $('btnSeeCast'), btnCloseComposer: $('btnCloseComposer'), composerStrip: $('composerStrip'),
            btnStripBack: $('btnStripBack'), stripBody: $('composerStripBody'), ideasTray: $('composerIdeasTray'),
            inputWrap: $('composerInputWrap'), input: $('composerInput'), btnSend: $('btnSend'),
        },
    };
}

export function createChromeController({
    els,
    store,
    api,
    onVoiceRate = null,
    onModelSwitched = null,
    getDeps = () => ({}),
}) {
    let prevGeneratingActive = false;
    let lastAnnouncedGen = -1;
    let lastSyncedModelId = '';
    let prevStoryWasRemote = false;

    function shortRemoteModel(id) {
        const s = String(id || '').trim();
        if (!s) return 'model unset';
        const parts = s.split('/');
        return parts.length > 1 ? parts.slice(-1)[0] : s;
    }

    function isStoryEffectivelyRemote(st) {
        const r = st.models?.routing;
        if (!r?.apiEnabled) return false;
        if (st.session?.tryId) {
            if (st.session.tryLocalOnly || r.effectiveTryMode === 'local') return false;
            return r.remoteTries === 'allow' ? r.storyRoute === 'api' : !r.localAvailable;
        }
        return r.storyRoute === 'api';
    }

    function applyAppearance({ themeOverride = '', persistThemeHint = true } = {}) {
        const s = store.activeSettings();
        const pref = themeOverride || s.theme || 'default';
        applyDocumentTheme(pref, { appEl: els.app });
        els.app.dataset.font = s.font || 'book';
        document.documentElement.style.setProperty('--dep-font-scale', String(s.fontScale || 1));
        if (persistThemeHint && !store.state.session.tryId) writeSavedThemePref(pref);
        if (s.voiceRate) onVoiceRate?.(s.voiceRate);
    }

    colorSchemeQuery?.addEventListener?.('change', () => {
        if ((store.activeSettings().theme || 'default') === 'auto') applyAppearance();
    });

    function syncSidePanel() {
        const { ui } = store.state;
        els.app.classList.toggle('has-side-panel', !!(ui.toolsOpen || ui.sceneOpen));
        els.app.classList.toggle('has-library', !!ui.libraryOpen);
        els.toolsSheet.hidden = !ui.toolsOpen;
        els.sceneSheet.hidden = !ui.sceneOpen;
        els.librarySheet.hidden = !ui.libraryOpen;
        if (els.libraryBackdrop) els.libraryBackdrop.hidden = !ui.libraryOpen;
        els.btnScene?.classList.toggle('is-active', !!ui.sceneOpen);
        els.btnTools?.classList.toggle('is-active', !!ui.toolsOpen);
    }

    function syncTurnAnnouncer() {
        const el = els.turnAnnouncer;
        if (!el) return;
        const { session, generating } = store.state;
        if (lastAnnouncedGen !== session.generation) {
            lastAnnouncedGen = session.generation;
            prevGeneratingActive = !!generating.active;
            el.textContent = '';
            return;
        }
        if (prevGeneratingActive && !generating.active) {
            const last = store.getMessages().at(-1);
            const text = last && !last.is_user && !last.is_system ? String(last.mes || '').trim() : '';
            if (text) {
                el.textContent = '';
                el.textContent = text;
            }
        }
        prevGeneratingActive = !!generating.active;
    }

    function renderHeader() {
        const { session, generating, ui } = store.state;
        els.app.dataset.generating = generating.active ? '1' : '0';
        syncTurnAnnouncer();
        const meta = session.lines.length ? store.getMeta() : {};
        const title = meta.title || session.file || 'Depart';
        els.storyTitle.textContent = title;
        document.title = (meta.title || session.file) ? `${title} - Depart` : 'Depart';

        const turnBusy = Boolean(generating.active || generating.submitting);
        els.btnUndo.disabled = turnBusy || !session.undoStack.length;
        els.btnRedo.disabled = turnBusy || !session.redoStack.length;
        if (els.btnLibNew) {
            els.btnLibNew.disabled = !!session.tryId;
            els.btnLibNew.title = session.tryId ? 'Keep or discard Try first' : '';
        }
        syncSidePanel();

        const routing = store.state.models?.routing || null;
        const storyRemote = isStoryEffectivelyRemote(store.state);
        if (els.btnToolsBadge) {
            els.btnToolsBadge.hidden = !storyRemote;
            if (storyRemote) {
                els.btnToolsBadge.textContent = routing.isPrivateEndpoint ? 'LAN' : 'API';
                els.btnToolsBadge.classList.toggle('is-lan', Boolean(routing.isPrivateEndpoint));
            }
        }
        if (els.btnTools) {
            const label = storyRemote
                ? `Story Tools (${routing.isPrivateEndpoint ? 'Private LAN' : 'External API'}: ${routing.providerLabel || routing.provider}${routing.model ? ` · ${shortRemoteModel(routing.model)}` : ''})`
                : 'Story Tools';
            els.btnTools.title = label;
            els.btnTools.setAttribute('aria-label', label);
        }

        els.tryBar.hidden = !session.tryId;
        if (els.btnTryKeep) els.btnTryKeep.disabled = turnBusy;
        if (session.tryId) {
            const startCount = Number.isInteger(meta.forkOf?.at) ? Math.max(0, meta.forkOf.at + 1) : 0;
            const turns = store.getMessages()
                .slice(startCount)
                .filter(m => m && !m.is_user && !m.is_system && String(m.mes || '').trim().length > 0).length;
            els.tryTurns.textContent = `${turns} turn${turns === 1 ? '' : 's'}`;
        }
        if (els.tryApiNotice) {
            if (!session.tryId || !routing?.apiEnabled) {
                els.tryApiNotice.hidden = true;
                els.tryApiNotice.className = 'dep-try-notice';
                els.tryApiNotice.textContent = '';
            } else {
                const lockedLocal = Boolean(session.tryLocalOnly || routing.effectiveTryMode === 'local');
                const anyRemoteRoute = routing.storyRoute === 'api' || routing.helperRoute === 'api';
                if (lockedLocal) {
                    if (anyRemoteRoute) {
                        els.tryApiNotice.hidden = false;
                        els.tryApiNotice.className = 'dep-try-notice is-local';
                        els.tryApiNotice.textContent = `Local only · Running on host’s local model (not sent to ${routing.providerLabel || 'remote API'}).`;
                    } else {
                        els.tryApiNotice.hidden = true;
                    }
                } else if (routing.isPrivateEndpoint) {
                    els.tryApiNotice.hidden = false;
                    els.tryApiNotice.className = 'dep-try-notice is-lan';
                    els.tryApiNotice.textContent = `Private LAN API: Not saved on this device; prompts go to ${routing.providerLabel || 'Private server'} (${shortRemoteModel(routing.model)}).`;
                } else {
                    els.tryApiNotice.hidden = false;
                    els.tryApiNotice.className = 'dep-try-notice is-warn';
                    els.tryApiNotice.textContent = `External API: Not saved on this device, but prompts go to ${routing.providerLabel || routing.provider} (${shortRemoteModel(routing.model)}).`;
                }
            }
        }

        const hasOpen = !!(session.avatar && session.file);
        const isKeptFork = hasOpen && !session.tryId && !!meta.forkOf?.chat;
        els.menuParentBtn.hidden = !isKeptFork;
        els.menuDeleteForkBtn.hidden = !isKeptFork;
        const acct = store.state.account;
        if (els.menuAccountBadge) {
            const showBadge = Boolean(api.gateEnabled && acct?.multiAccount && acct?.username);
            els.menuAccountBadge.hidden = !showBadge;
            if (showBadge) els.menuAccountBadge.textContent = `Signed in as ${acct.username}`;
        }
        els.menuGateBtn.hidden = !api.gateEnabled;
        els.menuGateBtn.textContent = 'Sign-in & security';
        if (els.menuSignOutBtn) els.menuSignOutBtn.hidden = !api.gateEnabled;
        const newMenuBtn = els.moreMenu.querySelector('[data-menu="new"]');
        if (newMenuBtn) newMenuBtn.disabled = !!session.tryId;
        const tryBtn = els.moreMenu.querySelector('[data-menu="try"]');
        const forkBtn = els.moreMenu.querySelector('[data-menu="fork"]');
        if (tryBtn) tryBtn.hidden = !hasOpen || !!session.tryId;
        if (forkBtn) forkBtn.hidden = !hasOpen || !!session.tryId;

        els.unfinishedTryBanner.hidden = !hasOpen || !ui.unfinishedTry || !!session.tryId;
        const hideOfflineOnEmpty = !ui.offlineMessage && ui.recoveryReason === 'offline' && !hasOpen && !ui.engineStarting;
        const bannerMsg = ui.offlineMessage || (hideOfflineOnEmpty ? '' : (ui.recoveryMessage || ''));
        els.statusBanner.hidden = !bannerMsg;
        els.statusBannerText.textContent = bannerMsg;
        if (els.btnStatusStart) {
            const showStart = !ui.offlineMessage && ui.recoveryReason === 'offline' && !ui.engineStarting && store.state.account?.isAdmin !== false;
            els.btnStatusStart.hidden = !showStart;
            els.btnStatusStart.disabled = Boolean(ui.engineStarting);
        }
    }

    let recoveryRecheckTimer = null;
    let recoveryInFlight = null;
    let lastRecoveryOkAt = 0;

    function checkRelayRecovery({ allowRecent = false } = {}) {
        if (store.state.account?.isAdmin === false || typeof api?.relayHealth !== 'function') return Promise.resolve(null);
        if (recoveryInFlight) return recoveryInFlight;
        if (allowRecent && lastRecoveryOkAt && (Date.now() - lastRecoveryOkAt) < 1500
            && !store.state.ui.recoveryMessage && !store.state.ui.recoveryReason && !store.state.ui.engineStarting) {
            return Promise.resolve(null);
        }
        if (recoveryRecheckTimer) {
            clearTimeout(recoveryRecheckTimer);
            recoveryRecheckTimer = null;
        }
        recoveryInFlight = (async () => {
            const health = await api.relayHealth().catch(() => null);
            const rec = health?.frontDoor?.recovery;
            const routing = health?.routing || store.state.models?.routing || null;
            const suppressLocalOffline = Boolean(
                routing?.apiEnabled
                && routing.storyRoute === 'api'
                && !(store.state.session?.tryId && (store.state.session.tryLocalOnly || routing.effectiveTryMode === 'local')),
            );
            if (rec && !suppressLocalOffline) {
                const info = describeRecoveryStatus(rec.reason);
                store.state.ui.recoveryReason = info.reason;
                if (!store.state.ui.engineStarting) {
                    store.state.ui.recoveryMessage = info.message;
                }
                renderHeader();
                recoveryRecheckTimer = setTimeout(() => {
                    recoveryRecheckTimer = null;
                    void checkRelayRecovery();
                }, (info.transient || store.state.ui.engineStarting) ? 1500 : 5000);
                return rec;
            }
            if (health?.ok) lastRecoveryOkAt = Date.now();
            if (health?.ok && (store.state.ui.recoveryMessage || store.state.ui.recoveryReason || store.state.ui.engineStarting)) {
                store.state.ui.recoveryMessage = '';
                store.state.ui.recoveryReason = '';
                store.state.ui.engineStarting = false;
                renderHeader();
                void getDeps().turnRunner?.refreshModels?.();
            }
            return null;
        })().finally(() => { recoveryInFlight = null; });
        return recoveryInFlight;
    }

    function formatSplashModelLabel(raw) {
        return String(raw || '')
            .replace(/^koboldcpp\//i, '')
            .replace(/\.gguf$/i, '')
            .trim();
    }

    function syncEmptySetupBanner(st) {
        const isMember = st.account?.isAdmin === false;
        const el = els.emptySetupBanner;
        const routing = st.models?.routing || null;
        const apiReady = Boolean(routing?.apiEnabled && routing.model);
        const noModel = !!(st.models.checked && !apiReady && !st.models.list?.length && !st.models.current && !st.models.loadedName);
        if (el) {
            el.hidden = !noModel;
            el.closest?.('#emptyState')?.classList?.toggle?.('is-unconfigured', Boolean(noModel));
            if (!el.hidden) {
                const msgSpan = el.querySelector('span');
                const setupBtn = $('btnEmptySetup');
                if (isMember) {
                    if (msgSpan) msgSpan.textContent = 'No AI connected yet. Ask the host to finish setup.';
                    if (setupBtn) setupBtn.hidden = true;
                } else if (routing?.apiEnabled && !routing.model) {
                    if (msgSpan) msgSpan.textContent = 'Remote API enabled - select a model to start playing.';
                    if (setupBtn) { setupBtn.hidden = false; setupBtn.textContent = 'Configure Remote API'; }
                } else {
                    if (msgSpan) msgSpan.textContent = 'No AI connected yet - connect a local model or external API to play.';
                    if (setupBtn) { setupBtn.hidden = false; setupBtn.textContent = 'Connect an AI'; }
                }
            }
        }

        const setupLink = $('btnEmptySetupLink');
        const setupSep = $('emptySetupSep');
        if (setupLink) setupLink.hidden = isMember;
        if (setupSep) setupSep.hidden = isMember;

        const pill = $('emptyStatusPill');
        const pillText = $('emptyStatusText');
        if (pill && pillText) {
            const activeName = formatSplashModelLabel(st.models.loadedName || st.models.current);
            if (routing?.apiEnabled && routing.storyRoute === 'api') {
                pill.dataset.state = routing.model ? 'ready' : 'offline';
                const kind = routing.isPrivateEndpoint ? 'Private LAN' : 'External API';
                pillText.textContent = routing.model
                    ? `Ready · ${kind} (${routing.providerLabel || shortRemoteModel(routing.model)})`
                    : `${kind} connected — select a model in Setup`;
            } else if (activeName && !/^protected-model$/i.test(activeName)) {
                pill.dataset.state = 'ready';
                pillText.textContent = `Ready · ${activeName}`;
            } else if (st.models.list?.length) {
                pill.dataset.state = 'ready';
                const n = st.models.list.length;
                pillText.textContent = `Local AI ready · ${n} ${n === 1 ? 'model' : 'models'}`;
            } else if (!st.models.checked) {
                pill.dataset.state = 'checking';
                pillText.textContent = 'Connecting to AI…';
            } else {
                pill.dataset.state = 'offline';
                pillText.textContent = 'No AI model connected yet';
            }
        }
    }

    syncEmptySetupBanner(store.state);

    store.subscribe(['models', 'account'], (st) => {
        syncEmptySetupBanner(st);
        if (!st.models.checked) {
            renderHeader();
            return;
        }
        const r = st.models?.routing || null;
        const curId = [
            st.models.current || '',
            st.models.loadedName || '',
            r?.storyRoute || '',
            r?.helperRoute || '',
            r?.model || '',
            r?.helperModel || '',
            r?.effectiveTryMode || '',
        ].join('|');
        const nowStoryRemote = isStoryEffectivelyRemote(st);
        if (lastSyncedModelId && curId !== lastSyncedModelId) {
            st.session.lastStoryPromptToken = '';
            st.session.nameBreakersKey = '';
            onModelSwitched?.();
            getDeps().continueBuf?.reset?.();
            if (nowStoryRemote && !prevStoryWasRemote && !r?.isPrivateEndpoint) {
                getDeps().toast?.(`Story switched to External API (${r.providerLabel || r.provider})`, 'info');
            }
        }
        prevStoryWasRemote = nowStoryRemote;
        lastSyncedModelId = curId;
        renderHeader();
    });

    function toggleToolsPanel() {
        const { composer, tools, turnRunner, painter } = getDeps();
        composer?.closePopover?.();
        if (store.state.ui.toolsOpen) {
            tools?.close?.();
        } else {
            tools?.open?.();
            turnRunner?.refreshModels?.();
            painter?.refreshImageModels?.().then(() => tools?.render?.({ preserveActiveForm: true, onlyTab: 'ai' }));
        }
        renderHeader();
    }

    function toggleScenePanel() {
        const { composer, sceneDrawer } = getDeps();
        composer?.closePopover?.();
        if (store.state.ui.sceneOpen) sceneDrawer?.close?.();
        else sceneDrawer?.open?.();
        renderHeader();
    }

    function bindShellControls({
        toast,
        persistCurrentStory,
        deleteStoryOrFork,
        cancelBackgroundWork,
        openLocalSetup,
        openWorldPacks,
        gateUi,
        onRetryBoot,
    }) {
        const { composer, library, voices, sceneDrawer, tools, extras, sessionFlow, renderAll } = getDeps();
        $('btnStories').addEventListener('click', () => { composer.closePopover?.(); library.open('list'); });
        $('btnEmptyLibrary').addEventListener('click', () => library.open('list'));
        $('btnEmptyNew').addEventListener('click', () => library.open('new'));
        $('btnEmptySetup')?.addEventListener('click', openLocalSetup);
        $('btnEmptySetupLink')?.addEventListener('click', openLocalSetup);
        $('btnEmptyAbout')?.addEventListener('click', () => extras.openAboutModal());
        els.btnLibNew.addEventListener('click', () => {
            if (store.state.session.tryId) return;
            store.state.ui.libraryView = 'new';
            library.render();
        });
        $('btnLibPacks')?.addEventListener('click', openWorldPacks);
        $('btnLibImport').addEventListener('click', () => { store.state.ui.libraryView = 'import'; library.render(); });
        $('btnCloseLibrary').addEventListener('click', () => library.close());
        els.libraryBackdrop?.addEventListener('click', () => library.close());
        $('btnReadAloud').addEventListener('click', () => voices.readLast());
        els.btnScene?.addEventListener('click', toggleScenePanel);
        $('btnCloseScene')?.addEventListener('click', () => { sceneDrawer.close(); renderHeader(); });
        els.btnTools.addEventListener('click', toggleToolsPanel);
        $('btnCloseTools').addEventListener('click', () => { tools.close(); renderHeader(); });

        const runHistoryStep = (direction) => async () => {
            cancelBackgroundWork();
            getDeps().turnRunner?.clearPendingUserTurn?.();
            await transactLines(store, persistCurrentStory, () => (direction === 'undo' ? store.undo() : store.redo()), {
                toast,
                errorMessage: `Could not save ${direction}`,
                onMutated: renderAll,
                onRollback: renderAll,
            });
        };
        els.btnUndo.addEventListener('click', runHistoryStep('undo'));
        els.btnRedo.addEventListener('click', runHistoryStep('redo'));

        els.btnTryKeep.addEventListener('click', sessionFlow.keepCurrentTry);
        $('btnTryDiscard').addEventListener('click', () => { if (confirm('Discard this Try? Nothing from it will be saved.')) sessionFlow.discardTry(); });
        $('btnOpenUnfinishedTry').addEventListener('click', () => { if (store.state.ui.unfinishedTry) sessionFlow.openTry(store.state.ui.unfinishedTry); });
        $('btnDiscardUnfinishedTry').addEventListener('click', () => {
            if (store.state.ui.unfinishedTry && confirm('Discard this unfinished Try?')) sessionFlow.discardTry(store.state.ui.unfinishedTry);
        });
        $('btnStatusStart')?.addEventListener('click', async () => {
            if (store.state.ui.engineStarting || typeof api.startLocalEngine !== 'function') return;
            store.state.ui.engineStarting = true;
            store.state.ui.recoveryMessage = 'Starting your local Story AI (usually 15–60s on first launch)…';
            renderHeader();
            try {
                const r = await api.startLocalEngine();
                if (r?.alreadyRunning) {
                    store.state.ui.engineStarting = false;
                    await checkRelayRecovery();
                    return;
                }
                void checkRelayRecovery();
            } catch (err) {
                store.state.ui.engineStarting = false;
                if (err?.code === 'account-changed') return;
                if (err?.status === 400) {
                    toast(err.message || 'Finish Local AI Setup first.', 'info', 4500);
                    openLocalSetup();
                } else {
                    toast(err?.message || 'Could not start local Story AI.', 'error', 5000);
                }
                void checkRelayRecovery();
            }
        });
        $('btnStatusRetry').addEventListener('click', () => {
            store.state.ui.offlineMessage = '';
            store.state.ui.recoveryMessage = '';
            store.state.ui.recoveryReason = '';
            store.state.ui.engineStarting = false;
            onRetryBoot?.();
        });

        return function handleMenuAction(action) {
            if (action === 'new') { if (!store.state.session.tryId) library.open('new'); }
            else if (action === 'try') sessionFlow.startTry();
            else if (action === 'fork') sessionFlow.forkStoryHere();
            else if (action === 'parent') {
                const p = store.getMeta().forkOf?.chat;
                if (p) sessionFlow.openStory(store.state.session.avatar, p);
            } else if (action === 'delete-fork') {
                if (confirm('Delete this fork permanently?')) {
                    const { avatar, file } = store.state.session;
                    void deleteStoryOrFork({
                        avatar, file, isFork: true,
                        openParentAfter: store.getMeta().forkOf?.chat || '',
                        successMessage: 'Fork deleted',
                    });
                }
            } else if (action === 'scene') { sceneDrawer.open(); renderHeader(); }
            else if (action === 'appearance') {
                tools.open('ai');
                renderHeader();
                document.getElementById('displayAppearanceCard')?.scrollIntoView?.({ block: 'start' });
            }
            else if (action === 'listen') voices.readLast();
            else if (action === 'find') { composer.closePopover?.(); extras.openStoryFinder($('btnMore')); }
            else if (action === 'share') extras.openShareModal();
            else if (action === 'debug') extras.openDebugModal();
            else if (action === 'gate') location.href = '/__gate/settings';
            else if (action === 'signout') { void gateUi.signOut(); }
            else if (action === 'guide') location.href = '/guide';
            else if (action === 'help') location.href = '/help';
            else if (action === 'about') extras.openAboutModal();
            else if (action === 'reload') {
                cancelBackgroundWork();
                extras.clearSession();
                location.replace(`/?reconnect=1&r=${Date.now()}`);
            }
        };
    }

    return {
        applyAppearance,
        syncSidePanel,
        renderHeader,
        checkRelayRecovery,
        toggleToolsPanel,
        toggleScenePanel,
        bindShellControls,
    };
}
