/**
 * Story Tools — Tab 2: Cards (Story Cards + AI Writer + Portraits + Voices + Picture Cards).
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { CARD_TYPES, CARD_EXTRA_FIELDS, CARD_CAST_FIELDS, createDefaultCardEntry, nextCardUid, sanitizeCardCastFields } from '../../shared/lib/cards.js';
import { CHARACTER_SCALES } from '../../shared/lib/pictures.js';
import { describeRefOffReason, normalizeImageUrl } from './painter.js';
import {
    expressionSheetModel,
    renderExpressionBox,
    mountExpressionBox,
    readExpressionFields,
    openPortraitStudio,
    NON_REF_COPY,
    TRY_COPY,
    NO_BASE_COPY,
} from './portrait-studio.js';
import { transactBookEntry, transactMeta } from './persistence.js';

const CARD_EXTRA_INPUT_IDS = {
    depart_fixed: '#cFixed',
    depart_looks: '#cLooks',
    depart_personality: '#cPersonality',
    depart_voice: '#cVoice',
    depart_context: '#cContext',
    depart_hidden: '#cHidden',
};

const canonicalJson = (obj) => JSON.stringify(obj, (_, v) => (
    v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
        : v
));

export function clearCardEditState(state, { bodyEl = null, painter = null, voices = null } = {}) {
    const prevBook = state.editingCardBook;
    const prevUid = state.editingCardUid;
    bodyEl?.querySelectorAll?.('.dep-contact-tile.is-new img').forEach(img => img.removeAttribute('src'));
    state.editingCardUid = null;
    state.editingCardBook = '';
    state.editingDraft = null;
    state.draftNewEntry = null;
    state.aiDraftState = null;
    state.cardExprOpen = false;
    state.cardExprSel = '';
    state.showScaleNote = false;
    if (prevUid !== null) {
        painter?.discardStagedForCard?.(prevBook, prevUid);
        voices?.discardStagedForCard?.();
    }
}

export function renderCardsTab(ctx) {
    ctx.syncRenderKey?.('cards');
    const { bodyEl, store, toast, openModal, voices, painter, continuity, onSaveBook, onSaveMeta, onReloadExtraBooks, state } = ctx;
    const { session } = store.state;
    const gen = session.generation;
    const safeRerender = () => {
        if (store.isCurrent(gen) && store.state.ui.toolsOpen && store.state.ui.toolsTab === 'cards') {
            renderCardsTab(ctx);
        }
    };
    const rerender = () => renderCardsTab(ctx);
    const clearCardEdit = ctx.clearCardEdit || (() => clearCardEditState(state, { bodyEl, painter, voices }));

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
        const scaleChips = Array.from(bodyEl.querySelectorAll?.('[data-card-scale]') || []);
        const activeScaleEl = scaleChips.find(el => el.classList?.contains?.('is-active'));
        const scaleNoteEl = bodyEl.querySelector('#cScaleNote');
        const exprFields = readExpressionFields(bodyEl);
        const deliveryMoodInputs = Array.from(bodyEl.querySelectorAll?.('[data-delivery-mood-words]') || []);
        const deliveryMoodWords = deliveryMoodInputs.length
            ? Object.fromEntries(deliveryMoodInputs
                .map(el => [el.dataset?.deliveryMoodWords || '', String(el.value || '').trim()])
                .filter(([k, v]) => k && v))
            : baseCard.depart_delivery_mood_words;
        const castFields = sanitizeCardCastFields({
            depart_scale: scaleChips.length ? (activeScaleEl?.dataset?.cardScale || '') : baseCard.depart_scale,
            depart_scale_note: (scaleChips.length && scaleNoteEl && typeof scaleNoteEl.value === 'string')
                ? scaleNoteEl.value
                : baseCard.depart_scale_note,
            depart_expression_cues: Object.hasOwn(exprFields, 'depart_expression_cues')
                ? exprFields.depart_expression_cues
                : baseCard.depart_expression_cues,
            depart_mood_words: Object.hasOwn(exprFields, 'depart_mood_words')
                ? exprFields.depart_mood_words
                : baseCard.depart_mood_words,
            depart_delivery_mood_words: deliveryMoodWords,
        });
        const baseClean = { ...baseCard };
        for (const f of CARD_CAST_FIELDS) delete baseClean[f];
        delete baseClean.depart_speaker_id;
        delete baseClean.depart_portrait;
        delete baseClean.depart_pose_portraits;
        const mediaSource = live || baseCard;
        return {
            ...baseClean,
            ...(mediaSource?.depart_speaker_id ? { depart_speaker_id: mediaSource.depart_speaker_id } : {}),
            ...(mediaSource?.depart_portrait ? { depart_portrait: mediaSource.depart_portrait } : {}),
            ...(mediaSource?.depart_pose_portraits ? { depart_pose_portraits: mediaSource.depart_pose_portraits } : {}),
            uid,
            comment: name,
            depart_type: bodyEl.querySelector('#cKind')?.value || baseCard.depart_type || 'character',
            key: keys.length ? keys : [name],
            content: bodyEl.querySelector('#cContent')?.value ?? baseCard.content ?? '',
            ...extras,
            ...castFields,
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
            const { depart_portrait: _p, depart_pose_portraits: _pp, depart_speaker_id: _s, ...draftFields } = state.editingDraft;
            card = { ...baseCard, ...draftFields };
        }
        const editingUid = state.editingCardUid;
        const hasSavedCard = !!stored;
        const portrait = painter?.getCardPortrait(card);
        const portraitUrl = normalizeImageUrl(portrait?.url);
        const posePortraits = painter?.getCardPosePortraits?.(card) || {};
        const stagedPoses = painter?.getStagedPoses?.(targetBook, state.editingCardUid) || {};
        const busyPoseKeys = painter?.busyPoseKeys?.(targetBook, state.editingCardUid) || [];
        const exprSlots = painter?.getExpressionSlots?.() || [];
        const poseCount = Object.keys(posePortraits).length;
        const isTry = Boolean(session.tryId);
        const refState = painter?.portraitRefState?.() || { offline: false, refsEnabled: true, offReason: '' };
        const painterOffline = Boolean(refState.offline);
        const paintBaseLocked = Boolean(readOnlyTry || painterOffline);
        const canUseRefs = Boolean(!painterOffline && !isTry && !readOnlyTry && refState.refsEnabled);
        const allEntries = typeof store.getAllBookEntries === 'function'
            ? store.getAllBookEntries()
            : Object.values(session.bookData?.entries || {}).map(entry => ({ book: '', entry }));
        const hasOtherPortrait = allEntries.some(r =>
            r.entry && !r.entry.disable && r.entry.depart_type !== 'location'
            && !(Number(r.entry.uid) === Number(state.editingCardUid) && (r.book || '') === targetBook)
            && Boolean(painter?.getCardPortrait?.(r.entry)?.url),
        );
        const showExpressions = hasSavedCard && (card.depart_type === 'character' || poseCount > 0 || Object.keys(stagedPoses).length > 0);
        const exprModel = showExpressions && exprSlots.length
            ? expressionSheetModel({ slots: exprSlots, posePortraits, staged: stagedPoses, busyKeys: busyPoseKeys })
            : null;
        const refReasonCopy = describeRefOffReason(refState.offReason, NON_REF_COPY);
        const exprBlockedReason = painterOffline
            ? "Picture painting isn't set up."
            : (isTry ? TRY_COPY : (!portrait?.url ? NO_BASE_COPY : (!refState.refsEnabled ? refReasonCopy : '')));
        const hideDupNonRef = Boolean(exprModel && state.cardExprOpen && portrait?.url && !painterOffline && !isTry && !refState.refsEnabled);
        const portraitStatusHtml = painterOffline
            ? '<div class="dep-muted dep-text-xs">Picture painting isn\'t set up. <a class="dep-inline-link" href="/help#painting">Set up painting</a></div>'
            : (isTry
                ? `<div class="dep-muted dep-text-xs">${escapeHtml(TRY_COPY)}</div>`
                : (!refState.refsEnabled ? `<div class="dep-muted dep-text-xs" data-portrait-ref-notice="1"${hideDupNonRef ? ' hidden' : ''}>${escapeHtml(refReasonCopy)}</div>` : ''));
        const refDisabledTitle = (!canUseRefs && !painterOffline && !isTry && !readOnlyTry)
            ? ` title="${escapeHtml(refReasonCopy)}"`
            : '';
        const showSize = card.depart_type === 'character' || Boolean(card.depart_scale || card.depart_scale_note);
        const showScaleNote = Boolean(state.showScaleNote || card.depart_scale_note);
        const activeDraft = state.aiDraftState?.uid === state.editingCardUid ? state.aiDraftState : null;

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
                    ${portraitUrl
                        ? `<img id="cardPortraitImg" class="dep-portrait-thumb" src="${escapeHtml(portraitUrl)}" alt="Portrait" />`
                        : '<div class="dep-portrait-thumb dep-portrait-empty">No photo</div>'}
                    <div class="dep-flex-1 dep-stack-sm">
                        <div class="dep-muted">Character portrait (used as visual reference in scenes) <small><a class="dep-inline-link" href="/guide#cast-portraits" target="_blank" rel="noopener">Learn more</a></small></div>
                        ${portraitStatusHtml}
                        <div class="dep-row-wrap">
                            <button id="btnPaintPortrait" type="button" class="dep-chip dep-chip-accent" data-paint-action="portrait" data-idle-label="${portrait?.url ? 'Repaint portrait' : 'Paint portrait'}"${paintBaseLocked ? ' data-locked="1"' : ''}${store.state.painting ? ' data-busy="1"' : ''} ${paintBaseLocked || store.state.painting ? 'disabled' : ''}>${store.state.painting ? 'Painting…' : (portrait?.url ? 'Repaint portrait' : 'Paint portrait')}</button>
                            ${portrait?.url
                                ? `<button id="btnTweakPortrait" type="button" class="dep-chip" data-paint-action="tweak" data-idle-label="Tweak…"${!canUseRefs ? ' data-locked="1"' : ''}${store.state.painting ? ' data-busy="1"' : ''}${refDisabledTitle} ${!canUseRefs || store.state.painting ? 'disabled' : ''}>${store.state.painting ? 'Painting…' : 'Tweak…'}</button>`
                                : (hasOtherPortrait ? `<button id="btnMatchPortrait" type="button" class="dep-chip" data-paint-action="derive" data-idle-label="Match another character…"${!canUseRefs ? ' data-locked="1"' : ''}${store.state.painting ? ' data-busy="1"' : ''}${refDisabledTitle} ${!canUseRefs || store.state.painting ? 'disabled' : ''}>${store.state.painting ? 'Painting…' : 'Match another character…'}</button>` : '')}
                            <button id="btnUploadPortrait" type="button" class="dep-chip" ${readOnlyTry || isTry ? 'disabled title="Exit Try to upload saved portrait photos"' : ''}>Upload photo</button>
                            ${portrait?.url && !readOnlyTry ? '<button id="btnRemovePortrait" type="button" class="dep-chip dep-chip-danger">Remove</button>' : ''}
                            <input id="cardPortraitFile" type="file" accept="image/png,image/jpeg,image/webp" hidden />
                        </div>
                    </div>
                </div>
            </div>` : ''}

            ${exprModel ? String(renderExpressionBox({
                card,
                slots: exprSlots,
                model: exprModel,
                open: state.cardExprOpen,
                sheetOpts: {
                    selectedKey: state.cardExprSel,
                    blockedReason: exprBlockedReason,
                    painting: Boolean(store.state.painting),
                    isTry,
                    readOnly: readOnlyTry,
                },
            })) : ''}

            <div id="cardVoiceSlot"></div>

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
            ${showSize ? `
            <div class="dep-field" id="cSizeField">
                <div class="dep-row dep-items-center">
                    <label id="cSizeLbl">Size</label>
                    <small><a class="dep-inline-link" href="/guide#character-size" target="_blank" rel="noopener" aria-label="Learn about character size">?</a></small>
                </div>
                <div class="dep-row-wrap dep-items-center dep-size-chips" role="radiogroup" aria-labelledby="cSizeLbl">
                    ${Object.values(CHARACTER_SCALES).map(sc => `<button type="button" class="dep-chip${card.depart_scale === sc.id ? ' is-active' : ''}" role="radio" aria-checked="${card.depart_scale === sc.id ? 'true' : 'false'}" data-card-scale="${sc.id}">${escapeHtml(sc.label)}</button>`).join('')}
                    ${!showScaleNote ? '<button type="button" id="btnAddScaleNote" class="dep-link-btn">+ compared to…</button>' : ''}
                </div>
                ${showScaleNote ? `
                <div class="dep-field">
                    <label for="cScaleNote">Compared to (optional)</label>
                    <input id="cScaleNote" class="dep-input" maxlength="120" placeholder="e.g. comes up to Mira's knee" value="${escapeHtml(card.depart_scale_note || '')}" />
                </div>` : ''}
            </div>` : ''}
            <div class="dep-field">
                <label for="cPersonality">Personality &amp; motives</label>
                <input id="cPersonality" class="dep-input" value="${escapeHtml(card.depart_personality || '')}" />
            </div>
            <div class="dep-field">
                <label for="cVoice">How they talk</label>
                <input id="cVoice" class="dep-input" value="${escapeHtml(card.depart_voice || '')}" />
            </div>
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
                voiceSlot?.scrollIntoView?.({ block: 'nearest' });
            }
        }

        const openCardPortraitLightbox = (startUrl) => {
            const gallery = [
                ...(portrait?.url ? [{ url: portrait.url, title: `${card.comment} portrait` }] : []),
                ...exprSlots
                    .map(s => ({ slot: s, url: stagedPoses[s.key]?.url || posePortraits[s.key]?.url || '' }))
                    .filter(x => x.url)
                    .map(x => ({ url: x.url, title: `${card.comment} — ${x.slot.label}` })),
            ];
            if (!gallery.length) return;
            const startIdx = Math.max(0, gallery.findIndex(item => item.url === startUrl));
            painter?.openLightbox(gallery, startIdx);
        };

        const onCardMediaUpdated = () => {
            if (!store.isCurrent(gen) || !store.state.ui.toolsOpen || store.state.ui.toolsTab !== 'cards') return;
            if (state.editingCardUid === editingUid && (state.editingCardBook || '') === targetBook) {
                renderCardsTab(ctx);
            } else if (state.editingCardUid === null) {
                state.redrawCardsList?.();
            }
        };

        async function saveCardBeforePaint() {
            if (readOnlyTry || state.editingCardUid === null) return false;
            const targetUid = state.editingCardUid;
            const prevDraft = state.editingDraft;
            const nextEntry = readCardFormValues(card, targetUid, targetBook);
            if (stored && canonicalJson(nextEntry) === canonicalJson(stored)) {
                state.editingDraft = null;
                card = stored;
                return true;
            }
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
                if (out.status === 'conflicted') onCardMediaUpdated();
                return false;
            }
            if (!store.isCurrent(gen) || state.editingCardUid !== targetUid || (state.editingCardBook || '') !== targetBook) {
                return false;
            }
            card = nextEntry;
            return true;
        }

        bodyEl.querySelector('#cardPortraitImg')?.addEventListener('click', () => {
            if (portraitUrl) openCardPortraitLightbox(portrait.url);
        });
        const cardPortraitFile = bodyEl.querySelector('#cardPortraitFile');
        bodyEl.querySelector('#btnUploadPortrait')?.addEventListener('click', () => {
            if (readOnlyTry || isTry) return;
            if (cardPortraitFile) { cardPortraitFile.value = ''; cardPortraitFile.click(); }
        });
        cardPortraitFile?.addEventListener('change', async () => {
            const file = cardPortraitFile.files?.[0];
            if (!file || state.editingCardUid === null) return;
            await painter?.uploadCardPortrait?.(state.editingCardUid, file, onCardMediaUpdated, { bookName: targetBook });
        });
        bodyEl.querySelector('#btnRemovePortrait')?.addEventListener('click', async () => {
            if (readOnlyTry || state.editingCardUid === null) return;
            if (!globalThis.confirm?.(`Remove portrait for ${card.comment || 'this card'}?`)) return;
            await painter?.removeCardPortrait?.(state.editingCardUid, onCardMediaUpdated, { bookName: targetBook });
        });

        if (exprModel) {
            mountExpressionBox(bodyEl, {
                store,
                painter,
                toast,
                openModal,
                state,
                card,
                getCard: () => card,
                cardUid: state.editingCardUid,
                bookName: targetBook,
                slots: exprSlots,
                isTry,
                readOnly: readOnlyTry,
                blockedReason: exprBlockedReason,
                saveCardBeforePaint,
                rerender: onCardMediaUpdated,
                openLightbox: openCardPortraitLightbox,
            });
        }

        bodyEl.querySelector('#btnPaintPortrait')?.addEventListener('click', async () => {
            if (paintBaseLocked || store.state.painting || state.editingCardUid === null) return;
            const targetUid = state.editingCardUid;
            const paintBtn = bodyEl.querySelector('#btnPaintPortrait');
            if (paintBtn) { paintBtn.disabled = true; paintBtn.dataset.busy = '1'; paintBtn.textContent = 'Painting…'; }
            if (!(await saveCardBeforePaint())) {
                if (paintBtn && !store.state.painting) {
                    paintBtn.disabled = paintBaseLocked;
                    delete paintBtn.dataset.busy;
                    paintBtn.textContent = paintBtn.dataset.idleLabel || 'Paint portrait';
                }
                return;
            }
            await painter?.paintPortrait(targetUid, onCardMediaUpdated, { bookName: targetBook });
            if (paintBtn?.isConnected && !store.state.painting) {
                paintBtn.disabled = paintBaseLocked;
                delete paintBtn.dataset.busy;
                paintBtn.textContent = paintBtn.dataset.idleLabel || 'Paint portrait';
            }
        });
        bodyEl.querySelector('#btnTweakPortrait')?.addEventListener('click', async () => {
            if (!canUseRefs || store.state.painting || state.editingCardUid === null) return;
            if (!(await saveCardBeforePaint())) return;
            openPortraitStudio({
                openModal, painter, store, toast, card,
                cardUid: state.editingCardUid,
                bookName: targetBook,
                mode: 'tweak',
                onUpdated: onCardMediaUpdated,
            });
        });
        bodyEl.querySelector('#btnMatchPortrait')?.addEventListener('click', async () => {
            if (!canUseRefs || store.state.painting || state.editingCardUid === null) return;
            if (!(await saveCardBeforePaint())) return;
            openPortraitStudio({
                openModal, painter, store, toast, card,
                cardUid: state.editingCardUid,
                bookName: targetBook,
                mode: 'derive',
                onUpdated: onCardMediaUpdated,
            });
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

        const exprBox = bodyEl.querySelector('#cardExpressionsBox');
        const portraitRefNotice = bodyEl.querySelector('[data-portrait-ref-notice]');
        if (exprBox && portraitRefNotice && portrait?.url && !painterOffline && !isTry && !refState.refsEnabled) {
            exprBox.addEventListener('toggle', () => {
                portraitRefNotice.hidden = Boolean(exprBox.open);
            });
        }
        const captureCardDraft = () => { state.editingDraft = readCardFormValues(card); };
        bodyEl.querySelectorAll('#cName, #cKind, #cKeys, #cContent, #cFixed, #cLooks, #cScaleNote, #cExprCues, [data-mood-words], #cPersonality, #cVoice, #cContext, #cHidden, #cConst, #cDisable').forEach(el => {
            el.addEventListener('input', captureCardDraft);
            el.addEventListener('change', captureCardDraft);
        });
        const cardVoiceSlotEl = bodyEl.querySelector('#cardVoiceSlot');
        const onVoiceSlotDraftChange = (e) => {
            if (e.target?.matches?.('[data-delivery-mood-words]')) captureCardDraft();
        };
        cardVoiceSlotEl?.addEventListener('input', onVoiceSlotDraftChange);
        cardVoiceSlotEl?.addEventListener('change', onVoiceSlotDraftChange);
        bodyEl.querySelector('#cKind')?.addEventListener('change', (e) => {
            const nextShowSize = e.target?.value === 'character' || Boolean(card.depart_scale || card.depart_scale_note);
            if (nextShowSize !== showSize) {
                captureCardDraft();
                rerender();
            }
        });
        const scaleButtons = Array.from(bodyEl.querySelectorAll?.('[data-card-scale]') || []);
        scaleButtons.forEach((btn) => {
            btn.addEventListener('click', () => {
                if (readOnlyTry) return;
                const wasActive = btn.classList?.contains('is-active');
                for (const other of scaleButtons) {
                    const active = !wasActive && other === btn;
                    other.classList?.toggle('is-active', active);
                    other.setAttribute?.('aria-checked', active ? 'true' : 'false');
                }
                captureCardDraft();
            });
        });
        bodyEl.querySelector('#btnAddScaleNote')?.addEventListener('click', () => {
            if (readOnlyTry) return;
            state.showScaleNote = true;
            captureCardDraft();
            rerender();
            bodyEl.querySelector('#cScaleNote')?.focus?.();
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
            const portUrl = normalizeImageUrl(port?.url);
            const tag = e.disable ? 'Off' : (e.constant ? 'Always' : (e.depart_type || 'card'));
            return `
            <div class="dep-card dep-clickable" data-edit-card="${escapeHtml(String(e.uid))}" data-edit-book="${escapeHtml(book || '')}">
                <div class="dep-card-row">
                    <div class="dep-row-media">
                        ${portUrl ? `<img class="dep-portrait-mini" src="${escapeHtml(portUrl)}" alt="" loading="lazy" />` : ''}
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
