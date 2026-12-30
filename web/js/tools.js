/**
 * Story Tools 4-Tab Sheet Controller.
 * Composes focused tab modules: Plot, Cards, Memory, and AI.
 */
import { renderPlotTab } from './tools-plot.js';
import { renderCardsTab, clearCardEditState } from './tools-cards.js';
import { renderMemoryTab } from './tools-memory.js';
import { renderAiTab } from './tools-ai.js';

export function bindSettingControls(root, { store, onSaveSettings, rerender = null, onAfter = null, controls = [] } = {}) {
    if (!root) return;
    for (const ctrl of controls) {
        const nodes = ctrl.sel.startsWith('#')
            ? [root.querySelector?.(ctrl.sel)].filter(Boolean)
            : Array.from(root.querySelectorAll?.(ctrl.sel) || []);
        const eventName = ctrl.kind === 'chip' ? 'click' : 'change';
        for (const el of nodes) {
            el.addEventListener(eventName, async (e) => {
                const target = e?.target || el;
                let key = ctrl.key;
                let raw;
                if (ctrl.kind === 'toggle') {
                    key = key || el.dataset?.[ctrl.attr];
                    raw = Boolean(target.checked);
                } else if (ctrl.kind === 'select') {
                    raw = target.value;
                } else {
                    raw = el.dataset?.[ctrl.attr];
                }
                const val = ctrl.parse ? ctrl.parse(raw, el) : raw;
                if (key) store.updateSetting(key, val);
                if (ctrl.kind === 'chip' && !ctrl.rerender) {
                    for (const node of nodes) node.classList?.toggle?.('is-active', node === el);
                }
                ctrl.onSet?.(val, el);
                await onSaveSettings?.();
                onAfter?.(key, val, el);
                if (ctrl.rerender) rerender?.();
            });
        }
    }
}

