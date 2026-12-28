/**
 * Pure World Rules & Voice Archetypes draft defaults, trait-grid helpers, and validators.
 */
import { escapeHtml, compileSafeUserRegex, slugifyId } from '../../shared/lib/text.js';
import { VOICE_TRAITS as TRAITS } from '../../shared/lib/voice-traits.js';
import {
    PERF_CUES,
    PERF_ROUTES,
    PAINTER_REGEX_LIMITS,
    DEFAULT_REGIONAL_ANCHORS,
    DEFAULT_AUDITION_TEXT,
    createEmptyWorldRules,
} from '../../shared/lib/world-rules.js';

export { PERF_CUES, PERF_ROUTES, PAINTER_REGEX_LIMITS, DEFAULT_REGIONAL_ANCHORS };

export function slugify(text, fallback = 'custom') {
    return slugifyId(text, { fallback, maxLen: 48 });
}

export function clamp(val, lo, hi, fallback) {
    if (val === null || val === undefined || (typeof val === 'string' && !val.trim())) return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(Math.min(hi, Math.max(lo, n)) * 1000) / 1000;
}

export function isValidRegex(pat, { maxLen = 400, flags = 'iu' } = {}) {
    if (!pat) return true;
    return compileSafeUserRegex(pat, flags, maxLen) !== null;
}

export function defaultSubtype(id = 'default') {
    return {
        id,
        match: {},
        accent: 'neutral',
        age: 'adult',
        register: 'androgynous',
        pitch: 'mid',
        texture: 'clear',
        pace: 'conversational',
        tone: 'natural',
        instruct: '',
        auditionText: DEFAULT_AUDITION_TEXT,
        vtlShift: [1.0, 1.0],
        anchor: '',
        anchorBlend: 0.55,
        dramaticPreset: '',
    };
}

export function defaultArchetype(index = 1) {
    return {
        id: `archetype-${index}`,
        label: `New Archetype ${index}`,
        nounPattern: '',
        excludePattern: '',
        thirdPersonSpeech: false,
        known: {},
        subtypes: [defaultSubtype('default')],
    };
}

export function cloneInitialDraft(existing) {
    if (existing && typeof existing === 'object' && existing.enabled !== false) {
        const copy = structuredClone(existing);
        copy.enabled = true;
        copy.name = copy.name || 'Custom World Rules';
        copy.narrator = copy.narrator && typeof copy.narrator === 'object' ? copy.narrator : null;
        copy.voicePresets ||= { allowDefaultPresets: false };
        copy.voicePerformance = copy.voicePerformance && typeof copy.voicePerformance === 'object' ? copy.voicePerformance : {};
        copy.voiceArchetypes ||= { enabled: false, archetypes: [] };
        if (!Array.isArray(copy.voiceArchetypes.archetypes)) copy.voiceArchetypes.archetypes = [];
        copy.voiceTone = copy.voiceTone && typeof copy.voiceTone === 'object'
            ? { presetRoles: copy.voiceTone.presetRoles || {}, directors: copy.voiceTone.directors || {} }
            : { presetRoles: {}, directors: {} };
        copy.voiceDeliveries = Array.isArray(copy.voiceDeliveries) ? copy.voiceDeliveries : [];
        copy.painter = copy.painter && typeof copy.painter === 'object' ? copy.painter : {};
        copy.scenarios = Array.isArray(copy.scenarios) ? copy.scenarios : [];
        copy.starterCards = Array.isArray(copy.starterCards) ? copy.starterCards : [];
        return copy;
    }
    return createEmptyWorldRules({
        enabled: true,
        name: 'Custom World Rules',
        voiceArchetypes: { enabled: true, archetypes: [] },
    });
}

export function formatKnownMap(known) {
    return Object.entries(known || {}).map(([k, v]) => `${k} = ${v}`).join('\n');
}

