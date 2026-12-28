/**
 * Pure-isomorphic per-story World Rules & Voice Archetypes schema, constants, and normalizer.
 * Zero DOM or Node dependencies — runs identically in server routes, voice/painter relay, and browser UI.
 *
 * Every story carries its own explicit rules via `chat_metadata.depart.worldRules`:
 *  - absent, `null`, or `{ enabled: false }`: clean generic story (zero world rules applied)
 *  - `{ enabled: true, ... }`: self-contained modular rules embedded directly in that story
 *
 * Reusable packs live in `<userRoot>/depart-world-rules/<id>.json`.
 */
import { SAY_TONES } from '../prompt-presets.mjs';
import {
    VOICE_TRAITS,
    NARRATOR_PRESETS_BY_ID,
    STANDARD_DELIVERY_SLOTS_BY_KEY,
    isSafeDeliverySlotKey,
} from './voice-traits.js';
import { CARD_TYPES, sanitizeCardCastFields } from './cards.js';
import { STANDARD_EXPRESSION_PRESETS, isSafeAltRefKey, parseMoodWords, compileMoodWordsPattern } from './pictures.js';
import { compileSafeUserRegex, slugifyId } from './text.js';

export const PERF_CUES = Object.freeze(SAY_TONES.filter(t => t.voice === 'delivery').map(t => t.key));
export const PERF_ROUTES = Object.freeze(['normal', 'opening', 'alarm', ...PERF_CUES]);
export const ACCENT_ANCHOR_BASES = Object.freeze({
    'southern English': 'southern-english',
    'northern English': 'northern-english',
    'London': 'london',
    'Scottish': 'scottish',
    'Welsh': 'welsh',
    'Irish': 'irish',
    'Australian': 'australian',
    'New Zealand': 'australian',
    'Indian': 'indian',
});
export const DEFAULT_REGIONAL_ANCHORS = Object.freeze(
    [...new Set(Object.values(ACCENT_ANCHOR_BASES))].flatMap(base => [`${base}-f`, `${base}-m`]),
);
export const DEFAULT_AUDITION_TEXT = "Good to see you - come on in, the kettle's just boiled. Tell me everything.";

export const ID_RE = /^[a-z0-9-]{1,48}$/;
export const SUBTYPE_ID_RE = /^[a-z0-9-]{1,64}$/;
export const ANCHOR_ID_RE = /^[a-z0-9-]{1,64}$/;

export function createEmptyWorldRules(overrides = {}) {
    return {
        enabled: false,
        id: '',
        name: '',
        narrator: null,
        voicePresets: { allowDefaultPresets: false },
        voicePerformance: {},
        voiceArchetypes: { enabled: false, archetypes: [] },
        voiceTone: { presetRoles: {}, directors: {} },
        voiceDeliveries: [],
        painter: {},
        scenarios: [],
        starterCards: [],
        ...overrides,
    };
}

export const PAINTER_REGEX_LIMITS = Object.freeze({
    genericLookStripPattern: 400,
    humanPattern: 1600,
    othersPattern: 2400,
    detailTrigger: 800,
    promptRewritePattern: 800,
    promptRewriteContext: 400,
    poseStripPattern: 1000,
    poseMatchPattern: 800,
});

const MAX_ARCHETYPES = 32;
const MAX_SUBTYPES = 24;
const MAX_KNOWN = 128;
const MAX_PATTERN = 400;
const PRESET_ID_RE = /^[a-z0-9-]{1,32}$/i;
const SAFE_LORAS_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}\.json$/i;
const CARD_OPT_LIMITS = [['depart_fixed', 2000], ['depart_looks', 2000], ['depart_personality', 2000], ['depart_voice', 1000], ['depart_context', 3000], ['depart_hidden', 2000]];
const VALID_CARD_TYPES = new Set(CARD_TYPES);
const PRESET_MOODS_BY_KEY = new Map(STANDARD_EXPRESSION_PRESETS.map(p => [p.key, p]));

function isValidRegex(pattern, flags = 'i', maxLen = 400) {
    if (typeof pattern !== 'string' || !pattern.trim()) return false;
    return compileSafeUserRegex(pattern, flags, maxLen || 400) !== null;
}

function clampVtl(val, fallback = 1.0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(Math.min(1.25, Math.max(0.80, n)) * 1000) / 1000;
}

