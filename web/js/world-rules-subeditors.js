/**
 * Declarative schema-driven form & CRUD subeditor engine for World Rules Manager
 * (Archetypes, Subtypes, Scenarios, Tone Directors/Cues/Seeds, and Painter Rules).
 *
 * A single schema drives BOTH HTML rendering and DOM->draft syncing + validation.
 */
import { html, raw, setHtml } from './html.js';
import { STANDARD_EXPRESSION_PRESETS, orderExpressionSlots, parseMoodWords, compileMoodWordsPattern } from '../../shared/lib/pictures.js';
import { STANDARD_DELIVERY_SLOTS, STANDARD_DELIVERY_SLOTS_BY_KEY, isSafeDeliverySlotKey } from '../../shared/lib/voice-traits.js';
import {
    PERF_CUES, PERF_ROUTES, PAINTER_REGEX_LIMITS, slugify, clamp, isValidRegex, parseKnownMap,
    defaultSubtype, formatKnownMap, selectOptions, renderTraitGrid, readTraitGrid,
} from './world-rules-model.js';

const GRID = {
    2: 'dep-grid-2',
    '1-auto': 'dep-grid-1-auto',
    '2-auto': 'dep-grid-2-auto',
    '3-auto': 'dep-grid-3-auto dep-mt-sm',
    '1-74': 'dep-grid-1-74',
};
const MFLUX = html`<span class="dep-chip dep-chip-xs">mflux only</span>`;
const OVERVIEW = { kind: 'overview', archIdx: -1, subIdx: -1 };
const MOOD_PRESET_HINTS = {
    ref_smiling: 'built-in: smile, grin, laugh, happy…',
    ref_angry: 'built-in: angry, furious, glare, scowl…',
    ref_scared: 'built-in: worried, anxious, sad, nervous…',
    ref_terrified: 'built-in: terrified, panic, sob, tears…',
    ref_up: 'built-in: excited, eager, alert, curious…',
};
const MOOD_PRESET_BY_KEY = new Map(STANDARD_EXPRESSION_PRESETS.map(p => [p.key, p]));
const ORDERED_MOOD_PRESETS = orderExpressionSlots(STANDARD_EXPRESSION_PRESETS);

function uniqueName(prefix, usedSet, start = 1) {
    let n = start;
    while (usedSet.has(`${prefix}${n}`)) n++;
    return `${prefix}${n}`;
}

export function renderField(s, val, ctx, row = null) {
    if (s.kind === 'note') return html`<div class="dep-muted dep-text-2xs">${s.text}</div>`;
    if (s.kind === 'traits') return raw(renderTraitGrid(s.prefix, val, s.defaults || {}));
    const idA = s.id ? html` id="${s.id}"` : '';
    const fA = s.f ? html` data-f="${s.f}"` : '';
    const forA = s.id ? html` for="${s.id}"` : '';
    const cls = s.mono ? 'dep-input dep-mono' : 'dep-input';
    const lbl = s.labelHtml ? raw(s.labelHtml) : s.label;
    const ph = typeof s.ph === 'function' ? s.ph(row, ctx) : s.ph;
    const isReadOnly = typeof s.readonly === 'function' ? s.readonly(row, ctx) : !!s.readonly;

    if (s.kind === 'checkbox') {
        return html`<label class="dep-toggle-row"><span>${lbl}</span><input${idA}${fA} type="checkbox"${val ? raw(' checked') : ''} /></label>`;
    }
    let ctrl;
    if (s.kind === 'select') {
        const opts = typeof s.options === 'function' ? s.options(ctx, val) : (s.options || []);
        ctrl = html`<select${idA}${fA} class="dep-select">${raw(selectOptions(opts, val ?? '', s.empty || ''))}</select>`;
    } else if (s.kind === 'textarea') {
        ctrl = html`<textarea${idA}${fA} class="${cls}" rows="${s.rows || 3}"${ph ? html` placeholder="${ph}"` : ''}${isReadOnly ? raw(' readonly') : ''}>${val ?? ''}</textarea>`;
    } else {
        const attrs = [
            s.kind === 'number' ? raw(' type="number"') : '',
            s.step !== undefined ? html` step="${s.step}"` : '',
            s.min !== undefined ? html` min="${s.min}"` : '',
            s.max !== undefined ? html` max="${s.max}"` : '',
            ph ? html` placeholder="${ph}"` : '',
            isReadOnly ? raw(' readonly') : '',
        ];
        ctrl = html`<input${idA}${fA} class="${cls}"${attrs} value="${val ?? ''}" />`;
    }
    if (!lbl && !s.badge) return ctrl;
    return html`<div class="dep-field"><label${forA}>${lbl}${s.badge ? MFLUX : ''}</label>${ctrl}</div>`;
}

function renderBlocks(blocks, target, ctx) {
    return (blocks || []).map(b => {
        if (b.details) {
            const open = ctx._openDetails?.has(b.details) || (typeof b.open === 'function' ? b.open(target, ctx) : !!b.open);
            return html`<details class="dep-studio-box" data-wr-details="${b.details}"${open ? raw(' open') : ''}>
                <summary>${b.details}</summary>
                <div class="dep-studio-inner">${b.help && html`<div class="dep-muted">${b.help}</div>`}${renderBlocks(b.fields, target, ctx)}</div>
            </details>`;
        }
        if (b.row) {
            const cls = b.grid ? (GRID[b.grid] || '') : 'dep-grid-2';
            const style = b.grid && !GRID[b.grid] ? b.grid : '';
            return style
                ? html`<div class="${cls}" style="${style}">${b.row.map(f => renderField(f, f.get ? f.get(target, ctx) : target?.[f.key], ctx))}</div>`
                : html`<div class="${cls}">${b.row.map(f => renderField(f, f.get ? f.get(target, ctx) : target?.[f.key], ctx))}</div>`;
        }
        return renderField(b, b.get ? b.get(target, ctx) : target?.[b.key], ctx);
    });
}

const flatFields = (blocks) => (blocks || []).flatMap(b => (b.details ? flatFields(b.fields) : (b.row || [b])));

function readEl(root, s) {
    const el = root.querySelector(s.id ? `#${s.id}` : `[data-f="${s.f}"]`);
    if (!el) return undefined;
    if (s.kind === 'checkbox') return !!el.checked;
    const v = String(el.value ?? '');
    return s.trim === false ? v : v.trim();
}

