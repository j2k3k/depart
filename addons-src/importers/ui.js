/**
 * Standalone, zero-import inline preview UI for Depart's External Importers add-on.
 * Receives `{ html, raw, setHtml }` from Depart's library module so it stays 100% decoupled
 * from core file paths while enforcing Depart's strict auto-escaping templates.
 */

const KIND_LABELS = Object.freeze({
    'story-cards': 'AI Dungeon Story Cards',
    adventure: 'AI Dungeon Adventure',
    scenario: 'AI Dungeon Scenario',
    'multiple-choice': 'AI Dungeon Multiple Choice Scenario',
    'export-text': 'AI Dungeon Export Text',
    archive: 'AI Dungeon Archive',
    'novelai-lorebook': 'NovelAI Lorebook',
    'novelai-png-lorebook': 'NovelAI Lorebook (PNG)',
    'novelai-scenario': 'NovelAI Scenario',
    'novelai-png-scenario': 'NovelAI Scenario (PNG)',
    'novelai-story-v2': 'NovelAI Story (Editor V2)',
    'novelai-story-v1': 'NovelAI Story (Editor V1)',
    'koboldai-lite': 'KoboldAI Lite Save',
    'koboldai-united-v2': 'KoboldAI United Save (v2)',
    'koboldai-kaistory': 'KoboldAI Archive (.kaistory)',
    'koboldai-legacy': 'KoboldAI Legacy Share',
    'koboldai-scenario': 'KoboldAI Lite Scenario',
    'koboldai-world-info': 'KoboldAI World Info',
});

const SOURCE_TITLES = Object.freeze({
    aidungeon: 'Import from AI Dungeon',
    novelai: 'Import from NovelAI',
    koboldai: 'Import from KoboldAI',
});