function normalizeVtlRange(raw) {
    if (Array.isArray(raw) && raw.length >= 2) {
        const a = clampVtl(raw[0], 1.0);
        const b = clampVtl(raw[1], a);
        return a <= b ? [a, b] : [b, a];
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const v = clampVtl(raw, 1.0);
        return [v, v];
    }
    return [1.0, 1.0];
}

function pickTrait(key, value, fallback) {
    const choices = VOICE_TRAITS[key];
    return choices?.includes(value) ? value : fallback;
}

function normalizeSubtype(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
    if (!SUBTYPE_ID_RE.test(id)) return null;
    const match = raw.match && typeof raw.match === 'object' && !Array.isArray(raw.match) ? raw.match : {};
    const ages = Array.isArray(match.age) ? match.age.filter(a => ['young', 'adult', 'old'].includes(a)) : [];
    const genders = Array.isArray(match.gender) ? match.gender.filter(g => ['male', 'female', 'neutral'].includes(g)) : [];
    const rawCue = typeof match.cuePattern === 'string' ? match.cuePattern.trim() : '';
    const cuePattern = rawCue ? (isValidRegex(rawCue, 'iu', MAX_PATTERN) ? rawCue.slice(0, MAX_PATTERN) : '') : '';
    if (rawCue && !cuePattern) return null;
    const anchor = typeof raw.anchor === 'string' && ANCHOR_ID_RE.test(raw.anchor) && raw.anchor !== 'narrator'
        ? raw.anchor
        : '';
    const anchorBlendRaw = Number(raw.anchorBlend);
    const anchorBlend = anchor
        ? Math.round(Math.min(1, Math.max(0, Number.isFinite(anchorBlendRaw) ? anchorBlendRaw : 0.55)) * 100) / 100
        : 0;
    const dramaticPreset = typeof raw.dramaticPreset === 'string' && PRESET_ID_RE.test(raw.dramaticPreset.trim())
        ? raw.dramaticPreset.trim()
        : '';

    return {
        id,
        match: {
            ...(ages.length ? { age: ages } : {}),
            ...(genders.length ? { gender: genders } : {}),
            ...(cuePattern ? { cuePattern } : {}),
        },
        accent: pickTrait('accent', raw.accent, 'neutral'),
        age: pickTrait('age', raw.age, 'adult'),
        register: pickTrait('register', raw.register, 'androgynous'),
        pitch: pickTrait('pitch', raw.pitch, 'mid'),
        texture: pickTrait('texture', raw.texture, 'clear'),
        pace: pickTrait('pace', raw.pace, 'conversational'),
        tone: pickTrait('tone', raw.tone, 'natural'),
        instruct: typeof raw.instruct === 'string' ? raw.instruct.trim().slice(0, 1200) : '',
        auditionText: typeof raw.auditionText === 'string' ? raw.auditionText.trim().slice(0, 400) : '',
        vtlShift: normalizeVtlRange(raw.vtlShift),
        ...(anchor ? { anchor, anchorBlend } : {}),
        ...(dramaticPreset ? { dramaticPreset } : {}),
    };
}

function normalizeArchetype(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
    if (!ID_RE.test(id)) return null;
    const nounPattern = typeof raw.nounPattern === 'string' && isValidRegex(raw.nounPattern, 'iu', MAX_PATTERN)
        ? raw.nounPattern.slice(0, MAX_PATTERN)
        : '';
    if (!nounPattern) return null;
    const rawExclude = typeof raw.excludePattern === 'string' ? raw.excludePattern.trim() : '';
    const excludePattern = rawExclude ? (isValidRegex(rawExclude, 'iu', MAX_PATTERN) ? rawExclude.slice(0, MAX_PATTERN) : '') : '';
    if (rawExclude && !excludePattern) return null;
    const isSafeMapKey = (k) => Boolean(k && k !== '__proto__' && k !== 'prototype' && !Object.hasOwn(Object.prototype, k));
    const known = Object.fromEntries(
        Object.entries(raw.known || {})
            .filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim() && isSafeMapKey(k.trim().toLowerCase()))
            .slice(0, MAX_KNOWN)
            .map(([k, v]) => [k.trim().toLowerCase().slice(0, 64), v.trim().slice(0, 96)]),
    );
    const subtypes = (Array.isArray(raw.subtypes) ? raw.subtypes : [])
        .slice(0, MAX_SUBTYPES)
        .map(normalizeSubtype)
        .filter(Boolean);
    if (!subtypes.length) return null;
    return {
        id,
        label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 64) : id,
        nounPattern,
        ...(excludePattern ? { excludePattern } : {}),
        thirdPersonSpeech: raw.thirdPersonSpeech === true,
        known,
        subtypes,
    };
}

