/**
 * Unified Voice Studio modal (`compose -> busy -> pick A/B/C + Original`) for all 5 voice targets
 * (Narrator, Player, Character Cards, Temp Speakers, and Delivery Takes) plus the user-level
 * My Voices library modal. Reuses `modals.js`, `renderTraitGrid`/`readTraitGrid`, and `.dep-cand-*` CSS.
 */
import { html, raw } from './html.js';
import { describeVoiceOption, QWEN_LANGUAGES, VOICE_TRAITS, VOICE_VIBE_CHIPS } from '../../shared/lib/voice-traits.js';
import { renderTraitGrid, readTraitGrid } from './world-rules-model.js';
import { openVoiceUploadModal } from './voice-upload.js';

const LETTERS = ['A', 'B', 'C'];
const randomBatchId = () => `vb_${Math.random().toString(36).slice(2, 12)}`;

function groupOpenAiVoices(voices = []) {
    const groups = new Map();
    for (const id of voices) {
        const { label, tone } = describeVoiceOption(id);
        const key = (/^([a-z]{2})_/i.exec(id)?.[1] || 'general').toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ id, label, tone });
    }
    return groups;
}

const COMPOSE_FIELDS = [
    ['vsDirections', 'directions', v => String(v).trim()],
    ['vsAudition', 'auditionText', v => String(v).trim()],
    ['vsPron', 'pronunciation', v => String(v).trim()],
    ['vsBlendSrc', 'blendSourceIdx', v => Math.max(0, Number(v) || 0)],
    ['vsAnchorBlend', 'anchorBlend', v => Number(v) || 0.55],
    ['vsVtl', 'vtlShift', v => Number(v) || 1.0],
    ['vsLang', 'language', v => v || 'english'],
    ['vsTemp', 'temperature', v => Number(v) || 0.82],
    ['vsSeed', 'seed', v => String(v).trim()],
    ['vsTtsVoice', 'ttsVoice', v => v || ''],
    ['vsTtsVoice2', 'blendVoice2', v => v || ''],
    ['vsTtsBlendW', 'blendWeight2', v => Number(v) || 50],
    ['vsSpeed', 'speed', v => Number(v) || 1.0],
];