const formatTypeCounts = (byType) => Object.entries(byType || {}).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${n} ${k}`).join(', ');
const defaultPhVal = (ph, playerName) => (ph?.defaultValue || (ph?.isPlayerName ? playerName : ''));

function formatMetaSummary(info, source) {
    const bits = [];
    if (info?.modeLabel) bits.push(`${info.modeLabel} mode`);
    if (info?.hasEssentials) bits.push('Plot Essentials');
    if (info?.hasAuthorsNote) bits.push("Author's Note");
    if (info?.hasStorySummary) bits.push('Story Summary');
    if (info?.hasAiInstructions) bits.push(source === 'koboldai' ? 'System Prompt' : 'AI Instructions');
    if (Number(info?.memoryBankCount) > 0) bits.push(`Memory Bank (${info.memoryBankCount})`);
    if (info?.hasPersonalNotes) bits.push('Personal Notes');
    if (Number(info?.instructionCount) > 0) bits.push(`Inline Directions (${info.instructionCount})`);
    return bits.join(', ');
}

export function renderExternalPreviewView({
    bodyEl,
    titleEl,
    preview,
    characters = [],
    defaultPlayerName = 'Traveler',
    isTry = false,
    onBack,
    onCommit,
    toast,
    html,
    raw,
    setHtml,
}) {
    if (!bodyEl || !preview || !Array.isArray(preview.items) || !preview.items.length) return;
    const source = preview.source || preview.items[0]?.source || 'aidungeon';
    if (titleEl) titleEl.textContent = SOURCE_TITLES[source] || 'Import into Depart';

    const items = preview.items;
    const isMulti = items.length > 1;
    const maxBatch = Number(preview.limits?.maxBatchItems) || 25;
    const singleItem = items[0];
    const charList = characters.length ? characters : [{ avatar: 'Depart Narrator.png', name: 'Depart Narrator' }];
    const displayChar = (c) => {
        const clean = String(c?.name || c?.avatar || '').replace(/\.png$/i, '').trim();
        return clean === 'Depart Narrator' ? 'Narrator' : (clean || 'Narrator');
    };

    const state = {
        busy: false,
        avatar: charList[0].avatar,
        playerName: singleItem.chatName || String(defaultPlayerName || 'Traveler').trim() || 'Traveler',
        selectedIndices: new Set(items.slice(0, maxBatch).map(it => it.index)),
        optionPath: singleItem.options?.[0]?.path || '',
        title: singleItem.title || '',
        titleDirty: false,
        bookName: singleItem.title || 'Imported Story Cards',
        placeholderValues: Object.create(null),
        opts: {
            aiInstr: false,
            inlineInstr: true,
            personalNotes: false,
            charCreator: false,
            scriptCards: false,
            memoryBank: false,
        },
    };

    const activeMeta = () => (singleItem.kind === 'multiple-choice' && Array.isArray(singleItem.options) && singleItem.options.length
        ? (singleItem.options.find(o => o.path === state.optionPath) || singleItem.options[0])
        : singleItem);

    const syncOptionTitle = () => {
        if (state.titleDirty || singleItem.kind !== 'multiple-choice') return;
        const opt = activeMeta();
        if (opt) state.title = opt.title || singleItem.title;
    };
    syncOptionTitle();

    const draw = () => {
        const disabledAttr = (isTry || state.busy) ? raw(' disabled') : '';
        const meta = isMulti ? null : activeMeta();
        const isCardsOnly = !isMulti && Boolean(singleItem.isCardsOnly || singleItem.kind === 'story-cards');
        const placeholders = isMulti ? [] : (Array.isArray(meta?.placeholders) ? meta.placeholders : []);
        const kindLabel = KIND_LABELS[preview.kind] || KIND_LABELS[singleItem.kind] || 'External Export';
        const selectedCount = state.selectedIndices.size;

        const advancedToggles = [
            {
                key: 'aiInstr',
                id: 'extOptAiInstr',
                show: isMulti ? items.some(it => it.hasAiInstructions) : Boolean(meta?.hasAiInstructions),
                label: source === 'koboldai'
                    ? 'Append KoboldAI System Prompt to Plot Essentials'
                    : (source === 'novelai' ? 'Append NovelAI System Prompt / ATTG to Plot Essentials' : 'Append AI Dungeon AI Instructions to Plot Essentials'),
                note: "Off by default so Depart's Narrator Rules stay clean.",
            },
            { key: 'inlineInstr', id: 'extOptInlineInstr', show: !isMulti && Number(singleItem.instructionCount || 0) > 0, label: 'Import NovelAI inline instructions as [Direction: ...] cues' },
            { key: 'personalNotes', id: 'extOptPersonalNotes', show: !isMulti && Boolean(singleItem.hasPersonalNotes), label: 'Append KoboldAI Personal Notes to Story Summary' },
            { key: 'charCreator', id: 'extOptCharCreator', show: isMulti ? items.some(it => (it.charCreatorCardCount || 0) > 0) : ((meta?.charCreatorCardCount || 0) > 0), label: 'Include Character Creator template cards' },
            { key: 'scriptCards', id: 'extOptScriptCards', show: isMulti ? items.some(it => (it.scriptCardCount || 0) > 0) : ((meta?.scriptCardCount || 0) > 0), label: 'Include script / notes-only cards (saved under Hidden from AI)' },
            { key: 'memoryBank', id: 'extOptMemoryBank', show: isMulti ? items.some(it => (it.memoryBankCount || 0) > 0) : ((singleItem.memoryBankCount || 0) > 0), label: 'Append AI Dungeon Memory Bank notes to Story Summary' },
        ].filter(t => t.show);

        const allWarnings = [...new Set([...(preview.warnings || []), ...(!isMulti && singleItem.warnings ? singleItem.warnings : [])])];
        const typeSummary = !isMulti ? formatTypeCounts(singleItem.cardsByType) : '';
        const metaSummary = !isMulti ? formatMetaSummary(meta, source) : '';
        const disabledCount = !isMulti ? Number(singleItem.disabledCardCount || 0) : 0;

        setHtml(bodyEl, html`
            ${isTry && html`<div class="dep-card dep-card-try"><div class="dep-muted">Imports are disabled while an ephemeral Try is open. Keep or discard your Try first.</div></div>`}

            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>${kindLabel}${!isMulti && singleItem.modeLabel ? ` (${singleItem.modeLabel})` : ''}</strong>
                    <span class="dep-muted dep-text-xs">${preview.fileName || ''}</span>
                </div>
                ${isMulti
                    ? html`<div class="dep-muted">Found ${items.length} importable item(s). Select up to ${maxBatch} to import into Depart.</div>`
                    : html`
                        <div class="dep-muted">
                            ${isCardsOnly
                                ? `Ready to import ${singleItem.cardCount} Story Card(s)${disabledCount > 0 ? ` (${disabledCount} disabled)` : ''}${typeSummary ? ` -- ${typeSummary}` : ''}.`
                                : `${singleItem.kind === 'multiple-choice' ? '1 opening passage' : `${singleItem.passageCount} passage(s)`}${meta?.cardCount > 0 ? ` + ${meta.cardCount} Story Card(s)${disabledCount > 0 ? ` (${disabledCount} disabled)` : ''}` : ''}${metaSummary ? ` | ${metaSummary}` : ''}`}
                        </div>
                        ${singleItem.description && html`<div class="dep-muted dep-text-xs">${singleItem.description}</div>`}
                        ${Array.isArray(singleItem.chatOpponents) && singleItem.chatOpponents.length > 0 && html`<div class="dep-muted dep-text-xs">Detected speakers: ${singleItem.chatName || state.playerName} (player) vs ${singleItem.chatOpponents.join(', ')}</div>`}`}
            </div>

            ${allWarnings.length > 0 && html`<div class="dep-warn-box dep-stack-sm">${allWarnings.map(w => html`<div>${w}</div>`)}</div>`}

            ${!isMulti && singleItem.kind === 'multiple-choice' && singleItem.options?.length > 0 && html`
                <div class="dep-field">
                    <label for="extOptionSelect">Starting branch (Multiple Choice scenario)</label>
                    <select id="extOptionSelect" class="dep-select"${disabledAttr}>
                        ${singleItem.options.map(opt => html`<option value="${opt.path}"${opt.path === state.optionPath ? raw(' selected') : ''}>${opt.label}${opt.cardCount > 0 ? ` (${opt.cardCount} cards)` : ''}</option>`)}
                    </select>
                </div>`}

            ${isMulti && html`
                <div class="dep-card">
                    <div class="dep-card-row">
                        <strong>Select items (${selectedCount} of ${items.length})</strong>
                        <div class="dep-row-wrap">
                            <button type="button" class="dep-chip" id="extSelectAll"${disabledAttr}>Select all</button>
                            <button type="button" class="dep-chip" id="extSelectNone"${disabledAttr}>Clear</button>
                        </div>
                    </div>
                    <div class="dep-stack-sm">
                        ${items.map(it => html`
                            <label class="dep-toggle-row">
                                <span>
                                    <strong>${it.title}</strong>
                                    <span class="dep-muted dep-text-xs"> -- ${KIND_LABELS[it.kind] || it.kind}${(it.isCardsOnly || it.kind === 'story-cards') ? ` (${it.cardCount} cards)` : ` (${it.passageCount} passages${it.cardCount > 0 ? `, ${it.cardCount} cards` : ''})`}</span>
                                </span>
                                <input type="checkbox" data-ext-item="${it.index}"${state.selectedIndices.has(it.index) ? raw(' checked') : ''}${disabledAttr} />
                            </label>`)}
                    </div>
                </div>`}

            ${isCardsOnly
                ? html`<div class="dep-field"><label for="extBookName">Story Cards book name</label><input id="extBookName" name="ext_book_name" class="dep-input" autocomplete="off" data-form-type="other" data-lpignore="true" data-1p-ignore="true" value="${state.bookName}"${disabledAttr} /></div>`
                : html`
                    ${!isMulti && html`<div class="dep-field"><label for="extStoryTitle">Story title</label><input id="extStoryTitle" name="ext_story_title" class="dep-input" autocomplete="off" data-form-type="other" data-lpignore="true" data-1p-ignore="true" value="${state.title}"${disabledAttr} /></div>`}
                    <div class="dep-field"><label for="extPlayerName">Your character name</label><input id="extPlayerName" name="ext_player_name" class="dep-input" autocomplete="off" data-form-type="other" data-lpignore="true" data-1p-ignore="true" value="${state.playerName}"${disabledAttr} /></div>
                    <div class="dep-field"><label for="extStoryChar">Narrator profile</label><select id="extStoryChar" class="dep-select"${disabledAttr}>${charList.map(c => html`<option value="${c.avatar}"${c.avatar === state.avatar ? raw(' selected') : ''}>${displayChar(c)}</option>`)}</select></div>`}

            ${placeholders.length > 0 && html`
                <div class="dep-card">
                    <strong>Scenario prompts</strong>
                    <div class="dep-muted dep-text-xs">Fill these in to substitute scenario placeholders across the opening, Plot Essentials, Author's Note, and Story Cards.</div>
                    ${placeholders.map((ph, i) => {
                        const existing = Object.hasOwn(state.placeholderValues, ph.token) ? state.placeholderValues[ph.token] : defaultPhVal(ph, state.playerName);
                        return html`<div class="dep-field"><label for="extPh_${i}">${ph.token}</label>${ph.description && html`<div class="dep-muted dep-text-xs">${ph.description}</div>`}<input id="extPh_${i}" data-ext-ph="${ph.token}" name="ext_ph_${i}" class="dep-input" autocomplete="off" data-form-type="other" data-lpignore="true" data-1p-ignore="true" value="${existing}" placeholder="${ph.defaultValue || ph.token}"${disabledAttr} /></div>`;
                    })}
                </div>`}

            ${advancedToggles.length > 0 && html`
                <details class="dep-studio-box">
                    <summary>Advanced import options</summary>
                    <div class="dep-studio-inner">
                        ${advancedToggles.map(t => html`
                            <label class="dep-toggle-row">
                                <span>${t.label}</span>
                                <input type="checkbox" id="${t.id}" data-ext-opt="${t.key}"${state.opts[t.key] ? raw(' checked') : ''}${disabledAttr} />
                            </label>
                            ${t.note && html`<small>${t.note}</small>`}`)}
                    </div>
                </details>`}

            <div class="dep-row-end">
                <button type="button" class="dep-btn" id="btnExtBack"${state.busy ? raw(' disabled') : ''}>Back</button>
                <button type="button" class="dep-btn dep-btn-primary" id="btnExtCommit"${(isTry || state.busy || (isMulti && selectedCount === 0)) ? raw(' disabled') : ''}>
                    ${state.busy ? 'Importing...' : (isCardsOnly ? 'Import Story Cards' : (isMulti ? `Import ${selectedCount} item(s)` : 'Import story'))}
                </button>
            </div>`);

        bodyEl.querySelector('#extOptionSelect')?.addEventListener('change', (e) => { state.optionPath = e.target.value; syncOptionTitle(); draw(); });
        bodyEl.querySelector('#extBookName')?.addEventListener('input', (e) => { state.bookName = e.target.value; });
        bodyEl.querySelector('#extStoryTitle')?.addEventListener('input', (e) => { state.title = e.target.value; state.titleDirty = true; });
        bodyEl.querySelector('#extStoryChar')?.addEventListener('change', (e) => { state.avatar = e.target.value; });
        bodyEl.querySelector('#extPlayerName')?.addEventListener('input', (e) => {
            const prev = state.playerName;
            state.playerName = e.target.value;
            const phInputs = [...bodyEl.querySelectorAll('[data-ext-ph]')];
            for (const ph of placeholders) {
                if (ph.isPlayerName && !ph.defaultValue && (!Object.hasOwn(state.placeholderValues, ph.token) || state.placeholderValues[ph.token] === prev)) {
                    state.placeholderValues[ph.token] = state.playerName;
                    const inp = phInputs.find(el => el.dataset.extPh === ph.token);
                    if (inp) inp.value = state.playerName;
                }
            }
        });
        bodyEl.querySelectorAll('[data-ext-ph]').forEach((inp) => inp.addEventListener('input', () => { state.placeholderValues[inp.dataset.extPh] = inp.value; }));
        bodyEl.querySelectorAll('[data-ext-opt]').forEach((cb) => cb.addEventListener('change', () => { state.opts[cb.dataset.extOpt] = cb.checked; }));
        bodyEl.querySelectorAll('[data-ext-item]').forEach((cb) => cb.addEventListener('change', () => {
            const idx = Number(cb.dataset.extItem);
            if (cb.checked) {
                if (state.selectedIndices.size >= maxBatch) { cb.checked = false; toast?.(`Select at most ${maxBatch} items at once.`, 'info'); return; }
                state.selectedIndices.add(idx);
            } else state.selectedIndices.delete(idx);
            draw();
        }));
        bodyEl.querySelector('#extSelectAll')?.addEventListener('click', () => { state.selectedIndices = new Set(items.slice(0, maxBatch).map(it => it.index)); draw(); });
        bodyEl.querySelector('#extSelectNone')?.addEventListener('click', () => { state.selectedIndices.clear(); draw(); });
        bodyEl.querySelector('#btnExtBack')?.addEventListener('click', () => { if (!state.busy) onBack?.(); });
        bodyEl.querySelector('#btnExtCommit')?.addEventListener('click', async () => {
            if (state.busy || isTry) return;
            const picked = isMulti ? items.filter(it => state.selectedIndices.has(it.index)) : [singleItem];
            if (!picked.length) return;

            const phPayload = {};
            if (!isMulti) {
                for (const ph of placeholders) {
                    const val = Object.hasOwn(state.placeholderValues, ph.token) ? state.placeholderValues[ph.token] : defaultPhVal(ph, state.playerName);
                    if (String(val || '').trim()) phPayload[ph.token] = String(val).trim();
                }
            }
            const hasCharCreatorToggle = advancedToggles.some(t => t.key === 'charCreator');
            const selections = picked.map((it) => {
                const cardsOnly = Boolean(it.isCardsOnly || it.kind === 'story-cards');
                return {
                    itemIndex: it.index,
                    ...(it.kind === 'multiple-choice' && !isMulti ? { optionPath: state.optionPath } : {}),
                    ...(!isMulti && cardsOnly ? { bookName: state.bookName.trim() } : {}),
                    ...(!isMulti && !cardsOnly ? { title: state.title.trim() } : {}),
                    playerName: state.playerName.trim() || defaultPlayerName || 'Traveler',
                    ...(Object.keys(phPayload).length ? { placeholderValues: phPayload } : {}),
                    ...(hasCharCreatorToggle ? { includeCharCreator: state.opts.charCreator } : {}),
                    includeScriptCards: state.opts.scriptCards,
                    aiInstructionsMode: state.opts.aiInstr ? 'essentials' : 'skip',
                    includeMemoryBank: state.opts.memoryBank,
                    includeInstructions: state.opts.inlineInstr,
                    includePersonalNotes: state.opts.personalNotes,
                };
            });

            state.busy = true;
            draw();
            try {
                await onCommit?.({ avatar_url: state.avatar, selections });
            } catch (err) {
                state.busy = false;
                draw();
                toast?.(err?.message || 'Could not import file', 'error');
            }
        });
    };

    draw();
}