/** Sanitizes and bounds a `voiceArchetypes` configuration block for safe per-story persistence. */
export function normalizeVoiceArchetypes(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { enabled: false, archetypes: [] };
    }
    const defaultAccent = typeof raw.defaultAccent === 'string'
        && VOICE_TRAITS.accent.includes(raw.defaultAccent)
        && raw.defaultAccent !== 'neutral'
        ? raw.defaultAccent
        : '';
    const archetypes = (Array.isArray(raw.archetypes) ? raw.archetypes : [])
        .slice(0, MAX_ARCHETYPES)
        .map(normalizeArchetype)
        .filter(Boolean);
    return {
        enabled: raw.enabled === false ? false : archetypes.length > 0,
        ...(defaultAccent ? { defaultAccent } : {}),
        archetypes,
    };
}

function normalizeNarratorConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled === false) return null;
    const preset = typeof raw.preset === 'string' && PRESET_ID_RE.test(raw.preset.trim()) ? raw.preset.trim() : '';
    const presetKey = typeof raw.presetKey === 'string' && Object.hasOwn(NARRATOR_PRESETS_BY_ID, raw.presetKey.trim())
        ? raw.presetKey.trim()
        : '';
    const anchor = typeof raw.anchor === 'string' && ANCHOR_ID_RE.test(raw.anchor.trim()) ? raw.anchor.trim() : '';
    const instruct = typeof raw.instruct === 'string' ? raw.instruct.trim().slice(0, 1200) : '';
    const hasSeed = raw.seed !== undefined && raw.seed !== null && raw.seed !== '' && typeof raw.seed !== 'boolean';
    const seedNum = hasSeed ? Number(raw.seed) : Number.NaN;
    const seed = Number.isInteger(seedNum) && seedNum >= 0 && seedNum <= 0xffffffff ? seedNum : undefined;
    const out = {
        enabled: true,
        ...(preset ? { preset } : {}),
        ...(presetKey ? { presetKey } : {}),
        ...(instruct ? { instruct } : {}),
        ...(seed !== undefined ? { seed } : {}),
    };
    if (anchor) {
        const b = Number(raw.anchorBlend);
        Object.assign(out, { anchor, anchorBlend: Number.isFinite(b) ? Math.round(Math.min(1, Math.max(0, b)) * 100) / 100 : 0.45 });
    }
    let hasTrait = false;
    for (const [k, choices] of Object.entries(VOICE_TRAITS)) {
        if (typeof raw[k] === 'string' && choices.includes(raw[k])) { out[k] = raw[k]; hasTrait = true; }
    }
    return (preset || presetKey || anchor || instruct || hasTrait || seed !== undefined) ? out : null;
}

function normalizeVoiceDeliveries(rawList) {
    if (!Array.isArray(rawList)) return [];
    const seenKeys = new Set();
    const list = [];
    for (const item of rawList) {
        if (list.length >= 16) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rawLabel = typeof item.label === 'string'
            ? item.label.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48)
            : '';
        const rawKey = typeof item.key === 'string' ? item.key.trim().toLowerCase() : '';
        if (rawKey && !isSafeDeliverySlotKey(rawKey)) continue;
        const derivedSlug = rawLabel ? slugifyId(rawLabel, { maxLen: 28 }) : '';
        const key = rawKey || (isSafeDeliverySlotKey(derivedSlug) ? derivedSlug : '');
        if (!isSafeDeliverySlotKey(key) || seenKeys.has(key)) continue;
        const preset = Object.hasOwn(STANDARD_DELIVERY_SLOTS_BY_KEY, key) ? STANDARD_DELIVERY_SLOTS_BY_KEY[key] : null;
        const label = preset ? preset.label : rawLabel;
        const words = parseMoodWords(item.words, { maxWords: 16, maxWordLen: 40 });
        const instructHint = typeof item.instructHint === 'string'
            ? item.instructHint.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
            : '';
        if (!label || (!words.length && !(preset && instructHint))) continue;
        let matchPattern = '';
        if (words.length) {
            matchPattern = compileMoodWordsPattern(words, { maxLen: 800 });
            if (!matchPattern || !compileSafeUserRegex(matchPattern, 'i', 800)) continue;
        }
        seenKeys.add(key);
        list.push({ key, label, words, ...(matchPattern ? { matchPattern } : {}), ...(instructHint ? { instructHint } : {}) });
    }
    return list;
}

