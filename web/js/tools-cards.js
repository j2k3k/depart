/**
 * Story Tools — Tab 2: Cards (Story Cards + AI Writer + Portraits + Voices + Picture Cards).
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { CARD_TYPES, CARD_EXTRA_FIELDS, createDefaultCardEntry, nextCardUid } from '../../shared/lib/cards.js';
import { normalizeImageUrl } from './painter.js';
import { transactBookEntry, transactMeta } from './persistence.js';

const CARD_EXTRA_INPUT_IDS = {
    depart_fixed: '#cFixed',
    depart_looks: '#cLooks',
    depart_personality: '#cPersonality',
    depart_voice: '#cVoice',
    depart_context: '#cContext',
    depart_hidden: '#cHidden',
};

export function renderCardsTab(ctx) {
    const { bodyEl, store, toast, voices, painter, continuity, onSaveBook, onSaveMeta, onReloadExtraBooks, state } = ctx;
    const { session } = store.state;
    const gen = session.generation;
    const safeRerender = () => {
        if (store.isCurrent(gen) && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'cards') {
            renderCardsTab(ctx);
        }
    };
    const rerender = () => renderCardsTab(ctx);
    const clearCardEdit = ctx.clearCardEdit || (() => {
        state.editingCardUid = null;
        state.editingCardBook = '';
        state.editingDraft = null;
        state.draftNewEntry = null;
        state.aiDraftState = null;
    });

    function readCardFormValues(baseCard, uidOverride = null, bookName = '') {
        const uid = Number.isInteger(uidOverride) ? uidOverride : Number(state.editingCardUid);
        const targetBook = bookName || state.editingCardBook || '';
        const targetData = typeof store.getBookData === 'function' ? store.getBookData(targetBook) : session.bookData;
        const live = targetData?.entries?.[uid];
        const name = bodyEl.querySelector('#cName')?.value.trim() || baseCard.comment || 'Untitled';
        const keys = (bodyEl.querySelector('#cKeys')?.value || '').split(',').map(x => x.trim()).filter(Boolean);
        const extras = {};
        for (const field of CARD_EXTRA_FIELDS) {
            extras[field] = bodyEl.querySelector(CARD_EXTRA_INPUT_IDS[field])?.value ?? baseCard[field] ?? '';
        }
        return {
            ...baseCard,
            ...(live?.depart_speaker_id ? { depart_speaker_id: live.depart_speaker_id } : {}),
            ...(live?.depart_portrait ? { depart_portrait: live.depart_portrait } : {}),
            uid,
            comment: name,
            depart_type: bodyEl.querySelector('#cKind')?.value || baseCard.depart_type || 'character',
            key: keys.length ? keys : [name],
            content: bodyEl.querySelector('#cContent')?.value ?? baseCard.content ?? '',
            ...extras,
            constant: !!bodyEl.querySelector('#cConst')?.checked,
            disable: !!bodyEl.querySelector('#cDisable')?.checked,
        };
    }

    async function triggerCardAiDraft(card, mode = 'draft') {
        const targetUid = state.editingCardUid;
        if (targetUid === null) return;
        if (store.state.generating.active) {
            toast('Wait for the current turn to finish.', 'info');
            return;
        }
        const hasForm = Boolean(bodyEl.querySelector('#cName'));
        const current = hasForm ? readCardFormValues(card, targetUid) : card;
        if (hasForm) state.editingDraft = current;
        const depth = bodyEl.querySelector('#aiCardDepth')?.value || state.aiDraftState?.depth || 'standard';
        const instructions = bodyEl.querySelector('#aiCardGuide')?.value?.trim() ?? state.aiDraftState?.instructions ?? '';
        state.aiDraftState = { uid: targetUid, draft: null, busy: true, depth, instructions, mode };
        safeRerender();
        let draft = null;
        let draftErr = null;
        try {
            draft = await continuity.draftCardWithAi(current, hasForm ? { mode, depth, instructions } : { mode, depth });
        } catch (err) {
            draftErr = err;
        }
        if (!store.isCurrent(gen) || state.editingCardUid !== current.uid) return;
        if (store.state.ui.toolsOpen && store.state.ui.toolsTab === 'cards' && bodyEl.querySelector('#cName')) {
            state.editingDraft = readCardFormValues(current, targetUid);
        }
        const latestDepth = bodyEl.querySelector('#aiCardDepth')?.value || depth;
        const latestGuide = bodyEl.querySelector('#aiCardGuide')?.value?.trim() ?? instructions;
        if (draftErr) {
            state.aiDraftState = (!hasForm && mode === 'suggest')
                ? null
                : { uid: targetUid, draft: null, busy: false, depth: latestDepth, instructions: latestGuide, mode };
            toast(draftErr.message, 'error');
        } else {
            state.aiDraftState = { uid: targetUid, draft, busy: false, depth: latestDepth, instructions: latestGuide, mode };
        }
        safeRerender();
    }

    if (state.editingCardUid !== null) {
        state.redrawCardsList = null;
        const targetBook = state.editingCardBook || '';
        const isAttached = Boolean(targetBook && targetBook !== session.book);
        const readOnlyTry = isAttached && Boolean(session.tryId);
        const targetData = typeof store.getBookData === 'function' ? store.getBookData(targetBook) : session.bookData;
        const stored = targetData?.entries?.[state.editingCardUid];
        const baseCard = stored || (state.draftNewEntry?.uid === state.editingCardUid
            ? state.draftNewEntry
            : createDefaultCardEntry({ uid: state.editingCardUid }));
        let card = baseCard;
        if (state.editingDraft && state.editingDraft.uid === state.editingCardUid) {
            const { depart_portrait: _p, depart_speaker_id: _s, ...draftFields } = state.editingDraft;
            card = { ...baseCard, ...draftFields };
        }
        const portrait = painter?.getCardPortrait(card);
        const activeDraft = state.aiDraftState?.uid === state.editingCardUid ? state.aiDraftState : null;
        const hasSavedCard = !!stored;

        bodyEl.innerHTML = `
            <div class="dep-card-row">
                <div>
                    <strong>${card.comment ? escapeHtml(card.comment) : 'New Story Card'}</strong>
                    ${isAttached ? `<div class="dep-muted dep-text-2xs">Shared book: ${escapeHtml(targetBook)}</div>` : ''}
                </div>
                <button id="btnCardBack" type="button" class="dep-btn dep-btn-sm">Back</button>
            </div>
            ${readOnlyTry ? '<div class="dep-card dep-card-try"><div class="dep-muted">Shared Story Card books are read-only inside a Try so nothing touches disk.</div></div>' : ''}

            ${hasSavedCard ? `
            <div class="dep-card dep-card-compact">
                <div class="dep-card-portrait-row">
                    ${portrait?.url
                        ? `<img id="cardPortraitImg" class="dep-portrait-thumb" src="${escapeHtml(normalizeImageUrl(portrait.url))}" alt="Portrait" />`
                        : '<div class="dep-portrait-thumb dep-portrait-empty">No photo</div>'}
                    <div class="dep-flex-1 dep-stack-sm">
                        <div class="dep-muted">Character portrait (used as visual reference in scenes)</div>
                        <div class="dep-row-wrap">
                            <button id="btnPaintPortrait" type="button" class="dep-chip dep-chip-accent" data-paint-action="portrait" data-idle-label="${portrait?.url ? 'Repaint portrait' : 'Paint portrait'}"${readOnlyTry ? ' data-locked="1"' : ''}${store.state.painting ? ' data-busy="1"' : ''} ${readOnlyTry || store.state.painting ? 'disabled' : ''}>${store.state.painting ? 'Painting…' : (portrait?.url ? 'Repaint portrait' : 'Paint portrait')}</button>
                        </div>
                    </div>
                </div>
            </div>` : ''}

            ${!readOnlyTry ? `
            <details class="dep-studio-box" ${activeDraft ? 'open' : ''}>
                <summary>AI Story Card Writer &amp; Refresh</summary>
                <div class="dep-studio-inner">
                    <div class="dep-row-wrap dep-items-center">
                        <select id="aiCardDepth" class="dep-select-mini" aria-label="Draft depth">
                            <option value="brief" ${(activeDraft?.depth || 'standard') === 'brief' ? 'selected' : ''}>Brief</option>
                            <option value="standard" ${(activeDraft?.depth || 'standard') === 'standard' ? 'selected' : ''}>Balanced</option>
                            <option value="detailed" ${(activeDraft?.depth || 'standard') === 'detailed' ? 'selected' : ''}>Detailed</option>
                        </select>
                        <button id="btnAiDraft" type="button" class="dep-chip dep-chip-accent" ${activeDraft?.busy ? 'data-busy="1" ' : ''}${activeDraft?.busy || store.state.generating.active ? 'disabled' : ''}>${activeDraft?.busy ? 'Drafting…' : 'Draft from story'}</button>
                        ${card.content ? `<button id="btnAiRefresh" type="button" class="dep-chip" ${activeDraft?.busy ? 'data-busy="1" ' : ''}${activeDraft?.busy || store.state.generating.active ? 'disabled' : ''}>Refresh card</button>` : ''}
                    </div>
                    <input id="aiCardGuide" class="dep-input" placeholder="Optional focus or guidance (e.g. relationships, secrets)" value="${escapeHtml(activeDraft?.instructions || '')}" />
                    ${activeDraft?.draft ? `
                        <div class="dep-ai-preview">
                            <strong>AI Draft Preview</strong>
                            <div>${escapeHtml(activeDraft.draft.content || '')}</div>
                            ${activeDraft.draft.depart_context ? `<div class="dep-muted"><strong>Notes:</strong> ${escapeHtml(activeDraft.draft.depart_context)}</div>` : ''}
                            ${activeDraft.draft.depart_looks ? `<div class="dep-muted"><strong>Looks:</strong> ${escapeHtml(activeDraft.draft.depart_looks)}</div>` : ''}
                            ${activeDraft.draft.depart_voice ? `<div class="dep-muted"><strong>Talk:</strong> ${escapeHtml(activeDraft.draft.depart_voice)}</div>` : ''}
                            ${activeDraft.draft.depart_personality ? `<div class="dep-muted"><strong>Personality:</strong> ${escapeHtml(activeDraft.draft.depart_personality)}</div>` : ''}
                            <div class="dep-row-wrap">
                                <button id="btnDraftAccept" type="button" class="dep-btn dep-btn-sm dep-btn-primary">Accept</button>
                                <button id="btnDraftAgain" type="button" class="dep-btn dep-btn-sm" ${activeDraft?.busy ? 'data-busy="1" ' : ''}${activeDraft?.busy || store.state.generating.active ? 'disabled' : ''}>Try again</button>
                                <button id="btnDraftDiscard" type="button" class="dep-btn dep-btn-sm">Discard</button>
                            </div>
                        </div>` : ''}
                </div>
            </details>` : ''}

            <fieldset class="dep-stack-sm" style="border:0;padding:0;margin:0;min-width:0;" ${readOnlyTry ? 'disabled' : ''}>
            <div class="dep-field">
                <label for="cName">Name</label>
                <input id="cName" class="dep-input" value="${escapeHtml(card.comment || '')}" />
            </div>
            <div class="dep-field">
                <label for="cKind">Kind</label>
                <select id="cKind" class="dep-select">
                    ${CARD_TYPES.map(k => `<option value="${k}" ${card.depart_type === k ? 'selected' : ''}>${k}</option>`).join('')}
                </select>
            </div>
            <div class="dep-field">
                <label for="cKeys">Triggers (comma-separated)</label>
                <input id="cKeys" class="dep-input" value="${escapeHtml((card.key || []).join(', '))}" />
            </div>
            <div class="dep-field">
                <label for="cContent">Core description</label>
                <textarea id="cContent" class="dep-input" rows="4">${escapeHtml(card.content || '')}</textarea>
            </div>
            <div class="dep-field">
                <label for="cFixed">Fixed facts</label>
                <textarea id="cFixed" class="dep-input" rows="2">${escapeHtml(card.depart_fixed || '')}</textarea>
            </div>
            <div class="dep-field">
                <label for="cLooks">Appearance (used in story &amp; pictures)</label>
                <textarea id="cLooks" class="dep-input" rows="2">${escapeHtml(card.depart_looks || '')}</textarea>
            </div>
            <div class="dep-field">
                <label for="cPersonality">Personality &amp; motives</label>
                <input id="cPersonality" class="dep-input" value="${escapeHtml(card.depart_personality || '')}" />
            </div>
            <div class="dep-field">
                <label for="cVoice">How they talk</label>
                <input id="cVoice" class="dep-input" value="${escapeHtml(card.depart_voice || '')}" />
            </div>
            <div id="cardVoiceSlot"></div>
            <div class="dep-field">
                <label for="cContext">Scene notes (one bullet per line)</label>
                <textarea id="cContext" class="dep-input" rows="2">${escapeHtml(card.depart_context || '')}</textarea>
            </div>
            <div class="dep-field">
                <label for="cHidden">Hidden from AI (author notes)</label>
                <textarea id="cHidden" class="dep-input" rows="2">${escapeHtml(card.depart_hidden || '')}</textarea>
            </div>
            <label class="dep-toggle-row"><span>Always included</span><input id="cConst" type="checkbox" ${card.constant ? 'checked' : ''} /></label>
            <label class="dep-toggle-row"><span>Disabled</span><input id="cDisable" type="checkbox" ${card.disable ? 'checked' : ''} /></label>
            </fieldset>
            <div class="dep-row-between">
                <button id="btnCardDel" type="button" class="dep-btn dep-btn-danger" ${readOnlyTry ? 'disabled' : ''}>Delete</button>
                <button id="btnCardSave" type="button" class="dep-btn dep-btn-primary" ${readOnlyTry ? 'disabled' : ''}>Save card</button>
            </div>`;

        // Mount Speaking Voice Studio for saved character cards
        if (hasSavedCard && !readOnlyTry && card.depart_type === 'character' && card.comment?.trim() && voices) {
            const voiceSlot = bodyEl.querySelector('#cardVoiceSlot');
            voices.mountCardEditor(voiceSlot, targetBook || session.book, card);
            if (state.focusVoiceEditor) {
                state.focusVoiceEditor = false;
                const voiceDetails = voiceSlot?.querySelector('details');
                if (voiceDetails) {
                    voiceDetails.open = true;
                    voiceDetails.scrollIntoView?.({ block: 'nearest' });
                }
            }
        }

        bodyEl.querySelector('#cardPortraitImg')?.addEventListener('click', () => {
            if (portrait?.url) painter?.openLightbox([{ url: portrait.url, title: `${card.comment} portrait` }], 0);
        });
        bodyEl.querySelector('#btnPaintPortrait')?.addEventListener('click', async () => {
            if (readOnlyTry || store.state.painting) return;
            const targetUid = state.editingCardUid;
            if (targetUid === null) return;
            const prevDraft = state.editingDraft;
            const nextEntry = readCardFormValues(card, targetUid, targetBook);
            const paintBtn = bodyEl.querySelector('#btnPaintPortrait');
            if (paintBtn) { paintBtn.disabled = true; paintBtn.dataset.busy = '1'; paintBtn.textContent = 'Painting…'; }
            const out = await transactBookEntry(store, onSaveBook, targetUid, (entries) => {
                entries[targetUid] = nextEntry;
                state.editingDraft = null;
            }, {
                bookName: targetBook,
                toast,
                errorMessage: 'Could not save Story Card',
                onRollback: () => { state.editingDraft = prevDraft; },
            });
            if (out.status !== 'saved') {
                if (paintBtn && !store.state.painting) {
                    paintBtn.disabled = readOnlyTry;
                    delete paintBtn.dataset.busy;
                    paintBtn.textContent = paintBtn.dataset.idleLabel || 'Paint portrait';
                }
                if (out.status === 'conflicted') safeRerender();
                return;
            }
            if (!store.isCurrent(gen)) return;
            await painter?.paintPortrait(targetUid, () => safeRerender(), { bookName: targetBook });
            if (paintBtn?.isConnected && !store.state.painting) {
                paintBtn.disabled = readOnlyTry;
                delete paintBtn.dataset.busy;
                paintBtn.textContent = paintBtn.dataset.idleLabel || 'Paint portrait';
            }
        });
        bodyEl.querySelector('#btnAiDraft')?.addEventListener('click', () => triggerCardAiDraft(card, 'draft'));
        bodyEl.querySelector('#btnAiRefresh')?.addEventListener('click', () => triggerCardAiDraft(card, 'refresh'));
        bodyEl.querySelector('#btnDraftAccept')?.addEventListener('click', () => {
            const d = activeDraft?.draft;
            if (!d) return;
            const next = readCardFormValues(card);
            for (const k of ['content', 'depart_context', 'depart_type', 'depart_looks', 'depart_voice', 'depart_personality']) {
                if (d[k]) next[k] = d[k];
            }
            state.editingDraft = next;
            state.aiDraftState = null;
            toast('Draft applied — tap Save card to keep', 'ok');
            rerender();
        });
        bodyEl.querySelector('#btnDraftAgain')?.addEventListener('click', () => triggerCardAiDraft(card, activeDraft?.mode || 'draft'));
        bodyEl.querySelector('#btnDraftDiscard')?.addEventListener('click', () => {
            state.editingDraft = readCardFormValues(card);
            state.aiDraftState = null;
            rerender();
        });

        const captureCardDraft = () => { state.editingDraft = readCardFormValues(card); };
        bodyEl.querySelectorAll('#cName, #cKind, #cKeys, #cContent, #cFixed, #cLooks, #cPersonality, #cVoice, #cContext, #cHidden, #cConst, #cDisable').forEach(el => {
            el.addEventListener('input', captureCardDraft);
            el.addEventListener('change', captureCardDraft);
        });
        bodyEl.querySelector('#btnCardBack').addEventListener('click', () => {
            clearCardEdit();
            rerender();
        });
        const delBtn = bodyEl.querySelector('#btnCardDel');
        delBtn.addEventListener('click', async () => {
            if (readOnlyTry) return;
            const targetUid = state.editingCardUid;
            if (targetUid === null || delBtn.disabled) return;
            if (!globalThis.confirm?.('Delete this Story Card?')) return;
            const curData = typeof store.getBookData === 'function' ? store.getBookData(targetBook) : session.bookData;
            const oldSpeakerId = curData?.entries?.[targetUid]?.depart_speaker_id;
            delBtn.disabled = true;
            const bookOut = await transactBookEntry(store, onSaveBook, targetUid, (entries) => {
                delete entries[targetUid];
            }, { bookName: targetBook, toast, errorMessage: 'Could not delete Story Card' });
            if (bookOut.status !== 'saved') {
                delBtn.disabled = false;
                if (bookOut.status === 'conflicted') safeRerender();
                return;
            }
            clearCardEdit();
            if (oldSpeakerId) voices?.pruneCard(oldSpeakerId, targetBook);
            safeRerender();
        });
        const saveBtn = bodyEl.querySelector('#btnCardSave');
        saveBtn.addEventListener('click', async () => {
            if (readOnlyTry) return;
            const targetUid = state.editingCardUid;
            if (targetUid === null || !Number.isInteger(Number(targetUid)) || saveBtn.disabled) return;
            const nextEntry = readCardFormValues(card, Number(targetUid), targetBook);
            saveBtn.disabled = true;
            const out = await transactBookEntry(store, onSaveBook, targetUid, (entries) => {
                entries[targetUid] = nextEntry;
            }, { bookName: targetBook, toast, errorMessage: 'Could not save Story Card' });
            if (out.status !== 'saved') {
                saveBtn.disabled = false;
                if (out.status === 'conflicted') {
                    state.editingDraft = null;
                    state.draftNewEntry = null;
                    state.aiDraftState = null;
                    const refreshedData = typeof store.getBookData === 'function' ? store.getBookData(targetBook) : session.bookData;
                    if (!refreshedData?.entries?.[targetUid]) {
                        state.editingCardUid = null;
                        state.editingCardBook = '';
                    }
                    safeRerender();
                }
                return;
            }
            clearCardEdit();
            toast('Story Card saved', 'ok');
            safeRerender();
        });
        return;
    }

    const suggested = continuity ? continuity.getSuggestedCards(6) : [];
    const meta = session.lines.length ? store.getMeta() : {};
    const attachedBooks = Array.isArray(meta.extraBooks) ? meta.extraBooks.filter(Boolean) : [];
    const availableShared = (store.state.availableBooks || [])
        .filter(n => n && n !== session.book && !n.startsWith('Chat Book ') && !attachedBooks.includes(n));

    bodyEl.innerHTML = `
        <div class="dep-row dep-items-center">
            <input id="cardSearch" class="dep-input dep-flex-1 dep-minw-0" type="search" placeholder="Search Story Cards…" value="${escapeHtml(state.cardFilter)}" />
            <button id="btnAddCard" type="button" class="dep-btn dep-btn-primary dep-btn-sm dep-no-shrink">+ Card</button>
        </div>

        ${suggested.length ? `
        <div class="dep-card dep-card-compact">
            <strong>Suggested from this story</strong>
            <div class="dep-row-wrap">
                ${suggested.map(s => `
                    <span class="dep-sug-pair">
                        <button type="button" class="dep-chip dep-chip-accent" data-sug-draft="${escapeHtml(s.name)}" ${store.state.generating.active ? 'disabled' : ''}>+ ${escapeHtml(s.name)} (${s.count})</button>
                        <button type="button" class="dep-chip" data-sug-dismiss="${escapeHtml(s.name)}" aria-label="Dismiss ${escapeHtml(s.name)}">&times;</button>
                    </span>`).join('')}
            </div>
        </div>` : ''}

        <div id="storyCardsList" class="dep-stack-sm"></div>

        ${!session.tryId && (attachedBooks.length || availableShared.length) ? `
        <div class="dep-card dep-card-compact">
            <strong>Shared Lore Books</strong>
            <div class="dep-muted dep-text-xs">Attach reusable Story Card books to this story only (never leaks into other stories).</div>
            ${attachedBooks.length ? `<div class="dep-row-wrap dep-mt-sm">
                ${attachedBooks.map(bn => `
                    <span class="dep-chip is-active">${escapeHtml(bn)}
                        <button type="button" class="dep-chip-x" data-detach-book="${escapeHtml(bn)}" aria-label="Detach ${escapeHtml(bn)}">&times;</button>
                    </span>`).join('')}
            </div>` : ''}
            ${availableShared.length ? `
            <div class="dep-row dep-items-center dep-mt-sm">
                <select id="attachBookSelect" class="dep-select dep-flex-1 dep-minw-0">
                    <option value="">Attach a shared book…</option>
                    ${availableShared.map(bn => `<option value="${escapeHtml(bn)}">${escapeHtml(bn)}</option>`).join('')}
                </select>
                <button id="btnAttachBook" type="button" class="dep-chip dep-chip-accent dep-no-shrink">Attach</button>
            </div>` : ''}
        </div>` : ''}

        <div id="recentVoicesSlot"></div>
        <div id="pictureCardsSlot"></div>`;

    const cardsListEl = bodyEl.querySelector('#storyCardsList');
    function drawCardsList() {
        const curRows = typeof store.getAllBookEntries === 'function'
            ? store.getAllBookEntries()
            : Object.values(session.bookData?.entries || {}).map(entry => ({ book: '', isPrimary: true, entry }));
        const qNow = state.cardFilter.trim().toLowerCase();
        const list = curRows.filter(({ entry: e, book }) =>
            !qNow || String(e.comment || '').toLowerCase().includes(qNow)
            || String(e.content || '').toLowerCase().includes(qNow)
            || String(book || '').toLowerCase().includes(qNow)
            || (e.key || []).some(k => String(k).toLowerCase().includes(qNow)),
        ).sort((a, b) => String(a.entry.comment || '').localeCompare(String(b.entry.comment || '')));
        cardsListEl.innerHTML = list.length ? list.map(({ entry: e, book }) => {
            const port = painter?.getCardPortrait(e);
            const tag = e.disable ? 'Off' : (e.constant ? 'Always' : (e.depart_type || 'card'));
            return `
            <div class="dep-card dep-clickable" data-edit-card="${escapeHtml(String(e.uid))}" data-edit-book="${escapeHtml(book || '')}">
                <div class="dep-card-row">
                    <div class="dep-row-media">
                        ${port?.url ? `<img class="dep-portrait-mini" src="${escapeHtml(normalizeImageUrl(port.url))}" alt="" loading="lazy" />` : ''}
                        <div class="dep-minw-0">
                            <strong>${escapeHtml(e.comment || 'Untitled')}</strong>
                            ${book ? `<div class="dep-muted dep-text-2xs">${escapeHtml(book)}</div>` : ''}
                        </div>
                    </div>
                    <span class="dep-chip dep-chip-xs">${escapeHtml(tag)}</span>
                </div>
                <div class="dep-muted">${escapeHtml(String(e.content || '').slice(0, 120))}</div>
            </div>`;
        }).join('') : `<div class="dep-muted dep-center-pad">${qNow ? 'No matching Story Cards.' : 'No Story Cards yet.'}</div>`;
        cardsListEl.querySelectorAll('[data-edit-card]').forEach(el => {
            el.addEventListener('click', () => {
                clearCardEdit();
                state.editingCardUid = Number(el.dataset.editCard);
                state.editingCardBook = el.dataset.editBook || '';
                rerender();
            });
        });
    }
    state.redrawCardsList = drawCardsList;
    drawCardsList();

    bodyEl.querySelector('#btnAttachBook')?.addEventListener('click', async () => {
        const chosen = bodyEl.querySelector('#attachBookSelect')?.value?.trim() || '';
        if (!chosen) return;
        const out = await transactMeta(store, onSaveMeta, (curMeta) => {
            const cur = Array.isArray(curMeta.extraBooks) ? curMeta.extraBooks.filter(Boolean) : [];
            if (cur.includes(chosen)) return false;
            curMeta.extraBooks = [...cur, chosen];
        }, { toast, errorMessage: 'Could not attach book' });
        if (out.status === 'saved') {
            await onReloadExtraBooks?.();
            toast(`Attached "${chosen}"`, 'ok');
            safeRerender();
        }
    });
    bodyEl.querySelectorAll('[data-detach-book]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const target = btn.dataset.detachBook;
            if (!target) return;
            const out = await transactMeta(store, onSaveMeta, (curMeta) => {
                const cur = Array.isArray(curMeta.extraBooks) ? curMeta.extraBooks.filter(Boolean) : [];
                const next = cur.filter(b => b !== target);
                if (next.length) curMeta.extraBooks = next;
                else delete curMeta.extraBooks;
            }, { toast, errorMessage: 'Could not detach book' });
            if (out.status === 'saved') {
                await onReloadExtraBooks?.();
                toast(`Detached "${target}"`, 'info');
                safeRerender();
            }
        });
    });

    bodyEl.querySelector('#cardSearch').addEventListener('input', (e) => {
        state.cardFilter = e.target.value;
        drawCardsList();
    });
    bodyEl.querySelector('#btnAddCard').addEventListener('click', () => {
        clearCardEdit();
        state.editingCardUid = nextCardUid(session.bookData?.entries);
        rerender();
    });
    bodyEl.querySelectorAll('[data-sug-dismiss]').forEach(btn => {
        btn.addEventListener('click', async () => {
            await continuity?.dismissSuggestion(btn.dataset.sugDismiss);
            safeRerender();
        });
    });
    bodyEl.querySelectorAll('[data-sug-draft]').forEach(btn => {
        btn.addEventListener('click', async () => {
            if (store.state.generating.active) {
                toast('Wait for the current turn to finish.', 'info');
                return;
            }
            const entry = continuity.createEntryForSuggestion(btn.dataset.sugDraft);
            clearCardEdit();
            state.draftNewEntry = entry;
            state.editingCardUid = entry.uid;
            await triggerCardAiDraft(entry, 'suggest');
        });
    });

    // Mount Recent Voices & Picture Cards studios
    const recentHost = bodyEl.querySelector('#recentVoicesSlot');
    voices?.mountRecent(recentHost);
    if (state.focusRecentVoices) {
        state.focusRecentVoices = false;
        const recentDetails = recentHost?.querySelector('details');
        if (recentDetails) {
            recentDetails.open = true;
            recentDetails.scrollIntoView?.({ block: 'nearest' });
        }
    }
    painter?.renderPictureCardsSection(bodyEl.querySelector('#pictureCardsSlot'));
}
