/**
 * Story Stream Renderer & Inline Passage Editor.
 * Live streaming reveal animation lives in ./live-reveal.js.
 */
import { escapeHtml, classifyMessage, matchSayLine } from '../../shared/lib/text.js';
import { getPassageMedia, normalizeImageUrl } from './painter.js';
import { formatStaticProseHtml, createLiveReveal } from './live-reveal.js';
import { isAppLocked } from './gate-ui.js';

export function createRenderer({
    listEl,
    scrollEl,
    emptyEl,
    latestBtn,
    editorEl = null,
    viewport = null,
    store,
    onSelectPassage,
    onEditSave,
    onDeletePassage,
    onSwipe,
    onCompareVersions,
    onBranchTry,
    onForkHere,
    onReadPassage,
    onToggleBookmark,
    onPaintPassage,
    onFlipImage,
    onDeleteImage,
    onOpenLightbox,
    onGetReply = null,
    onOpenSetup = null,
    onFocusComposer = null,
}) {
    let liveEl = null;
    let liveReveal = null;
    let liveRevealIndex = -1;
    let lastRenderedGen = -1;
    let lastLatestHidden = null;
    let speakingPassageIdx = null;
    let branchDividerEl = null;
    let missingReplyEl = null;
    let emptyStoryCardEl = null;
    let editorMountedIdx = null;
    let editorInitialText = '';
    let editorCountRaf = 0;

    const editorTitleEl = editorEl?.querySelector('#passageEditorTitle') || null;
    const editorCountEl = editorEl?.querySelector('#passageEditorCount') || null;
    const editorInputEl = editorEl?.querySelector('.dep-edit-input') || null;

    const EDIT_TITLES = {
        narration: 'Edit passage',
        story: 'Edit story insert',
        action: 'Edit your turn',
        direction: 'Edit stage direction',
    };

    function formatWordCount(text) {
        const trimmed = String(text || '').trim();
        if (!trimmed) return '0 words';
        const count = trimmed.split(/\s+/).length;
        return `${count} ${count === 1 ? 'word' : 'words'}`;
    }

    function scheduleEditorCount() {
        if (!editorCountEl || editorCountRaf) return;
        const update = () => {
            editorCountRaf = 0;
            if (editorCountEl && editorInputEl) {
                editorCountEl.textContent = formatWordCount(editorInputEl.value);
            }
        };
        if (typeof globalThis.requestAnimationFrame === 'function') {
            editorCountRaf = globalThis.requestAnimationFrame(update);
        } else {
            update();
        }
    }

    function closeEditor() {
        if (editorCountRaf && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(editorCountRaf);
            editorCountRaf = 0;
        }
        store.state.session.editingPassage = null;
        editorMountedIdx = null;
        editorInitialText = '';
        if (editorEl) {
            editorInputEl?.blur?.();
            editorEl.hidden = true;
            viewport?.sync?.();
        }
    }

    function openEditor(idx) {
        const m = store.getMessages()[idx];
        if (!m) return;
        store.state.session.editingPassage = idx;
        if (!editorEl || !editorInputEl) {
            render();
            return;
        }
        const kind = classifyMessage(m);
        editorMountedIdx = idx;
        editorInitialText = String(m.mes || '');
        editorEl.dataset.kind = kind;
        if (editorTitleEl) editorTitleEl.textContent = EDIT_TITLES[kind] || 'Edit passage';
        editorInputEl.value = editorInitialText;
        if (editorCountEl) editorCountEl.textContent = formatWordCount(editorInitialText);
        editorEl.hidden = false;
        render();
        editorInputEl.focus();
        try {
            const end = editorInputEl.value.length;
            editorInputEl.setSelectionRange(end, end);
        } catch { /* ignore */ }
        viewport?.sync?.();
    }

    function syncEditor() {
        if (!editorEl) return;
        const idx = store.state.session.editingPassage;
        if (!Number.isInteger(idx) || idx < 0 || !store.getMessages()[idx]) {
            if (!editorEl.hidden || editorMountedIdx !== null) closeEditor();
            return;
        }
        if (editorEl.hidden || editorMountedIdx !== idx) {
            openEditor(idx);
        }
    }

    editorEl?.addEventListener('click', (e) => {
        if (e.target === editorEl) {
            // Only dismiss on backdrop tap if unchanged so accidental margin taps never lose edits.
            if (!editorInputEl || editorInputEl.value === editorInitialText) {
                closeEditor();
                render();
            }
            return;
        }
        if (e.target.closest?.('[data-act="cancel-edit"]')) {
            e.stopPropagation();
            closeEditor();
            render();
            return;
        }
        if (e.target.closest?.('[data-act="save-edit"]')) {
            e.stopPropagation();
            const idx = store.state.session.editingPassage;
            const val = editorInputEl ? editorInputEl.value : '';
            if (Number.isInteger(idx)) onEditSave?.(idx, val);
        }
    });

    editorInputEl?.addEventListener('input', scheduleEditorCount);
    editorInputEl?.addEventListener('keydown', (e) => {
        if (e.isComposing || isAppLocked()) return;
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            const idx = store.state.session.editingPassage;
            if (Number.isInteger(idx)) onEditSave?.(idx, editorInputEl.value);
        }
    });

    function updateLatestButton() {
        if (!scrollEl || !latestBtn) return;
        const gap = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
        const nextHidden = gap < 140;
        if (lastLatestHidden !== nextHidden) {
            lastLatestHidden = nextHidden;
            latestBtn.hidden = nextHidden;
        }
    }

    function isNearBottom(threshold = 60) {
        if (!scrollEl) return true;
        return (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) < threshold;
    }

    scrollEl?.addEventListener('scroll', updateLatestButton, { passive: true });
    latestBtn?.addEventListener('click', () => {
        liveReveal?.follow?.();
        scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' });
    });

    function scrollToBottom(smooth = false) {
        if (!scrollEl) return;
        liveReveal?.follow?.();
        if (smooth) scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' });
        else scrollEl.scrollTop = scrollEl.scrollHeight;
        updateLatestButton();
    }

    let pressAt = 0;
    let holdTimer = 0;
    let held = false;

    function stopLiveReveal() {
        clearTimeout(holdTimer);
        holdTimer = 0;
        pressAt = 0;
        held = false;
        liveReveal?.destroy();
        liveReveal = null;
        liveRevealIndex = -1;
        liveEl = null;
    }

    // Single delegated click listener on listEl — zero per-passage listener allocations
    listEl?.addEventListener('click', (e) => {
        const resumeBtn = e.target.closest?.('[data-act="resume-reply"]');
        if (resumeBtn) {
            e.stopPropagation();
            if (!store.state.generating.active && !store.state.generating.submitting) {
                onGetReply?.();
            }
            return;
        }
        const writeBtn = e.target.closest?.('[data-act="write-opening"]');
        if (writeBtn) {
            e.stopPropagation();
            onFocusComposer?.();
            return;
        }
        const setupBtn = e.target.closest?.('[data-act="open-setup"]');
        if (setupBtn) {
            e.stopPropagation();
            onOpenSetup?.();
            return;
        }
        const art = e.target.closest?.('article.dep-passage');
        if (!art) return;
        const idx = Number(art.dataset.index);
        if (!Number.isInteger(idx)) return;
        const { session, generating } = store.state;
        const m = store.getMessages()[idx];
        if (!m) return;

        const cancelEdit = e.target.closest?.('[data-act="cancel-edit"]');
        if (cancelEdit) {
            e.stopPropagation();
            session.editingPassage = null;
            render();
            return;
        }
        const saveEdit = e.target.closest?.('[data-act="save-edit"]');
        if (saveEdit) {
            e.stopPropagation();
            const ta = art.querySelector('.dep-edit-input');
            onEditSave?.(idx, ta ? ta.value : '');
            return;
        }
        if (e.target.closest?.('.dep-edit-box')) return;

        const swipeBtn = e.target.closest?.('[data-swipe]');
        if (swipeBtn) {
            e.stopPropagation();
            const sid = Number.isInteger(m.swipe_id) ? m.swipe_id : 0;
            onSwipe?.(idx, sid + Number(swipeBtn.dataset.swipe));
            return;
        }
        const compareBtn = e.target.closest?.('[data-act="compare"]');
        if (compareBtn) {
            e.stopPropagation();
            onCompareVersions?.(idx);
            return;
        }
        if (e.target.closest?.('.dep-media-img')) {
            e.stopPropagation();
            const media = getPassageMedia(m);
            if (media.current) onOpenLightbox?.(media.list, media.index);
            return;
        }
        const imgActBtn = e.target.closest?.('[data-img-act]');
        if (imgActBtn) {
            e.stopPropagation();
            const media = getPassageMedia(m);
            const act = imgActBtn.dataset.imgAct;
            if (act === 'prev') onFlipImage?.(idx, -1);
            else if (act === 'next') onFlipImage?.(idx, 1);
            else if (act === 'add') onPaintPassage?.(idx, { replaceIndex: null, sourceIndex: media.index });
            else if (act === 'guide') onPaintPassage?.(idx, { replaceIndex: null, sourceIndex: media.index, guided: true });
            else if (act === 'repaint') onPaintPassage?.(idx, { replaceIndex: media.index });
            else if (act === 'delete') onDeleteImage?.(idx, media.index);
            return;
        }
        const barBtn = e.target.closest?.('.dep-passage-bar [data-act]');
        if (barBtn) {
            e.stopPropagation();
            const act = barBtn.dataset.act;
            if (act === 'read') onReadPassage?.(idx);
            else if (act === 'bookmark') onToggleBookmark?.(idx);
            else if (act === 'paint') onPaintPassage?.(idx, { replaceIndex: null });
            else if (act === 'edit') {
                openEditor(idx);
            } else if (act === 'try-here') onBranchTry?.(idx);
            else if (act === 'fork-here') onForkHere?.(idx);
            else if (act === 'delete') onDeletePassage?.(idx);
            return;
        }
        if (e.target.closest?.('.dep-ver-row, .dep-media-bar, .dep-passage-bar')) return;
        if (generating.active) return;
        if (globalThis.getSelection?.()?.toString?.()) return;
        const selected = session.selectedPassage === idx;
        onSelectPassage?.(selected ? null : idx);
        if (!selected) {
            const artNow = listEl.querySelector?.(`article.dep-passage[data-index="${idx}"]`);
            const bar = artNow?.querySelector?.('.dep-passage-bar');
            bar?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        }
    });

    // Delegated live-reveal streaming gestures (hold to pause, short tap to skip ahead; scroll cancel NEVER flushes!)
    listEl?.addEventListener('pointerdown', (e) => {
        if (!liveReveal) return;
        const art = e.target.closest?.('article.dep-passage');
        if (!art || Number(art.dataset.index) !== liveRevealIndex) return;
        pressAt = Date.now();
        held = false;
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => {
            held = true;
            liveReveal?.setPaused(true);
        }, 240);
    });
    const endHold = (allowSkip) => {
        if (!pressAt && !held) return;
        clearTimeout(holdTimer);
        if (held) {
            liveReveal?.setPaused(false);
            held = false;
        } else if (allowSkip && pressAt && Date.now() - pressAt < 240) {
            liveReveal?.flushNow();
        }
        pressAt = 0;
    };
    listEl?.addEventListener('pointerup', () => endHold(true));
    globalThis.window?.addEventListener?.('pointerup', () => endHold(false));
    globalThis.window?.addEventListener?.('pointercancel', () => endHold(false));
    globalThis.window?.addEventListener?.('blur', () => endHold(false));
    listEl?.addEventListener('pointercancel', () => endHold(false));

    function buildBodyElement(m, idx, kind, editing, isLive) {
        if (editing) {
            const box = document.createElement('div');
            box.className = 'dep-edit-box';
            box.innerHTML = `
                <textarea class="dep-edit-input"></textarea>
                <div class="dep-edit-actions">
                    <button type="button" class="dep-btn dep-btn-sm" data-act="cancel-edit">Cancel</button>
                    <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="save-edit">Save</button>
                </div>`;
            box.querySelector('.dep-edit-input').value = String(m.mes || '');
            return box;
        }
        if (kind === 'action') {
            const div = document.createElement('div');
            div.className = 'dep-action';
            div.dataset.act = matchSayLine(m.mes) !== null ? 'say' : 'do';
            div.textContent = String(m.mes || '');
            return div;
        }
        if (kind === 'direction') {
            const div = document.createElement('div');
            div.className = 'dep-direct';
            div.textContent = String(m.mes || '');
            return div;
        }
        if (kind === 'story') {
            const div = document.createElement('div');
            div.className = 'dep-prose dep-story-insert';
            div.innerHTML = formatStaticProseHtml(m.mes);
            return div;
        }
        const prose = document.createElement('div');
        prose.className = 'dep-prose';
        if (isLive) {
            liveEl = prose;
            liveRevealIndex = idx;
            liveReveal = createLiveReveal({
                container: prose,
                scrollEl,
                mode: store.activeSettings().revealMode || 'sentences',
                initialText: String(m.mes || ''),
                onProgress: updateLatestButton,
            });
        } else {
            prose.innerHTML = formatStaticProseHtml(m.mes);
        }
        return prose;
    }

    function syncSlots(art) {
        const order = [art._bodyEl, art._verEl, art._mediaEl, art._barEl].filter(Boolean);
        let pos = 0;
        for (const node of order) {
            if (art.children[pos] !== node) art.insertBefore(node, art.children[pos] || null);
            pos++;
        }
        while (art.children.length > pos) art.lastElementChild.remove();
    }

    function syncArticle(art, m, idx, { session, generating, messagesLen, bookmarkedSet }) {
        const kind = classifyMessage(m);
        const selected = session.selectedPassage === idx;
        const inlineEditing = !editorEl && session.editingPassage === idx;
        const isBookmarked = bookmarkedSet.has(idx);
        const isSpeaking = speakingPassageIdx === idx;
        const isLast = idx === messagesLen - 1;
        const isLive = !inlineEditing && kind === 'narration' && generating.active && generating.liveIndex === idx;

        if (art.dataset.kind !== kind) art.dataset.kind = kind;
        art.classList.toggle('is-selected', selected);
        art.classList.toggle('is-bookmarked', isBookmarked);
        art.classList.toggle('is-speaking', isSpeaking);

        let slotsDirty = false;

        // 1. Passage body — O(1) reference equality avoids allocating megabytes of prose strings on large stories
        const bodyText = inlineEditing || isLive ? '' : m.mes;
        const bodyChanged = art._bodyKind !== kind
            || art._bodyEditing !== inlineEditing
            || art._bodyLive !== isLive
            || (!inlineEditing && !isLive && art._bodyText !== bodyText)
            || (isLive && !liveReveal);
        if (bodyChanged) {
            art._bodyEl = buildBodyElement(m, idx, kind, inlineEditing, isLive);
            art._bodyKind = kind;
            art._bodyEditing = inlineEditing;
            art._bodyLive = isLive;
            art._bodyText = bodyText;
            slotsDirty = true;
        }

        // 2. Swipe version switcher on last narrator passage
        const swipes = Array.isArray(m.swipes) ? m.swipes : null;
        const showVer = !inlineEditing && isLast && !m.is_user && swipes && swipes.length > 1 && !generating.active;
        const sid = Number.isInteger(m.swipe_id) ? m.swipe_id : 0;
        const note = showVer ? (m.swipe_info?.[sid]?.extra?.retry_note || m.extra?.retry_note || '') : '';
        const verSig = showVer ? `${sid}/${swipes.length}/${note}` : '';
        if (art._verSig !== verSig) {
            if (verSig) {
                const verRow = document.createElement('div');
                verRow.className = 'dep-ver-row';
                verRow.innerHTML = `
                    <span class="dep-ver-pill">
                        <button type="button" class="dep-ver-btn" data-swipe="-1" ${sid <= 0 ? 'disabled' : ''} aria-label="Previous version">&lsaquo;</button>
                        <span>Version ${sid + 1} of ${swipes.length}</span>
                        <button type="button" class="dep-ver-btn" data-swipe="1" ${sid >= swipes.length - 1 ? 'disabled' : ''} aria-label="Next version">&rsaquo;</button>
                    </span>
                    <button type="button" class="dep-chip" data-act="compare">Compare</button>
                    ${note ? `<span class="dep-muted">Note: ${escapeHtml(note)}</span>` : ''}`;
                art._verEl = verRow;
            } else {
                art._verEl = null;
            }
            art._verSig = verSig;
            slotsDirty = true;
        }

        // 3. Inline painted image gallery — reuses mounted .dep-media-box & <img> in place so flipping never jumps layout!
        const media = inlineEditing ? { current: null, list: [], index: 0 } : getPassageMedia(m);
        const mediaUrl = media.current ? normalizeImageUrl(media.current.url) : '';
        const totalImgs = media.list.length;
        const mediaMetaSig = mediaUrl ? `${media.index}/${totalImgs}|${media.current.title || ''}` : '';
        if (!mediaUrl) {
            if (art._mediaEl) {
                art._mediaEl = null;
                art._mediaUrl = '';
                art._mediaMetaSig = '';
                slotsDirty = true;
            }
        } else if (art._mediaEl) {
            if (art._mediaUrl !== mediaUrl) {
                const img = art._mediaEl.querySelector('.dep-media-img');
                if (img) {
                    const prevH = img.getBoundingClientRect?.().height || img.offsetHeight || 0;
                    const seq = String((Number(img.dataset.loadSeq) || 0) + 1);
                    img.dataset.loadSeq = seq;
                    if (prevH > 40) img.style.minHeight = `${Math.round(prevH)}px`;
                    img.style.opacity = '0.72';
                    const settle = () => {
                        if (img.dataset.loadSeq !== seq) return;
                        img.style.minHeight = '';
                        img.style.opacity = '';
                    };
                    img.onload = settle;
                    img.onerror = settle;
                    img.src = mediaUrl;
                    img.alt = media.current.title || 'Story picture';
                    if (img.complete && img.naturalWidth > 0) settle();
                }
                art._mediaUrl = mediaUrl;
            }
            if (art._mediaMetaSig !== mediaMetaSig) {
                const nav = art._mediaEl.querySelector('.dep-media-nav');
                if (nav) {
                    nav.innerHTML = totalImgs > 1
                        ? `<button type="button" class="dep-chip" data-img-act="prev" aria-label="Previous picture">&lsaquo;</button>
                           <span class="dep-muted dep-mono">${media.index + 1} / ${totalImgs}</span>
                           <button type="button" class="dep-chip" data-img-act="next" aria-label="Next picture">&rsaquo;</button>`
                        : '<span class="dep-muted">Picture</span>';
                }
                art._mediaMetaSig = mediaMetaSig;
            }
        } else {
            const box = document.createElement('div');
            box.className = 'dep-media-box';
            box.innerHTML = `
                <img class="dep-media-img" src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(media.current.title || 'Story picture')}" loading="lazy" decoding="async" />
                <div class="dep-media-bar">
                    <div class="dep-media-nav">
                        ${totalImgs > 1 ? `
                            <button type="button" class="dep-chip" data-img-act="prev" aria-label="Previous picture">&lsaquo;</button>
                            <span class="dep-muted dep-mono">${media.index + 1} / ${totalImgs}</span>
                            <button type="button" class="dep-chip" data-img-act="next" aria-label="Next picture">&rsaquo;</button>` : '<span class="dep-muted">Picture</span>'}
                    </div>
                    <div class="dep-media-ops">
                        <button type="button" class="dep-chip" data-img-act="add" title="Paint another" aria-label="Paint another version">+</button>
                        <button type="button" class="dep-chip" data-img-act="guide" title="Paint another with a note" aria-label="Tweak or paint another with a note">Tweak</button>
                        <button type="button" class="dep-chip" data-img-act="repaint" title="Repaint in place">Repaint</button>
                        <button type="button" class="dep-chip dep-chip-danger" data-img-act="delete" title="Delete picture" aria-label="Delete picture">&times;</button>
                    </div>
                </div>`;
            art._mediaEl = box;
            art._mediaUrl = mediaUrl;
            art._mediaMetaSig = mediaMetaSig;
            slotsDirty = true;
        }

        // 4. Inline passage toolbar when tapped
        let barSig = '';
        let canRead = false;
        let canPaint = false;
        const inTry = !!session.tryId;
        if (!inlineEditing && selected && !generating.active) {
            const rawMes = String(m.mes || '').trim();
            const isSayLine = !!m.is_user && matchSayLine(rawMes) !== null;
            canRead = rawMes.length > 0 && ((!m.is_user && !m.is_system && kind !== 'direction') || isSayLine);
            canPaint = !m.is_user && kind === 'narration';
            barSig = `${canRead ? 1 : 0}${canPaint ? 1 : 0}${isBookmarked ? 1 : 0}${inTry ? 1 : 0}`;
        }
        if (art._barSig !== barSig) {
            if (barSig) {
                const bar = document.createElement('div');
                bar.className = 'dep-passage-bar';
                bar.innerHTML = `
                    ${canRead ? '<button type="button" class="dep-chip dep-chip-accent" data-act="read">Read</button>' : ''}
                    ${canPaint ? '<button type="button" class="dep-chip" data-act="paint">Paint</button>' : ''}
                    <button type="button" class="dep-chip ${isBookmarked ? 'is-active' : ''}" data-act="bookmark">${isBookmarked ? 'Bookmarked *' : 'Bookmark'}</button>
                    <button type="button" class="dep-chip" data-act="edit">Edit</button>
                    ${inTry ? '' : '<button type="button" class="dep-chip dep-chip-try" data-act="try-here">Try from here</button>'}
                    ${inTry ? '' : '<button type="button" class="dep-chip" data-act="fork-here">Fork here</button>'}
                    <button type="button" class="dep-chip dep-chip-danger" data-act="delete">Delete</button>`;
                art._barEl = bar;
            } else {
                art._barEl = null;
            }
            art._barSig = barSig;
            slotsDirty = true;
        }

        if (slotsDirty) syncSlots(art);
    }

    function renderPassage(idx) {
        if (!listEl || !Number.isInteger(idx) || idx < 0) return render();
        const { session, generating } = store.state;
        const messages = store.getMessages();
        const m = messages[idx];
        const art = listEl.querySelector?.(`article.dep-passage[data-index="${idx}"]`);
        if (!m || m.is_system || !art || lastRenderedGen !== session.generation) return render();
        const meta = store.getMeta() || {};
        const bookmarkedSet = new Set((Array.isArray(meta.bookmarks) ? meta.bookmarks : []).map(b => b?.index));
        syncArticle(art, m, idx, { session, generating, messagesLen: messages.length, bookmarkedSet });
        updateLatestButton();
    }

    function render() {
        const { session, generating } = store.state;
        const messages = store.getMessages();
        const hasOpen = !!(session.avatar && session.file);
        const isEmpty = !hasOpen;

        if (emptyEl) emptyEl.hidden = !isEmpty;
        const appRoot = emptyEl?.closest?.('#app');
        if (appRoot) appRoot.dataset.empty = isEmpty ? '1' : '0';
        if (!listEl) return;
        if (!hasOpen) {
            stopLiveReveal();
            if (editorEl && !editorEl.hidden) closeEditor();
            lastRenderedGen = -1;
            branchDividerEl = null;
            missingReplyEl = null;
            emptyStoryCardEl = null;
            listEl.innerHTML = '';
            return;
        }

        // Story switch / Try discard: always wipe cleanly so zero DOM ever crosses sessions.
        if (lastRenderedGen !== session.generation) {
            stopLiveReveal();
            if (editorEl && !editorEl.hidden) closeEditor();
            speakingPassageIdx = null;
            branchDividerEl = null;
            missingReplyEl = null;
            emptyStoryCardEl = null;
            listEl.innerHTML = '';
            lastRenderedGen = session.generation;
        }

        if (!generating.active || generating.liveIndex !== liveRevealIndex) {
            stopLiveReveal();
        }

        // Index existing mounted <article> elements so unchanged passages & <img> nodes survive intact!
        const existing = new Map();
        for (const child of listEl.children) {
            if (child.tagName === 'ARTICLE' && child.dataset.index !== undefined) {
                existing.set(Number(child.dataset.index), child);
            }
        }

        const meta = store.getMeta() || {};
        const metaBookmarks = Array.isArray(meta.bookmarks) ? meta.bookmarks : [];
        const bookmarkedSet = new Set(metaBookmarks.map(b => b?.index));
        const forkOf = meta.forkOf;
        const branchAt = forkOf && Number.isInteger(forkOf.at) && forkOf.at >= 0 && forkOf.at < messages.length ? forkOf.at : -1;
        const branchLabel = branchAt >= 0
            ? (session.tryId ? 'Try branches here' : `Branched from ${forkOf.title || 'original'} here`)
            : '';

        let visiblePos = 0;
        let placedDivider = false;
        let lastNonSystemMsg = null;
        const articleCtx = { session, generating, messagesLen: messages.length, bookmarkedSet };
        messages.forEach((m, idx) => {
            if (!m || m.is_system) return;
            lastNonSystemMsg = m;

            let art = existing.get(idx);
            if (art) {
                existing.delete(idx);
            } else {
                art = document.createElement('article');
                art.className = 'dep-passage';
                art.dataset.index = String(idx);
            }
            syncArticle(art, m, idx, articleCtx);

            if (listEl.children[visiblePos] !== art) {
                listEl.insertBefore(art, listEl.children[visiblePos] || null);
            }
            visiblePos++;

            if (branchAt >= 0 && idx === branchAt) {
                if (!branchDividerEl) {
                    branchDividerEl = document.createElement('div');
                    branchDividerEl.className = 'dep-branch-divider';
                    branchDividerEl.setAttribute('role', 'separator');
                }
                branchDividerEl.classList.toggle('is-try', !!session.tryId);
                if (branchDividerEl.dataset.label !== branchLabel) {
                    branchDividerEl.dataset.label = branchLabel;
                    branchDividerEl.innerHTML = `<span class="dep-branch-label" title="${escapeHtml(branchLabel)}">${escapeHtml(branchLabel)}</span>`;
                }
                if (listEl.children[visiblePos] !== branchDividerEl) {
                    listEl.insertBefore(branchDividerEl, listEl.children[visiblePos] || null);
                }
                visiblePos++;
                placedDivider = true;
            }
        });

        if (!placedDivider && branchDividerEl) {
            branchDividerEl.remove();
            branchDividerEl = null;
        }
        const showMissingReply = Boolean(
            !generating.active
            && !generating.submitting
            && session.editingPassage === null
            && lastNonSystemMsg?.is_user
            && String(lastNonSystemMsg.mes || '').trim(),
        );
        if (showMissingReply) {
            if (!missingReplyEl) {
                missingReplyEl = document.createElement('div');
                missingReplyEl.className = 'dep-missing-reply';
                missingReplyEl.setAttribute('role', 'status');
                missingReplyEl.innerHTML = `
                    <span>No reply yet for your last turn.</span>
                    <button type="button" class="dep-chip dep-chip-accent" data-act="resume-reply">Get reply</button>`;
            }
            if (listEl.children[visiblePos] !== missingReplyEl) {
                listEl.insertBefore(missingReplyEl, listEl.children[visiblePos] || null);
            }
            visiblePos++;
        } else if (missingReplyEl) {
            missingReplyEl.remove();
            missingReplyEl = null;
        }
        const showEmptyStoryCard = Boolean(
            visiblePos === 0
            && !generating.active
            && !generating.submitting
            && session.editingPassage === null,
        );
        if (showEmptyStoryCard) {
            const st = store.state;
            const routing = st.models?.routing || null;
            const apiReady = Boolean(routing?.apiEnabled && routing.model);
            const hasEngine = !st.models?.checked || apiReady || Boolean(st.models?.list?.length || st.models?.current || st.models?.loadedName);
            const isAdmin = st.account?.isAdmin !== false;
            const sig = `${hasEngine ? 1 : 0}|${isAdmin ? 1 : 0}`;
            if (!emptyStoryCardEl) {
                emptyStoryCardEl = document.createElement('div');
                emptyStoryCardEl.className = 'dep-missing-reply';
                emptyStoryCardEl.setAttribute('role', 'status');
            }
            if (emptyStoryCardEl.dataset.sig !== sig) {
                emptyStoryCardEl.dataset.sig = sig;
                if (hasEngine) {
                    emptyStoryCardEl.innerHTML = `
                        <span>Your story is ready for its first passage.</span>
                        <div class="dep-row-wrap">
                            <button type="button" class="dep-chip" data-act="write-opening">Write the opening</button>
                            <button type="button" class="dep-chip dep-chip-accent" data-act="resume-reply">Let the narrator begin</button>
                        </div>`;
                } else {
                    emptyStoryCardEl.innerHTML = `
                        <span>${isAdmin ? 'Connect an AI to let the narrator open, or write the first passage yourself.' : 'Ask the host to finish setup, or write the first passage yourself.'}</span>
                        <div class="dep-row-wrap">
                            ${isAdmin ? '<button type="button" class="dep-chip dep-chip-accent" data-act="open-setup">Connect an AI</button>' : ''}
                            <button type="button" class="dep-chip" data-act="write-opening">Write the opening</button>
                        </div>`;
                }
            }
            if (listEl.children[visiblePos] !== emptyStoryCardEl) {
                listEl.insertBefore(emptyStoryCardEl, listEl.children[visiblePos] || null);
            }
            visiblePos++;
        } else if (emptyStoryCardEl) {
            emptyStoryCardEl.remove();
            emptyStoryCardEl = null;
        }
        for (const stale of existing.values()) stale.remove();
        while (listEl.children.length > visiblePos) listEl.lastElementChild.remove();
        syncEditor();
        updateLatestButton();
    }

    /** Append-only live update during SSE streaming — never recreates earlier spans. */
    function updateLiveText(text) {
        if (!liveReveal) return;
        liveReveal.update(text, false);
    }

    /** Smoothly finishes revealing the trailing sentence chunk (and lets its 550ms fade complete). */
    async function finishLiveReveal(finalText) {
        if (!liveReveal) return;
        await liveReveal.finish(finalText);
    }

    function scrollToPassage(idx) {
        if (!listEl) return false;
        const target = listEl.querySelector(`article.dep-passage[data-index="${idx}"]`);
        if (!target) return false;
        target.classList.remove('is-flash');
        void target.offsetWidth;
        target.classList.add('is-flash');
        target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        setTimeout(() => target.classList.remove('is-flash'), 1400);
        return true;
    }

    function setSpeakingPassage(idx) {
        const next = Number.isInteger(idx) && idx >= 0 ? idx : null;
        if (speakingPassageIdx === next) return;
        if (speakingPassageIdx !== null && listEl) {
            listEl.querySelector(`article.dep-passage[data-index="${speakingPassageIdx}"]`)?.classList.remove('is-speaking');
        }
        speakingPassageIdx = next;
        if (next !== null && listEl) {
            const art = listEl.querySelector(`article.dep-passage[data-index="${next}"]`);
            if (art) {
                art.classList.add('is-speaking');
                if (scrollEl && isNearBottom(140)) {
                    const sr = scrollEl.getBoundingClientRect();
                    const ar = art.getBoundingClientRect();
                    if (ar.bottom < sr.top + 20 || ar.top > sr.bottom - 20) {
                        art.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                    }
                }
            }
        }
    }

    store.subscribe?.((_, topic) => {
        if ((topic === 'models' || topic === 'account') && emptyStoryCardEl) {
            render();
        }
    });

    return { render, renderPassage, updateLiveText, finishLiveReveal, stopLiveReveal, scrollToBottom, isNearBottom, scrollToPassage, setSpeakingPassage, updateLatestButton, openEditor, closeEditor };
}
