/**
 * Passage Interactions & Modals:
 * Compare Versions, Retry with Note, Bookmarks, Edit/Delete Passage,
 * and unified version-switching (shared by inline swipe, Compare modal, and `[`/`]` shortcuts).
 */
import { html, raw } from './html.js';
import { formatStaticProseHtml } from './live-reveal.js';
import { transactLines, transactMeta, transactPassage } from './persistence.js';

export function createPassageActions({
    store,
    toast,
    openModal,
    closeModal,
    persistCurrentStory,
    cancelBackgroundWork,
    getDeps,
}) {
    const activeSwitches = new WeakMap(); // target -> { baseSwipeId, baseMes, dirty, promise }

    async function switchPassageVersion(idx, newSwipeId, { targetRef = null } = {}) {
        const { session } = store.state;
        const target = targetRef || session.lines[idx + 1];
        if (!target?.swipes || newSwipeId < 0 || newSwipeId >= target.swipes.length) return false;
        if (!activeSwitches.has(target) && target.swipe_id === newSwipeId && target.mes === target.swipes[newSwipeId]) return false;
        cancelBackgroundWork?.();
        const { renderer, sceneDrawer } = getDeps();
        const syncPassages = () => {
            if (renderer?.renderPassage) renderer.renderPassage(idx);
            else renderer?.render?.();
            sceneDrawer?.render?.();
        };
        const gen = session.generation;

        const existing = activeSwitches.get(target);
        if (existing) {
            target.swipe_id = newSwipeId;
            target.mes = target.swipes[newSwipeId];
            existing.dirty = true;
            syncPassages();
            return existing.promise;
        }

        const state = {
            baseSwipeId: target.swipe_id,
            baseMes: target.mes,
            dirty: false,
            promise: null,
        };
        activeSwitches.set(target, state);

        const applyAndPersist = async () => {
            try {
                target.swipe_id = newSwipeId;
                target.mes = target.swipes[newSwipeId];
                syncPassages();

                while (true) {
                    state.dirty = false;
                    const savingSwipeId = target.swipe_id;
                    const savingMes = target.mes;
                    const out = await transactPassage(store, persistCurrentStory, idx, (msg) => {
                        if (!Array.isArray(msg.swipes) || savingSwipeId < 0 || savingSwipeId >= msg.swipes.length) return false;
                        msg.swipe_id = savingSwipeId;
                        msg.mes = savingMes;
                    }, {
                        targetRef: target,
                        toast,
                        errorMessage: 'Could not switch version',
                        onRollback: () => {
                            if (!store.isCurrent(gen)) return;
                            target.swipe_id = state.baseSwipeId;
                            target.mes = state.baseMes;
                            syncPassages();
                        },
                    });
                    if (out.status === 'saved') {
                        state.baseSwipeId = savingSwipeId;
                        state.baseMes = savingMes;
                        if (state.dirty && store.isCurrent(gen) && store.state.session.lines.includes(target)) {
                            continue;
                        }
                        return true;
                    }
                    if (out.status === 'error' && store.isCurrent(gen) && store.state.session.lines.includes(target)) {
                        target.swipe_id = state.baseSwipeId;
                        target.mes = state.baseMes;
                        syncPassages();
                    }
                    return false;
                }
            } finally {
                if (activeSwitches.get(target) === state) activeSwitches.delete(target);
            }
        };

        state.promise = applyAndPersist();
        return state.promise;
    }

    function stepLatestPassageVersion(delta) {
        if (store.state.generating.active || !store.state.session.file) return false;
        const msgs = store.getMessages();
        for (let i = msgs.length - 1; i >= 0; i--) {
            const target = msgs[i];
            if (!target || target.is_user || target.is_system) continue;
            if (!Array.isArray(target.swipes) || target.swipes.length < 2) return false;
            const cur = Number.isInteger(target.swipe_id) ? target.swipe_id : 0;
            const next = cur + delta;
            if (next < 0 || next >= target.swipes.length) return false;
            void switchPassageVersion(i, next, { targetRef: target });
            return true;
        }
        return false;
    }

    function openCompareVersionsModal(idx) {
        const target = store.state.session.lines[idx + 1];
        if (!target?.swipes?.length || target.swipes.length < 2) {
            toast('Only one version for this passage', 'info');
            return;
        }
        const cur = target.swipe_id ?? 0;
        openModal({
            title: `Compare Versions (${target.swipes.length})`,
            bodyHtml: String(html`${target.swipes.map((text, i) => {
                const note = target.swipe_info?.[i]?.extra?.retry_note;
                return html`<div class="dep-card ${i === cur ? 'dep-card-active' : ''}">
                    <div class="dep-card-row">
                        <strong>Version ${i + 1}${i === cur ? ' (Current)' : ''}</strong>
                        <button type="button" class="dep-chip dep-chip-accent" data-pick-ver="${i}"${i === cur ? raw(' disabled') : ''}>${i === cur ? 'Current' : 'Use this'}</button>
                    </div>
                    ${note && html`<div class="dep-muted dep-text-xs">Note: ${note}</div>`}
                    <div class="dep-prose" style="font-size:14px;">${raw(formatStaticProseHtml(text))}</div>
                </div>`;
            })}`),
            buttons: [{ label: 'Close', onClick: close => close() }],
            onMount: (body) => {
                body.querySelectorAll('[data-pick-ver]').forEach((btn) => {
                    btn.addEventListener('click', async () => {
                        const i = Number(btn.dataset.pickVer);
                        closeModal();
                        await switchPassageVersion(idx, i, { targetRef: target });
                    });
                });
            },
        });
    }

    function openLatestVersions() {
        const msgs = store.getMessages();
        for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i] && !msgs[i].is_user && !msgs[i].is_system) return openCompareVersionsModal(i);
        }
        toast('No narrator passage to compare yet', 'info');
    }

    function openRetryNoteModal() {
        openModal({
            title: 'Retry with a note',
            bodyHtml: '<div class="dep-field"><label for="retryNoteInput">Guidance for this reply</label><textarea id="retryNoteInput" class="dep-input" rows="3" placeholder="e.g. Keep Clara sceptical and mention the lantern"></textarea></div>',
            buttons: [
                { label: 'Cancel', onClick: close => close() },
                {
                    label: 'Retry',
                    primary: true,
                    onClick: (close) => {
                        const note = document.getElementById('retryNoteInput')?.value?.trim() || '';
                        close();
                        getDeps().turnRunner?.runGeneration?.({ type: 'swipe', retryNote: note });
                    },
                },
            ],
        });
    }

    async function toggleBookmark(idx) {
        const msgs = store.getMessages();
        if (!Number.isInteger(idx) || idx < 0 || idx >= msgs.length) return;
        const { renderer, sceneDrawer } = getDeps();
        let removed = false;
        const out = await transactMeta(store, persistCurrentStory, (meta) => {
            const list = Array.isArray(meta.bookmarks) ? meta.bookmarks.slice() : [];
            const existingAt = list.findIndex(b => b?.index === idx);
            if (existingAt >= 0) {
                list.splice(existingAt, 1);
                removed = true;
            } else {
                list.push({ index: idx, createdAt: Date.now() });
                list.sort((a, b) => a.index - b.index);
            }
            meta.bookmarks = list;
            if (renderer?.renderPassage) renderer.renderPassage(idx);
            else renderer?.render?.();
            sceneDrawer?.render?.();
        }, {
            toast,
            errorMessage: 'Could not save bookmark',
            onRollback: () => {
                if (renderer?.renderPassage) renderer.renderPassage(idx);
                else renderer?.render?.();
                sceneDrawer?.render?.();
            },
        });
        if (out.status === 'saved') toast(removed ? 'Bookmark removed' : `Bookmarked passage ${idx + 1}`, removed ? 'info' : 'ok');
    }

    async function editPassage(idx, newText) {
        if (!String(newText || '').trim()) {
            toast('Passage cannot be empty — use Delete to remove it.', 'info');
            return;
        }
        const existing = store.state.session.lines[idx + 1];
        if (!existing || existing.mes === newText) {
            if (existing) { store.state.session.editingPassage = store.state.session.selectedPassage = null; getDeps().renderAll?.(); }
            return;
        }
        cancelBackgroundWork?.();
        const { continuity, renderAll } = getDeps();
        const out = await transactLines(store, persistCurrentStory, (session) => {
            const target = session.lines[idx + 1];
            if (!target) return false;
            target.mes = newText;
            if (Array.isArray(target.swipes)) target.swipes[target.swipe_id ?? 0] = newText;
            continuity?.invalidateOnEdit?.(idx, false);
            session.editingPassage = null;
            session.selectedPassage = null;
        }, {
            undoSnapshot: { trackMemories: true },
            toast,
            errorMessage: 'Could not save edit',
            onMutated: () => renderAll?.(),
            onRollback: () => renderAll?.(),
        });
        if (out.status === 'saved') toast('Passage updated', 'ok');
    }

    async function deletePassage(idx) {
        if (!confirm('Delete this passage? (You can Undo.)')) return;
        cancelBackgroundWork?.();
        getDeps().turnRunner?.clearPendingUserTurn?.();
        const { continuity, renderAll } = getDeps();
        await transactLines(store, persistCurrentStory, (session) => {
            session.lines.splice(idx + 1, 1);
            const meta = store.getMeta();
            if (Array.isArray(meta.bookmarks) && meta.bookmarks.length) {
                meta.bookmarks = meta.bookmarks
                    .filter(b => b && b.index !== idx)
                    .map(b => (b.index > idx ? { ...b, index: b.index - 1 } : b));
            }
            continuity?.invalidateOnEdit?.(idx, true);
            session.selectedPassage = null;
        }, {
            undoSnapshot: { trackBookmarks: true, trackMemories: true },
            toast,
            errorMessage: 'Could not save deletion',
            onMutated: () => renderAll?.(),
            onRollback: () => renderAll?.(),
        });
    }

    return {
        switchPassageVersion,
        stepLatestPassageVersion,
        openCompareVersionsModal,
        openLatestVersions,
        openRetryNoteModal,
        toggleBookmark,
        editPassage,
        deletePassage,
    };
}