function normalizePainterRules(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    if (typeof raw.lorasFile === 'string' && SAFE_LORAS_FILE_RE.test(raw.lorasFile.trim())) {
        out.lorasFile = raw.lorasFile.trim();
    }
    for (const [k, max, isRegex] of [
        ['subjectNoun', 80, false],
        ['defaultSameFeatures', 300, false],
        ['genericLookStripPattern', PAINTER_REGEX_LIMITS.genericLookStripPattern, true],
        ['humanPattern', PAINTER_REGEX_LIMITS.humanPattern, true],
        ['othersPattern', PAINTER_REGEX_LIMITS.othersPattern, true],
    ]) {
        if (typeof raw[k] === 'string' && raw[k].trim()) {
            const val = raw[k].trim().slice(0, max);
            if (!isRegex || isValidRegex(val, 'i', max)) out[k] = val;
        }
    }
    if (Array.isArray(raw.detailTriggers)) {
        const list = raw.detailTriggers.slice(0, 32).flatMap((t) => {
            if (!t || typeof t !== 'object') return [];
            const pattern = typeof t.pattern === 'string' ? t.pattern.trim().slice(0, PAINTER_REGEX_LIMITS.detailTrigger) : '';
            const hint = typeof t.hint === 'string' ? t.hint.trim().slice(0, 300) : '';
            return (pattern && hint && isValidRegex(pattern, 'i', PAINTER_REGEX_LIMITS.detailTrigger)) ? [{ pattern, hint }] : [];
        });
        if (list.length) out.detailTriggers = list;
    }
    if (Array.isArray(raw.promptRewrites)) {
        const list = raw.promptRewrites.slice(0, 24).flatMap((r) => {
            if (!r || typeof r !== 'object') return [];
            const pattern = typeof r.pattern === 'string' ? r.pattern.trim().slice(0, PAINTER_REGEX_LIMITS.promptRewritePattern) : '';
            const replacement = typeof r.replacement === 'string' ? r.replacement.trim().slice(0, 400) : '';
            if (!pattern || !replacement || !isValidRegex(pattern, 'i', PAINTER_REGEX_LIMITS.promptRewritePattern)) return [];
            const contextPattern = typeof r.contextPattern === 'string' && r.contextPattern.trim()
                ? r.contextPattern.trim().slice(0, PAINTER_REGEX_LIMITS.promptRewriteContext)
                : '';
            if (contextPattern && !isValidRegex(contextPattern, 'i', PAINTER_REGEX_LIMITS.promptRewriteContext)) return [];
            return [{ pattern, ...(contextPattern ? { contextPattern } : {}), replacement }];
        });
        if (list.length) out.promptRewrites = list;
    }
    if (Array.isArray(raw.poseStates)) {
        const list = raw.poseStates.slice(0, 16).flatMap((p) => {
            if (!p || typeof p !== 'object') return [];
            const id = typeof p.id === 'string' ? slugifyId(p.id, { maxLen: 48 }) : '';
            const trigger = typeof p.trigger === 'string' ? p.trigger.trim().slice(0, 300) : '';
            const rawMatch = typeof p.matchPattern === 'string' ? p.matchPattern.trim().slice(0, PAINTER_REGEX_LIMITS.poseMatchPattern) : '';
            const matchPattern = (rawMatch && isValidRegex(rawMatch, 'i', PAINTER_REGEX_LIMITS.poseMatchPattern)) ? rawMatch : '';
            if (!id || (!trigger && !matchPattern)) return [];
            const entry = { id, ...(trigger ? { trigger } : {}), ...(matchPattern ? { matchPattern } : {}) };
            const strip = typeof p.stripPattern === 'string' ? p.stripPattern.trim().slice(0, PAINTER_REGEX_LIMITS.poseStripPattern) : '';
            if (strip && isValidRegex(strip, 'i', PAINTER_REGEX_LIMITS.poseStripPattern)) {
                entry.stripPattern = strip;
            }
            if (typeof p.altRefKey === 'string' && isSafeAltRefKey(p.altRefKey.trim())) {
                entry.altRefKey = p.altRefKey.trim().slice(0, 64);
            }
            if (typeof p.refLineSingle === 'string' && p.refLineSingle.trim()) entry.refLineSingle = p.refLineSingle.trim().slice(0, 400);
            if (typeof p.refLinePlural === 'string' && p.refLinePlural.trim()) entry.refLinePlural = p.refLinePlural.trim().slice(0, 400);
            if (p.skipIfAllCharField && typeof p.skipIfAllCharField === 'object' && !Array.isArray(p.skipIfAllCharField)) {
                const sf = Object.fromEntries(
                    Object.entries(p.skipIfAllCharField)
                        .filter(([k, v]) => typeof k === 'string' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
                        .slice(0, 8),
                );
                if (Object.keys(sf).length) entry.skipIfAllCharField = sf;
            }
            if (typeof p.editPrompt === 'string' && p.editPrompt.trim()) entry.editPrompt = p.editPrompt.trim().slice(0, 1200);
            const repeats = Number(p.editRepeats);
            if (Number.isInteger(repeats) && repeats >= 1 && repeats <= 4) entry.editRepeats = repeats;
            return [entry];
        });
        if (list.length) out.poseStates = list;
    }
    if (Array.isArray(raw.moodWords)) {
        const seenKeys = new Set();
        const list = [];
        for (const item of raw.moodWords) {
            if (list.length >= 16) break;
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const rawLabel = typeof item.label === 'string'
                ? item.label.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48)
                : '';
            const rawKey = typeof item.key === 'string' ? item.key.trim().slice(0, 64) : '';
            const derivedSlug = rawLabel ? slugifyId(rawLabel, { maxLen: 40 }) : '';
            const key = isSafeAltRefKey(rawKey) ? rawKey : (derivedSlug ? `ref_${derivedSlug}`.slice(0, 64) : '');
            if (!isSafeAltRefKey(key) || seenKeys.has(key)) continue;
            const preset = PRESET_MOODS_BY_KEY.get(key);
            const label = preset ? preset.label : rawLabel;
            const words = parseMoodWords(item.words, { maxWords: 24, maxWordLen: 40 });
            if (!label || !words.length) continue;
            const matchPattern = compileMoodWordsPattern(words, { maxLen: PAINTER_REGEX_LIMITS.poseMatchPattern });
            if (!matchPattern || !compileSafeUserRegex(matchPattern, 'i', PAINTER_REGEX_LIMITS.poseMatchPattern)) continue;
            seenKeys.add(key);
            list.push({ key, label, words, matchPattern });
        }
        if (list.length) out.moodWords = list;
    }
    return out;
}