export function createTools({
    sheetEl,
    tabsEl,
    bodyEl,
    store,
    api,
    toast,
    openModal,
    voices,
    painter,
    continuity,
    onSaveMeta,
    onSaveBook,
    onReloadExtraBooks = null,
    onSaveSettings,
    onRefreshModels,
    onSwitchModel,
    onOpenSetup = null,
    onOpenUpdate = null,
    onSyncUpdateStatus = null,
    onUpdatePrefsChanged = null,
    onToggleOpen = null,
}) {
    const state = {
        cardFilter: '',
        editingCardUid: null,
        editingCardBook: '', // '' = story's primary Chat Book; non-empty = attached book name
        editingDraft: null,  // unsaved card form inputs preserved across AI draft / rerenders
        draftNewEntry: null, // unsaved suggested card before first save
        aiDraftState: null,  // { uid, draft, busy, depth, instructions, mode }
        plotSetupOpen: false,
        plotDraft: null,     // { gen, title, playerName, playerLooks, essentials, notePrompt, noteDepth, storySummary, isolate }
        aiRulesDraft: null,  // unsaved Narrator Rules textarea preserved across AI tab chip rerenders
        focusVoiceEditor: false,
        focusRecentVoices: false,
        cardExprOpen: false,
        cardExprSel: '',
        showScaleNote: false,
        redrawCardsList: null,
    };

    const clearCardEdit = () => clearCardEditState(state, { bodyEl, painter, voices });

    const ctx = {
        bodyEl,
        store,
        api,
        toast,
        openModal,
        voices,
        painter,
        continuity,
        onSaveMeta,
        onSaveBook,
        onReloadExtraBooks,
        onSaveSettings,
        onRefreshModels,
        onSwitchModel,
        onOpenSetup,
        onOpenUpdate,
        onUpdatePrefsChanged,
        state,
        clearCardEdit,
        bindSettingControls,
    };

    const paintBannerEl = sheetEl.querySelector?.('#toolsPaintBanner') || null;
    const paintBannerTextEl = sheetEl.querySelector?.('#toolsPaintBannerText') || null;
    const paintCancelBtn = sheetEl.querySelector?.('#btnToolsCancelPaint') || null;
    paintCancelBtn?.addEventListener('click', () => {
        painter?.cancelActivePaint?.();
        toast?.('Painting cancelled', 'info');
    });

    function syncPaintingUi() {
        const p = store.state.painting;
        if (paintBannerEl) {
            paintBannerEl.hidden = !p;
            if (p && paintBannerTextEl) paintBannerTextEl.textContent = p.text || 'Painting…';
        }
        bodyEl.querySelectorAll?.('[data-paint-action]').forEach((btn) => {
            const locked = btn.dataset.locked === '1';
            const idleLabel = btn.dataset.idleLabel || btn.textContent;
            if (p) {
                btn.disabled = true;
                btn.dataset.busy = '1';
                btn.textContent = 'Painting…';
            } else {
                btn.disabled = locked;
                delete btn.dataset.busy;
                btn.textContent = idleLabel;
            }
        });
    }

    store.subscribe?.(['painting', 'models'], (_, topics) => {
        if (topics.has('painting')) syncPaintingUi();
        if (topics.has('models')) render({ preserveActiveForm: true, onlyTab: 'ai' });
    }, { sync: true });

    function hasActiveForm() {
        const activeEl = globalThis.document?.activeElement;
        return Boolean(
            (activeEl && bodyEl.contains?.(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/.test(activeEl.tagName) && activeEl.type !== 'checkbox')
            || bodyEl.querySelector?.('#addFactForm:not([hidden]), #picCardForm:not([hidden])')
        );
    }

    function syncInlineControls() {
        const memDisabled = !!(store.state.generating.active || continuity?.memoryBusy);
        const pendingCount = continuity?.pendingMemoryCount ? continuity.pendingMemoryCount() : null;
        const canUpdateSum = continuity?.canUpdateSummary ? continuity.canUpdateSummary() : null;
        const catchBtn = bodyEl.querySelector?.('#btnCatchUpMem');
        const updateBtn = bodyEl.querySelector?.('#btnUpdateSum');
        const rebuildBtn = bodyEl.querySelector?.('#btnRebuildMem');
        if (catchBtn) catchBtn.disabled = memDisabled || pendingCount === 0;
        if (updateBtn) updateBtn.disabled = memDisabled || canUpdateSum === false;
        if (rebuildBtn) rebuildBtn.disabled = memDisabled;
        const pendingEl = bodyEl.querySelector?.('#memPendingStatus');
        if ((pendingEl || catchBtn) && pendingCount !== null) {
            if (pendingEl) pendingEl.textContent = pendingCount ? `${pendingCount} block${pendingCount === 1 ? '' : 's'} pending` : 'Up to date';
            if (catchBtn) catchBtn.textContent = `Catch up memories${pendingCount ? ` (${pendingCount})` : ''}`;
        }
        bodyEl.querySelectorAll?.('#btnAiDraft, #btnAiRefresh, #btnDraftAgain, [data-sug-draft]').forEach((b) => {
            b.disabled = Boolean(store.state.generating.active || b.dataset.busy === '1');
        });
        const prog = bodyEl.querySelector?.('#memProgressLine');
        if (prog) {
            if (continuity?.memoryBusy) prog.textContent = continuity.memoryProgress || 'Working…';
            else prog.remove();
        }
        syncPaintingUi();
    }

    let lastRenderKey = '';

    function toolsRenderKey(tab) {
        if (tab !== 'plot' && tab !== 'cards') return '';
        const { session, rawSettings, availableBooks } = store.state;
        const cm = session.lines?.[0]?.chat_metadata || {};
        const meta = cm.depart || {};
        if (tab === 'plot') {
            return JSON.stringify([tab, session.generation, session.avatar, session.file, session.tryId,
                meta.title, meta.playerName, meta.playerLooks, meta.essentials, meta.storySummary, meta.isolate,
                meta.worldRules, cm.note_prompt, cm.note_depth, store.activeSettings().userName,
                painter?.getPlayerPortrait?.()?.url || '']);
        }
        const book = state.editingCardBook || '';
        const uid = state.editingCardUid;
        const entries = store.getAllBookEntries ? store.getAllBookEntries() : Object.values(session.bookData?.entries || {});
        const entrySig = entries.map((item) => {
            const e = item?.entry || item;
            const portUrl = painter?.getCardPortrait?.(e)?.url || e?.depart_portrait || '';
            return `${item?.book || ''}:${e?.uid ?? ''}:${e?.comment || ''}:${e?.disable ? 1 : 0}:${e?.constant ? 1 : 0}:${e?.order ?? ''}:${portUrl}:${e?.depart_type || ''}:${e?.depart_scale || ''}`;
        });
        return JSON.stringify([tab, session.generation, session.avatar, session.file, session.tryId,
            session.book, session.bookStamp, session.bookRev, uid, book, state.draftNewEntry?.uid ?? null,
            state.aiDraftState, state.focusVoiceEditor, state.focusRecentVoices, state.showScaleNote, entrySig,
            ...(uid !== null
                ? [painter?.getStagedPoses?.(book, uid), painter?.busyPoseKeys?.(book, uid), painter?.portraitRefState?.()]
                : [meta.extraBooks, availableBooks, continuity?.getSuggestedCards?.(6), rawSettings?.pictureCardsRevision, rawSettings?.pictureCards])]);
    }

    function resetCardEdit() {
        lastRenderKey = '';
        clearCardEdit();
        state.plotDraft = null;
        state.aiRulesDraft = null;
        state.focusVoiceEditor = false;
        state.focusRecentVoices = false;
        state.redrawCardsList = null;
    }

    ctx.syncRenderKey = (tab) => { lastRenderKey = toolsRenderKey(tab); };

    function render({ preserveActiveForm = false, onlyTab = '' } = {}) {
        const isOpen = !!store.state.ui.toolsOpen;
        sheetEl.hidden = !isOpen;
        onToggleOpen?.(isOpen);
        if (!isOpen) {
            lastRenderKey = '';
            return;
        }
        const tab = store.state.ui.toolsTab || 'plot';
        if (onlyTab && tab !== onlyTab) return;
        if (preserveActiveForm && hasActiveForm()) {
            syncInlineControls();
            return;
        }
        tabsEl.querySelectorAll('.dep-tab').forEach(btn => {
            const active = btn.dataset.tab === tab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        const hasOpen = !!(store.state.session.avatar && store.state.session.file);
        if (!hasOpen && tab !== 'ai') {
            state.redrawCardsList = null;
            const emptyKey = `${tab}|empty`;
            if (emptyKey === lastRenderKey) return;
            lastRenderKey = emptyKey;
            bodyEl.innerHTML = '<div class="dep-muted dep-center-pad">Open a story to manage Plot, Story Cards, and Memory.</div>';
            return;
        }
        const nextKey = toolsRenderKey(tab);
        if (nextKey && nextKey === lastRenderKey) {
            syncInlineControls();
            return;
        }
        lastRenderKey = nextKey;
        if (tab === 'plot') renderPlotTab(ctx);
        else if (tab === 'cards') renderCardsTab(ctx);
        else if (tab === 'memory') renderMemoryTab(ctx);
        else renderAiTab(ctx);
        syncPaintingUi();
    }

    tabsEl.querySelectorAll('.dep-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            resetCardEdit();
            store.state.ui.toolsTab = btn.dataset.tab;
            render();
            if (btn.dataset.tab === 'ai') onSyncUpdateStatus?.();
        });
    });

    function openTab(tab = null) {
        if (tab) store.state.ui.toolsTab = tab;
        store.state.ui.toolsOpen = true;
        store.state.ui.sceneOpen = false;
        store.state.ui.libraryOpen = false;
    }

    function open(tab = null) {
        resetCardEdit();
        openTab(tab);
        render();
        if ((store.state.ui.toolsTab || 'plot') === 'ai') onSyncUpdateStatus?.();
    }

    function openCard(uid, { bookName = '', focusVoice = false } = {}) {
        resetCardEdit();
        const numUid = Number(uid);
        let targetBook = bookName && bookName !== store.state.session.book ? bookName : '';
        let exists = Number.isInteger(numUid) && !!store.getBookData?.(targetBook)?.entries?.[numUid];
        if (!exists && Number.isInteger(numUid) && !targetBook && store.state.session.extraBooksData instanceof Map) {
            for (const [bn, rec] of store.state.session.extraBooksData.entries()) {
                if (rec?.data?.entries?.[numUid]) {
                    targetBook = bn;
                    exists = true;
                    break;
                }
            }
        }
        openTab('cards');
        if (exists) {
            state.editingCardUid = numUid;
            state.editingCardBook = targetBook;
            state.focusVoiceEditor = !!focusVoice;
        } else if (focusVoice) {
            state.focusRecentVoices = true;
        }
        render();
    }

    function openRecentVoices() {
        resetCardEdit();
        openTab('cards');
        state.focusRecentVoices = true;
        render();
    }

    function clearSession() {
        lastRenderKey = '';
        state.cardFilter = '';
        state.plotSetupOpen = false;
        state.plotDraft = null;
        state.aiRulesDraft = null;
        state.remoteModelsCatalog = null;
        state.remoteModelsCatalogKey = '';
        resetCardEdit();
        store.state.ui.toolsOpen = false;
        store.state.ui.toolsTab = 'plot';
        if (paintBannerEl) paintBannerEl.hidden = true;
        if (paintBannerTextEl) paintBannerTextEl.textContent = '';
        tabsEl?.querySelectorAll?.('.dep-tab').forEach(btn => {
            const active = btn.dataset.tab === 'plot';
            btn.classList?.toggle('is-active', active);
            btn.setAttribute?.('aria-selected', active ? 'true' : 'false');
        });
        if (sheetEl) sheetEl.hidden = true;
        onToggleOpen?.(false);
        bodyEl?.querySelectorAll?.('img').forEach(img => img.removeAttribute('src'));
        if (bodyEl) bodyEl.innerHTML = '';
    }

    function close() {
        resetCardEdit();
        store.state.ui.toolsOpen = false;
        render();
    }

    function refreshCardsList() {
        if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'cards' && state.editingCardUid === null) {
            state.redrawCardsList?.();
        }
    }

    return { open, openCard, openRecentVoices, close, clearSession, render, refreshCardsList };
}