function syncFields(bodyRef, blocks, target, ctx, { lenient = false } = {}) {
    const vals = {};
    const fields = flatFields(blocks).filter(f => f.kind !== 'note');
    for (const f of fields) {
        if (f.kind === 'traits') continue;
        const v = readEl(bodyRef, f);
        vals[f.id] = v;
        if (lenient) continue;
        if (f.regex && v && !isValidRegex(v, { maxLen: f.regexMaxLen || 400, flags: f.regexFlags || 'iu' })) { ctx.toast(f.regex, 'error'); return false; }
        if (f.validate && !f.validate(v, ctx)) return false;
    }
    for (const f of fields) {
        if (f.kind === 'traits') { readTraitGrid(bodyRef, f.prefix, target); continue; }
        const v = vals[f.id];
        if (v === undefined) continue;
        if (lenient && ((f.regex && v && !isValidRegex(v, { maxLen: f.regexMaxLen || 400, flags: f.regexFlags || 'iu' })) || (f.validate && !f.validate(v, { ...ctx, toast: () => {} })))) continue;
        if (f.set) { if (f.set(target, v, vals, ctx) === false && !lenient) return false; }
        else if (f.key) {
            if (f.opt) { if (v) target[f.key] = v; else delete target[f.key]; }
            else target[f.key] = f.fallback ? (v || target[f.key] || f.fallback) : v;
        }
    }
    return true;
}

function renderList(spec, rows, ctx) {
    const del = (i, r) => (spec.canDelete && !spec.canDelete(r, i)
        ? ''
        : html`<button type="button" class="dep-chip dep-chip-danger" ${raw(spec.delAttr)}="${i}" title="${spec.delTitle ? spec.delTitle(r, i) : 'Remove item'}" aria-label="${spec.delTitle ? spec.delTitle(r, i) : 'Remove item'}">&times;</button>`);
    const renderRow = (r, i) => {
        const extra = spec.rowExtraAttrs ? spec.rowExtraAttrs(r, i) : '';
        return spec.inline
            ? html`<div class="${GRID[spec.inline]}" ${raw(spec.rowAttr)}="${i}"${extra}>${spec.fields.map(f => renderField(f, r[f.f], ctx, r))}${del(i, r)}</div>`
            : html`<div class="dep-card dep-card-compact dep-mt-sm" ${raw(spec.rowAttr)}="${i}"${extra}>
                ${spec.layout.map((ln, li) => li === 0
                    ? html`<div class="${GRID[ln.grid || '1-auto']}">${ln.row.map(f => renderField(f, r[f.f], ctx, r))}${del(i, r)}</div>`
                    : (ln.row
                        ? html`<div class="${GRID[ln.grid] || ''}">${ln.row.map(f => renderField(f, r[f.f], ctx, r))}</div>`
                        : renderField(ln, r[ln.f], ctx, r)))}
            </div>`;
    };
    const titleText = spec.hideCount ? spec.title : `${spec.title} (${rows.length})`;
    const card = html`<div class="dep-card dep-card-compact">
        <div class="dep-card-row"><strong>${titleText}${spec.badge ? MFLUX : ''}</strong><button id="${spec.addId}" type="button" class="dep-chip dep-chip-accent">${spec.addLabel}</button></div>
        ${spec.help && html`<div class="dep-muted">${raw(spec.help)}</div>`}
        ${rows.map(renderRow)}
    </div>`;
    if (!spec.details) return card;
    const open = ctx._openDetails?.has(spec.key) || (typeof spec.open === 'function' ? spec.open(rows, ctx) : !!spec.open);
    return html`<details class="dep-studio-box" data-wr-details="${spec.key}"${open ? raw(' open') : ''}>
        <summary>${spec.details}</summary>
        <div class="dep-studio-inner">${card}</div>
    </details>`;
}

function readList(bodyRef, spec) {
    const cols = spec.inline ? spec.fields : spec.layout.flatMap(l => l.row || [l]);
    return [...bodyRef.querySelectorAll(`[${spec.rowAttr}]`)].map(el => ({
        ...(spec.readExtra ? spec.readExtra(el) : {}),
        ...Object.fromEntries(cols.map(f => [f.f, readEl(el, f) ?? ''])),
    }));
}

function makeSubeditor(schema) {
    function runSync(ctx, { reason = 'submit', skipListKey = '', skipRowIndex = -1 } = {}) {
        const target = schema.target(ctx);
        if (!target) return true;
        const lenient = reason === 'delete';
        if (!syncFields(ctx.bodyRef, schema.fields, target, ctx, { lenient })) return false;
        if (schema.syncTail && !syncFields(ctx.bodyRef, schema.tailFields, target, ctx, { lenient })) return false;
        for (const list of schema.lists || []) {
            let rows = readList(ctx.bodyRef, list);
            if (skipListKey === list.key && skipRowIndex >= 0 && skipRowIndex < rows.length) {
                rows = list.onDeleteRow
                    ? list.onDeleteRow(rows, skipRowIndex)
                    : rows.filter((_, i) => i !== skipRowIndex);
            }
            if (list.sync(ctx, rows, target, { reason, lenient }) === false && !lenient) return false;
        }
        return schema.afterSync ? (schema.afterSync(ctx, target, { reason, lenient }) !== false || lenient) : true;
    }

    return {
        sync(ctx) {
            return runSync(ctx, { reason: 'submit' });
        },
        render(ctx) {
            const target = schema.target(ctx);
            if (!target) { ctx.setView(OVERVIEW); ctx.render(); return; }
            const prevOpen = new Set();
            ctx.bodyRef?.querySelectorAll?.('details[data-wr-details]')?.forEach(d => {
                if (d.open) prevOpen.add(d.getAttribute('data-wr-details'));
            });
            ctx._openDetails = prevOpen;
            const rowsByKey = Object.fromEntries((schema.lists || []).map(l => [l.key, l.rows(ctx, target)]));
            setHtml(ctx.bodyRef, html`
                <div class="dep-card-row">
                    <strong>${schema.title(target, ctx)}</strong>
                    ${schema.headerRight ? schema.headerRight(target, ctx) : html`<button id="${schema.backId}" type="button" class="dep-btn dep-btn-sm">Back</button>`}
                </div>
                ${renderBlocks(schema.fields, target, ctx)}
                ${(schema.lists || []).map(l => renderList(l, rowsByKey[l.key], ctx))}
                ${schema.extraHtml ? schema.extraHtml(target, ctx) : ''}
                ${renderBlocks(schema.tailFields, target, ctx)}`);
            ctx.bodyRef.querySelector(`#${schema.backId}`)?.addEventListener('click', () => {
                if (schema.validateBack !== false && !runSync(ctx, { reason: 'submit' })) return;
                if (schema.validateBack === false) runSync(ctx, { reason: 'submit' });
                ctx.setView(schema.backView ? schema.backView(ctx.getView()) : OVERVIEW);
                ctx.render();
            });
            for (const l of schema.lists || []) {
                ctx.bodyRef.querySelector(`#${l.addId}`)?.addEventListener('click', () => {
                    if (!runSync(ctx, { reason: 'add' })) return;
                    l.add(ctx, target);
                    ctx.render();
                });
                ctx.bodyRef.querySelectorAll(`[${l.delAttr}]`).forEach(btn => btn.addEventListener('click', () => {
                    const idx = Number(btn.getAttribute(l.delAttr));
                    const domRows = readList(ctx.bodyRef, l);
                    if (domRows.length > idx) {
                        runSync(ctx, { reason: 'delete', skipListKey: l.key, skipRowIndex: idx });
                    } else {
                        l.del(ctx, idx, rowsByKey[l.key], target);
                    }
                    ctx.render();
                }));
            }
            schema.afterRender?.(ctx, target);
        },
    };
}