export function openVoiceStudioModal({
    openModal, audio, voiceCall, uploadVoiceCall, toast, target,
    title = 'Tune voice',
    engine = { kind: 'mlx', voices: [], supportsBlend: false, defaultVoice: '' },
    existingRecipe = null, existingAttached = false, deliverySlot = null, blendSources = [],
    isTry = false, allowScopeToggle = false, defaultScope = 'story',
    initialMode = 'design', initialBlendFrom = '', initialStaged = null,
    onSaved = null, onCreateCardForTemp = null, onOpenLibrary = null,
}) {
    const isOpenAi = engine?.kind === 'openai-tts';
    const isKokoro = isOpenAi && Boolean(engine?.supportsBlend);
    const isDelivery = Boolean(deliverySlot?.key);
    let step = initialStaged ? 'pick' : 'compose';
    let statusMsg = '', confirming = false, saving = false, closed = false;
    let batchId = initialStaged?.batchId || '', activeCtl = null;
    let sel = 0, playingIdx = -1;
    let keepScope = defaultScope === 'default' && !isTry ? 'default' : 'story';
    let alsoSaveLib = false, libSaveName = '';
    let createdCardForTemp = null;
    let bodyEl = null, ui = null;

    const origCand = () => (existingAttached ? [{ ticket: '', wav: '', recipe: existingRecipe, label: 'Original', isOriginal: true }] : []);
    let cands = initialStaged
        ? [{ ticket: initialStaged.ticket, wav: initialStaged.wav, recipe: initialStaged.recipe, transcript: initialStaged.transcript, label: 'Uploaded clip' }, ...origCand()]
        : [];

    const normLibName = (s) => String(s || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    const parseTtsBlend = (rawExpr, fallbackVoice) => {
        const expr = String(rawExpr || fallbackVoice || '').trim();
        const parseTerm = (part) => {
            const m = /^([^()]+?)(?:\(\s*(\d+(?:\.\d+)?)\s*\))?$/.exec(String(part || '').trim());
            if (!m) return { id: '', weight: 1 };
            const id = m[1].trim();
            const w = m[2] !== undefined ? Number(m[2]) : 1;
            return { id, weight: Number.isFinite(w) && w > 0 ? w : 1 };
        };
        const parts = expr ? expr.split('+').map(parseTerm).filter(p => p.id) : [];
        const v1 = parts[0] || { id: '', weight: 1 };
        const v2 = parts.length >= 2 ? parts[1] : null;
        let weight2 = 50;
        if (v2 && v1.weight + v2.weight > 0) {
            const rawPct = Math.round((v2.weight / (v1.weight + v2.weight)) * 100);
            weight2 = Math.max(10, Math.min(90, Math.round(rawPct / 5) * 5));
        }
        return { ttsVoice: v1.id, blendVoice2: v2?.id || '', blendWeight2: weight2 };
    };
    const parsedBlend = parseTtsBlend(existingRecipe?.ttsVoice, engine?.defaultVoice);

    const draft = {
        mode: (!isOpenAi && !isDelivery && initialMode === 'blend' && blendSources.length) ? 'blend' : 'design',
        blendSourceIdx: initialBlendFrom ? Math.max(0, blendSources.findIndex(b => b.id === initialBlendFrom)) : 0,
        anchorBlend: 0.55,
        directions: existingRecipe?.directions || '',
        auditionText: existingRecipe?.auditionText || (deliverySlot?.auditionLine || ''),
        count: 1,
        traits: Object.fromEntries(Object.keys(VOICE_TRAITS).map(k => [k, existingRecipe?.[k] || VOICE_TRAITS[k][0]])),
        vtlShift: Number.isFinite(Number(existingRecipe?.vtlShift)) ? Number(existingRecipe.vtlShift) : 1.0,
        language: existingRecipe?.language || 'english',
        temperature: Number.isFinite(Number(existingRecipe?.temperature)) ? Number(existingRecipe.temperature) : 0.82,
        pronunciation: existingRecipe?.pronunciation || '',
        seed: '',
        ttsVoice: parsedBlend.ttsVoice,
        blendVoice2: parsedBlend.blendVoice2,
        blendWeight2: parsedBlend.blendWeight2,
        voiceFilter: '',
        speed: Number.isFinite(Number(existingRecipe?.speed)) ? Number(existingRecipe.speed) : 1.0,
    };
    let blendDetailsOpen = Boolean(draft.blendVoice2);
    let advDetailsOpen = false;
    let traitsEdited = false;

    const effectiveTarget = () => ({
        ...target,
        ...(allowScopeToggle ? { scope: keepScope } : {}),
        ...(isDelivery ? { slot: deliverySlot.key } : {}),
    });

    function discardCands() {
        const tickets = cands.filter(c => c.ticket).map(c => c.ticket);
        cands = []; sel = 0; playingIdx = -1;
        if (tickets.length) void voiceCall({ action: 'cancel', tickets, target: effectiveTarget() }).catch(() => {});
    }

    function readCompose() {
        if (!bodyEl || step !== 'compose') return;
        for (const [id, key, parse] of COMPOSE_FIELDS) {
            const v = bodyEl.querySelector(`#${id}`)?.value;
            if (v === undefined) continue;
            if (key === 'ttsVoice' && !v) continue;
            draft[key] = parse(v);
        }
        if (bodyEl.querySelector('#vsTr_accent')) readTraitGrid(bodyEl, 'vsTr', draft.traits);
    }

    function buildEffectiveTtsVoice() {
        if (!draft.ttsVoice) return '';
        if (engine?.supportsBlend && draft.blendVoice2 && draft.blendVoice2 !== draft.ttsVoice) {
            const w2 = Math.max(10, Math.min(90, Math.round(draft.blendWeight2)));
            return `${draft.ttsVoice}(${((100 - w2) / 100).toFixed(2)})+${draft.blendVoice2}(${(w2 / 100).toFixed(2)})`;
        }
        return draft.ttsVoice;
    }

    function syncPickPlaybackDom() {
        if (!bodyEl || step !== 'pick') return;
        bodyEl.querySelectorAll('[data-vs-pick]').forEach((b) => {
            const i = Number(b.dataset.vsPick);
            b.classList.toggle('is-selected', i === sel);
            b.classList.toggle('is-playing', i === playingIdx);
            const ico = b.querySelector('.dep-voice-cand-icon');
            if (ico) ico.textContent = i === playingIdx ? '||' : '>';
        });
    }

    async function playCandidate(idx, { fromGesture = true } = {}) {
        const item = cands[idx];
        if (!item || closed) return;
        if (playingIdx === idx && audio.isPlaying()) { audio.stop(); playingIdx = -1; syncPickPlaybackDom(); return; }
        playingIdx = idx; syncPickPlaybackDom();
        const sig = audio.start({ fromGesture });
        try {
            if (!item.wav && item.isOriginal) {
                const listenTarget = isDelivery
                    ? { ...target, slot: deliverySlot.key }
                    : (target?.kind === 'player' && allowScopeToggle ? { ...target, scope: 'story' } : target);
                const res = await voiceCall({ action: 'listen', target: listenTarget }, sig);
                item.wav = res?.wav || '';
            }
            if (item.wav && !sig.aborted && !closed) await audio.play(item.wav, sig);
        } catch (err) {
            if (!sig.aborted && !closed && !(!fromGesture && err?.reason === 'voice_context')) {
                toast?.(err?.message || 'Could not play preview.', 'error');
            }
        } finally {
            if (audio.isCurrentSignal(sig)) audio.stop();
            if (playingIdx === idx) { playingIdx = -1; if (!closed) syncPickPlaybackDom(); }
        }
    }

    async function runGenerate() {
        if (saving || closed) return;
        readCompose(); discardCands(); audio.stop();
        audio.unlockGesture?.();
        step = 'busy'; batchId = randomBatchId();
        activeCtl = new AbortController();
        const sig = activeCtl.signal;
        const count = draft.count === 3 ? 3 : 1;
        const tgt = effectiveTarget();
        const blendEntry = (!isOpenAi && !isDelivery && draft.mode === 'blend') ? blendSources[draft.blendSourceIdx] : null;
        const useTwoPhase = !isOpenAi && (isDelivery || Boolean(blendEntry));

        const baseSpeed = Math.round(Math.min(1.35, Math.max(0.75, Number(draft.speed) || 1.0)) * 100) / 100;
        const takeSpeeds = count === 3
            ? (baseSpeed <= 0.76
                ? [baseSpeed, +(baseSpeed + 0.06).toFixed(2), +(baseSpeed + 0.12).toFixed(2)]
                : (baseSpeed >= 1.34
                    ? [baseSpeed, +(baseSpeed - 0.06).toFixed(2), +(baseSpeed - 0.12).toFixed(2)]
                    : [baseSpeed, Math.max(0.75, +(baseSpeed - 0.06).toFixed(2)), Math.min(1.35, +(baseSpeed + 0.06).toFixed(2))]))
            : [baseSpeed];
        const speedForTake = (i) => takeSpeeds[i] ?? baseSpeed;
        const makePreview = (i, phaseDesign) => ({
            action: 'preview', target: tgt, batchId, keepSiblings: i > 0,
            directions: isKokoro ? '' : draft.directions, pronunciation: draft.pronunciation,
            auditionText: (phaseDesign && deliverySlot?.designLine) ? deliverySlot.designLine : draft.auditionText,
            ...(isOpenAi ? {
                ttsVoice: buildEffectiveTtsVoice(),
                speed: speedForTake(i),
            } : {
                ...(traitsEdited ? { traits: draft.traits } : {}),
                vtlShift: draft.vtlShift, language: draft.language, temperature: draft.temperature,
                ...(draft.seed && i === 0 ? { seed: Number(draft.seed) } : {}),
                ...(phaseDesign ? { phase: 'design', ...(blendEntry ? { blendFrom: blendEntry.ref } : {}) } : {}),
            }),
        });
        const makeRevoice = (designTicket) => ({
            action: 'revoice', target: tgt, batchId, designTicket,
            ...(blendEntry ? { blendFrom: blendEntry.ref, anchorBlend: draft.anchorBlend, prosodySource: 'anchor' } : { prosodySource: 'fresh', anchorBlend: 0.85 }),
            auditionText: draft.auditionText || deliverySlot?.auditionLine || '',
        });
        const toCand = (res, i) => ({
            ticket: res.ticket, wav: res.wav, recipe: res.recipe, transcript: res.transcript,
            label: count === 1 ? 'New take' : (isOpenAi ? `${LETTERS[i]} - ${speedForTake(i).toFixed(2)}x` : LETTERS[i]),
        });

        try {
            const generated = [];
            if (useTwoPhase) {
                const designTickets = [];
                for (let i = 0; i < count; i++) {
                    sig.throwIfAborted();
                    statusMsg = count > 1 ? `Designing take ${i + 1} of ${count}…` : 'Designing voice preview…';
                    render();
                    designTickets.push((await voiceCall(makePreview(i, true), sig)).ticket);
                }
                for (let i = 0; i < designTickets.length; i++) {
                    sig.throwIfAborted();
                    statusMsg = count > 1 ? `Matching voice ${i + 1} of ${count}…` : 'Matching voice…';
                    render();
                    generated.push(toCand(await voiceCall(makeRevoice(designTickets[i]), sig), i));
                }
            } else {
                for (let i = 0; i < count; i++) {
                    sig.throwIfAborted();
                    statusMsg = count > 1 ? `Generating take ${i + 1} of ${count}…` : 'Generating voice preview…';
                    render();
                    generated.push(toCand(await voiceCall(makePreview(i, false), sig), i));
                }
            }
            if (closed || sig.aborted) return;
            cands = [...generated, ...origCand()];
            sel = 0; step = 'pick'; render();
            void playCandidate(0, { fromGesture: false });
        } catch (err) {
            if (!closed && !sig.aborted) toast?.(err?.message || 'Could not generate voice preview.', 'error');
            if (batchId) void voiceCall({ action: 'cancel', batchId, target: tgt }).catch(() => {});
            if (!closed) { step = 'compose'; render(); }
        } finally {
            activeCtl = null;
        }
    }

    async function keepSelected() {
        const picked = cands[sel];
        if (!picked || closed) return;
        if (picked.isOriginal) { discardCands(); ui.close({ force: true }); return; }
        if (saving) return;
        if (!isTry && !isDelivery && alsoSaveLib && !libSaveName.trim()) {
            toast?.('Give this voice a name for My Voices.', 'info');
            bodyEl?.querySelector('#vsLibName')?.focus?.();
            return;
        }
        saving = true; renderFooter();
        try {
            let attachTarget = effectiveTarget();
            let sourceId = '';
            if (attachTarget.kind === 'temp' && typeof onCreateCardForTemp === 'function') {
                sourceId = target.id || '';
                const cardObj = createdCardForTemp || await onCreateCardForTemp();
                if (closed) return;
                if (!cardObj) { saving = false; renderFooter(); return; }
                createdCardForTemp = cardObj;
                attachTarget = { kind: 'card', scope: 'story', card: cardObj };
            }
            let uniqueLibName = !isTry && !isDelivery && alsoSaveLib ? normLibName(libSaveName) : '';
            if (uniqueLibName) {
                const libRes = await voiceCall({ action: 'library-list' }).catch(() => null);
                if (closed) return;
                const taken = new Set((libRes?.items || []).map(it => normLibName(it?.name).toLowerCase()).filter(Boolean));
                if (taken.has(uniqueLibName.toLowerCase())) {
                    let n = 2;
                    let candName = '';
                    while (n <= 99) {
                        const sfx = ` (${n})`;
                        candName = `${uniqueLibName.slice(0, Math.max(1, 60 - sfx.length)).trimEnd()}${sfx}`;
                        if (!taken.has(candName.toLowerCase())) break;
                        n++;
                    }
                    uniqueLibName = candName || uniqueLibName;
                }
            }
            await voiceCall({
                action: 'attach',
                target: attachTarget,
                ...(sourceId ? { sourceId } : {}),
                ...(attachTarget.card ? { card: attachTarget.card } : {}),
                ticket: picked.ticket,
                discardTickets: cands.filter((c, idx) => idx !== sel && c.ticket).map(c => c.ticket),
                ...(uniqueLibName ? { alsoSaveLibrary: { name: uniqueLibName } } : {}),
            });
            if (closed) return;
            cands = []; confirming = false; saving = false;
            ui.close({ force: true });
            toast?.('Voice saved', 'ok');
            onSaved?.({ scope: keepScope, recipe: picked.recipe });
        } catch (err) {
            saving = false;
            if (!closed) {
                toast?.(err?.message || 'Could not save voice.', 'error');
                renderFooter();
            }
        }
    }

    function renderFooter() {
        if (!ui || closed) return;
        if (step === 'compose') {
            ui.setButtons([
                { label: 'Cancel', onClick: close => close({ force: true }) },
                { label: draft.count === 3 ? 'Generate 3 takes' : 'Generate preview', primary: true, onClick: () => { void runGenerate(); } },
            ], { candActions: false });
        } else if (step === 'busy') {
            ui.setButtons([{
                label: 'Cancel', danger: true,
                onClick: () => { activeCtl?.abort(); if (batchId) void voiceCall({ action: 'cancel', batchId, target: effectiveTarget() }).catch(() => {}); },
            }], { candActions: false });
        } else if (confirming) {
            ui.setButtons([
                { label: 'Keep reviewing', onClick: () => { confirming = false; renderFooter(); } },
                { label: 'Discard takes', danger: true, onClick: close => { discardCands(); close({ force: true }); } },
            ], { question: 'Discard unsaved voice takes?', candActions: true });
        } else {
            const picked = cands[sel];
            const isUploadedPick = cands.some(c => c.label === 'Uploaded clip');
            ui.setButtons([
                { label: 'Discard all', disabled: saving, onClick: close => { if (saving) return; discardCands(); close({ force: true }); } },
                ...(!isUploadedPick ? [{ label: 'Try again', disabled: saving, onClick: () => { void runGenerate(); } }] : []),
                { label: saving ? 'Saving…' : (picked?.isOriginal ? 'Keep original' : `Keep ${picked?.label || 'voice'}`), primary: true, disabled: saving, onClick: () => { void keepSelected(); } },
            ], { candActions: true });
        }
    }

    function render() {
        if (!bodyEl || closed) return;
        if (step === 'busy') {
            bodyEl.innerHTML = String(html`
                <div class="dep-center-pad dep-stack-sm">
                    <span class="dep-update-spinner" style="margin:0 auto;"></span>
                    <strong>${statusMsg || 'Generating voice preview…'}</strong>
                    <div class="dep-muted dep-text-xs">Running locally on your host. You can cancel anytime.</div>
                </div>`);
            renderFooter();
            return;
        }
        if (step === 'pick') {
            const cur = cands[sel];
            const pickCaption = cur?.recipe?.ttsVoice
                ? describeVoiceOption(cur.recipe.ttsVoice).label
                : (cur?.label === 'Uploaded clip'
                    ? (cur.transcript ? `"${cur.transcript.slice(0, 80)}"` : 'Your uploaded clip')
                    : (cur?.isOriginal
                        ? 'Current saved voice'
                        : (draft.directions ? `"${draft.directions.slice(0, 80)}"` : 'Ready to save')));
            bodyEl.innerHTML = String(html`
                <div class="dep-stack-sm">
                    <div class="dep-muted dep-text-xs">Tap any version to select and hear it. Compare side-by-side before saving.</div>
                    <div class="dep-cand-strip dep-voice-cand-strip">
                        ${cands.map((c, idx) => html`
                            <button type="button" class="dep-voice-cand-card ${idx === sel ? 'is-selected' : ''} ${idx === playingIdx ? 'is-playing' : ''}" data-vs-pick="${String(idx)}">
                                <span class="dep-voice-cand-icon" aria-hidden="true">${idx === playingIdx ? '||' : '>'}</span>
                                <span class="dep-voice-cand-lbl">${c.label}</span>
                            </button>`)}
                    </div>
                    <div class="dep-row-between dep-items-center">
                        <span class="dep-muted dep-text-2xs dep-truncate dep-nowrap dep-minw-0">${pickCaption}</span>
                        <button type="button" class="dep-link-btn dep-no-shrink dep-nowrap" data-vs-edit="1">Edit request</button>
                    </div>
                    ${allowScopeToggle && !isTry && html`<div class="dep-row-wrap dep-items-center dep-size-chips" role="radiogroup" aria-label="Where to save Player Voice">
                        <button type="button" class="dep-chip ${keepScope === 'default' ? 'is-active' : ''}" data-vs-scope="default">My default (all stories)</button>
                        <button type="button" class="dep-chip ${keepScope === 'story' ? 'is-active' : ''}" data-vs-scope="story">This story only</button>
                    </div>`}
                    ${allowScopeToggle && isTry && html`<div class="dep-muted dep-text-2xs">Inside a Try: saves strictly in Try RAM.</div>`}
                    ${!isTry && !isDelivery && !cands[sel]?.isOriginal && html`
                        <label class="dep-toggle-row"><span>Also save to My Voices</span><input id="vsAlsoLib" type="checkbox" ${alsoSaveLib ? 'checked' : ''} /></label>
                        ${alsoSaveLib && html`<input id="vsLibName" class="dep-input" maxlength="60" placeholder="Voice name for My Voices…" value="${libSaveName}" />`}
                    `}
                </div>`);
            bodyEl.querySelectorAll('[data-vs-pick]').forEach(b => b.addEventListener('click', () => {
                if (saving) return;
                const nextSel = Number(b.dataset.vsPick) || 0;
                const selChanged = nextSel !== sel || confirming;
                sel = nextSel; confirming = false;
                if (selChanged) render();
                void playCandidate(sel, { fromGesture: true });
            }));
            bodyEl.querySelector('[data-vs-edit]')?.addEventListener('click', () => {
                if (saving) return;
                audio.stop(); discardCands(); confirming = false; step = 'compose'; render();
            });
            bodyEl.querySelectorAll('[data-vs-scope]').forEach(b => b.addEventListener('click', () => {
                if (saving) return;
                keepScope = b.dataset.vsScope === 'default' ? 'default' : 'story'; render();
            }));
            bodyEl.querySelector('#vsAlsoLib')?.addEventListener('change', e => {
                if (saving) { e.target.checked = alsoSaveLib; return; }
                alsoSaveLib = Boolean(e.target.checked);
                if (alsoSaveLib && !libSaveName.trim()) {
                    libSaveName = title.replace(/^Tune (?:voice|[a-z ]+) — /i, '').trim().slice(0, 60);
                }
                render();
            });
            bodyEl.querySelector('#vsLibName')?.addEventListener('input', e => { libSaveName = e.target.value || ''; });
            renderFooter();
            return;
        }

        const cleanDefaultVoice = parseTtsBlend(engine?.defaultVoice, '').ttsVoice;
        const allVoices = [...new Set([draft.ttsVoice, draft.blendVoice2, ...(engine?.voices || []), cleanDefaultVoice].filter(Boolean))];
        const buildVoiceOptionsHtml = (filterText) => {
            const q = String(filterText || '').trim().toLowerCase();
            const list = q ? allVoices.filter(v => `${v} ${describeVoiceOption(v).label}`.toLowerCase().includes(q)) : allVoices;
            if (!list.length) return String(html`<option value="" disabled selected>No voices match filter</option>`);
            const grouped = groupOpenAiVoices(list);
            return String(html`${[...grouped.entries()].map(([grp, items]) => html`<optgroup label="${grp.toUpperCase()}">${items.map(v => html`<option value="${v.id}" ${v.id === draft.ttsVoice ? 'selected' : ''}>${v.label}</option>`)}</optgroup>`)}`);
        };
        const vtlLabel = v => `${v < 0.98 ? 'Deeper' : (v > 1.02 ? 'Lighter' : 'Natural')} (${v.toFixed(2)})`;

        bodyEl.innerHTML = String(html`
            <div class="dep-stack-sm">
                <div class="dep-row-wrap">
                    ${!isOpenAi && html`<button id="btnVsUpload" type="button" class="dep-chip">Upload clip…</button>`}
                    ${!isDelivery && onOpenLibrary && html`<button id="btnVsLib" type="button" class="dep-chip">Load from My Voices…</button>`}
                </div>
                ${allowScopeToggle && !isTry && html`<div class="dep-row-wrap dep-items-center dep-size-chips" role="radiogroup" aria-label="Where to save Player Voice">
                    <button type="button" class="dep-chip ${keepScope === 'default' ? 'is-active' : ''}" data-vs-scope="default">My default (all stories)</button>
                    <button type="button" class="dep-chip ${keepScope === 'story' ? 'is-active' : ''}" data-vs-scope="story">This story only</button>
                </div>`}
                ${!isOpenAi && !isDelivery && blendSources.length > 0 && html`
                    <div class="dep-row-wrap dep-size-chips" role="radiogroup" aria-label="Creation mode">
                        <button type="button" class="dep-chip ${draft.mode === 'design' ? 'is-active' : ''}" data-vs-mode="design">Design fresh</button>
                        <button type="button" class="dep-chip ${draft.mode === 'blend' ? 'is-active' : ''}" data-vs-mode="blend">Match / Blend another</button>
                    </div>
                    ${draft.mode === 'blend' && html`<div class="dep-card dep-card-compact dep-stack-xs">
                        <div class="dep-field"><label for="vsBlendSrc">Source voice to match</label>
                            <select id="vsBlendSrc" class="dep-select">${blendSources.map((s, i) => html`<option value="${String(i)}" ${i === draft.blendSourceIdx ? 'selected' : ''}>${s.label}</option>`)}</select>
                        </div>
                        <label class="dep-voice-trim-row"><span>Similarity</span><input id="vsAnchorBlend" type="range" min="0.2" max="0.85" step="0.05" value="${String(draft.anchorBlend)}" /><span class="dep-mono dep-text-2xs">${String(Math.round(draft.anchorBlend * 100))}%</span></label>
                    </div>`}`}
                ${isOpenAi && html`<div class="dep-stack-sm">
                    <div class="dep-field">
                        <label for="${allVoices.length > 12 ? 'vsVoiceSearch' : 'vsTtsVoice'}">Server voice (${String(allVoices.length)} available)</label>
                        ${allVoices.length > 12 && html`<input id="vsVoiceSearch" class="dep-input" type="search" placeholder="Filter by name, gender, accent…" value="${draft.voiceFilter}" />`}
                        <select id="vsTtsVoice" class="dep-select" aria-label="Server voice">${raw(buildVoiceOptionsHtml(draft.voiceFilter))}</select>
                    </div>
                    ${engine?.supportsBlend && html`<details class="dep-studio-box" id="vsBlendDetails" ${blendDetailsOpen ? 'open' : ''}>
                        <summary>Blend two Kokoro voices (optional)</summary>
                        <div class="dep-studio-inner dep-stack-xs">
                            <div class="dep-field"><label for="vsTtsVoice2">Second voice</label>
                                <select id="vsTtsVoice2" class="dep-select">
                                    <option value="">None (single voice)</option>
                                    ${allVoices.map(v => html`<option value="${v}" ${v === draft.blendVoice2 ? 'selected' : ''}>${describeVoiceOption(v).label}</option>`)}
                                </select>
                            </div>
                            <label class="dep-voice-trim-row"><span>Voice 1 / Voice 2</span><input id="vsTtsBlendW" type="range" min="10" max="90" step="5" value="${String(draft.blendWeight2)}" /><span class="dep-mono dep-text-2xs">${String(100 - draft.blendWeight2)}% / ${String(draft.blendWeight2)}%</span></label>
                        </div>
                    </details>`}
                    <label class="dep-voice-trim-row"><span>Speed</span><input id="vsSpeed" type="range" min="0.75" max="1.35" step="0.05" value="${String(draft.speed)}" /><span class="dep-mono dep-text-2xs">${draft.speed.toFixed(2)}x</span></label>
                </div>`}
                ${isKokoro
                    ? html`<div class="dep-muted dep-text-xs">Kokoro voices are fixed presets - pick a voice, blend two, and set speed.</div>`
                    : html`
                        <div class="dep-field">
                            <label for="vsDirections">${isDelivery ? `How should ${deliverySlot.shortLabel} sound?` : 'Describe the voice or what should change'}</label>
                            <textarea id="vsDirections" class="dep-input" rows="2" maxlength="1000" placeholder="${isDelivery ? deliverySlot.instructHint : 'e.g. warm young American voice, playful teasing cadence, slightly breathy'}">${draft.directions}</textarea>
                            ${isOpenAi && html`<div class="dep-muted dep-text-2xs">Sent as instructions; models that don't support them ignore it.</div>`}
                        </div>
                        ${!isDelivery && html`<div class="dep-row-wrap">${VOICE_VIBE_CHIPS.map(v => html`<button type="button" class="dep-chip dep-chip-xs" data-vs-vibe="${v.text}">+ ${v.label}</button>`)}</div>`}`}
                <div class="dep-row-wrap dep-items-center dep-size-chips" role="radiogroup" aria-label="Number of versions">
                    <button type="button" class="dep-chip ${draft.count === 1 ? 'is-active' : ''}" data-vs-count="1">1 take</button>
                    <button type="button" class="dep-chip ${draft.count === 3 ? 'is-active' : ''}" data-vs-count="3">${isOpenAi ? '3 speeds to compare' : '3 to compare'}</button>
                </div>
                <details class="dep-studio-box" id="vsAdvDetails" ${advDetailsOpen ? 'open' : ''}>
                    <summary>Advanced tuning</summary>
                    <div class="dep-studio-inner dep-stack-sm">
                        <div class="dep-field"><label for="vsAudition">Custom audition line (optional)</label><input id="vsAudition" class="dep-input" maxlength="300" placeholder="Leave blank for default line" value="${draft.auditionText}" /></div>
                        ${!isOpenAi && html`
                            ${raw(renderTraitGrid('vsTr', draft.traits))}
                            <label class="dep-voice-trim-row"><span>Vocal size</span><input id="vsVtl" type="range" min="0.80" max="1.25" step="0.01" value="${String(draft.vtlShift)}" /><span class="dep-mono dep-text-2xs">${vtlLabel(draft.vtlShift)}</span></label>
                            <div class="dep-grid-2">
                                <div class="dep-field"><label for="vsLang">Language</label><select id="vsLang" class="dep-select">${QWEN_LANGUAGES.map(l => html`<option value="${l.id}" ${l.id === draft.language ? 'selected' : ''}>${l.label}</option>`)}</select></div>
                                <div class="dep-field"><label for="vsSeed">Seed (optional lock)</label><input id="vsSeed" class="dep-input dep-mono" type="number" min="0" max="4294967295" placeholder="Random" value="${draft.seed}" /></div>
                            </div>
                            <label class="dep-voice-trim-row"><span>Expressiveness</span><input id="vsTemp" type="range" min="0.40" max="1.15" step="0.02" value="${String(draft.temperature)}" /><span class="dep-mono dep-text-2xs">${draft.temperature.toFixed(2)}</span></label>`}
                        ${target.kind === 'card' && html`<div class="dep-field"><label for="vsPron">Say their name like (pronunciation)</label><input id="vsPron" class="dep-input" maxlength="60" placeholder="Optional phonetic spelling" value="${draft.pronunciation}" /></div>`}
                    </div>
                </details>
            </div>`);

        const bindRange = (id, key, def, fmt) => bodyEl.querySelector(`#${id}`)?.addEventListener('input', e => {
            draft[key] = Number(e.target.value) || def;
            if (e.target.nextElementSibling) e.target.nextElementSibling.textContent = fmt(draft[key]);
        });
        bindRange('vsAnchorBlend', 'anchorBlend', 0.55, v => `${Math.round(v * 100)}%`);
        bindRange('vsVtl', 'vtlShift', 1.0, vtlLabel);
        bindRange('vsTemp', 'temperature', 0.82, v => v.toFixed(2));
        bindRange('vsSpeed', 'speed', 1.0, v => `${v.toFixed(2)}x`);
        bindRange('vsTtsBlendW', 'blendWeight2', 50, v => `${100 - v}% / ${v}%`);

        const blendDet = bodyEl.querySelector('#vsBlendDetails');
        if (blendDet) blendDet.addEventListener('toggle', () => { blendDetailsOpen = blendDet.open; });
        const advDet = bodyEl.querySelector('#vsAdvDetails');
        if (advDet) advDet.addEventListener('toggle', () => { advDetailsOpen = advDet.open; });
        bodyEl.querySelectorAll('#vsAdvDetails select[id^="vsTr_"]').forEach(selEl => {
            selEl.addEventListener('change', () => { traitsEdited = true; });
        });

        bodyEl.querySelectorAll('[data-vs-scope]').forEach(b => b.addEventListener('click', () => {
            readCompose(); keepScope = b.dataset.vsScope === 'default' ? 'default' : 'story'; render();
        }));
        bodyEl.querySelectorAll('[data-vs-mode]').forEach(b => b.addEventListener('click', () => { readCompose(); draft.mode = b.dataset.vsMode === 'blend' ? 'blend' : 'design'; render(); }));
        bodyEl.querySelectorAll('[data-vs-count]').forEach(b => b.addEventListener('click', () => { readCompose(); draft.count = Number(b.dataset.vsCount) === 3 ? 3 : 1; render(); }));
        bodyEl.querySelectorAll('[data-vs-vibe]').forEach(b => b.addEventListener('click', () => {
            readCompose(); const txt = b.dataset.vsVibe || ''; draft.directions = draft.directions ? `${draft.directions}, ${txt}` : txt; render();
        }));
        bodyEl.querySelector('#vsTtsVoice')?.addEventListener('change', e => {
            if (e.target.value) draft.ttsVoice = e.target.value;
        });
        bodyEl.querySelector('#vsVoiceSearch')?.addEventListener('input', e => {
            draft.voiceFilter = e.target.value || '';
            const selEl = bodyEl?.querySelector('#vsTtsVoice');
            if (selEl) selEl.innerHTML = buildVoiceOptionsHtml(draft.voiceFilter);
        });
        bodyEl.querySelector('#btnVsUpload')?.addEventListener('click', () => {
            readCompose();
            openVoiceUploadModal({
                openModal, audio, toast,
                title: isDelivery ? `Upload ${deliverySlot.shortLabel} clip` : `Upload clip — ${title.replace(/^Tune voice — /, '')}`,
                maxDurationSec: isDelivery ? 10 : 15,
                uploadRequest: (fields, sig) => uploadVoiceCall({ ...fields, target: effectiveTarget(), pronunciation: draft.pronunciation }, sig),
                onStaged: (res) => openVoiceStudioModal({
                    openModal, audio, voiceCall, uploadVoiceCall, toast,
                    target: res?.target && target?.kind === 'card' ? { ...target, card: res.target } : target,
                    title, engine, existingRecipe, existingAttached, deliverySlot, blendSources, isTry,
                    allowScopeToggle, defaultScope: keepScope, initialStaged: res,
                    onSaved, onCreateCardForTemp, onOpenLibrary,
                }),
            });
        });
        bodyEl.querySelector('#btnVsLib')?.addEventListener('click', () => { ui.close({ force: true }); onOpenLibrary?.(); });
        renderFooter();
    }

    return openModal({
        title, bodyHtml: '', buttons: [],
        canClose: ({ dryRun = false } = {}) => {
            if (saving) return false;
            if (dryRun) return true;
            if (step === 'busy' && activeCtl) { activeCtl.abort(); return false; }
            if (step === 'pick' && cands.some(c => c.ticket)) {
                if (!confirming) { confirming = true; renderFooter(); return false; }
                discardCands();
            }
            return true;
        },
        onClose: () => { closed = true; activeCtl?.abort(); audio.stop(); discardCands(); bodyEl = null; ui = null; },
        onMount: (body, modalApi) => { bodyEl = body; ui = modalApi; render(); if (initialStaged) void playCandidate(0, { fromGesture: false }); },
    });
}

/* ================================================================== */
/* User-Level My Voices Cross-Story Library Modal                     */
/* ================================================================== */
export function openMyVoicesModal({
    openModal, audio, voiceCall, toast,
    target = null, targetLabel = '', isTry = false, onApplied = null,
}) {
    let items = [], maxItems = 24, loading = true, playingId = '', busyId = '', closed = false;
    let confirmDeleteId = '', renamingId = '', renameDraft = '';
    let bodyEl = null, ui = null;

    async function refresh() {
        loading = true; render();
        try {
            const res = await voiceCall({ action: 'library-list' });
            if (closed) return;
            items = Array.isArray(res?.items) ? res.items : [];
            maxItems = Number(res?.maxItems) || 24;
        } catch (err) {
            if (!closed) toast?.(err?.message || 'Could not load My Voices.', 'error');
        } finally {
            loading = false;
            if (!closed) render();
        }
    }

    function render() {
        if (!bodyEl || !ui || closed) return;
        const lockedRow = Boolean(busyId);
        bodyEl.innerHTML = String(html`
            <div class="dep-stack-sm">
                <div class="dep-card-row">
                    <span class="dep-muted dep-text-xs">${isTry ? 'Read-only in a Try (you can listen and load into Try RAM).' : 'Reusable voices saved privately to your account across all stories.'}</span>
                    <span class="dep-chip dep-chip-xs">${String(items.length)} / ${String(maxItems)}</span>
                </div>
                ${loading ? html`<div class="dep-muted dep-center-pad">Loading My Voices…</div>`
                    : (!items.length ? html`<div class="dep-muted dep-center-pad">No saved voices yet. Save any Narrator, Player, or character voice to reuse it across stories.</div>`
                        : items.map(item => html`
                            <div class="dep-card dep-card-compact dep-stack-xs"><div class="dep-card-row">
                                <div class="dep-minw-0">
                                    <strong>${item.name}</strong>
                                    <div class="dep-muted dep-text-2xs dep-truncate">${item.recipe?.ttsVoice ? describeVoiceOption(item.recipe.ttsVoice).label : [item.recipe?.accent, item.recipe?.age, item.recipe?.register, item.recipe?.tone].filter(Boolean).join(' · ')}</div>
                                </div>
                                <div class="dep-row-wrap dep-no-shrink">
                                    <button type="button" class="dep-chip" data-lib-play="${item.id}" ${lockedRow ? 'disabled' : ''}>${playingId === item.id ? 'Stop' : 'Play'}</button>
                                    ${target && html`<button type="button" class="dep-chip dep-chip-accent" data-lib-apply="${item.id}" ${lockedRow ? 'disabled' : ''}>${busyId === item.id ? 'Applying…' : `Use${targetLabel ? ` for ${targetLabel}` : ''}`}</button>`}
                                    ${!isTry && html`<button type="button" class="dep-chip" data-lib-rename="${item.id}" ${lockedRow ? 'disabled' : ''}>Rename</button>`}
                                    ${!isTry && html`<button type="button" class="dep-chip dep-chip-danger" data-lib-del="${item.id}" aria-label="Delete saved voice" title="Delete saved voice" ${lockedRow ? 'disabled' : ''}>&times;</button>`}
                                </div>
                            </div>
                            ${renamingId === item.id && html`<div class="dep-row dep-items-center">
                                <input class="dep-input dep-flex-1" data-lib-rename-input="${item.id}" maxlength="60" value="${renameDraft}" placeholder="Voice name…" />
                                <button type="button" class="dep-chip dep-chip-accent" data-lib-rename-save="${item.id}" ${lockedRow ? 'disabled' : ''}>Save</button>
                                <button type="button" class="dep-chip" data-lib-rename-cancel="1" ${lockedRow ? 'disabled' : ''}>Cancel</button>
                            </div>`}
                            ${confirmDeleteId === item.id && html`<div class="dep-card-row">
                                <span class="dep-muted dep-text-2xs">Remove from My Voices? Existing stories keep their copy.</span>
                                <div class="dep-row dep-no-shrink">
                                    <button type="button" class="dep-chip" data-lib-del-cancel="1" ${lockedRow ? 'disabled' : ''}>Cancel</button>
                                    <button type="button" class="dep-chip dep-chip-danger" data-lib-del-confirm="${item.id}" ${lockedRow ? 'disabled' : ''}>Delete</button>
                                </div>
                            </div>`}</div>`))}
            </div>`);

        bodyEl.querySelectorAll('[data-lib-play]').forEach(btn => btn.addEventListener('click', async () => {
            const id = btn.dataset.libPlay;
            if (playingId === id && audio.isPlaying()) { audio.stop(); playingId = ''; render(); return; }
            playingId = id; render();
            const sig = audio.start({ fromGesture: true });
            try {
                const res = await voiceCall({ action: 'library-listen', libraryId: id }, sig);
                if (res?.wav && !sig.aborted && !closed) await audio.play(res.wav, sig);
            } catch (err) {
                if (!sig.aborted && !closed) toast?.(err?.message || 'Could not play voice.', 'error');
            } finally {
                if (audio.isCurrentSignal(sig)) audio.stop();
                if (playingId === id) { playingId = ''; if (!closed) render(); }
            }
        }));
        bodyEl.querySelectorAll('[data-lib-apply]').forEach(btn => btn.addEventListener('click', async () => {
            if (busyId || closed) return;
            const id = btn.dataset.libApply;
            busyId = id; confirmDeleteId = ''; renamingId = ''; render();
            try {
                await voiceCall({ action: 'library-load', libraryId: id, target, ...(target?.card ? { card: target.card } : {}) });
                if (closed) return;
                toast?.(`Applied voice${targetLabel ? ` to ${targetLabel}` : ''}`, 'ok');
                ui.close({ force: true });
                onApplied?.();
            } catch (err) {
                busyId = '';
                if (!closed) {
                    toast?.(err?.message || 'Could not apply voice.', 'error');
                    render();
                }
            }
        }));
        bodyEl.querySelectorAll('[data-lib-rename]').forEach(btn => btn.addEventListener('click', () => {
            if (busyId) return;
            const id = btn.dataset.libRename;
            const cur = items.find(i => i.id === id);
            confirmDeleteId = '';
            renamingId = renamingId === id ? '' : id;
            renameDraft = cur?.name || '';
            render();
            bodyEl?.querySelector(`[data-lib-rename-input="${id}"]`)?.focus?.();
        }));
        const commitRename = async (id) => {
            if (busyId || closed) return;
            const cur = items.find(i => i.id === id);
            const norm = s => String(s || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
            const next = norm(renameDraft);
            if (!next) { toast?.('Give this voice a name.', 'info'); return; }
            if (next === cur?.name) { renamingId = ''; render(); return; }
            if (items.some(i => i.id !== id && norm(i.name).toLowerCase() === next.toLowerCase())) {
                toast?.('A voice with that name already exists.', 'info');
                return;
            }
            busyId = id; render();
            try {
                await voiceCall({ action: 'library-rename', libraryId: id, name: next });
                if (closed) return;
                renamingId = ''; busyId = '';
                await refresh();
            } catch (err) {
                busyId = '';
                if (!closed) { toast?.(err?.message || 'Could not rename voice.', 'error'); render(); }
            }
        };
        bodyEl.querySelectorAll('[data-lib-rename-input]').forEach(inp => {
            inp.addEventListener('input', () => { renameDraft = inp.value || ''; });
            inp.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); void commitRename(inp.dataset.libRenameInput); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); renamingId = ''; render(); }
            });
        });
        bodyEl.querySelectorAll('[data-lib-rename-save]').forEach(btn => btn.addEventListener('click', () => { void commitRename(btn.dataset.libRenameSave); }));
        bodyEl.querySelectorAll('[data-lib-rename-cancel]').forEach(btn => btn.addEventListener('click', () => { renamingId = ''; render(); }));
        bodyEl.querySelectorAll('[data-lib-del]').forEach(btn => btn.addEventListener('click', () => {
            if (busyId) return;
            const id = btn.dataset.libDel;
            renamingId = '';
            confirmDeleteId = confirmDeleteId === id ? '' : id;
            render();
        }));
        bodyEl.querySelectorAll('[data-lib-del-cancel]').forEach(btn => btn.addEventListener('click', () => { confirmDeleteId = ''; render(); }));
        bodyEl.querySelectorAll('[data-lib-del-confirm]').forEach(btn => btn.addEventListener('click', async () => {
            if (busyId || closed) return;
            const id = btn.dataset.libDelConfirm;
            busyId = id; render();
            try {
                await voiceCall({ action: 'library-delete', libraryId: id });
                if (closed) return;
                confirmDeleteId = ''; busyId = '';
                await refresh();
            } catch (err) {
                busyId = '';
                if (!closed) { toast?.(err?.message || 'Could not delete voice.', 'error'); render(); }
            }
        }));
        ui.setButtons([{ label: 'Close', disabled: Boolean(busyId), onClick: close => close({ force: true }) }]);
    }

    return openModal({
        title: targetLabel ? `My Voices — ${targetLabel}` : 'My Voices',
        bodyHtml: '', buttons: [],
        canClose: () => !busyId,
        onClose: () => { closed = true; audio.stop(); bodyEl = null; ui = null; },
        onMount: (body, modalApi) => { bodyEl = body; ui = modalApi; void refresh(); },
    });
}