export function parseKnownMap(text) {
    const out = {};
    for (const rawLine of String(text || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim().toLowerCase();
        const v = line.slice(eq + 1).trim();
        if (k && v) out[k] = v;
    }
    return out;
}

export function selectOptions(list, current, emptyLabel = '') {
    return list.map(val => {
        const label = val || emptyLabel || 'None';
        return `<option value="${escapeHtml(val)}" ${current === val ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
}

const TRAIT_LABELS = [
    ['accent', 'Accent'], ['age', 'Age'], ['register', 'Register'],
    ['pitch', 'Pitch'], ['texture', 'Texture'], ['pace', 'Pace'],
];

export function renderTraitGrid(prefix, src, defaults = {}) {
    const toneVal = src?.tone || defaults.tone || 'natural';
    return `<div class="dep-grid-2 dep-mt-sm">
        ${TRAIT_LABELS.map(([k, lbl]) => `<div class="dep-field"><label for="${prefix}_${k}">${lbl}</label><select id="${prefix}_${k}" class="dep-select">${selectOptions(TRAITS[k], src?.[k] || defaults[k] || TRAITS[k][0])}</select></div>`).join('')}
    </div>
    <div class="dep-field"><label for="${prefix}_tone">Tone</label><select id="${prefix}_tone" class="dep-select">${selectOptions(TRAITS.tone, toneVal)}</select></div>`;
}

export function readTraitGrid(root, prefix, out = {}) {
    for (const key of Object.keys(TRAITS)) {
        const v = root.querySelector(`#${prefix}_${key}`)?.value;
        if (v && TRAITS[key].includes(v)) out[key] = v;
    }
    return out;
}

function encodeStorySourceKey(avatar, file) {
    return JSON.stringify(['story', String(avatar || ''), String(file || '')]);
}

function decodeWorldRuleChoice(choice) {
    const val = String(choice || '');
    if (!val) return null;
    if (val.startsWith('pack::')) {
        const packId = val.slice(6);
        return packId ? { kind: 'pack', packId } : null;
    }
    if (val.startsWith('[')) {
        try {
            const parsed = JSON.parse(val);
            if (Array.isArray(parsed)) {
                if (parsed[0] === 'pack' && typeof parsed[1] === 'string' && parsed[1]) {
                    return { kind: 'pack', packId: parsed[1] };
                }
                if (parsed[0] === 'story' && typeof parsed[1] === 'string' && typeof parsed[2] === 'string') {
                    return { kind: 'story', sourceAvatar: parsed[1], sourceFile: parsed[2] };
                }
            }
        } catch { /* ignore malformed tuple */ }
    }
    return null;
}

/** Shared World Rules `<option>` builder used by both New Story (library.js) and Plot Setup (tools-plot.js). */
export function renderWorldRuleSourceOptions({
    packs = [],
    stories = [],
    selected = '',
    emptyLabel = 'None (generic story)',
    excludeAvatar = '',
    excludeFile = '',
    packDetail = 'cards', // 'cards' | 'tags'
} = {}) {
    const opts = [`<option value="">${escapeHtml(emptyLabel)}</option>`];
    for (const p of packs || []) {
        const val = `pack::${p.id}`;
        const detail = packDetail === 'tags'
            ? (p.tags?.length ? ` (${p.tags.join(' · ')})` : '')
            : (p.cardCount ? ` · ${p.cardCount} starter card${p.cardCount === 1 ? '' : 's'}` : '');
        opts.push(`<option value="${escapeHtml(val)}" ${selected === val ? 'selected' : ''}>World Pack: ${escapeHtml(p.name)}${escapeHtml(detail)}</option>`);
    }
    for (const s of stories || []) {
        if (excludeAvatar && excludeFile && s.avatar === excludeAvatar && s.file === excludeFile) continue;
        const val = encodeStorySourceKey(s.avatar, s.file);
        opts.push(`<option value="${escapeHtml(val)}" ${selected === val ? 'selected' : ''}>From story: ${escapeHtml(s.title)} (${escapeHtml(s.rulesName)})</option>`);
    }
    return opts.join('');
}

export async function importWorldRuleChoice(api, choice) {
    const decoded = decodeWorldRuleChoice(choice);
    if (!decoded) return null;
    if (decoded.kind === 'pack') {
        const res = await api.importWorldRules({ packId: decoded.packId });
        if (!res?.rules) throw new Error('Could not load selected World Pack');
        return res.rules;
    }
    if (decoded.kind === 'story') {
        const res = await api.importWorldRules({ sourceAvatar: decoded.sourceAvatar, sourceFile: decoded.sourceFile });
        if (!res?.rules) throw new Error('Could not import World Rules from story');
        return res.rules;
    }
    return null;
}