/* ------------------------------------------------------------------ */
/* Reusable CRUD Helpers + 5 Declarative Subeditor Schemas             */
/* ------------------------------------------------------------------ */

const parseKvLines = (text) => Object.fromEntries(
    String(text || '').split(/\r?\n/).map(l => l.trim()).filter(l => l.indexOf('=') > 0)
        .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
        .filter(([k, v]) => k && v),
);

function perfMapList({ key, title, help, addId, addLabel, rowAttr, delAttr, valField, defaultCue, defaultVal, parseVal, invalidValMsg }) {
    return {
        key, title, help, addId, addLabel, rowAttr, delAttr, inline: '3-auto',
        fields: [{ f: 'preset', mono: 1, label: 'Preset', ph: 'Hero' }, { f: 'cue', kind: 'select', label: 'Cue', options: PERF_CUES }, valField],
        rows: ({ draft }) => Object.entries(draft.voicePerformance?.[key] || {})
            .flatMap(([preset, m]) => Object.entries(m || {}).map(([cue, val]) => ({ preset, cue, [valField.f]: val }))),
        add: ({ draft, getSavedSources }) => {
            const map = ((draft.voicePerformance ||= {})[key] ||= {});
            const knownPresets = [...new Set([...(getSavedSources().dramaticPresets || []), ...Object.keys(map)])].filter(Boolean);
            if (!knownPresets.length) knownPresets.push('Preset1');
            let targetPreset = '';
            let targetCue = '';
            for (const preset of knownPresets) {
                const used = map[preset] || {};
                const freeCue = PERF_CUES.find(c => !(c in used));
                if (freeCue) {
                    targetPreset = preset;
                    targetCue = freeCue;
                    break;
                }
            }
            if (!targetPreset) {
                targetPreset = uniqueName('Preset', new Set(Object.keys(map)), 1);
                targetCue = defaultCue;
            }
            (map[targetPreset] ||= {})[targetCue] = defaultVal;
        },
        del: ({ draft }, i, rows) => {
            const r = rows[i];
            if (r && draft.voicePerformance?.[key]?.[r.preset]) {
                delete draft.voicePerformance[key][r.preset][r.cue];
                if (!Object.keys(draft.voicePerformance[key][r.preset]).length) delete draft.voicePerformance[key][r.preset];
            }
        },
        sync: (ctx, rows, _target, { lenient = false } = {}) => {
            const out = {};
            for (const r of rows) {
                const parsed = parseVal(r[valField.f]);
                if (lenient) {
                    if (r.preset && r.cue) (out[r.preset] ||= {})[r.cue] = parsed !== null ? parsed : r[valField.f];
                    continue;
                }
                if (!r.preset) {
                    ctx.toast(`Enter a preset name for each ${key === 'cues' ? 'dramatic cue' : 'dramatic take seed'} row.`, 'info');
                    return false;
                }
                if (!r.cue || parsed === null) {
                    ctx.toast(invalidValMsg, 'error');
                    return false;
                }
                if (out[r.preset] && Object.hasOwn(out[r.preset], r.cue)) {
                    ctx.toast(`Duplicate ${key === 'cues' ? 'cue routing' : 'take seed'} for "${r.preset}" (${r.cue}).`, 'error');
                    return false;
                }
                (out[r.preset] ||= {})[r.cue] = parsed;
            }
            (ctx._toneMaps ||= {})[key] = out;
        },
    };
}

function arrayList({ key, title, badge, help, addId, addLabel, rowAttr, delAttr, layout, mapRow, emptyItem, buildItem, toDraftRow = null }) {
    return {
        key, title, badge, help, addId, addLabel, rowAttr, delAttr, layout,
        rows: (_ctx, p) => (Array.isArray(p[key]) ? (mapRow ? p[key].map(mapRow) : p[key]) : []),
        add: (_ctx, p) => { const list = (p[key] ||= []); list.push(emptyItem(list)); },
        del: (_ctx, i, _rows, p) => { p[key]?.splice(i, 1); },
        sync: (ctx, rows, p, { reason = 'submit', lenient = false } = {}) => {
            if (lenient) {
                const kept = toDraftRow ? rows.map(r => toDraftRow(r, p)) : rows.map(r => ({ ...r }));
                if (kept.length) p[key] = kept; else delete p[key];
                return;
            }
            const out = [];
            const seen = new Set();
            for (const r of rows) {
                const item = buildItem(r, ctx, p, { reason, seen });
                if (item === false) return false;
                if (item) out.push(item);
            }
            if (out.length) p[key] = out; else delete p[key];
        },
    };
}