function normalizePackScenarios(rawList) {
    if (!Array.isArray(rawList)) return [];
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    return rawList.slice(0, 24).flatMap((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const title = str(item.title, 100).trim();
        if (!title) return [];
        const id = slugifyId(item.id || title, { fallback: `scenario-${idx + 1}`, maxLen: 48 });
        return [{ id, title, genre: str(item.genre, 48).trim(), blurb: str(item.blurb, 240).trim(), essentials: str(item.essentials, 6000), opening: str(item.opening, 12000) }];
    });
}

function normalizeStarterCards(rawList) {
    if (!Array.isArray(rawList)) return [];
    return rawList.slice(0, 64).flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const comment = typeof item.comment === 'string' ? item.comment.trim().slice(0, 100) : '';
        if (!comment) return [];
        const rawKeys = Array.isArray(item.key) ? item.key : (typeof item.key === 'string' ? item.key.split(',') : []);
        const keys = rawKeys.map(k => String(k || '').trim().slice(0, 80)).filter(Boolean).slice(0, 16);
        const card = {
            comment,
            depart_type: typeof item.depart_type === 'string' && VALID_CARD_TYPES.has(item.depart_type) ? item.depart_type : 'character',
            key: keys.length ? keys : [comment],
            content: typeof item.content === 'string' ? item.content.slice(0, 8000) : '',
            constant: Boolean(item.constant),
        };
        for (const [field, max] of CARD_OPT_LIMITS) {
            if (typeof item[field] === 'string' && item[field]) card[field] = item[field].slice(0, max);
        }
        Object.assign(card, sanitizeCardCastFields(item));
        return [card];
    });
}

