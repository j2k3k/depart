/**
 * World Rules & Voice Archetypes Pack Manager Modal.
 *
 * Allows players to create, inspect, edit, audition, and save reusable local World Rules
 * packs (and per-story voiceArchetypes) directly from the app without editing JSON files.
 *
 * Privacy & Try safety:
 *  - Inside a Try, "Save to story" writes strictly to ephemeral Try metadata; "Save as pack"
 *    is disabled so nothing from a Try can ever touch disk.
 */
import { CARD_EXTRA_FIELDS, sanitizeCardCastFields } from '../../shared/lib/cards.js';
import { VOICE_TRAITS as TRAITS, NARRATOR_PRESETS, NARRATOR_PRESETS_BY_ID } from '../../shared/lib/voice-traits.js';
import { html, raw, setHtml } from './html.js';
import { transactMeta } from './persistence.js';
import {
    DEFAULT_REGIONAL_ANCHORS,
    slugify, clamp, isValidRegex, defaultArchetype, cloneInitialDraft,
    selectOptions, renderTraitGrid, readTraitGrid,
} from './world-rules-model.js';
import { WORLD_RULE_SUBEDITORS, renderField } from './world-rules-subeditors.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const NARR_DEFAULTS = { accent: 'neutral', age: 'middle-aged', register: 'masculine', pitch: 'low', texture: 'clear', pace: 'measured', tone: 'warm' };