function moodWordList({
    key, title, help, addId, addLabel, rowAttr, delAttr, attrPrefix,
    presets, presetsByKey, itemNoun, maxWords, maxPatternLen,
    makeCustomKey, isValidCustomKey = () => true, deleteWhenEmpty = true,
    hasHint = false, layout,
}) {
    const formatWords = (w) => (Array.isArray(w) ? w.join(', ') : String(w || ''));
    const getList = (target) => (Array.isArray(target[key]) ? target[key] : []);
    const lookupPreset = (k) => (presetsByKey instanceof Map ? presetsByKey.get(k) : (Object.hasOwn(presetsByKey, k) ? presetsByKey[k] : null));
    const hasPreset = (k) => Boolean(lookupPreset(k));

    return {
        key, title, hideCount: true, help, addId, addLabel, rowAttr, delAttr,
        rowExtraAttrs: r => html` data-${raw(attrPrefix)}-key="${r.key || ''}" data-${raw(attrPrefix)}-preset="${r.isPreset ? '1' : '0'}"`,
        readExtra: el => ({
            key: el.getAttribute?.(`data-${attrPrefix}-key`) || '',
            isPreset: el.getAttribute?.(`data-${attrPrefix}-preset`) === '1',
        }),
        canDelete: r => !r.isPreset || Boolean(String(r.words || '').trim() || (hasHint && String(r.instructHint || '').trim())),
        delTitle: r => (r.isPreset ? `Clear extra words for ${r.label}` : `Remove ${r.label || `custom ${itemNoun}`}`),
        layout,
        rows: (_ctx, target) => {
            const saved = getList(target);
            const savedByKey = new Map(saved.filter(x => x && typeof x.key === 'string').map(x => [x.key, x]));
            const presetRows = presets.map(pr => ({
                key: pr.key, label: pr.label, words: formatWords(savedByKey.get(pr.key)?.words),
                ...(hasHint ? { instructHint: savedByKey.get(pr.key)?.instructHint || '' } : {}),
                isPreset: true,
            }));
            const customRows = saved.filter(item => item && !hasPreset(item.key)).map(item => ({
                key: item.key || '', label: item.label || '', words: formatWords(item.words),
                ...(hasHint ? { instructHint: item.instructHint || '' } : {}),
                isPreset: false,
            }));
            return [...presetRows, ...customRows];
        },
        add: (ctx, target) => {
            const list = (target[key] ||= []);
            if (list.length >= 16) { ctx.toast(`You can add up to 16 ${itemNoun} entries.`, 'info'); return; }
            list.push({ key: '', label: '', words: [], ...(hasHint ? { instructHint: '' } : {}) });
        },
        onDeleteRow: (rows, idx) => (rows[idx]?.isPreset
            ? rows.map((r, i) => (i === idx ? { ...r, words: '', ...(hasHint ? { instructHint: '' } : {}) } : r))
            : rows.filter((_, i) => i !== idx)),
        del: (_ctx, i, rows, target) => {
            const row = rows?.[i];
            if (!row || !Array.isArray(target[key])) return;
            target[key] = target[key].filter(item => item?.key !== row.key);
            if (deleteWhenEmpty && !target[key].length) delete target[key];
        },
        sync: (ctx, rows, target, { reason = 'submit', lenient = false } = {}) => {
            const out = [];
            const seen = new Set();
            for (const r of rows) {
                const preset = r.isPreset ? lookupPreset(r.key) : null;
                const rawWords = String(r.words || '').trim();
                const hintObj = hasHint && String(r.instructHint || '').trim() ? { instructHint: String(r.instructHint).trim().slice(0, 300) } : {};
                if (preset) {
                    if (!rawWords && !hintObj.instructHint) continue;
                    const words = rawWords ? parseMoodWords(rawWords, { maxWords, maxWordLen: 40 }) : [];
                    if (lenient) { out.push({ key: preset.key, label: preset.label, words: words.length ? words : (rawWords ? [rawWords] : []), ...hintObj }); continue; }
                    if (rawWords && !words.length) { ctx.toast(`Enter valid words (2+ letters or digits) for "${preset.label}".`, 'info'); return false; }
                    let matchPattern = '';
                    if (words.length) {
                        matchPattern = compileMoodWordsPattern(words, { maxLen: maxPatternLen });
                        if (!matchPattern || !isValidRegex(matchPattern, { maxLen: maxPatternLen, flags: 'i' })) { ctx.toast(`Could not compile ${itemNoun} words for "${preset.label}".`, 'error'); return false; }
                    }
                    seen.add(preset.key);
                    out.push({ key: preset.key, label: preset.label, words, ...(matchPattern ? { matchPattern } : {}), ...hintObj });
                    continue;
                }
                const label = String(r.label || '').trim().slice(0, 48);
                const words = parseMoodWords(rawWords, { maxWords, maxWordLen: 40 });
                if (lenient) {
                    out.push({ key: r.key || (label ? makeCustomKey(label) : ''), label, words: words.length ? words : (rawWords ? [rawWords] : []), ...hintObj });
                    continue;
                }
                if (!label && !rawWords && !hintObj.instructHint) {
                    if (reason === 'add') { ctx.toast(`Fill in or remove the blank ${itemNoun} before adding another.`, 'info'); return false; }
                    continue;
                }
                if (!label) { ctx.toast(`Enter a name for each custom ${itemNoun}.`, 'info'); return false; }
                if (!words.length) { ctx.toast(`Enter at least one trigger word (2+ letters or digits) for "${label}".`, 'info'); return false; }
                const customKey = makeCustomKey(label);
                if (!isValidCustomKey(customKey) || hasPreset(customKey) || seen.has(customKey)) {
                    ctx.toast(`"${label}" already exists or uses a reserved key.`, 'error');
                    return false;
                }
                const matchPattern = compileMoodWordsPattern(words, { maxLen: maxPatternLen });
                if (!matchPattern || !isValidRegex(matchPattern, { maxLen: maxPatternLen, flags: 'i' })) { ctx.toast(`Could not compile ${itemNoun} words for "${label}".`, 'error'); return false; }
                seen.add(customKey);
                out.push({ key: customKey, label, words, matchPattern, ...hintObj });
            }
            if (out.length > 16) out.length = 16;
            if (out.length || !deleteWhenEmpty) target[key] = out; else delete target[key];
        },
    };
}