/** Sanitizes and normalizes any embedded or imported worldRules object into a canonical bounded copy. */
export function normalizeWorldRules(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled === false) {
        return createEmptyWorldRules();
    }
    return {
        enabled: true,
        id: typeof raw.id === 'string' ? raw.id.slice(0, 64) : '',
        name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : 'Custom World Rules',
        narrator: normalizeNarratorConfig(raw.narrator),
        voicePresets: {
            allowDefaultPresets: raw.voicePresets?.allowDefaultPresets !== false,
            ...(Array.isArray(raw.voicePresets?.allowedIds)
                ? { allowedIds: raw.voicePresets.allowedIds.filter(x => typeof x === 'string').slice(0, 64) }
                : {}),
        },
        voicePerformance: raw.voicePerformance && typeof raw.voicePerformance === 'object' && !Array.isArray(raw.voicePerformance)
            ? (() => {
                const vp = structuredClone(raw.voicePerformance);
                const cleanObjMap = (m) => (m && typeof m === 'object' && !Array.isArray(m))
                    ? Object.fromEntries(Object.entries(m).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v)))
                    : undefined;
                if (Object.hasOwn(vp, 'cues')) vp.cues = cleanObjMap(vp.cues) || {};
                if (Object.hasOwn(vp, 'seeds')) vp.seeds = cleanObjMap(vp.seeds) || {};
                if (Object.hasOwn(vp, 'openings')) vp.openings = cleanObjMap(vp.openings) || {};
                if (Object.hasOwn(vp, 'alarms')) vp.alarms = cleanObjMap(vp.alarms) || {};
                if (Object.hasOwn(vp, 'reactionLines')) vp.reactionLines = cleanObjMap(vp.reactionLines) || {};
                return vp;
            })()
            : {},
        voiceArchetypes: normalizeVoiceArchetypes(raw.voiceArchetypes),
        voiceTone: raw.voiceTone && typeof raw.voiceTone === 'object' && !Array.isArray(raw.voiceTone)
            ? {
                presetRoles: Object.fromEntries(
                    Object.entries(raw.voiceTone.presetRoles || {})
                        .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && k !== '__proto__' && k !== 'prototype' && !Object.hasOwn(Object.prototype, k))
                        .slice(0, 64),
                ),
                directors: Object.fromEntries(
                    Object.entries(raw.voiceTone.directors || {})
                        .filter(([k, v]) => typeof k === 'string' && k !== '__proto__' && k !== 'prototype' && !Object.hasOwn(Object.prototype, k) && v && typeof v === 'object')
                        .slice(0, 32)
                        .map(([k, v]) => [k, {
                            ...(typeof v.instructions === 'string' ? { instructions: v.instructions.slice(0, 4000) } : {}),
                            ...(Array.isArray(v.extraTones) ? { extraTones: v.extraTones.filter(t => typeof t === 'string').slice(0, 12) } : {}),
                        }]),
                ),
            }
            : { presetRoles: {}, directors: {} },
        voiceDeliveries: normalizeVoiceDeliveries(raw.voiceDeliveries),
        painter: normalizePainterRules(raw.painter),
        scenarios: normalizePackScenarios(raw.scenarios),
        starterCards: normalizeStarterCards(raw.starterCards),
    };
}

/** Returns human-readable summary tags describing which rule modules are active in a pack. */
export function summarizeWorldRules(raw) {
    const rules = normalizeWorldRules(raw);
    if (!rules.enabled) return [];
    const tags = [];
    if (rules.narrator?.enabled) tags.push('Narrator');
    if (Object.keys(rules.voicePerformance?.cues || {}).length || rules.voicePresets?.allowDefaultPresets) {
        tags.push('Voices');
    }
    if (rules.voiceArchetypes?.enabled) tags.push('Archetypes');
    if (Object.keys(rules.voiceTone?.directors || {}).length || Object.keys(rules.voiceTone?.presetRoles || {}).length || rules.voiceDeliveries?.length) tags.push('Tone');
    if (Object.keys(rules.painter || {}).length) tags.push('Painter');
    if (rules.scenarios?.length) tags.push('Scenarios');
    if (rules.starterCards?.length) tags.push('Cards');
    return tags;
}

/**
 * Resolves the effective World Rules for a specific story.
 * Strictly reads `meta.depart.worldRules`; absent or disabled returns an empty World Rules object.
 */
export function resolveStoryWorldRules({ meta = null } = {}) {
    const wr = meta?.depart?.worldRules;
    if (!wr || wr.enabled === false) {
        return { ...createEmptyWorldRules(), _source: 'none' };
    }
    return { ...normalizeWorldRules(wr), _source: 'story' };
}