export function openWorldRulesManager({ store, api, toast, openModal, voices, onApplied, packOnly = false, onPackSaved = null }) {
    const hasStory = !packOnly && Boolean(store.state.session.avatar && store.state.session.file && store.state.session.lines.length);
    const initialMeta = hasStory ? store.getMeta() : {};
    const isTry = !!store.state.session.tryId;
    let draft = cloneInitialDraft(initialMeta.worldRules);
    let view = { kind: 'overview', archIdx: -1, subIdx: -1 };
    let savedSources = { packs: [], anchors: DEFAULT_REGIONAL_ANCHORS, dramaticPresets: [] };
    let sourcesLoaded = false, ownedPackId = '';
    let auditioningKey = '';
    let bodyRef = null, closed = false, composing = false, savingToStory = false;
    const onCompStart = () => { composing = true; };
    const onCompEnd = () => { composing = false; };
    const makeSubCtx = () => ({
        bodyRef, get draft() { return draft; }, toast,
        getView: () => view, setView: (v) => { view = v; },
        getSavedSources: () => savedSources, getAuditioningKey: () => auditioningKey,
        syncActiveForm, runAudition, render,
    });

    function syncOverviewForm() {
        const q = (id) => bodyRef.querySelector(id);
        const nameEl = q('#wrPackName');
        if (nameEl) {
            const nextName = nameEl.value.trim() || 'Custom World Rules';
            if (nextName !== draft.name) draft.id = '';
            draft.name = nextName;
        }
        const presetsEl = q('#wrAllowPresets');
        if (presetsEl) (draft.voicePresets ||= {}).allowDefaultPresets = presetsEl.checked;
        const archOnEl = q('#wrArchetypesEnabled');
        if (archOnEl) (draft.voiceArchetypes ||= { enabled: false, archetypes: [] }).enabled = archOnEl.checked;
        const defAccEl = q('#wrDefaultAccent');
        if (defAccEl) {
            draft.voiceArchetypes ||= { enabled: false, archetypes: [] };
            const v = defAccEl.value || '';
            if (v && TRAITS.accent.includes(v) && v !== 'neutral') draft.voiceArchetypes.defaultAccent = v;
            else delete draft.voiceArchetypes.defaultAccent;
        }
        const narrMode = q('#wrNarrMode')?.value;
        if (narrMode === 'genre') {
            const presetKey = q('#wrNarrGenre')?.value || '';
            draft.narrator = presetKey && Object.hasOwn(NARRATOR_PRESETS_BY_ID, presetKey) ? { enabled: true, presetKey } : null;
        } else if (narrMode === 'preset') {
            const preset = q('#wrNarrPreset')?.value || '';
            draft.narrator = preset ? { enabled: true, preset } : null;
        } else if (narrMode === 'custom') {
            const nextNarr = readTraitGrid(bodyRef, 'wrNarr', { enabled: true, instruct: q('#wrNarrInstruct')?.value.trim() || '' });
            const anchor = q('#wrNarrAnchor')?.value.trim() || '';
            if (anchor) { nextNarr.anchor = anchor; nextNarr.anchorBlend = clamp(q('#wrNarrAnchorBlend')?.value, 0, 1, 0.45); }
            const rawSeed = q('#wrNarrSeed')?.value.trim() || '';
            const seedNum = Number(rawSeed);
            if (rawSeed !== '' && Number.isInteger(seedNum) && seedNum >= 0 && seedNum <= 0xffffffff) nextNarr.seed = seedNum;
            draft.narrator = nextNarr;
        } else if (narrMode !== undefined) {
            draft.narrator = null;
        }
        return true;
    }

    function syncActiveForm() {
        if (closed || !bodyRef) return true;
        if (view.kind === 'overview') return syncOverviewForm();
        return WORLD_RULE_SUBEDITORS[view.kind]?.sync(makeSubCtx()) ?? true;
    }

    function validateDraftForSave() {
        if (!syncActiveForm()) return null;
        const clean = structuredClone(draft);
        clean.enabled = true;
        clean.name = String(clean.name || '').trim() || 'Custom World Rules';
        clean.id = slugify(clean.id || clean.name, 'custom-world-rules');
        const archetypes = clean.voiceArchetypes?.archetypes || [];
        for (const a of archetypes) {
            if (!a.nounPattern || !isValidRegex(a.nounPattern)) {
                toast(`Archetype "${a.label || a.id}" needs a valid noun regex (e.g. \\bdwarf\\b)`, 'error');
                return null;
            }
            if (!Array.isArray(a.subtypes) || !a.subtypes.length) {
                toast(`Archetype "${a.label || a.id}" needs at least one subtype`, 'error');
                return null;
            }
        }
        const defAcc = clean.voiceArchetypes?.defaultAccent;
        clean.voiceArchetypes = {
            enabled: !!clean.voiceArchetypes?.enabled && archetypes.length > 0,
            ...(defAcc && TRAITS.accent.includes(defAcc) && defAcc !== 'neutral' ? { defaultAccent: defAcc } : {}),
            archetypes,
        };
        return clean;
    }

    function syncAuditionButtons() {
        if (closed || !bodyRef) return;
        const narrBtn = bodyRef.querySelector('#btnWrAudNarr');
        if (narrBtn) narrBtn.textContent = auditioningKey === 'narrator' ? 'Stop' : 'Audition';
        bodyRef.querySelectorAll('[data-wr-aud-sub]').forEach(el => {
            el.textContent = auditioningKey === `${view.archIdx}:${el.dataset.wrAudSub}` ? 'Stop' : 'Audition';
        });
        const thisSubBtn = bodyRef.querySelector('#btnWrAudThisSub');
        if (thisSubBtn) thisSubBtn.textContent = auditioningKey === `${view.archIdx}:${view.subIdx}` ? 'Stop audition' : 'Audition';
    }

    async function runAudition(arch, sub, key) {
        if (!voices?.auditionArchetype) return toast('Read Aloud is not available', 'error');
        if (auditioningKey) { voices.stop?.(); auditioningKey = ''; syncAuditionButtons(); return; }
        auditioningKey = key;
        syncAuditionButtons();
        try {
            await voices.auditionArchetype(arch.id || 'preview', sub);
        } catch (err) {
            if (err?.name !== 'AbortError') toast(err?.message || 'Audition failed — check that the host is idle', 'error');
        } finally {
            if (auditioningKey === key) {
                auditioningKey = '';
                syncAuditionButtons();
            }
        }
    }

    async function refreshSources() {
        try {
            const data = await api.listWorldRuleSources();
            if (closed || !bodyRef) return;
            if (data) {
                sourcesLoaded = true;
                savedSources = {
                    packs: data.packs || [],
                    anchors: Array.isArray(data.anchors) && data.anchors.length ? data.anchors : DEFAULT_REGIONAL_ANCHORS,
                    dramaticPresets: Array.isArray(data.dramaticPresets) ? data.dramaticPresets : [],
                };
            }
            if (view.kind !== 'overview' || composing) return;
            const activeEl = globalThis.document?.activeElement;
            const inBody = activeEl && bodyRef.contains?.(activeEl);
            if (inBody && activeEl.tagName === 'SELECT') return;
            const restore = inBody && activeEl.id && /^(INPUT|TEXTAREA)$/.test(activeEl.tagName) && activeEl.type !== 'checkbox'
                ? { id: activeEl.id, value: activeEl.value, start: activeEl.selectionStart, end: activeEl.selectionEnd }
                : null;
            syncActiveForm();
            render();
            const nextEl = restore && bodyRef.querySelector(`#${restore.id}`);
            if (nextEl) {
                if (nextEl.value !== restore.value) nextEl.value = restore.value;
                nextEl.focus?.({ preventScroll: true });
                if (typeof restore.start === 'number') try { nextEl.setSelectionRange?.(restore.start, restore.end); } catch { /* ignore */ }
            }
        } catch { /* non-fatal */ }
    }

    function renderOverview() {
        const archetypes = draft.voiceArchetypes?.archetypes || [];
        const scenarios = (draft.scenarios ||= []);
        const starterCards = (draft.starterCards ||= []);
        const packs = savedSources.packs || [];
        const narr = draft.narrator?.enabled ? draft.narrator : null;
        const narrMode = narr ? (narr.presetKey ? 'genre' : (narr.preset ? 'preset' : 'custom')) : 'default';
        const presetOpts = ['', ...new Set([...(savedSources.dramaticPresets || []), ...(narr?.preset ? [narr.preset] : [])])];
        const anchorOpts = ['', ...new Set([...(savedSources.anchors || []), ...(narr?.anchor ? [narr.anchor] : [])])];
        const paint = draft.painter || {};
        const hasLocalPresets = Boolean(savedSources.dramaticPresets?.length || narr?.preset);
        const subCtx = makeSubCtx();

        setHtml(bodyRef, html`
            ${!hasStory && html`<div class="dep-card dep-card-compact"><div class="dep-muted">Pack Manager mode — edit or import reusable World Packs for New Story.</div></div>`}
            ${renderField({ id: 'wrPackName', label: 'World Pack Name', ph: 'e.g. Sunlit Harbor, Clockwork Guild, Orbital Station 9' }, draft.name || '', subCtx)}
            ${renderField({ id: 'wrAllowPresets', kind: 'checkbox', label: 'Allow locally installed named voice presets' }, !!draft.voicePresets?.allowDefaultPresets, subCtx)}
            ${renderField({ id: 'wrArchetypesEnabled', kind: 'checkbox', label: 'Enable procedural Voice Archetypes' }, draft.voiceArchetypes?.enabled !== false, subCtx)}
            ${renderField({ id: 'wrDefaultAccent', kind: 'select', label: 'Default world accent (other characters)', options: ['', ...TRAITS.accent.filter(a => a !== 'neutral')], empty: 'Neutral (story-agnostic)' }, draft.voiceArchetypes?.defaultAccent || '', subCtx)}

            <div class="dep-card dep-card-compact">
                <div class="dep-card-row">
                    <strong>Narrator Voice</strong>
                    <div class="dep-row dep-no-shrink">
                        ${(narrMode === 'genre' || narrMode === 'custom') && html`<button id="btnWrAudNarr" type="button" class="dep-chip">${auditioningKey === 'narrator' ? 'Stop' : 'Audition'}</button>`}
                        <select id="wrNarrMode" class="dep-select" style="width:auto; max-width:210px;">
                            <option value="default"${narrMode === 'default' ? raw(' selected') : ''}>Default narrator</option>
                            <option value="genre"${narrMode === 'genre' ? raw(' selected') : ''}>Genre preset</option>
                            <option value="preset"${narrMode === 'preset' ? raw(' selected') : ''}${hasLocalPresets ? '' : raw(' disabled')}>${hasLocalPresets ? 'Local voice preset' : 'Local voice preset (none installed)'}</option>
                            <option value="custom"${narrMode === 'custom' ? raw(' selected') : ''}>Custom world narrator</option>
                        </select>
                    </div>
                </div>
                ${narrMode === 'genre' && html`
                    <div class="dep-field dep-mt-sm">
                        <label for="wrNarrGenre">Genre narrator preset</label>
                        <select id="wrNarrGenre" class="dep-select">
                            ${NARRATOR_PRESETS.map(p => html`<option value="${p.id}"${(narr?.presetKey || 'classic-literary') === p.id ? raw(' selected') : ''}>${p.label} — ${p.summary}</option>`)}
                        </select>
                    </div>`}
                ${narrMode === 'preset' && (hasLocalPresets
                    ? html`<div class="dep-field dep-mt-sm"><label for="wrNarrPreset">Voice preset</label><select id="wrNarrPreset" class="dep-select">${raw(selectOptions(presetOpts, narr?.preset || '', 'Choose preset…'))}</select></div>`
                    : html`<div class="dep-muted dep-mt-sm">No local voice presets installed. Add a preset folder or switch to Custom world narrator.</div>`)}
                ${narrMode === 'custom' && html`
                    ${raw(renderTraitGrid('wrNarr', narr, NARR_DEFAULTS))}
                    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:6px; margin-top:6px;">
                        ${renderField({ id: 'wrNarrAnchor', kind: 'select', label: 'Regional anchor', options: anchorOpts, empty: 'None (pure design)' }, narr?.anchor || '', subCtx)}
                        ${renderField({ id: 'wrNarrAnchorBlend', kind: 'number', step: '0.05', min: '0', max: '1', label: 'Blend' }, narr?.anchorBlend ?? 0.45, subCtx)}
                        ${renderField({ id: 'wrNarrSeed', kind: 'number', step: '1', min: '0', label: 'Voice seed', ph: 'Auto' }, narr?.seed ?? '', subCtx)}
                    </div>
                    ${renderField({ id: 'wrNarrInstruct', kind: 'textarea', rows: 2, label: 'Narrator direction (optional)', ph: 'e.g. Epic high-fantasy chronicler baritone with measured gravitas…' }, narr?.instruct || '', subCtx)}`}
            </div>

            <div class="dep-card dep-card-compact">
                <div class="dep-card-row"><strong>Voice Archetypes (${archetypes.length})</strong><button id="btnWrAddArch" type="button" class="dep-chip dep-chip-accent">+ Add archetype</button></div>
                <div class="dep-muted">Each archetype matches species or factions in this story only — zero bleed into other stories.</div>
                ${archetypes.length ? archetypes.map((a, i) => html`
                    <div class="dep-card dep-card-compact dep-mt-sm">
                        <div class="dep-card-row">
                            <div class="dep-minw-0"><strong>${a.label || a.id}</strong><div class="dep-muted">${plural(a.subtypes?.length || 0, 'subtype')}${a.thirdPersonSpeech ? ' · 3rd-person cue' : ''}</div></div>
                            <div class="dep-row dep-no-shrink">
                                <button type="button" class="dep-chip dep-chip-accent" data-wr-edit-arch="${i}">Edit</button>
                                <button type="button" class="dep-chip dep-chip-danger" data-wr-del-arch="${i}">Delete</button>
                            </div>
                        </div>
                        <div class="dep-muted dep-mono dep-text-2xs dep-truncate">/${a.nounPattern || '(set regex)'}/i</div>
                    </div>`)
                    : html`<div class="dep-muted" style="padding:8px 0;">No voice archetypes in this pack yet. Tap <strong>+ Add archetype</strong> to create one.</div>`}
            </div>

            <div class="dep-card dep-card-compact"><div class="dep-card-row">
                <div><strong>Tone Directors &amp; Dramatic Cues</strong><div class="dep-muted">${(draft.voiceDeliveries || []).length ? `${plural(draft.voiceDeliveries.length, 'delivery mood')} · ` : ''}${plural(Object.keys(draft.voiceTone?.presetRoles || {}).length, 'role map')} · ${plural(Object.keys(draft.voiceTone?.directors || {}).length, 'mood director')} · ${plural(Object.keys(draft.voicePerformance?.cues || {}).length, 'cue profile')}</div></div>
                <button id="btnWrEditTone" type="button" class="dep-chip dep-chip-accent">Edit</button>
            </div></div>

            <div class="dep-card dep-card-compact"><div class="dep-card-row">
                <div><strong>Painter Rules</strong><div class="dep-muted">${paint.lorasFile ? `LoRAs: ${paint.lorasFile} · ` : ''}${(paint.moodWords || []).length ? `${plural(paint.moodWords.length, 'mood')} · ` : ''}${plural((paint.detailTriggers || []).length, 'detail trigger')} · ${plural((paint.promptRewrites || []).length, 'rewrite')} · ${plural((paint.poseStates || []).length, 'pose state')}</div></div>
                <button id="btnWrEditPainter" type="button" class="dep-chip dep-chip-accent">Edit</button>
            </div></div>

            <div class="dep-card dep-card-compact">
                <div class="dep-card-row"><strong>Starter Scenarios (${scenarios.length})</strong><button id="btnWrAddSc" type="button" class="dep-chip dep-chip-accent">+ Add scenario</button></div>
                <div class="dep-muted">Shown in <strong>New Story</strong> when this pack is saved, using <code>{name}</code> for the player character.</div>
                ${scenarios.map((sc, idx) => html`<div class="dep-card-row dep-row-sep">
                    <div class="dep-minw-0"><strong>${sc.title || 'Untitled Scenario'}</strong>${sc.genre && html`<span class="dep-muted dep-text-2xs"> · ${sc.genre}</span>`}</div>
                    <div class="dep-row dep-no-shrink">
                        <button type="button" class="dep-chip dep-chip-accent" data-wr-edit-sc="${idx}">Edit</button>
                        <button type="button" class="dep-chip dep-chip-danger" data-wr-del-sc="${idx}">&times;</button>
                    </div>
                </div>`)}
            </div>

            <div class="dep-card dep-card-compact">
                <div class="dep-card-row"><strong>Starter Story Cards (${starterCards.length})</strong>${hasStory && html`<button id="btnWrCaptureCards" type="button" class="dep-chip dep-chip-accent">Capture story's cards</button>`}</div>
                <div class="dep-muted">Automatically seeded into a new story's Story Cards book when starting from this World Pack.</div>
                ${starterCards.length > 0 && html`<div class="dep-row-wrap dep-mt-sm">${starterCards.map((c, idx) => html`<span class="dep-chip">${c.comment} <button type="button" class="dep-chip-x" data-wr-del-card="${idx}" aria-label="Remove ${c.comment}">&times;</button></span>`)}</div>`}
            </div>

            <div class="dep-card dep-card-compact"><div class="dep-card-row">
                <strong>Share / Import Pack JSON</strong>
                <div class="dep-row">
                    <label class="dep-chip dep-clickable">Import JSON<input id="wrImportFile" type="file" accept=".json,application/json" hidden /></label>
                    ${!isTry && html`<button id="btnWrExportJson" type="button" class="dep-chip dep-chip-accent">Export JSON</button>`}
                </div>
            </div></div>

            <details class="dep-studio-box"${packs.length ? raw(' open') : ''}>
                <summary>Saved Local World Packs (${packs.length})</summary>
                <div class="dep-studio-inner">
                    ${isTry && html`<div class="dep-muted">Inside a Try: edits stay ephemeral for this Try. Finish or Keep the Try to save reusable packs to disk.</div>`}
                    ${packs.length ? packs.map(p => html`<div class="dep-card-row dep-row-sep">
                        <div class="dep-minw-0"><strong>${p.name}</strong><div class="dep-muted dep-text-2xs">${plural(p.archetypeCount || 0, 'archetype')} · ${plural(p.subtypeCount || 0, 'subtype')}${p.tags?.length ? ` · ${p.tags.join(' · ')}` : ''}</div></div>
                        <div class="dep-row dep-no-shrink">
                            <button type="button" class="dep-chip" data-wr-load-pack="${p.id}">Load</button>
                            ${!isTry && html`<button type="button" class="dep-chip dep-chip-danger" data-wr-del-pack="${p.id}">Delete</button>`}
                        </div>
                    </div>`)
                        : html`<div class="dep-muted">No World Packs saved yet. Use <strong>Save as pack</strong> below to reuse this setup across stories.</div>`}
                </div>
            </details>`);

        const onAll = (sel, fn) => bodyRef.querySelectorAll(sel).forEach(el => el.addEventListener('click', () => fn(el)));
        bodyRef.querySelector('#wrNarrMode')?.addEventListener('change', (e) => {
            syncActiveForm();
            const m = e.target.value;
            draft.narrator = m === 'genre' ? { enabled: true, presetKey: NARRATOR_PRESETS[0]?.id || 'classic-literary' }
                : (m === 'preset' ? { enabled: true, preset: savedSources.dramaticPresets?.[0] || '' }
                    : (m === 'custom' ? { enabled: true, ...NARR_DEFAULTS, instruct: '' } : null));
            render();
        });
        onAll('#btnWrAudNarr', () => {
            if (!syncActiveForm()) return;
            const n = draft.narrator;
            if (!n?.enabled) return;
            const preset = n.presetKey ? NARRATOR_PRESETS_BY_ID[n.presetKey] : null;
            const sub = preset ? { ...preset.traits, instruct: preset.instruct, seed: preset.seed } : n;
            void runAudition({ id: 'narrator' }, sub, 'narrator');
        });
        bodyRef.querySelector('#wrImportFile')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            try {
                const parsed = JSON.parse(await file.text());
                draft = cloneInitialDraft({ ...(parsed?.rules && typeof parsed.rules === 'object' ? parsed.rules : parsed), enabled: true });
                ownedPackId = '';
                toast(`Loaded "${draft.name}" into editor`, 'ok');
                render();
            } catch (err) { toast(err.message || 'Invalid World Pack JSON', 'error'); }
        });
        onAll('#btnWrAddArch', () => {
            syncActiveForm();
            const list = (draft.voiceArchetypes ||= { enabled: true, archetypes: [] });
            list.enabled = true;
            list.archetypes.push(defaultArchetype(list.archetypes.length + 1));
            view = { kind: 'archetype', archIdx: list.archetypes.length - 1, subIdx: -1 };
            render();
        });
        onAll('[data-wr-edit-arch]', el => { syncActiveForm(); view = { kind: 'archetype', archIdx: Number(el.dataset.wrEditArch), subIdx: -1 }; render(); });
        onAll('[data-wr-del-arch]', el => {
            syncActiveForm();
            const idx = Number(el.dataset.wrDelArch), arch = draft.voiceArchetypes?.archetypes?.[idx];
            if (arch && (!globalThis.confirm || globalThis.confirm(`Remove archetype "${arch.label || arch.id}"?`))) {
                draft.voiceArchetypes.archetypes.splice(idx, 1);
                render();
            }
        });
        onAll('#btnWrEditTone', () => { syncActiveForm(); view = { kind: 'tone', archIdx: -1, subIdx: -1 }; render(); });
        onAll('#btnWrEditPainter', () => { syncActiveForm(); view = { kind: 'painter', archIdx: -1, subIdx: -1 }; render(); });
        onAll('#btnWrAddSc', () => {
            syncActiveForm();
            const list = (draft.scenarios ||= []);
            list.push({ id: `scenario-${list.length + 1}`, title: `Scenario ${list.length + 1}`, genre: 'Fantasy', blurb: '', essentials: 'You are {name}…', opening: '' });
            view = { kind: 'scenario', scIdx: list.length - 1, archIdx: -1, subIdx: -1 };
            render();
        });
        onAll('[data-wr-edit-sc]', el => { syncActiveForm(); view = { kind: 'scenario', scIdx: Number(el.dataset.wrEditSc), archIdx: -1, subIdx: -1 }; render(); });
        onAll('[data-wr-del-sc]', el => { syncActiveForm(); draft.scenarios.splice(Number(el.dataset.wrDelSc), 1); render(); });
        onAll('[data-wr-del-card]', el => { syncActiveForm(); draft.starterCards.splice(Number(el.dataset.wrDelCard), 1); render(); });
        onAll('#btnWrCaptureCards', () => {
            syncActiveForm();
            const entries = (typeof store.getAllBookEntries === 'function'
                ? store.getAllBookEntries().map(r => r.entry)
                : Object.values(store.state.session.bookData?.entries || {})).filter(e => e && !e.disable && e.comment);
            if (!entries.length) return toast('This story has no active Story Cards to capture yet', 'info');
            const seen = new Set((draft.starterCards ||= []).map(c => String(c.comment || '').toLowerCase()));
            let added = 0;
            for (const e of entries) {
                if (seen.has(String(e.comment).toLowerCase())) continue;
                const card = { comment: e.comment, depart_type: e.depart_type || 'character', key: Array.isArray(e.key) ? e.key.slice() : [e.comment], content: e.content || '', constant: Boolean(e.constant) };
                for (const f of CARD_EXTRA_FIELDS) if (f !== 'depart_hidden' && e[f]) card[f] = e[f];
                Object.assign(card, sanitizeCardCastFields(e));
                draft.starterCards.push(card);
                added++;
            }
            toast(added ? `Captured ${plural(added, 'Story Card')} into pack` : 'All active Story Cards are already in this pack', 'ok');
            render();
        });
        onAll('#btnWrExportJson', () => {
            const clean = validateDraftForSave();
            if (!clean) return;
            const url = URL.createObjectURL(new Blob([JSON.stringify(clean, null, 2) + '\n'], { type: 'application/json' }));
            const a = Object.assign(document.createElement('a'), { href: url, download: `${clean.id || 'world-pack'}.worldpack.json` });
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            toast(`Exported ${a.download}`, 'ok');
        });
        onAll('[data-wr-load-pack]', async el => {
            try {
                const res = await api.importWorldRules({ packId: el.dataset.wrLoadPack });
                if (!closed && bodyRef && res?.rules) { draft = cloneInitialDraft(res.rules); ownedPackId = el.dataset.wrLoadPack; toast(`Loaded "${draft.name}" into editor`, 'ok'); render(); }
            } catch (err) { toast(err.message || 'Could not load pack', 'error'); }
        });
        onAll('[data-wr-del-pack]', async el => {
            const id = el.dataset.wrDelPack;
            if (globalThis.confirm && !globalThis.confirm(`Delete saved pack "${id}"? Existing stories keep their own copy.`)) return;
            try { await api.deleteWorldRulesPack(id); if (ownedPackId === id) ownedPackId = ''; toast('Saved pack deleted', 'ok'); onPackSaved?.(null); await refreshSources(); }
            catch (err) { toast(err.message || 'Could not delete pack', 'error'); }
        });
    }

    function render() {
        if (closed || !bodyRef) return;
        const sub = WORLD_RULE_SUBEDITORS[view.kind];
        if (sub) sub.render(makeSubCtx());
        else renderOverview();
    }

    const buttons = [
        { label: 'Cancel', onClick: close => { voices?.stop?.(); close(); } },
        ...(!isTry ? [{
            label: 'Save as pack',
            primary: !hasStory,
            onClick: async () => {
                const clean = validateDraftForSave();
                if (!clean) return;
                let packId = slugify(clean.id && clean.id !== 'default' ? clean.id : clean.name, 'custom-world-rules');
                if (packId === 'default') packId = 'custom-default';
                clean.id = packId;
                try {
                    const packs = sourcesLoaded ? savedSources.packs : ((await api.listWorldRuleSources?.().catch(() => null))?.packs || []);
                    const existing = packs.find(p => p.id === packId);
                    if (existing && ownedPackId !== packId) {
                        const sameOrigin = hasStory && slugify(initialMeta.worldRules?.id || initialMeta.worldRules?.name || '', '') === packId;
                        if (sameOrigin && !clean.scenarios.length && !clean.starterCards.length && (existing.scenarioCount || existing.cardCount)) {
                            const disk = await api.importWorldRules({ packId });
                            if (!disk?.rules) throw new Error('Could not load existing pack to preserve its scenarios and cards');
                            if (disk.rules.scenarios?.length) clean.scenarios = disk.rules.scenarios;
                            if (disk.rules.starterCards?.length) clean.starterCards = disk.rules.starterCards;
                        } else if (globalThis.confirm && !globalThis.confirm(`Overwrite saved pack "${existing.name}"?${existing.scenarioCount || existing.cardCount ? ` This replaces its ${plural(existing.scenarioCount || 0, 'scenario')} and ${plural(existing.cardCount || 0, 'starter card')}.` : ''}`)) return;
                    }
                    if (closed || !bodyRef) return;
                    const res = await api.saveWorldRulesPack({ id: packId, rules: clean });
                    if (closed || !bodyRef) return;
                    ownedPackId = packId;
                    if (res?.pack?.rules) { draft = cloneInitialDraft(res.pack.rules); render(); }
                    toast(`Saved reusable pack "${clean.name}"`, 'ok');
                    onPackSaved?.(res?.pack || null);
                    await refreshSources();
                } catch (err) { toast(err.message || 'Could not save pack', 'error'); }
            },
        }] : []),
        ...(hasStory ? [{
            label: 'Save to story',
            primary: true,
            onClick: async close => {
                if (savingToStory) return;
                const clean = validateDraftForSave();
                if (!clean) return;
                savingToStory = true;
                voices?.stop?.();
                try {
                    const out = await transactMeta(store, () => onApplied?.(clean), (curMeta) => { curMeta.worldRules = clean; }, { toast, errorMessage: 'Could not save World Rules' });
                    if (out.status === 'saved' || out.status === 'conflicted') close();
                } finally { savingToStory = false; }
            },
        }] : []),
    ];

    openModal({
        title: 'World Rules & Voice Archetypes',
        bodyHtml: '<div class="dep-muted">Loading…</div>',
        buttons,
        wide: true,
        onMount: (body) => {
            closed = composing = false;
            bodyRef = body;
            body?.addEventListener?.('compositionstart', onCompStart);
            body?.addEventListener?.('compositionend', onCompEnd);
            render();
            void refreshSources();
        },
        onClose: () => {
            bodyRef?.removeEventListener?.('compositionstart', onCompStart);
            bodyRef?.removeEventListener?.('compositionend', onCompEnd);
            closed = true; composing = false; bodyRef = null;
            if (auditioningKey) { voices?.stop?.(); auditioningKey = ''; }
        },
    });
}