const SCHEMAS = {
    archetype: {
        target: ctx => ctx.draft.voiceArchetypes?.archetypes?.[ctx.getView().archIdx],
        title: a => `Archetype: ${a.label || a.id}`,
        backId: 'btnWrBackOverview',
        fields: [
            { row: [
                { id: 'wrArchLabel', label: 'Display label', key: 'label', ph: 'e.g. Automaton', fallback: 'Archetype' },
                { id: 'wrArchId', label: 'Archetype ID', key: 'id', mono: 1, ph: 'automaton', set: (a, v) => { a.id = slugify(v || a.label, a.id || 'archetype'); } },
            ] },
            { id: 'wrArchNoun', label: 'Match nouns (regex)', key: 'nounPattern', mono: 1, ph: '\\bautomaton\\b', regex: 'Match nouns pattern is not a valid regex' },
            { id: 'wrArchExclude', label: 'Exclude pattern (optional regex)', key: 'excludePattern', mono: 1, opt: 1, ph: 'e.g. \\b(?:human|android)\\b', regex: 'Exclude pattern is not a valid regex' },
            { id: 'wrArchThird', kind: 'checkbox', label: 'Third-person speech cue (character speaks of self in 3rd person)', key: 'thirdPersonSpeech' },
            { id: 'wrArchKnown', kind: 'textarea', mono: 1, rows: 3, trim: false, label: 'Known character hints (one per line: name = description)', ph: 'mira = young female\nbrasswick = elderly male', get: a => formatKnownMap(a.known), set: (a, v) => { a.known = parseKnownMap(v); } },
        ],
        extraHtml: (arch, ctx) => {
            const v = ctx.getView(), aud = ctx.getAuditioningKey(), subs = arch.subtypes || [];
            return html`<div class="dep-card dep-card-compact">
                <div class="dep-card-row"><strong>Subtypes (${subs.length})</strong><button id="btnWrAddSub" type="button" class="dep-chip dep-chip-accent">+ Add subtype</button></div>
                ${subs.map((s, j) => {
                    const key = `${v.archIdx}:${j}`, vtl = Array.isArray(s.vtlShift) ? `${s.vtlShift[0]}–${s.vtlShift[1]}` : '1.0';
                    const filters = [s.match?.age?.join('/'), s.match?.gender?.join('/'), s.match?.cuePattern ? 'cue' : ''].filter(Boolean).join(' · ') || 'fallback';
                    return html`<div class="dep-card dep-card-compact dep-mt-sm"><div class="dep-card-row dep-nowrap">
                        <div class="dep-minw-0"><strong class="dep-truncate" style="display:block;">${s.id}</strong><div class="dep-muted dep-truncate">${filters} · ${s.accent} · VTL ${vtl}</div></div>
                        <div class="dep-row dep-no-shrink">
                            <button type="button" class="dep-chip" data-wr-aud-sub="${j}">${aud === key ? 'Stop' : 'Audition'}</button>
                            <button type="button" class="dep-chip dep-chip-accent" data-wr-edit-sub="${j}">Edit</button>
                            ${subs.length > 1 && html`<button type="button" class="dep-chip dep-chip-danger" data-wr-del-sub="${j}" aria-label="Remove subtype" title="Remove subtype">&times;</button>`}
                        </div>
                    </div></div>`;
                })}
            </div>`;
        },
        afterRender: (ctx, arch) => {
            const { bodyRef, getView, setView, syncActiveForm, runAudition, render } = ctx;
            const archIdx = getView().archIdx;
            const on = (sel, fn) => bodyRef.querySelectorAll(sel).forEach(el => el.addEventListener('click', () => { if (syncActiveForm()) fn(el); }));
            on('#btnWrAddSub', () => {
                const subs = (arch.subtypes ||= []);
                const used = new Set(subs.map(s => String(s?.id || '')));
                subs.push(defaultSubtype(uniqueName('subtype-', used, 1)));
                setView({ kind: 'subtype', archIdx, subIdx: subs.length - 1 });
                render();
            });
            on('[data-wr-edit-sub]', b => { setView({ kind: 'subtype', archIdx, subIdx: Number(b.dataset.wrEditSub) }); render(); });
            on('[data-wr-del-sub]', b => { arch.subtypes.splice(Number(b.dataset.wrDelSub), 1); render(); });
            on('[data-wr-aud-sub]', b => { const j = Number(b.dataset.wrAudSub); if (arch.subtypes?.[j]) void runAudition(arch, arch.subtypes[j], `${archIdx}:${j}`); });
        },
    },

    subtype: {
        target: ctx => { const v = ctx.getView(); return ctx.draft.voiceArchetypes?.archetypes?.[v.archIdx]?.subtypes?.[v.subIdx]; },
        title: s => `Subtype: ${s.id}`,
        backId: 'btnWrBackArch',
        backView: v => ({ kind: 'archetype', archIdx: v.archIdx, subIdx: -1 }),
        headerRight: (_s, ctx) => {
            const v = ctx.getView();
            return html`<div class="dep-row">
                <button id="btnWrAudThisSub" type="button" class="dep-chip dep-chip-accent">${ctx.getAuditioningKey() === `${v.archIdx}:${v.subIdx}` ? 'Stop audition' : 'Audition'}</button>
                <button id="btnWrBackArch" type="button" class="dep-btn dep-btn-sm">Back</button>
            </div>`;
        },
        fields: [
            { id: 'wrSubId', label: 'Subtype ID', key: 'id', mono: 1, set: (s, v) => { s.id = slugify(v || s.id, 'subtype'); } },
            { row: [
                { id: 'wrSubMatchAge', kind: 'select', label: 'Match age', options: ['', 'young', 'adult', 'old'], empty: 'Any age', get: s => s.match?.age?.[0] || '', set: () => {} },
                { id: 'wrSubMatchGender', kind: 'select', label: 'Match gender', options: ['', 'male', 'female', 'neutral'], empty: 'Any gender', get: s => s.match?.gender?.[0] || '', set: () => {} },
            ] },
            { id: 'wrSubCue', label: 'Extra cue regex (optional — boosts match score)', mono: 1, ph: 'e.g. \\b(?:grumpy|bitter|ancient)\\b', regex: 'Cue pattern is not a valid regex', get: s => s.match?.cuePattern || '', set: (s, cue, vals) => {
                s.match = { ...(vals.wrSubMatchAge ? { age: [vals.wrSubMatchAge] } : {}), ...(vals.wrSubMatchGender ? { gender: [vals.wrSubMatchGender] } : {}), ...(cue ? { cuePattern: cue } : {}) };
            } },
            { kind: 'traits', prefix: 'wrSub', get: s => s },
            { id: 'wrSubInstruct', kind: 'textarea', rows: 3, label: 'VoiceDesign instruct (timbre, accent, cadence)', key: 'instruct', ph: 'Describe vocal physiology, accent, and delivery…' },
            { id: 'wrSubAudition', kind: 'textarea', rows: 2, label: 'Audition reference line', key: 'auditionText' },
            { row: [
                { id: 'wrSubVtlMin', kind: 'number', mono: 1, step: '0.01', min: '0.80', max: '1.25', label: 'VTL min (0.80–1.25)', get: s => (Array.isArray(s.vtlShift) ? s.vtlShift[0] : (Number(s.vtlShift) || 1.0)), set: () => {} },
                { id: 'wrSubVtlMax', kind: 'number', mono: 1, step: '0.01', min: '0.80', max: '1.25', label: 'VTL max (0.80–1.25)', get: s => (Array.isArray(s.vtlShift) ? s.vtlShift[1] : (Number(s.vtlShift) || 1.0)), set: (s, v, vals) => {
                    const lo = clamp(vals.wrSubVtlMin, 0.80, 1.25, 1.0), hi = clamp(v, 0.80, 1.25, lo);
                    s.vtlShift = lo <= hi ? [lo, hi] : [hi, lo];
                } },
            ] },
            { kind: 'note', text: '<1.0 deeper/larger vocal tract · 1.0 natural · >1.0 smaller/higher creature timbre' },
            { row: [
                { id: 'wrSubAnchor', kind: 'select', label: 'Optional accent anchor', empty: 'None', key: 'anchor', options: (ctx, val) => ['', ...new Set([...(ctx.getSavedSources().anchors || []), ...(val ? [val] : [])])], set: () => {} },
                { id: 'wrSubAnchorBlend', kind: 'number', mono: 1, step: '0.05', min: '0', max: '1', label: 'Anchor blend (0–1)', get: s => s.anchorBlend ?? 0.55, set: (s, v, vals) => {
                    if (vals.wrSubAnchor) { s.anchor = vals.wrSubAnchor; s.anchorBlend = clamp(v, 0, 1, 0.55); }
                    else { delete s.anchor; delete s.anchorBlend; }
                } },
            ] },
            { id: 'wrSubDramatic', kind: 'select', label: 'Dramatic cue inheritance (optional)', empty: 'None', key: 'dramaticPreset', opt: 1, options: (ctx, val) => ['', ...new Set([...(ctx.getSavedSources().dramaticPresets || []), ...(val ? [val] : [])])] },
        ],
        afterRender: (ctx, sub) => {
            const v = ctx.getView(), arch = ctx.draft.voiceArchetypes?.archetypes?.[v.archIdx];
            ctx.bodyRef.querySelector('#btnWrAudThisSub')?.addEventListener('click', () => { if (ctx.syncActiveForm() && arch) void ctx.runAudition(arch, sub, `${v.archIdx}:${v.subIdx}`); });
        },
    },

    scenario: {
        target: ctx => ctx.draft.scenarios?.[ctx.getView().scIdx],
        title: sc => `Starter Scenario: ${sc.title || 'Scenario'}`,
        backId: 'btnWrBackSc',
        validateBack: false,
        fields: [
            { row: [
                { id: 'wrScTitle', label: 'Title', key: 'title', set: (sc, v) => { sc.title = v || sc.title || 'Scenario'; sc.id = slugify(sc.title, sc.id || 'scenario'); } },
                { id: 'wrScGenre', label: 'Genre', key: 'genre', ph: 'e.g. High Fantasy' },
            ] },
            { id: 'wrScBlurb', label: 'Short blurb', key: 'blurb' },
            { id: 'wrScEssentials', kind: 'textarea', rows: 4, trim: false, label: 'Plot Essentials (use {name} for player)', key: 'essentials' },
            { id: 'wrScOpening', kind: 'textarea', rows: 5, trim: false, label: 'Opening passage (use {name} for player)', key: 'opening' },
        ],
    },

    tone: {
        target: ctx => ctx.draft,
        title: () => 'Tone Directors & Dramatic Cues',
        backId: 'btnWrBackTone',
        fields: [{
            id: 'wrToneRoles', kind: 'textarea', mono: 1, rows: 3, trim: false,
            labelHtml: 'Preset-to-character roles (one per line: <code>PresetID = Name</code>)', ph: 'Hero = Captain Elena\nGuide = Archivist Sol',
            get: d => Object.entries(d.voiceTone?.presetRoles || {}).map(([k, v]) => `${k} = ${v}`).join('\n'),
            set: (d, v) => { d.voiceTone = { ...(d.voiceTone || {}), presetRoles: parseKvLines(v) }; },
        }],
        lists: [
            moodWordList({
                key: 'voiceDeliveries', title: 'Delivery Mood Words',
                help: 'World-wide trigger words next to dialogue that switch expressive delivery (whisper, tender, playful, angry, shy, excited) without needing extra AI calls.',
                addId: 'btnWrAddVoiceDeliv', addLabel: '+ Add delivery mood', rowAttr: 'data-wr-vdeliv-row', delAttr: 'data-wr-del-vdeliv',
                attrPrefix: 'vdeliv', presets: STANDARD_DELIVERY_SLOTS, presetsByKey: STANDARD_DELIVERY_SLOTS_BY_KEY,
                itemNoun: 'delivery mood', maxWords: 16, maxPatternLen: 800, deleteWhenEmpty: false, hasHint: true,
                makeCustomKey: label => slugify(label, 'mood').slice(0, 28),
                isValidCustomKey: isSafeDeliverySlotKey,
                layout: [
                    { grid: '1-auto', row: [{ f: 'label', label: 'Delivery mood', readonly: r => !!r?.isPreset, ph: 'e.g. Sarcastic' }] },
                    { f: 'words', label: 'Trigger words (comma-separated)', ph: r => (r?.isPreset ? `built-in: ${(STANDARD_DELIVERY_SLOTS_BY_KEY[r.key]?.defaultMoodWords || []).slice(0, 5).join(', ')}…` : 'e.g. deadpan, dryly, sarcastic') },
                    { f: 'instructHint', label: 'Optional style direction', ph: r => (r?.isPreset ? (STANDARD_DELIVERY_SLOTS_BY_KEY[r.key]?.instructHint || '') : 'e.g. dry deadpan sarcasm, flat cadence') },
                ],
            }),
            {
                key: 'dirs', title: 'Custom Mood Directors', help: 'Custom prompt and extra moods for specific speakers.',
                addId: 'btnWrAddDir', addLabel: '+ Add director', rowAttr: 'data-wr-dir-row', delAttr: 'data-wr-del-dir',
                layout: [
                    { grid: '2-auto', row: [{ f: 'who', label: 'Speaker name' }, { f: 'extraTones', label: 'Extra moods (comma)', ph: 'playful, flirty' }] },
                    { f: 'instructions', kind: 'textarea', rows: 4, label: 'Director instructions' },
                ],
                rows: ({ draft }) => Object.entries(draft.voiceTone?.directors || {}).map(([who, c]) => ({ who, extraTones: (c?.extraTones || []).join(', '), instructions: c?.instructions || '' })),
                add: ({ draft }) => {
                    const dirs = ((draft.voiceTone ||= { presetRoles: {}, directors: {} }).directors ||= {});
                    const nextKey = uniqueName('Character ', new Set(Object.keys(dirs)), 1);
                    dirs[nextKey] = { extraTones: [], instructions: '' };
                },
                del: ({ draft }, i) => { const k = Object.keys(draft.voiceTone?.directors || {})[i]; if (k) delete draft.voiceTone.directors[k]; },
                sync: (ctx, rows, _target, { lenient = false } = {}) => {
                    const directors = {};
                    for (const r of rows) {
                        const extraTones = r.extraTones.split(',').map(s => s.trim()).filter(Boolean);
                        if (lenient) {
                            if (r.who) directors[r.who] = { extraTones, instructions: r.instructions || '' };
                            continue;
                        }
                        if (!r.who && !r.instructions && !extraTones.length) continue;
                        if (!r.who) {
                            ctx.toast('Enter a speaker name for each mood director.', 'info');
                            return false;
                        }
                        if (!r.instructions && !extraTones.length) {
                            ctx.toast(`Add extra moods or instructions for "${r.who}" before continuing.`, 'info');
                            return false;
                        }
                        if (Object.hasOwn(directors, r.who)) {
                            ctx.toast(`Duplicate mood director for "${r.who}".`, 'error');
                            return false;
                        }
                        directors[r.who] = { ...(extraTones.length ? { extraTones } : {}), ...(r.instructions ? { instructions: r.instructions } : {}) };
                    }
                    ctx.draft.voiceTone = { ...(ctx.draft.voiceTone || {}), directors };
                },
            },
            perfMapList({
                key: 'cues', title: 'Dramatic Cue Routing', help: "Map a preset's dramatic cue (e.g. scream, whine) to a safe delivery take.",
                addId: 'btnWrAddCue', addLabel: '+ Add cue', rowAttr: 'data-wr-cue-row', delAttr: 'data-wr-del-cue',
                valField: { f: 'route', kind: 'select', label: 'Route', options: PERF_ROUTES },
                defaultCue: 'scream', defaultVal: 'yell', parseVal: v => v || null,
                invalidValMsg: 'Select a valid cue and delivery route.',
            }),
            perfMapList({
                key: 'seeds', title: 'Dramatic Take Seeds', help: 'Pin a reproducible seed for a specific preset + cue.',
                addId: 'btnWrAddSeed', addLabel: '+ Add seed', rowAttr: 'data-wr-seed-row', delAttr: 'data-wr-del-seed',
                valField: { f: 'seed', kind: 'number', mono: 1, min: '0', step: '1', label: 'Seed' },
                defaultCue: 'yell', defaultVal: 1000,
                parseVal: v => { const n = Number(v); return (v !== '' && Number.isInteger(n) && n >= 0 && n <= 0xffffffff) ? n : null; },
                invalidValMsg: 'Enter a valid whole-number seed (0 to 4294967295).',
            }),
        ],
        tailFields: [{
            details: 'Advanced Performance Overrides (openings, alarms, reactionLines JSON)',
            help: 'Optional SHA-pinned openings, composite alarms, and fixed reaction lines.',
            open: d => Object.keys(d.voicePerformance || {}).some(k => k !== 'cues' && k !== 'seeds'),
            fields: [{
                id: 'wrVoicePerfJson', kind: 'textarea', mono: 1, rows: 6, ph: '{"openings": {}, "alarms": {}, "reactionLines": {}}',
                get: d => { const rest = { ...(d.voicePerformance || {}) }; delete rest.cues; delete rest.seeds; return Object.keys(rest).length ? JSON.stringify(rest, null, 2) : ''; },
            }],
        }],
        afterSync: (ctx, draft, { lenient = false } = {}) => {
            let nextPerf = {};
            const rawPerf = readEl(ctx.bodyRef, { id: 'wrVoicePerfJson' });
            if (rawPerf) {
                try {
                    const parsed = JSON.parse(rawPerf);
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Must be a JSON object');
                    nextPerf = parsed;
                } catch (err) {
                    if (lenient) {
                        const existing = { ...(draft.voicePerformance || {}) };
                        delete existing.cues;
                        delete existing.seeds;
                        nextPerf = existing;
                    } else {
                        ctx.toast(`Advanced Performance JSON error: ${err.message}`, 'error');
                        return false;
                    }
                }
            }
            for (const key of ['cues', 'seeds']) {
                const map = ctx._toneMaps?.[key];
                if (map && Object.keys(map).length) nextPerf[key] = map; else delete nextPerf[key];
            }
            draft.voicePerformance = nextPerf;
            return true;
        },
    },

    painter: {
        target: ctx => (ctx.draft.painter ||= {}),
        title: () => 'Painter Rules',
        backId: 'btnWrBackPainter',
        syncTail: true,
        fields: [
            {
                id: 'wrPaintLorasFile', label: 'Local character LoRAs file', badge: 1, mono: 1, key: 'lorasFile', opt: 1, ph: 'Optional .json basename (e.g. loras.json)',
                validate: (v, ctx) => (!v || /^[a-z0-9][a-z0-9._-]{0,63}\.json$/i.test(v)) || (ctx.toast('LoRA filename must be a simple .json basename (e.g. loras.json)', 'error'), false),
            },
            { row: [
                { id: 'wrPaintNoun', label: 'Subject noun', key: 'subjectNoun', opt: 1, ph: 'e.g. elf, dwarf, android' },
                { id: 'wrPaintSame', label: 'Reference similarity note', key: 'defaultSameFeatures', opt: 1, ph: 'the same face, eyes, and build' },
            ] },
        ],
        lists: [
            moodWordList({
                key: 'moodWords', title: 'Mood words',
                help: 'Words in the scene that switch a character’s expression portrait. Built-in words always work. <a class="dep-inline-link" href="/guide#mood-words" target="_blank" rel="noopener">Learn more</a>',
                addId: 'btnWrAddMood', addLabel: '+ Add mood', rowAttr: 'data-wr-mood-row', delAttr: 'data-wr-del-mood',
                attrPrefix: 'mood', presets: ORDERED_MOOD_PRESETS, presetsByKey: MOOD_PRESET_BY_KEY,
                itemNoun: 'mood', maxWords: 24, maxPatternLen: PAINTER_REGEX_LIMITS.poseMatchPattern,
                makeCustomKey: label => `ref_${slugify(label, 'mood').slice(0, 40)}`,
                layout: [
                    { grid: '1-auto', row: [{ f: 'label', label: 'Mood', readonly: r => !!r?.isPreset, ph: 'e.g. Sulky' }] },
                    { f: 'words', label: 'Words that trigger it', ph: r => (r?.isPreset ? (MOOD_PRESET_HINTS[r.key] || 'extra words, comma-separated') : 'e.g. pout, sulk, huff') },
                ],
            }),
            arrayList({
                key: 'detailTriggers', title: 'Visual Detail Triggers', help: 'When scene text matches a regex, inject a visual detail hint into the image prompt.',
                addId: 'btnWrAddTrig', addLabel: '+ Add trigger', rowAttr: 'data-wr-trig-row', delAttr: 'data-wr-del-trig',
                layout: [{ grid: '1-auto', row: [{ f: 'pattern', mono: 1, label: 'Match regex' }] }, { f: 'hint', label: 'Visual hint' }],
                emptyItem: () => ({ pattern: '', hint: '' }),
                buildItem: (r, ctx, _p, { reason }) => {
                    if (!r.pattern && !r.hint) {
                        if (reason === 'add') {
                            ctx.toast('Fill in or remove the blank detail trigger before adding another.', 'info');
                            return false;
                        }
                        return null;
                    }
                    if (!r.pattern || !r.hint) {
                        ctx.toast('Each visual detail trigger needs both a match regex and a visual hint.', 'info');
                        return false;
                    }
                    if (!isValidRegex(r.pattern, { maxLen: PAINTER_REGEX_LIMITS.detailTrigger, flags: 'i' })) { ctx.toast(`Invalid detail trigger regex: ${r.pattern}`, 'error'); return false; }
                    return { pattern: r.pattern, hint: r.hint };
                },
            }),
            arrayList({
                key: 'promptRewrites', title: 'Prompt Rewrites', help: 'Rewrite phrasing before image synthesis (supports <code>{article}</code> and <code>{1}</code>).',
                addId: 'btnWrAddRw', addLabel: '+ Add rewrite', rowAttr: 'data-wr-rw-row', delAttr: 'data-wr-del-rw',
                layout: [
                    { grid: '1-auto', row: [{ f: 'pattern', mono: 1, label: 'Match regex' }] },
                    { grid: 2, row: [{ f: 'contextPattern', mono: 1, label: 'Context regex (optional)' }, { f: 'replacement', label: 'Replacement' }] },
                ],
                emptyItem: () => ({ pattern: '', contextPattern: '', replacement: '' }),
                buildItem: (r, ctx, _p, { reason }) => {
                    if (!r.pattern && !r.contextPattern && !r.replacement) {
                        if (reason === 'add') {
                            ctx.toast('Fill in or remove the blank prompt rewrite before adding another.', 'info');
                            return false;
                        }
                        return null;
                    }
                    if (!r.pattern || !r.replacement) {
                        ctx.toast('Each prompt rewrite needs both a match regex and a replacement.', 'info');
                        return false;
                    }
                    if (!isValidRegex(r.pattern, { maxLen: PAINTER_REGEX_LIMITS.promptRewritePattern, flags: 'i' })
                        || (r.contextPattern && !isValidRegex(r.contextPattern, { maxLen: PAINTER_REGEX_LIMITS.promptRewriteContext, flags: 'i' }))) {
                        ctx.toast(`Invalid prompt rewrite regex: ${r.pattern || r.contextPattern}`, 'error');
                        return false;
                    }
                    return { pattern: r.pattern, ...(r.contextPattern ? { contextPattern: r.contextPattern } : {}), replacement: r.replacement };
                },
            }),
            {
                ...arrayList({
                    key: 'poseStates', title: 'Pose States & Edit Passes', badge: 1, help: 'Alternate references and post-paint FLUX edit passes triggered by prompt phrases.',
                    addId: 'btnWrAddPose', addLabel: '+ Add pose', rowAttr: 'data-wr-pose-row', delAttr: 'data-wr-del-pose',
                    layout: [
                        { grid: '2-auto', row: [{ f: 'id', mono: 1, label: 'Pose ID' }, { f: 'altRefKey', mono: 1, label: 'Alt ref key', ph: 'e.g. ref_scared' }] },
                        { f: 'trigger', label: 'Trigger phrase (optional if match regex set)' },
                        { f: 'matchPattern', mono: 1, label: 'Per-character match regex (optional)', ph: 'e.g. \\b(?:smil|grin)\\w*\\b' },
                        { f: 'stripPattern', mono: 1, label: 'Strip regex (optional)' },
                        { grid: 2, row: [{ f: 'refLineSingle', label: 'Ref line (single, supports {name})' }, { f: 'refLinePlural', label: 'Ref line (plural)' }] },
                        { grid: '1-74', row: [{ f: 'editPrompt', kind: 'textarea', rows: 2, label: 'Edit prompt (supports {who})' }, { f: 'editRepeats', kind: 'number', mono: 1, min: '1', max: '4', label: 'Repeats' }] },
                    ],
                    mapRow: ps => ({ ...ps, editRepeats: ps.editRepeats || 1 }),
                    emptyItem: list => {
                        const used = new Set((list || []).map(x => String(x?.id || '')));
                        return { id: uniqueName('pose-', used, 1), trigger: '', matchPattern: '', editPrompt: '', editRepeats: 1 };
                    },
                    toDraftRow: (r, p) => {
                        const id = slugify(r.id, '') || r.id || '';
                        const existing = (p.poseStates || []).find(x => x.id === id);
                        return {
                            ...(existing?.skipIfAllCharField ? { skipIfAllCharField: existing.skipIfAllCharField } : {}),
                            id: r.id,
                            altRefKey: r.altRefKey,
                            trigger: r.trigger,
                            matchPattern: r.matchPattern,
                            stripPattern: r.stripPattern,
                            refLineSingle: r.refLineSingle,
                            refLinePlural: r.refLinePlural,
                            editPrompt: r.editPrompt,
                            editRepeats: Math.max(1, Math.min(4, Number(r.editRepeats) || 1)),
                        };
                    },
                    buildItem: (r, ctx, p, { reason, seen }) => {
                        const id = slugify(r.id, '');
                        const hasAnyExtra = Boolean(r.matchPattern || r.stripPattern || r.altRefKey || r.refLineSingle || r.refLinePlural || r.editPrompt);
                        if (!id && !r.trigger && !hasAnyExtra) {
                            if (reason === 'add') {
                                ctx.toast('Fill in or remove the blank pose state before adding another.', 'info');
                                return false;
                            }
                            return null;
                        }
                        if (!id || (!r.trigger && !r.matchPattern)) {
                            ctx.toast('Each pose state needs a Pose ID and either a trigger phrase or per-character match regex.', 'info');
                            return false;
                        }
                        if (seen.has(id)) {
                            ctx.toast(`Duplicate Pose ID "${id}".`, 'error');
                            return false;
                        }
                        seen.add(id);
                        if (r.matchPattern && !isValidRegex(r.matchPattern, { maxLen: PAINTER_REGEX_LIMITS.poseMatchPattern, flags: 'i' })) { ctx.toast(`Invalid pose matchPattern on "${id}"`, 'error'); return false; }
                        if (r.stripPattern && !isValidRegex(r.stripPattern, { maxLen: PAINTER_REGEX_LIMITS.poseStripPattern, flags: 'i' })) { ctx.toast(`Invalid pose stripPattern on "${id}"`, 'error'); return false; }
                        const existing = (p.poseStates || []).find(x => x.id === id);
                        const editRepeats = Math.max(1, Math.min(4, Number(r.editRepeats) || 1));
                        return {
                            ...(existing?.skipIfAllCharField ? { skipIfAllCharField: existing.skipIfAllCharField } : {}),
                            id,
                            ...(r.trigger ? { trigger: r.trigger } : {}),
                            ...(r.matchPattern ? { matchPattern: r.matchPattern } : {}),
                            ...(r.stripPattern ? { stripPattern: r.stripPattern } : {}),
                            ...(r.altRefKey ? { altRefKey: r.altRefKey } : {}),
                            ...(r.refLineSingle ? { refLineSingle: r.refLineSingle } : {}),
                            ...(r.refLinePlural ? { refLinePlural: r.refLinePlural } : {}),
                            ...(r.editPrompt ? { editPrompt: r.editPrompt, editRepeats } : {}),
                        };
                    },
                }),
                details: 'Advanced: pose states & regex',
            },
        ],
        tailFields: [{
            details: 'Advanced Scene Patterns',
            fields: [
                { id: 'wrPaintGenStrip', label: 'Generic look strip regex', mono: 1, key: 'genericLookStripPattern', opt: 1, regex: 'Painter regex "genericLookStripPattern" is invalid', regexMaxLen: PAINTER_REGEX_LIMITS.genericLookStripPattern, regexFlags: 'i' },
                { id: 'wrPaintHuman', kind: 'textarea', rows: 2, mono: 1, label: 'Human detection regex', key: 'humanPattern', opt: 1, regex: 'Painter regex "humanPattern" is invalid', regexMaxLen: PAINTER_REGEX_LIMITS.humanPattern, regexFlags: 'i' },
                { id: 'wrPaintOthers', kind: 'textarea', rows: 2, mono: 1, label: 'Other-characters detection regex', key: 'othersPattern', opt: 1, regex: 'Painter regex "othersPattern" is invalid', regexMaxLen: PAINTER_REGEX_LIMITS.othersPattern, regexFlags: 'i' },
            ],
        }],
    },
};

export const WORLD_RULE_SUBEDITORS = Object.fromEntries(
    Object.entries(SCHEMAS).map(([k, schema]) => [k, makeSubeditor(schema)]),
);
