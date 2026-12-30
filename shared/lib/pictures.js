/** Pure Picture Card matching, portrait reference tagging, prompt rewrites, and refusal helpers. */
import { collapseCtrlWhitespace, compileSafeUserRegex, escapeRegex, slugifyId, stripThinkingTags, wordBoundaryRegex } from './text.js';

export const REF_TAG_RE = /\s*\[ref:\s*[^=[\]]{1,40}?\s*=\s*([^[\]\s][^[\]]*?\.(?:jpe?g|png|webp))\s*\]/gi;
export const TRY_PORTRAIT_COPY = 'Exit Try to paint, tweak, or upload portraits.';
export const NON_REF_MODEL_COPY = "Your image model can't paint from a reference. Set Standard image model to Auto in the AI tab.";
const DECLINE = /\b(?:I\s+can(?:not|['’]t)|I['’]m\s+(?:sorry|not\s+able|unable)|I\s+am\s+(?:sorry|not\s+able|unable)|I\s+won['’]t|I\s+will\s+not|I\s+(?:must|have\s+to)\s+(?:decline|refuse)|I\s+(?:apologi[sz]e|refuse))\b/i;

/** Normalizes text for case-, hyphen-, and whitespace-insensitive Picture Card matching. */
export function normalizeMatchText(value) {
    return String(value || '').toLowerCase().replace(/[-\s]+/g, ' ');
}

/** Short slot caption: label text before ` / ` (`Very Scared / Upset` -> `Very Scared`). */
export function shortMoodLabel(label) {
    return String(label || '').split(' / ')[0].trim();
}

/** Parses a single `[ref: Name = url]` tag into `{ name, url }`, or `null` when malformed. */
export function parseRefTag(tag) {
    const clean = String(tag || '').trim();
    const m = /^\[ref:\s*([^=[\]]+?)\s*=\s*([^\]]+?)\s*\]$/i.exec(clean);
    if (!m) return null;
    const name = m[1].trim();
    const url = m[2].trim();
    if (!name || !url) return null;
    return { name, url };
}

export function stripRefTags(prompt) {
    return String(prompt ?? '').replace(/\s*\[ref:[^\]]{0,300}\]/gi, '').trim();
}

/** Extracts unique `[ref: Name = url]` tags from a prompt in original order. */
export function extractRefTags(prompt) {
    const out = [];
    const seen = new Set();
    const raw = String(prompt ?? '');
    REF_TAG_RE.lastIndex = 0;
    for (const m of raw.matchAll(REF_TAG_RE)) {
        const tag = String(m[0] || '').trim();
        if (tag && !seen.has(tag)) {
            seen.add(tag);
            out.push(tag);
        }
    }
    return out;
}

function mergeRefTagList(baseTags, extraTags) {
    const byName = new Map();
    const order = [];
    const upsert = (tag) => {
        const cleanTag = String(tag || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanTag) return;
        const parsed = parseRefTag(cleanTag);
        const key = parsed ? parsed.name.toLowerCase() : cleanTag.toLowerCase();
        if (!byName.has(key)) order.push(key);
        byName.set(key, cleanTag);
    };
    for (const t of baseTags || []) upsert(t);
    for (const t of extraTags || []) upsert(t);
    return order.map(k => byName.get(k));
}

/**
 * Applies a guided user adjustment note onto an existing scene prompt while preserving
 * style prefix prominence and trailing `[ref: ...]` tags (or stripping refs when requested).
 */
export function applyGuidedNoteToPrompt(
    basePrompt,
    note = '',
    { stylePrefix = '', extraRefs = [], stripRefs = false, maxLen = 2950 } = {},
) {
    const clean = (t) => String(t ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    const endSent = (t) => (t ? (/[.!?]$/.test(t) ? t : `${t}.`) : '');
    const cleanNote = clean(stripRefTags(note)).replace(/[.,;:\s]+$/, '').slice(0, 400).trim();
    const keptRefs = stripRefs
        ? []
        : mergeRefTagList(extractRefTags(basePrompt), Array.isArray(extraRefs) ? extraRefs : []);
    const refText = keptRefs.join(' ');

    const bodyRaw = cleanPromptText(stripRefTags(basePrompt), { stripRefs: true });
    const pref = clean(stylePrefix);
    let leadPrefix = '';
    let restBody = bodyRaw;
    if (pref && bodyRaw) {
        const lowerBody = bodyRaw.toLowerCase();
        const lowerPref = pref.toLowerCase();
        if (lowerBody.startsWith(lowerPref)) {
            const after = bodyRaw.slice(pref.length);
            if (!after || /^[\s,.;:]/.test(after)) {
                leadPrefix = bodyRaw.slice(0, pref.length).trim();
                restBody = after.replace(/^[\s,.;:]+/, '').trim();
            }
        }
    } else if (pref && !bodyRaw && cleanNote) {
        leadPrefix = pref;
    }

    const head = leadPrefix
        ? (cleanNote ? `${leadPrefix}, ${endSent(cleanNote)}` : `${leadPrefix}${restBody ? ',' : ''}`)
        : (cleanNote ? endSent(cleanNote) : '');

    if (!restBody) {
        const solo = head ? (leadPrefix && !cleanNote ? leadPrefix : head) : '';
        return [solo, refText].filter(Boolean).join(' ').slice(0, maxLen).trim();
    }

    const overhead = (head ? 1 : 0) + (refText ? 1 : 0);
    const budget = Math.max(80, maxLen - head.length - refText.length - overhead);
    let scene = restBody;
    if (scene.length > budget) {
        const cut = scene.slice(0, budget);
        const sentEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
        scene = (sentEnd >= Math.floor(budget * 0.5) ? cut.slice(0, sentEnd + 1) : cut.replace(/[,;]?\s+\S*$/, '')).trim();
    }
    const mergedText = [head, scene].filter(Boolean).join(' ');
    return [mergedText, refText].filter(Boolean).join(' ').slice(0, maxLen).trim();
}

/** Normalizes commas and whitespace in painter prompts, optionally stripping `[ref: ...]` tags. */
export function cleanPromptText(prompt, { stripRefs = false } = {}) {
    let text = String(prompt ?? '');
    if (stripRefs) text = text.replace(REF_TAG_RE, '');
    text = text
        .replace(/\s*,\s*(?:,\s*)+/g, ', ')
        .replace(/\s+,/g, ',')
        .replace(/\s{2,}/g, ' ')
        .trim();
    if (stripRefs) text = text.replace(/^,\s*|\s*,+$/g, '').trim();
    return text;
}

/** Applies World Pack `promptRewrites` once in Node (preserves any `[ref: ...]` tags intact). */
export function applyPromptRewrites(prompt, painterRules = null) {
    const raw = String(prompt || '');
    const rewrites = Array.isArray(painterRules?.promptRewrites) ? painterRules.promptRewrites : [];
    if (!rewrites.length) return raw;
    const preservedRefs = [];
    let text = cleanPromptText(raw.replace(REF_TAG_RE, (m) => {
        preservedRefs.push(m.trim());
        return '';
    }));
    for (const rw of rewrites) {
        if (!rw || typeof rw.pattern !== 'string' || typeof rw.replacement !== 'string' || !rw.pattern || !rw.replacement) continue;
        try {
            const ctxRe = rw.contextPattern ? compileSafeUserRegex(rw.contextPattern, 'i', 400) : null;
            if (rw.contextPattern && !ctxRe) continue;
            const pat = compileSafeUserRegex(rw.pattern, 'gi', 800);
            if (!pat) continue;
            const src = text;
            text = text.replace(pat, (...args) => {
                const offset = args[args.length - 2];
                if (ctxRe && !ctxRe.test(src.slice(Math.max(0, offset - 60), offset))) return args[0];
                const groups = args.slice(1, -2).map(g => (g == null ? '' : String(g)));
                const first = groups[0] || '';
                const article = first && /^[aeiou]/i.test(first.trim()) ? 'an' : 'a';
                return rw.replacement
                    .replace(/\{article\}/g, article)
                    .replace(/\{(\d+)\}/g, (_, n) => groups[Number(n) - 1] ?? '')
                    .replace(/\s{2,}/g, ' ');
            });
        } catch { /* ignore invalid user regex */ }
    }
    text = cleanPromptText(text);
    if (preservedRefs.length) {
        text = text.replace(/^,\s*|\s*,+$/g, '').trim();
        return text ? `${text}, ${preservedRefs.join(', ')}` : preservedRefs.join(', ');
    }
    return text;
}

export function matchPictureCards(cards, text, namedText = text) {
    const lower = normalizeMatchText(text);
    const named = normalizeMatchText(namedText);
    const out = [];
    for (const card of Array.isArray(cards) ? cards : []) {
        const looks = String(card?.looks || '').trim();
        if (!card || card.off || !looks) continue;
        const keys = (Array.isArray(card.keys) ? card.keys : []).map(k => normalizeMatchText(k).trim()).filter(k => k.length >= 2);
        // A named character's card: only when that name is in the scene itself (or it's the one being painted)
        const where = card.named ? named : lower;
        if (keys.length && wordBoundaryRegex(keys, 'u').test(where)) {
            const name = String(card.name || card.keys[0]).trim();
            out.push({ line: `${name}: ${looks}`, hint: String(card.note || '').trim(), named: !!card.named, name, keys: (Array.isArray(card.keys) ? card.keys : []).map(k => String(k)) });
        }
    }
    // Named characters first, so the limit on cards per picture never leaves them out
    return [...out.filter(k => k.named), ...out.filter(k => !k.named)].map(({ line, hint, name, named, keys }) => ({ line, hint, name, named, keys }));
}

/**
 * Matches enabled Picture Cards whose subject actually appears in the composed visual description.
 * `members` maps a non-named species/kind card name (e.g. "Puffling") to character names known to belong
 * to that kind from Story Cards (e.g. ["Pip", "Milo"]), so species notes attach even when only the
 * member's name appears in the description, while absent cards never leak into unrelated scenes.
 */
export function shownPictureCards(cards, description, { members = {} } = {}) {
    const text = normalizeMatchText(description);
    if (!text) return [];
    const out = [];
    for (const card of Array.isArray(cards) ? cards : []) {
        const looks = String(card?.looks || '').trim();
        if (!card || card.off || !looks) continue;
        const name = String(card.name || card.keys?.[0] || '').trim();
        const baseKeys = Array.isArray(card.keys) ? card.keys : [];
        const candidates = (card.named
            ? [name, ...baseKeys]
            : [...baseKeys, ...(Array.isArray(members?.[name]) ? members[name] : [])])
            .map(k => normalizeMatchText(k).trim())
            .filter(k => k.length >= 2);
        if (candidates.length && wordBoundaryRegex(candidates, 'u').test(text)) {
            out.push({ line: `${name}: ${looks}`, hint: String(card.note || '').trim(), named: !!card.named, name, keys: baseKeys.map(k => String(k)) });
        }
    }
    return [...out.filter(k => k.named), ...out.filter(k => !k.named)];
}

export function pictureCardApplies(card, here) {
    const scope = card?.scope;
    if (!scope || scope.kind === 'all') return true;
    if (scope.kind === 'character') return !!here?.avatar && scope.avatar === here.avatar;
    if (scope.kind === 'story') return !!scope.chat && (here?.chats || []).includes(scope.chat);
    return true;
}

export const CHARACTER_SCALES = Object.freeze({
    tiny: Object.freeze({ id: 'tiny', label: 'Tiny / Pet', phrase: 'tiny pet-sized stature' }),
    child: Object.freeze({ id: 'child', label: 'Small child', phrase: 'small child-sized stature' }),
    short: Object.freeze({ id: 'short', label: 'Short', phrase: 'short petite stature' }),
    average: Object.freeze({ id: 'average', label: 'Average', phrase: 'average adult height' }),
    tall: Object.freeze({ id: 'tall', label: 'Tall', phrase: 'tall imposing stature' }),
    giant: Object.freeze({ id: 'giant', label: 'Giant', phrase: 'towering giant stature' }),
});

export const PORTRAIT_FRAMINGS = Object.freeze({
    'chest-up': Object.freeze({
        id: 'chest-up',
        label: 'Chest-up (default)',
        shortLabel: 'Chest-up',
        prompt: 'clear chest-up character portrait',
        phrase: 'chest-up portrait framing showing head, shoulders, and upper torso',
    }),
    'head-shoulders': Object.freeze({
        id: 'head-shoulders',
        label: 'Head & shoulders',
        shortLabel: 'Head & shoulders',
        prompt: 'clear head-and-shoulders character portrait',
        phrase: 'head-and-shoulders close portrait framing',
    }),
    'full-body': Object.freeze({
        id: 'full-body',
        label: 'Full body',
        shortLabel: 'Full body',
        prompt: 'clear full-body standing character portrait showing full outfit and footwear',
        lead: 'clear full-body standing character portrait',
        suffix: 'showing full outfit and footwear',
        phrase: 'full-body portrait framing from head to toe',
    }),
});

/** Formats a portrait framing lead clause for `name`, keeping `portrait of ${name}` cleanly parseable. */
export function formatPortraitFraming(id = 'chest-up', name = '') {
    const framing = (typeof id === 'string' && Object.hasOwn(PORTRAIT_FRAMINGS, id))
        ? PORTRAIT_FRAMINGS[id]
        : PORTRAIT_FRAMINGS['chest-up'];
    const who = String(name || '').replace(/\s+/g, ' ').trim();
    if (!who) return framing.prompt;
    const lead = framing.lead || framing.prompt;
    return framing.suffix ? `${lead} of ${who}, ${framing.suffix}` : `${lead} of ${who}`;
}

function formatCharacterScale(scale, scaleNote = '') {
    const key = typeof scale === 'string' ? scale.trim().toLowerCase() : '';
    const info = key && Object.hasOwn(CHARACTER_SCALES, key) ? CHARACTER_SCALES[key] : null;
    const note = collapseCtrlWhitespace(scaleNote || '', 120);
    return [info?.phrase || '', note].filter(Boolean).join('; ');
}

export function cardTextWithLooks(contentOrEntry, name = '', looks = '', opts = null) {
    let text, who, rawLooks, scale, scaleNote, omitScale;
    if (contentOrEntry && typeof contentOrEntry === 'object') {
        const entry = contentOrEntry;
        const options = (name && typeof name === 'object') ? name : {};
        text = String(entry.content ?? '');
        who = String(entry.comment || '').trim();
        rawLooks = entry.depart_looks;
        scale = entry.depart_scale;
        scaleNote = entry.depart_scale_note;
        omitScale = Boolean(options.omitScale);
    } else {
        const options = (opts && typeof opts === 'object') ? opts : {};
        text = String(contentOrEntry ?? '');
        who = String(name || '').trim();
        rawLooks = looks;
        scale = options.scale;
        scaleNote = options.scaleNote;
        omitScale = Boolean(options.omitScale);
    }
    const look = String(rawLooks || '').replace(/\s+/g, ' ').trim();
    const scaleClause = omitScale ? '' : formatCharacterScale(scale, scaleNote);
    const needLook = Boolean(look && !text.includes(look));
    const needScale = Boolean(scaleClause && !text.includes(scaleClause));
    if (!needLook && !needScale) return text;
    const body = needLook && needScale
        ? `${look} (${scaleClause})`
        : (needLook ? look : scaleClause);
    // "always": an earlier passage that got it wrong ("her usual bright yellow apron") otherwise wins over the card
    const line = who && who.length <= 40 ? `How ${who} always looks: ${body}` : `Always looks: ${body}`;
    return text.trim() ? `${text.trimEnd()}\n${line}` : line;
}

const ALT_REF_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const RESERVED_ALT_REF_KEY_RE = /^(?:path|ref|ref_only|ref_always)$/i;
const SILENT_E_RE = /^[a-z]{2,}[^aeiou]e$/;
const CONSONANT_Y_RE = /^[a-z]+[^aeiou]y$/;
const SHORT_CVC_RE = /^[bcdfghjklmnpqrstvwxyz]{1,3}[aeiou]([bcdfgklmnprstz])$/;

/** True when `key` is a safe expression/alt-ref identifier (blocks prototype keys & LoRA metadata fields). */
export function isSafeAltRefKey(key) {
    if (typeof key !== 'string') return false;
    const k = key.trim();
    return ALT_REF_KEY_RE.test(k)
        && k !== '__proto__'
        && k !== 'prototype'
        && !Object.hasOwn(Object.prototype, k)
        && !RESERVED_ALT_REF_KEY_RE.test(k);
}

/**
 * Parses comma/semicolon/newline-separated plain mood words or phrases into clean normalized tokens.
 * Strips leading non-alphanumeric chars, strips trailing non-alphanumeric chars except a valid prefix
 * wildcard `*` after >=2 word chars, strips internal `*`, and drops tokens with <2 ASCII alphanumerics.
 */
export function parseMoodWords(raw, { maxWords = 24, maxWordLen = 40 } = {}) {
    const chunks = Array.isArray(raw)
        ? raw.flatMap(item => (typeof item === 'string' ? item.split(/[,;\r\n]+/) : []))
        : (typeof raw === 'string' ? raw.split(/[,;\r\n]+/) : []);
    const out = [];
    const seen = new Set();
    const limitWords = Math.max(0, Number(maxWords) || 0);
    const limitLen = Math.max(2, Number(maxWordLen) || 40);
    for (const chunk of chunks) {
        if (out.length >= limitWords) break;
        let tok = String(chunk || '')
            .replace(/[\x00-\x1f\x7f]/g, ' ')
            .replace(/[‘’]/g, '\'')
            .replace(/[–—]/g, '-')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        tok = tok.replace(/^[^a-z0-9]+/i, '').replace(/[^a-z0-9*]+$/i, '');
        if (!tok) continue;
        const hasValidWildcard = /[a-z0-9]{2}\*+$/i.test(tok);
        let core = tok.replace(/\*+/g, '').replace(/\s+/g, ' ').trim();
        core = core.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
        if ((core.match(/[a-z0-9]/gi) || []).length < 2) continue;
        const maxCoreLen = hasValidWildcard ? Math.max(2, limitLen - 1) : limitLen;
        if (core.length > maxCoreLen) {
            core = core.slice(0, maxCoreLen).replace(/[^a-z0-9]+$/i, '');
            if ((core.match(/[a-z0-9]/gi) || []).length < 2) continue;
        }
        const finalWildcard = hasValidWildcard && /[a-z0-9]{2}$/i.test(core);
        const normalized = finalWildcard ? `${core}*` : core;
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        out.push(normalized);
    }
    return out;
}

function escapeMoodLiteral(str) {
    return String(str)
        .split(/([-\s]+|['’])/g)
        .map((part) => {
            if (!part) return '';
            if (/^[-\s]+$/.test(part)) return '[-\\s]';
            if (part === '\'' || part === '’') return '[’\']';
            return escapeRegex(part);
        })
        .join('');
}

function joinAlt(items) {
    return items.length === 1 ? items[0] : `(?:${items.join('|')})`;
}

function buildMoodPatternFromTokens(tokens) {
    const wildcards = [];
    const phrases = [];
    const silentE = [];
    const consY = [];
    const general = [];
    const generalSeen = new Set();

    for (const tok of tokens) {
        if (tok.endsWith('*')) {
            const stem = tok.slice(0, -1);
            if (stem.length >= 2) wildcards.push(escapeMoodLiteral(stem));
            continue;
        }
        if (!/^[a-z]+$/.test(tok)) {
            phrases.push(escapeMoodLiteral(tok));
            continue;
        }
        if (SILENT_E_RE.test(tok)) {
            silentE.push(tok.slice(0, -1));
            continue;
        }
        if (CONSONANT_Y_RE.test(tok)) {
            consY.push(tok.slice(0, -1));
            continue;
        }
        if (!generalSeen.has(tok)) {
            generalSeen.add(tok);
            general.push(tok);
        }
        const cvc = SHORT_CVC_RE.exec(tok);
        if (cvc) {
            const doubled = `${tok}${cvc[1]}`;
            if (!generalSeen.has(doubled)) {
                generalSeen.add(doubled);
                general.push(doubled);
            }
        }
    }

    const buckets = [];
    if (wildcards.length) buckets.push(`\\b${joinAlt(wildcards)}\\w*\\b`);
    if (phrases.length) buckets.push(`\\b${joinAlt(phrases)}\\b`);
    if (silentE.length) buckets.push(`\\b${joinAlt(silentE)}(?:e|es|ed|ing)\\b`);
    if (consY.length) buckets.push(`\\b${joinAlt(consY)}(?:y|ies|ied|ying|ier|iest|ily)\\b`);
    if (general.length) buckets.push(`\\b${joinAlt(general)}(?:s|es|ed|ing)?\\b`);
    if (!buckets.length) return '';
    return buckets.length === 1 ? buckets[0] : `(?:${buckets.join('|')})`;
}

/**
 * Compiles plain mood words into a ReDoS-safe regex valid in both JS `RegExp(..., 'i')` and Python `re.compile(..., re.I)`.
 * Uses 5-bucket factoring so `repQuants <= 1`, `branchOptQuants <= 1`, and group depth `<= 3` across arbitrary word counts.
 */
export function compileMoodWordsPattern(words, { maxLen = 800 } = {}) {
    const cap = Math.max(0, Number(maxLen) || 0);
    if (cap < 6) return '';
    const tokens = parseMoodWords(words, { maxWords: 64, maxWordLen: 40 });
    if (!tokens.length) return '';
    let active = tokens;
    while (active.length) {
        const pat = buildMoodPatternFromTokens(active);
        if (pat && pat.length <= cap && compileSafeUserRegex(pat, 'i', cap)) return pat;
        active = active.slice(0, -1);
    }
    return '';
}

const OBJECT_PREP_RE = /\b(?:at|to|toward|towards|near|beside|behind|by|from|with|for|against|around|past|of)\s+$/i;

/**
 * Built-in generic expression presets used by Story Card expression portraits when no custom
 * World Rules poseState overrides the same `altRefKey`. Ordered from highest to lowest priority
 * (so "nervous smile" routes to `ref_smiling`, while "terrified/panicked" outranks mild moods).
 */
export const STANDARD_EXPRESSION_PRESETS = Object.freeze([
    Object.freeze({
        key: 'ref_terrified',
        id: 'terrified',
        label: 'Very Scared / Upset',
        matchPattern: '\\b(?:terrif|horrif|petrif|panic|cower|huddl|sobb|weep|wail|crying|bawl|devastat|heartbroken|hysteric|frantic|shriek|tearful|tears)\\w*\\b',
        paintPrompt: 'deeply frightened, panicked, tearful expression, trembling and hunched defensively',
    }),
    Object.freeze({
        key: 'ref_smiling',
        id: 'smiling',
        label: 'Smiling',
        matchPattern: '\\b(?:smil|grin|beam|smirk|chuckl|giggl|laugh|delight|joy|cheerful|happy|happily|pleased|amused|fondly)\\w*\\b',
        paintPrompt: 'warm natural smile, bright expressive eyes, relaxed joyful expression',
    }),
    Object.freeze({
        key: 'ref_angry',
        id: 'angry',
        label: 'Angry',
        matchPattern: '\\b(?:angr|furious|enrag|glar|scowl|snarl|fuming|seeth|rage|livid|wrath|snapping|bared teeth|clenched jaw)\\w*\\b',
        paintPrompt: 'fierce angry expression, furrowed brows, intense glaring eyes, tight scowl',
    }),
    Object.freeze({
        key: 'ref_scared',
        id: 'worried',
        label: 'Worried / Sad',
        matchPattern: '\\b(?:worri|anxious|nervous|uneas|afraid|frighten|scared|fearful|asham|guilt|sad|sorrow|mourn|downcast|deject|shiver|trembl|flinch|winc|distress|upset|apologet|hesitant|timid)\\w*\\b',
        paintPrompt: 'worried, sad, anxious expression, furrowed brows, downcast troubled eyes',
    }),
    Object.freeze({
        key: 'ref_up',
        id: 'alert',
        label: 'Alert / Excited',
        matchPattern: '\\b(?:excit|eager|alert|perked|attentive|curious|intrigued|amazed|astonish|surpris|wide-eyed|startled|proud|enthusias|bounc)\\w*\\b',
        paintPrompt: 'alert, eager, wide-eyed attentive expression, lively energized posture',
    }),
]);

function formatPoseLabel(id, key) {
    const raw = String(id || key || '').replace(/^ref[_-]?/i, '').replace(/[_-]+/g, ' ').trim();
    return raw ? raw.replace(/\b[a-z]/g, c => c.toUpperCase()) : 'Expression';
}

function combinePatternsBounded(basePattern, extraPattern, extraWords = [], maxLen = 800) {
    const base = typeof basePattern === 'string' ? basePattern.trim() : '';
    const extra = typeof extraPattern === 'string' ? extraPattern.trim() : '';
    if (!base) {
        return extra && compileSafeUserRegex(extra, 'i', maxLen) ? extra : '';
    }
    if (!extra) return base;
    const direct = `(?:${base}|${extra})`;
    if (direct.length <= maxLen && compileSafeUserRegex(direct, 'i', maxLen)) return direct;
    const room = maxLen - base.length - 5;
    if (room >= 8 && Array.isArray(extraWords) && extraWords.length) {
        const trimmedExtra = compileMoodWordsPattern(extraWords, { maxLen: room });
        if (trimmedExtra) {
            const bounded = `(?:${base}|${trimmedExtra})`;
            if (bounded.length <= maxLen && compileSafeUserRegex(bounded, 'i', maxLen)) return bounded;
        }
    }
    return base;
}

const EXPRESSION_DISPLAY_ORDER = Object.freeze(['ref_smiling', 'ref_angry', 'ref_scared', 'ref_terrified', 'ref_up']);
const EXPRESSION_DISPLAY_RANK = new Map(EXPRESSION_DISPLAY_ORDER.map((k, i) => [k, i]));

/** Orders expression slots for UI display (`Smiling`, `Angry`, `Worried`, `Very Scared`, `Alert`, then custom slots). */
export function orderExpressionSlots(slots = []) {
    const list = Array.isArray(slots) ? slots.filter(Boolean) : [];
    return list
        .map((slot, idx) => ({
            slot,
            rank: EXPRESSION_DISPLAY_RANK.has(slot.key)
                ? EXPRESSION_DISPLAY_RANK.get(slot.key)
                : EXPRESSION_DISPLAY_ORDER.length + idx,
        }))
        .sort((a, b) => a.rank - b.rank)
        .map(x => x.slot);
}

/**
 * Merges active World Rules `poseStates` (those defining `altRefKey`), optional `moodWords`,
 * and built-in generic expression presets, preserving World Rules ordering ahead of presets.
 */
export function resolveExpressionSlots(poseStates = [], moodWords = []) {
    const presetsByKey = new Map(STANDARD_EXPRESSION_PRESETS.map(p => [p.key, p]));
    const slots = [];
    const byKey = new Map();
    for (const ps of Array.isArray(poseStates) ? poseStates : []) {
        const key = typeof ps?.altRefKey === 'string' ? ps.altRefKey.trim() : '';
        if (!isSafeAltRefKey(key) || byKey.has(key)) continue;
        const preset = presetsByKey.get(key);
        const slot = {
            key,
            id: String(ps.id || preset?.id || key),
            label: preset?.label || formatPoseLabel(ps.id, key),
            matchPattern: typeof ps.matchPattern === 'string' ? ps.matchPattern : '',
            trigger: typeof ps.trigger === 'string' ? ps.trigger : '',
            paintPrompt: preset?.paintPrompt || `${formatPoseLabel(ps.id, key).toLowerCase()} expression`,
            custom: true,
        };
        byKey.set(key, slot);
        slots.push(slot);
    }
    for (const preset of STANDARD_EXPRESSION_PRESETS) {
        if (byKey.has(preset.key)) continue;
        const slot = { ...preset, trigger: '', custom: false };
        byKey.set(preset.key, slot);
        slots.push(slot);
    }
    for (const mw of Array.isArray(moodWords) ? moodWords : []) {
        if (!mw || typeof mw !== 'object') continue;
        const rawLabel = typeof mw.label === 'string' ? collapseCtrlWhitespace(mw.label, 48) : '';
        const rawKey = typeof mw.key === 'string' ? mw.key.trim().slice(0, 64) : '';
        const derivedSlug = rawLabel ? slugifyId(rawLabel, { maxLen: 40 }) : '';
        const key = isSafeAltRefKey(rawKey) ? rawKey : (derivedSlug ? `ref_${derivedSlug}`.slice(0, 64) : '');
        if (!isSafeAltRefKey(key)) continue;
        const words = parseMoodWords(mw.words, { maxWords: 24, maxWordLen: 40 });
        const rawPat = typeof mw.matchPattern === 'string' ? mw.matchPattern.trim() : '';
        const extraPattern = (rawPat && compileSafeUserRegex(rawPat, 'i', 800))
            ? rawPat
            : (words.length ? compileMoodWordsPattern(words, { maxLen: 800 }) : '');
        if (!extraPattern) continue;
        const existing = byKey.get(key);
        if (existing) {
            existing.matchPattern = combinePatternsBounded(existing.matchPattern, extraPattern, words, 800);
            continue;
        }
        const label = rawLabel || formatPoseLabel('', key);
        const slot = {
            key,
            id: key.replace(/^ref[_-]?/i, '') || key,
            label,
            matchPattern: extraPattern,
            trigger: '',
            paintPrompt: `${label.toLowerCase()} expression`,
            custom: true,
        };
        byKey.set(key, slot);
        slots.push(slot);
    }
    return slots;
}

/** Splits a scene description into per-character clause buckets so mood regexes match per character. */
function splitCharacterContexts(description, names = []) {
    const cleanNames = [...new Set((names || []).map(n => String(n || '').trim()).filter(Boolean))]
        .sort((a, b) => b.length - a.length);
    if (!cleanNames.length) return {};
    const escaped = cleanNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const nameRe = new RegExp(`\\b(${escaped.join('|')})\\b(?!['’]s\\b)`, 'gi');
    const buckets = Object.create(null);
    for (const n of cleanNames) buckets[n.toLowerCase()] = [];
    const sentences = String(description || '').split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
    let lastOwner = '';
    for (const sent of sentences) {
        const subjects = [];
        for (const m of sent.matchAll(nameRe)) {
            const prefix = sent.slice(0, m.index);
            if (subjects.length && OBJECT_PREP_RE.test(prefix)) continue;
            subjects.push({ pos: m.index, who: m[1].toLowerCase() });
        }
        if (!subjects.length) {
            if (lastOwner && Object.hasOwn(buckets, lastOwner)) buckets[lastOwner].push(sent);
            continue;
        }
        for (let i = 0; i < subjects.length; i++) {
            const start = i === 0 ? 0 : subjects[i].pos;
            const end = i + 1 < subjects.length ? subjects[i + 1].pos : sent.length;
            const clause = sent.slice(start, end).trim();
            if (clause && Object.hasOwn(buckets, subjects[i].who)) buckets[subjects[i].who].push(clause);
        }
        lastOwner = subjects[subjects.length - 1].who;
    }
    const out = {};
    for (const [k, v] of Object.entries(buckets)) {
        Object.defineProperty(out, k, { value: v.join(' '), enumerable: true, writable: true, configurable: true });
    }
    return out;
}

/**
 * Resolves per-character expression portraits (`person.posePortraits`) against the composed scene
 * description and active World Rules `poseStates` + `moodWords` (plus built-in presets), swapping each
 * person's `url` to their matching expression photo while keeping their neutral portrait as fallback.
 */
export function resolveScenePortraitRefs(description, people = [], poseStates = [], moodWords = [], opts = null) {
    const list = Array.isArray(people) ? people : [];
    const allowNoPortrait = Boolean(opts?.allowNoPortrait);
    const hasAnyPose = list.some(p => p?.posePortraits && Object.keys(p.posePortraits).length > 0);
    if (!allowNoPortrait && !hasAnyPose) return list;
    const text = String(description || '');
    const slots = Array.isArray(opts?.compiledSlots)
        ? opts.compiledSlots
        : resolveExpressionSlots(poseStates, moodWords).map(slot => ({
            ...slot,
            re: slot.matchPattern ? compileSafeUserRegex(slot.matchPattern, 'i', 800) : null,
        }));
    let contexts = opts?.contexts;
    if (!contexts) {
        const allNames = [];
        for (const p of list) {
            const full = String(p?.name || '').trim();
            if (!full) continue;
            allNames.push(full);
            const first = full.split(/\s+/)[0];
            if (first.length >= 3 && first !== full) allNames.push(first);
        }
        contexts = splitCharacterContexts(text, allNames);
    }
    const readContext = (p, ctxMap) => {
        if (!ctxMap) return '';
        const full = String(p?.name || '').trim();
        const first = full.split(/\s+/)[0];
        const aliases = Array.isArray(p?.contextAliases) ? p.contextAliases : [];
        const keys = [
            full.toLowerCase(),
            ...(first.length >= 3 && first !== full ? [first.toLowerCase()] : []),
            ...aliases.map(a => String(a || '').toLowerCase()).filter(Boolean),
        ];
        return [...new Set(keys)].map(k => (Object.hasOwn(ctxMap, k) ? ctxMap[k] : '')).filter(Boolean).join(' ');
    };
    return list.map((p) => {
        const map = (p?.posePortraits && typeof p.posePortraits === 'object') ? p.posePortraits : null;
        if (!allowNoPortrait && !map) return p;
        const cardRegexes = new Map();
        if (p?.moodWords && typeof p.moodWords === 'object') {
            for (const [sKey, rawWords] of Object.entries(p.moodWords)) {
                if (!isSafeAltRefKey(sKey)) continue;
                const pat = compileMoodWordsPattern(rawWords, { maxLen: 800 });
                const re = pat ? compileSafeUserRegex(pat, 'i', 800) : null;
                if (re) cardRegexes.set(sKey, re);
            }
        }
        const findHit = (charText, fullText) => {
            for (const slot of slots) {
                const altRec = (map && Object.hasOwn(map, slot.key)) ? map[slot.key] : null;
                const altUrl = String(altRec?.url || '').replace(/^\/+/, '').trim();
                if (!allowNoPortrait && !altUrl) continue;
                const cardRe = cardRegexes.get(slot.key);
                if (cardRe && charText && cardRe.test(charText)) return { slot, altUrl };
                if (slot.re) {
                    if (charText && slot.re.test(charText)) return { slot, altUrl };
                } else if (slot.trigger && fullText && fullText.includes(slot.trigger)) {
                    return { slot, altUrl };
                }
            }
            return null;
        };
        let charText = readContext(p, contexts);
        if (!charText && opts?.singleFallback) charText = text;
        let hit = findHit(charText, text);
        if (!hit && opts?.fallbackDescription && opts?.fallbackContexts) {
            const fbText = readContext(p, opts.fallbackContexts);
            hit = findHit(fbText, opts.fallbackDescription);
        }
        if (hit) {
            return {
                ...p,
                url: hit.altUrl || p.url,
                matchedPose: hit.slot.key,
                ...(allowNoPortrait ? { matchedSlot: hit.slot } : {}),
            };
        }
        return p;
    });
}

/** Formats a safe `[ref: Name = url]` tag guaranteed to match both JS `REF_TAG_RE` and Python `REF_TAG`. */
export function formatRefTag(name, url) {
    const cleanUrl = String(url || '').replace(/^\/+/, '').trim();
    if (!cleanUrl) return '';
    const cleanName = String(name || '')
        .replace(/[=[\]\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40)
        .trim() || 'Character';
    return `[ref: ${cleanName} = ${cleanUrl}]`;
}

export function refTags(description, people, max = Infinity) {
    const text = String(description || '').toLowerCase();
    const at = (name) => wordBoundaryRegex(name.toLowerCase(), 'u', { boundary: '\\p{L}' }).exec(text)?.index ?? -1;
    const found = [];
    for (const p of people) {
        // The full name, or the first name alone ("Alex" for Alex Mercer): the tag says the one the description uses
        const first = p.name.split(/\s+/)[0];
        let where = (Number.isFinite(p.where) && p.where >= 0) ? p.where : at(p.name);
        let name = where >= 0 ? p.name : '';
        if (!name && first.length >= 3 && first !== p.name && (where = at(first)) >= 0) name = first;
        // Player ({ first: true }) first, then Story-Card-only characters, then deferred named Picture Card entries
        const tier = Number.isFinite(p.tier) ? p.tier : (p.first ? -1 : (p.deferred ? 1 : 0));
        const tag = name ? formatRefTag(name, p.url) : '';
        if (tag) found.push({ tag, tier, where });
    }
    return found
        .sort((a, b) => a.tier - b.tier || a.where - b.where)
        .slice(0, Math.max(0, max))
        .map(f => f.tag);
}

/**
 * Joins style prefix, scene body, painter hints (LoRA triggers / species notes / pose cues), and `[ref: ...]` tags
 * while guaranteeing hints and `[ref: ...]` tags are never truncated in half — trimming only `body` if needed.
 */
export function assemblePaintPrompt({ stylePrefix = '', body = '', hints = [], refs = [], maxLen = 2900 } = {}) {
    const clean = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
    const endSent = (t) => (t ? (/[.!?]$/.test(t) ? t : `${t}.`) : '');
    const prefix = clean(stylePrefix);
    const tailHints = [...new Set((hints || []).map(clean).filter(Boolean))];
    const tailRefs = [...new Set((refs || []).map(clean).filter(Boolean))];
    const hintText = tailHints.map(endSent).join(' ');
    const refText = tailRefs.join(' ');
    const fixedParts = [prefix, hintText, refText].filter(Boolean);
    const fixedLen = fixedParts.join(' ').length + (prefix ? 2 : 0);
    let scene = clean(body);
    if (scene) {
        const overhead = (prefix ? 2 : 0) + (hintText ? 2 : 0) + (refText ? 1 : 0);
        const budget = Math.max(120, maxLen - fixedLen - overhead);
        if (scene.length > budget) {
            const cut = scene.slice(0, budget);
            const sentEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
            scene = (sentEnd >= Math.floor(budget * 0.55) ? cut.slice(0, sentEnd + 1) : cut.replace(/[,;]?\s+\S*$/, '')).trim();
        }
    }
    const lead = [prefix, scene].filter(Boolean).join(', ');
    const withHints = [lead ? endSent(lead) : '', hintText].filter(Boolean).join(' ');
    return [withHints, refText].filter(Boolean).join(' ').slice(0, maxLen);
}

export function withoutAbsent(description) {
    const absent = /\b(?:no (?:other (?:characters?|people|persons?|creatures?|figures?|beings?|companions?|folk|souls?|guards?|soldiers?|one)|one else)\b|nobody else|no-one else|not (?:present|pictured|shown|in (?:the )?(?:picture|frame|shot|scene|image))\b|absent (?:from|here)\b|out of (?:the )?(?:frame|picture|shot)\b|(?:remains?|stays?|are still|is still|wait|waits) (?:inside|indoors|in the house|elsewhere|out of sight)\b|\belsewhere\b)/i;
    const parts = String(description || '').split(/(?<=[.!?;])\s+/);
    const drop = parts.map(part => absent.test(part));
    if (drop.every(Boolean)) return String(description || '').trim();
    // a clause left before a dropped one ends its sentence ("Alex stands alone; the others stay inside." -> "Alex stands alone.")
    return parts.map((part, i) => (drop[i] ? '' : drop[i + 1] && part.endsWith(';') ? `${part.slice(0, -1)}.` : part)).filter(Boolean).join(' ').trim();
}

export function matchDetailTriggers(description, triggers = []) {
    if (!Array.isArray(triggers) || !triggers.length) return [];
    const text = String(description || '');
    if (!text) return [];
    const hints = [];
    for (const item of triggers) {
        const pat = typeof item?.pattern === 'string' ? item.pattern : '';
        const hint = typeof item?.hint === 'string' ? item.hint.trim() : '';
        if (!pat || !hint || pat.length > 800) continue;
        const re = compileSafeUserRegex(pat, 'i', 800);
        if (re && re.test(text)) hints.push(hint);
    }
    return [...new Set(hints)];
}

export function narratorDeclined(reply) {
    const text = String(reply || '').replace(/\s+/g, ' ').trim();
    const at = text.search(DECLINE);
    if (at < 0 || at > 200) return '';
    const reasons = text.split(/(?<=[.!?])\s+(?=(?:However|Instead|Here['’]?s|Here is|Alternatively|If you(?:['’]d)? like|I can (?:instead|offer|describe|write)|Would you|Let me)\b)/i)[0];
    return reasons.length > 1600 ? `${reasons.slice(0, 1600).replace(/\s+\S*$/, '')}…` : reasons; // its whole reply fits (360 tokens)
}

export function isPaintedPicture(media) {
    return !!media && (!!media.depart || /(^|\/)depart-[\w.-]+\.(?:jpg|png|webp)$/i.test(String(media.url || '')));
}


/** Builds a direct Z-Image prompt without asking the narrator LLM (used when See -> NSFW is toggled on). */
export function buildDirectPrompt({ stylePrefix = '', seeText = '', passage = '', looks = [], hints = [], maxLen = 1990 } = {}) {
    const clean = (t) => stripThinkingTags(t).replace(/<[^>]+>/g, ' ').replace(/[*_#`]/g, '').replace(/\s+/g, ' ').trim();
    const core = clean(seeText) || clean(passage);
    if (!core) return '';
    const prefix = clean(stylePrefix);
    const tail = [...new Set((hints || []).map(clean).filter(Boolean))];
    const lookList = [...new Set((looks || []).map(clean).filter(Boolean))].slice(0, 4);
    const fixedLen = [prefix, ...tail].filter(Boolean).join(', ').length;
    const budget = Math.max(200, maxLen - fixedLen - 4);
    let body = core;
    if (body.length > budget) body = body.slice(0, budget).replace(/[,;]?\s+\S*$/, '');
    const extras = [];
    let used = body.length;
    for (const line of lookList) {
        if (used + line.length + 2 > budget) break;
        extras.push(line);
        used += line.length + 2;
    }
    return [prefix, body, ...extras, ...tail].filter(Boolean).join(', ').slice(0, maxLen);
}

function inferModelRefCaps(model) {
    if (!model || typeof model !== 'object') return { supportsRefs: false, maxRefs: 0 };
    const kind = String(model.kind || '').trim().toLowerCase();
    const inferredSupports = kind.startsWith('qwen-image-2.1') || kind.startsWith('flux2-klein-');
    const supportsRefs = typeof model.supportsRefs === 'boolean' ? model.supportsRefs : inferredSupports;
    if (!supportsRefs) return { supportsRefs: false, maxRefs: 0 };
    const rawMax = Number(model.maxRefs);
    const maxRefs = rawMax > 0 ? rawMax : (kind.startsWith('qwen-image-2.1') ? 6 : 4);
    return { supportsRefs: true, maxRefs };
}

/**
 * Resolves whether reference-portrait painting is active for the current session/mode/model
 * and how many reference images the active model supports.
 */
export function resolveRefCapabilities({
    tryId = '',
    mature = false,
    selectedStandardModel = '',
    ping = null,
    imageModels = null,
} = {}) {
    if (tryId) return { refsEnabled: false, maxRefs: 0, offReason: 'try' };
    if (mature) return { refsEnabled: false, maxRefs: 0, offReason: 'nsfw' };
    const standardList = Array.isArray(imageModels?.standard)
        ? imageModels.standard
        : (Array.isArray(imageModels) ? imageModels : []);
    const sel = String(selectedStandardModel || '').trim();
    if (sel && sel !== 'auto') {
        const chosen = standardList.find(m => m && m.id === sel);
        if (chosen) {
            const caps = inferModelRefCaps(chosen);
            return caps.supportsRefs
                ? { refsEnabled: true, maxRefs: caps.maxRefs, offReason: '' }
                : { refsEnabled: false, maxRefs: 0, offReason: 'model' };
        }
    }
    if (ping && typeof ping === 'object') {
        if (typeof ping.autoSupportsRefs === 'boolean') {
            const maxRefs = Number(ping.autoMaxRefs) > 0 ? Number(ping.autoMaxRefs) : 4;
            return ping.autoSupportsRefs
                ? { refsEnabled: true, maxRefs, offReason: '' }
                : { refsEnabled: false, maxRefs: 0, offReason: 'model' };
        }
        if (ping.provider && ping.provider !== 'mflux') {
            return { refsEnabled: false, maxRefs: 0, offReason: 'model' };
        }
    }
    let bestMax = 0;
    for (const m of standardList) {
        if (!m || m.id === 'auto') continue;
        const caps = inferModelRefCaps(m);
        if (caps.supportsRefs && caps.maxRefs > bestMax) bestMax = caps.maxRefs;
    }
    if (bestMax > 0) return { refsEnabled: true, maxRefs: bestMax, offReason: '' };
    return { refsEnabled: false, maxRefs: 0, offReason: 'model' };
}

function normalizePortraitUrl(url) {
    return String(url || '').replace(/^\/+/, '').trim();
}

function normalizePosePortraits(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        const key = String(k || '').trim();
        const url = normalizePortraitUrl(v?.url);
        if (isSafeAltRefKey(key) && url) out[key] = { ...v, url };
    }
    return out;
}

function normalizeLoraRule(raw, index) {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name || raw.trigger || '').trim();
    const trigger = String(raw.trigger || raw.name || '').trim();
    if (!name && !trigger) return null;
    const rawPoses = raw.poseKeys ?? raw.pose_keys;
    return {
        name: name || trigger,
        trigger: trigger || name,
        hasRef: Boolean(raw.hasRef ?? raw.has_ref),
        addonFirst: Boolean(raw.addonFirst ?? raw.addon_first),
        refAlways: Boolean(raw.refAlways ?? raw.ref_always),
        refOnly: Boolean(raw.refOnly ?? raw.ref_only),
        poseKeys: Array.isArray(rawPoses) ? rawPoses.map(k => String(k || '').trim()).filter(isSafeAltRefKey) : [],
        index,
    };
}

const IDENTITY_RELATION_TAIL_RE = /(?:,\s*|\s+)(?:who|whom|whose|which|serving|caring\s+for|playing\s+with|living\s+with|companion\s+to|servant\s+(?:of|to)|pet\s+(?:of|to)|owned\s+by|raised\s+by|employed\s+by|hired\s+by|bound\s+to)\b[\s\S]*$/i;

function trimIdentityRelationTail(sentence) {
    const clean = String(sentence || '').trim();
    if (!clean) return '';
    const m = IDENTITY_RELATION_TAIL_RE.exec(clean);
    if (!m || m.index <= 0) return clean;
    const head = clean.slice(0, m.index).replace(/[,;:\s]+$/, '').trim();
    if (!head) return clean;
    const words = head.split(/\s+/).filter(Boolean).length;
    // Keep appositive openings like "Clara, who is a frost-sprite..." intact; only trim trailing clauses after an identity predicate.
    return (words >= 3 || /\b(?:is|was|are|were)\b/i.test(head)) ? head : clean;
}

export function entryIdentityText(e) {
    if (!e) return '';
    const parts = [];
    const looks = String(e.depart_looks || '').trim();
    if (looks) parts.push(looks);
    const content = String(e.content || '').trim();
    if (content) {
        const firstLine = trimIdentityRelationTail(content.split(/(?<=[.!?])\s+|\r?\n/)[0] || '');
        if (firstLine) parts.push(firstLine);
        for (const m of content.matchAll(/(?:^|\n)\s*(?:race|species|kind|creature|type)\s*:\s*[^\n.]{1,80}/gi)) {
            parts.push(m[0].trim());
        }
    }
    return parts.join('\n');
}

function firstMentionOffset(text, terms) {
    if (!text || !terms.length) return -1;
    const m = wordBoundaryRegex(terms, 'iu').exec(text);
    if (m) return m.index;
    const normTerms = terms.map(t => normalizeMatchText(t).trim()).filter(t => t.length >= 2);
    if (!normTerms.length) return -1;
    const nm = wordBoundaryRegex(normTerms, 'u').exec(normalizeMatchText(text));
    return nm ? nm.index : -1;
}

/**
 * Maps each non-named species/kind Picture Card name to character names from `entries` whose
 * appearance/identity lines match that card's keys.
 */
export function buildKindMembers(picCards, entries) {
    const members = {};
    for (const card of Array.isArray(picCards) ? picCards : []) {
        if (!card || card.off || card.named) continue;
        const cardName = String(card.name || card.keys?.[0] || '').trim();
        const keys = (Array.isArray(card.keys) ? card.keys : []).map(k => normalizeMatchText(k).trim()).filter(k => k.length >= 2);
        if (!cardName || !keys.length) continue;
        const re = wordBoundaryRegex(keys, 'u');
        const names = [];
        for (const item of entries || []) {
            const e = item?.entry || item;
            const ename = String(e?.comment || '').trim();
            if (!ename || e?.depart_type === 'location') continue;
            // Check only appearance + opening identity/species lines so mentioning pets or other
            // creatures later in a character's biography never misclassifies them as that species.
            const hay = normalizeMatchText(entryIdentityText(e));
            if (hay && re.test(hay)) names.push(ename);
        }
        if (names.length) members[cardName] = [...new Set(names)];
    }
    return members;
}

const SEE_STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'near', 'next', 'beside',
    'outside', 'inside', 'behind', 'front', 'through', 'across', 'toward', 'towards', 'looking',
    'looks', 'look', 'standing', 'stands', 'stand', 'sitting', 'sits', 'sit', 'walking', 'walks',
    'holding', 'holds', 'watching', 'watches', 'staring', 'stares', 'window', 'door', 'room',
    'house', 'family', 'his', 'her', 'their', 'this', 'that', 'them', 'they', 'there', 'where',
    'when', 'while', 'about', 'around', 'against', 'above', 'below', 'between', 'after', 'before',
    'close', 'wide', 'shot', 'view', 'scene', 'show', 'showing', 'draw', 'paint', 'picture',
]);

/**
 * Extracts concise relevant story context snippets for terms mentioned in `seeText` that are not
 * already covered by `alreadyIncludedText`, searching story summary, recent memories, and recent messages.
 */
export function collectSeeBackground(seeText, alreadyIncludedText, {
    storySummary = '',
    memories = [],
    messages = [],
    meta = null,
} = {}) {
    const cleanSee = String(seeText || '').trim();
    if (!cleanSee) return '';
    const rawTokens = cleanSee.match(/[A-Za-z][A-Za-z'-]{2,}/g) || [];
    const terms = [...new Set(rawTokens.map(w => w.replace(/^'+|'+$/g, '').toLowerCase()))]
        .filter(w => w.length >= 3 && !SEE_STOPWORDS.has(w))
        .filter(w => !wordBoundaryRegex(w, 'iu').test(String(alreadyIncludedText || '')));
    if (!terms.length) return '';
    const termRe = wordBoundaryRegex(terms, 'iu');
    const snippets = [];
    const seen = new Set();
    const pushSnippet = (text) => {
        const clean = String(text || '').replace(/\s+/g, ' ').trim();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        snippets.push(clean);
    };
    const summaryText = storySummary || meta?.storySummary || '';
    for (const sent of String(summaryText).split(/(?<=[.!?])\s+|\r?\n/)) {
        if (sent && termRe.test(sent)) pushSnippet(sent);
    }
    const memList = Array.isArray(memories) && memories.length
        ? memories
        : (Array.isArray(meta?.memories) ? meta.memories : []);
    for (const mem of memList.slice(-12)) {
        const txt = String(mem?.text || mem?.summary || '');
        for (const sent of txt.split(/(?<=[.!?])\s+|\r?\n/)) {
            if (sent && termRe.test(sent)) pushSnippet(sent);
        }
    }
    const recent = (Array.isArray(messages) ? messages : []).filter(m => m && !m.is_system).slice(-45);
    for (let i = recent.length - 1; i >= 0 && snippets.length < 8; i--) {
        const mes = String(recent[i].mes || '');
        if (!termRe.test(mes)) continue;
        for (const sent of mes.split(/(?<=[.!?])\s+|\r?\n/)) {
            if (sent && termRe.test(sent)) {
                pushSnippet(sent.slice(0, 260));
                if (snippets.length >= 8) break;
            }
        }
    }
    return snippets.slice(0, 6).join(' ').slice(0, 1200);
}

function mergeLookText(primary, secondary) {
    const a = String(primary || '').replace(/\s+/g, ' ').trim();
    const b = String(secondary || '').replace(/\s+/g, ' ').trim();
    if (!a) return b;
    if (!b) return a;
    if (a.toLowerCase().includes(b.toLowerCase())) return a;
    if (b.toLowerCase().includes(a.toLowerCase())) return b;
    return `${a}; ${b}`;
}

/**
 * Pure synchronous single source of truth shared by `See` live cast preview and `composeVisualPrompt()`.
 * Reconciles `loraChars`, Story Cards, Player, and Picture Cards, evaluates per-character moods (with
 * `hasSee` passage-mood fallback and per-card `depart_mood_words`), mirrors `painter.py` ref priority
 * and `maxRefs` cap, and locks `poseOverrides` for every active cast member.
 */
export function resolveShotCast({
    seeText = '',
    passageText = '',
    priorNarration = '',
    seeBackground = '',
    player = null,
    entries = [],
    pictureCards = [],
    loraChars = [],
    painterRules = null,
    refCaps = null,
    overrides = null,
} = {}) {
    const cleanSee = String(seeText || '').trim();
    const cleanPassage = String(passageText || '').trim();
    const hasSee = Boolean(cleanSee);
    const primaryText = hasSee ? cleanSee : cleanPassage;
    const contextText = [cleanSee, String(seeBackground || '').trim(), cleanPassage, String(priorNarration || '').trim()]
        .filter(Boolean)
        .join('\n');

    const caps = refCaps && typeof refCaps === 'object'
        ? {
            refsEnabled: Boolean(refCaps.refsEnabled),
            maxRefs: Math.max(0, Number(refCaps.maxRefs) || 0),
            offReason: String(refCaps.offReason || ''),
        }
        : { refsEnabled: true, maxRefs: 4, offReason: '' };

    const excludedSet = overrides?.excluded instanceof Set
        ? overrides.excluded
        : new Set(Array.isArray(overrides?.excluded) ? overrides.excluded : []);
    const moodOverrides = (overrides?.moods && typeof overrides.moods === 'object' && !Array.isArray(overrides.moods))
        ? overrides.moods
        : {};

    const slots = resolveExpressionSlots(painterRules?.poseStates, painterRules?.moodWords);
    const compiledSlots = slots.map(slot => ({
        ...slot,
        re: slot.matchPattern ? compileSafeUserRegex(slot.matchPattern, 'i', 800) : null,
    }));
    const slotsByKey = new Map(compiledSlots.map(s => [s.key, s]));

    const picList = Array.isArray(pictureCards) ? pictureCards : [];
    const namedCardNames = new Set(
        picList.filter(c => c && !c.off && c.named).map(c => String(c.name || '').trim().toLowerCase()).filter(Boolean),
    );
    const loraList = (Array.isArray(loraChars) ? loraChars : [])
        .map((r, i) => normalizeLoraRule(r, i))
        .filter(Boolean);
    const loraByCanonical = new Map();
    for (const lc of loraList) {
        if (lc.refOnly) continue;
        const c = lc.name.toLowerCase();
        if (!loraByCanonical.has(c)) loraByCanonical.set(c, lc);
    }

    const cast = [];
    const castByCanonical = new Map();
    const placeLooks = [];
    const seenPlaceNames = new Set();
    const extraLooks = [];
    const matchedEntries = [];

    const ensureMember = (canonical, init) => {
        const existing = castByCanonical.get(canonical);
        if (existing) return existing;
        const member = {
            key: init.key,
            name: init.name,
            canonical,
            isPlayer: Boolean(init.isPlayer),
            book: init.book || '',
            uid: init.uid ?? null,
            portraitUrl: init.portraitUrl || '',
            posePortraits: init.posePortraits ? { ...init.posePortraits } : {},
            displayPortraitUrl: '',
            resolvedUrl: '',
            loraRule: init.loraRule || null,
            scale: init.scale || '',
            scaleNote: init.scaleNote || '',
            looks: init.looks || '',
            cardLooks: init.cardLooks || '',
            picLooks: init.picLooks || '',
            moodWords: init.moodWords || null,
            contextAliases: [...(init.contextAliases || [])],
            excluded: false,
            autoPoseKey: '',
            autoPoseLabel: 'Neutral',
            moodOverride: '',
            effectivePoseKey: '',
            effectivePoseLabel: 'Neutral',
            moodCue: '',
            refUsed: false,
            reason: '',
            hasMoodPortrait: false,
            availablePoseKeys: [],
            mentionPos: (Number.isFinite(init.mentionPos) && init.mentionPos >= 0) ? init.mentionPos : Infinity,
            deferred: Boolean(init.deferred),
        };
        castByCanonical.set(canonical, member);
        cast.push(member);
        return member;
    };

    // 1. Player
    const playerName = String(player?.name || '').trim();
    const playerLooks = String(player?.looks || '').replace(/\s+/g, ' ').trim();
    const playerPortraitUrl = normalizePortraitUrl(player?.portraitUrl || player?.portrait?.url);
    const playerPosePortraits = normalizePosePortraits(player?.posePortraits);
    if (player && (playerName || playerLooks || playerPortraitUrl)) {
        const displayName = playerName || 'You';
        const playerFirst = playerName ? playerName.split(/\s+/)[0] : '';
        const playerTerms = [
            ...(playerName ? [playerName] : []),
            ...(playerFirst.length >= 2 && playerFirst !== playerName ? [playerFirst] : []),
            'you', 'your', 'yourself',
        ];
        const pos = firstMentionOffset(primaryText, playerTerms);
        if (pos >= 0) {
            const canonical = displayName.toLowerCase();
            ensureMember(canonical, {
                key: 'player',
                name: displayName,
                isPlayer: true,
                portraitUrl: playerPortraitUrl,
                posePortraits: playerPosePortraits,
                cardLooks: playerLooks,
                loraRule: loraByCanonical.get(canonical) || null,
                contextAliases: ['you', ...(playerFirst.length >= 3 && playerFirst !== displayName ? [playerFirst] : [])],
                mentionPos: pos,
                deferred: false,
            });
        }
    }

    // 2. Story Cards
    for (const rawItem of Array.isArray(entries) ? entries : []) {
        const rowBook = rawItem?.entry ? String(rawItem.book || '') : String(rawItem?.book || rawItem?.world || '');
        const entry = rawItem?.entry || rawItem;
        if (!entry || entry.disable) continue;
        const name = String(entry.comment || '').trim();
        if (!name) continue;
        const canonical = name.toLowerCase();
        const loraRule = loraByCanonical.get(canonical) || null;
        const keys = [
            name,
            ...(Array.isArray(entry.key) ? entry.key : []),
            ...(loraRule?.trigger ? [loraRule.trigger] : []),
        ]
            .map(k => String(k || '').trim())
            .filter(k => k.length >= 2 && !/^\/.*\/[gimsuy]*$/.test(k));
        const isLocation = entry.depart_type === 'location';
        const primaryPos = firstMentionOffset(primaryText, keys);
        const mentionedPrimary = primaryPos >= 0;
        const mentionedContext = mentionedPrimary || (isLocation && firstMentionOffset(contextText, keys) >= 0);
        if (!mentionedContext) continue;

        const looksText = String(entry.depart_looks || '').replace(/\s+/g, ' ').trim();
        const portUrl = normalizePortraitUrl(entry.depart_portrait?.url);
        const poseMap = normalizePosePortraits(entry.depart_pose_portraits);
        const rawScale = typeof entry.depart_scale === 'string' ? entry.depart_scale.trim().toLowerCase() : '';
        const scale = Object.hasOwn(CHARACTER_SCALES, rawScale) ? rawScale : '';
        const scaleNote = typeof entry.depart_scale_note === 'string'
            ? collapseCtrlWhitespace(entry.depart_scale_note, 120)
            : '';

        if (isLocation) {
            matchedEntries.push({ entry, book: rowBook, name, primary: mentionedPrimary, canonical });
            if (looksText && !seenPlaceNames.has(canonical)) {
                seenPlaceNames.add(canonical);
                placeLooks.push({ name, line: `${name}: ${looksText}`, primary: mentionedPrimary });
            }
            continue;
        }

        const isCharacter = !entry.depart_type || entry.depart_type === 'character'
            || Boolean(portUrl) || Object.keys(poseMap).length > 0 || Boolean(loraRule);
        matchedEntries.push({ entry, book: rowBook, name, primary: mentionedPrimary, canonical, isCharacter });

        if (!isCharacter) {
            if (looksText) extraLooks.push({ name, canonical, line: `${name}: ${looksText}` });
            continue;
        }

        const cardKey = `card:${rowBook}:${entry.uid ?? ''}`;
        const existing = castByCanonical.get(canonical);
        const cardAliases = keys.filter(k => k.length >= 3 && k.toLowerCase() !== canonical);
        if (existing) {
            if (!existing.isPlayer && existing.uid === null) {
                existing.key = cardKey;
                existing.book = rowBook;
                existing.uid = entry.uid ?? null;
            }
            if (!existing.portraitUrl && portUrl) existing.portraitUrl = portUrl;
            if (Object.keys(poseMap).length) existing.posePortraits = { ...poseMap, ...existing.posePortraits };
            if (!existing.cardLooks && looksText) existing.cardLooks = looksText;
            if (!existing.scale && scale) existing.scale = scale;
            if (!existing.scaleNote && scaleNote) existing.scaleNote = scaleNote;
            if (!existing.moodWords && entry.depart_mood_words && typeof entry.depart_mood_words === 'object') {
                existing.moodWords = entry.depart_mood_words;
            }
            if (!existing.loraRule && loraRule) existing.loraRule = loraRule;
            existing.contextAliases = [...new Set([...existing.contextAliases, ...cardAliases])];
            if (primaryPos >= 0 && primaryPos < existing.mentionPos) existing.mentionPos = primaryPos;
            existing.deferred = !existing.isPlayer && namedCardNames.has(canonical);
        } else {
            ensureMember(canonical, {
                key: cardKey,
                name,
                isPlayer: false,
                book: rowBook,
                uid: entry.uid ?? null,
                portraitUrl: portUrl,
                posePortraits: poseMap,
                loraRule,
                scale,
                scaleNote,
                cardLooks: looksText,
                moodWords: entry.depart_mood_words && typeof entry.depart_mood_words === 'object' ? entry.depart_mood_words : null,
                contextAliases: cardAliases,
                mentionPos: primaryPos,
                deferred: namedCardNames.has(canonical),
            });
        }
    }

    // 3. Direct LoRA characters (`!refOnly`) mentioned in primaryText
    for (const lc of loraList) {
        if (lc.refOnly) continue;
        const canonical = lc.name.toLowerCase();
        const terms = [...new Set([lc.name, lc.trigger].filter(t => t.length >= 2))];
        const pos = firstMentionOffset(primaryText, terms);
        const existing = castByCanonical.get(canonical);
        if (existing) {
            if (!existing.loraRule) existing.loraRule = lc;
            if (pos >= 0 && pos < existing.mentionPos) existing.mentionPos = pos;
            continue;
        }
        if (pos >= 0) {
            const slug = slugifyId(lc.name || lc.trigger, { fallback: 'lora', maxLen: 48 });
            ensureMember(canonical, {
                key: `lora:${slug}`,
                name: lc.name,
                loraRule: lc,
                mentionPos: pos,
                deferred: false,
            });
        }
    }

    // 4. Named Picture Cards matched in primaryText
    const namedPicMatches = matchPictureCards(picList.filter(c => c && !c.off && c.named), primaryText, primaryText);
    for (const card of namedPicMatches) {
        const rawCard = picList.find(c => c && !c.off && c.named && String(c.name || c.keys?.[0] || '').trim() === card.name);
        const canonical = card.name.toLowerCase();
        const looksText = String(rawCard?.looks || '').replace(/\s+/g, ' ').trim();
        const cardTerms = [card.name, ...(Array.isArray(card.keys) ? card.keys : [])].map(k => String(k || '').trim()).filter(k => k.length >= 2);
        const pos = firstMentionOffset(primaryText, cardTerms);
        const existing = castByCanonical.get(canonical);
        if (existing) {
            existing.picLooks = mergeLookText(existing.picLooks, looksText);
            if (!existing.isPlayer) existing.deferred = true;
            if (pos >= 0 && pos < existing.mentionPos) existing.mentionPos = pos;
        } else {
            const picId = rawCard?.id ? String(rawCard.id) : slugifyId(card.name, { fallback: 'pic', maxLen: 48 });
            ensureMember(canonical, {
                key: `pic:${picId}`,
                name: card.name,
                picLooks: looksText,
                loraRule: loraByCanonical.get(canonical) || null,
                mentionPos: pos,
                deferred: true,
            });
        }
    }

    // 5. Apply Exclusions (`Leave out`)
    const excludedCanonicals = new Set();
    for (const m of cast) {
        m.excluded = excludedSet.has(m.key);
        if (m.excluded) excludedCanonicals.add(m.canonical);
    }
    const activeCast = cast.filter(m => !m.excluded);
    const excludedNames = cast.filter(m => m.excluded).map(m => m.name);

    // 6. Non-excluded Story Card identity text -> full Picture Card matching (named + species/kind)
    const activeMatchedEntries = matchedEntries.filter(me => !me.isCharacter || !excludedCanonicals.has(me.canonical));
    const matchedCardText = activeMatchedEntries
        .filter(me => me.entry?.depart_type !== 'location')
        .map(me => entryIdentityText(me.entry))
        .filter(Boolean)
        .join('\n');
    const matchedPicCards = matchPictureCards(
        picList,
        [primaryText, matchedCardText].filter(Boolean).join('\n'),
        primaryText,
    ).filter(c => !c.named || !excludedCanonicals.has(c.name.toLowerCase()));

    // Check if any `refOnly` LoRA species rule is triggered by primaryText or active species hints
    const loraCheckText = [primaryText, matchedCardText, ...matchedPicCards.map(c => c.hint)].filter(Boolean).join(' ').toLowerCase();
    const matchedRefOnlyLoras = loraList.filter(lc => lc.refOnly && lc.hasRef && lc.trigger && loraCheckText.includes(lc.trigger.toLowerCase()));

    // 7. Per-Character Mood Resolution (with `hasSee` passage-mood fallback)
    // Include ALL known character names (including excluded & passage-only characters) so clause splitting
    // never bleeds another character's mood onto an active cast member.
    const allContextNames = new Set();
    const addContextName = (n) => {
        const clean = String(n || '').trim();
        if (clean.length >= 2) allContextNames.add(clean);
        const first = clean.split(/\s+/)[0];
        if (first.length >= 3 && first !== clean) allContextNames.add(first);
    };
    if (playerName) addContextName(playerName);
    if (player) allContextNames.add('you');
    for (const m of cast) {
        addContextName(m.name);
        for (const alias of m.contextAliases) if (alias && alias.length >= 3) allContextNames.add(alias);
    }
    for (const rawItem of Array.isArray(entries) ? entries : []) {
        const entry = rawItem?.entry || rawItem;
        if (!entry || entry.disable || entry.depart_type === 'location') continue;
        if (entry.comment) addContextName(entry.comment);
    }
    for (const lc of loraList) {
        if (!lc.refOnly && lc.name) addContextName(lc.name);
    }
    for (const c of picList) {
        if (c && !c.off && c.named && c.name) addContextName(c.name);
    }
    const contextNameList = [...allContextNames];
    const primaryContexts = splitCharacterContexts(primaryText, contextNameList);
    const fallbackContexts = (hasSee && cleanPassage) ? splitCharacterContexts(cleanPassage, contextNameList) : null;
    const primaryHasAnyBucket = Object.values(primaryContexts).some(Boolean);
    const autoResolved = resolveScenePortraitRefs(primaryText, activeCast, [], [], {
        compiledSlots,
        contexts: primaryContexts,
        fallbackDescription: hasSee ? cleanPassage : '',
        fallbackContexts,
        allowNoPortrait: true,
        singleFallback: activeCast.length === 1 && !primaryHasAnyBucket,
    });
    const autoSlotByKey = new Map(autoResolved.map(r => [r.key, r.matchedSlot || null]));

    const poseOverrides = {};
    for (const m of cast) {
        const poseKeySet = new Set([
            ...Object.keys(m.posePortraits || {}),
            ...(m.loraRule?.poseKeys || []),
        ]);
        m.availablePoseKeys = [...poseKeySet];

        const baseLooks = mergeLookText(m.picLooks, m.cardLooks);
        const scaleClause = formatCharacterScale(m.scale, m.scaleNote);
        m.looks = baseLooks && scaleClause && !baseLooks.toLowerCase().includes(scaleClause.toLowerCase())
            ? `${baseLooks} (${scaleClause})`
            : (baseLooks || scaleClause);

        if (m.excluded) {
            m.refUsed = false;
            m.reason = 'excluded';
            m.displayPortraitUrl = m.portraitUrl;
            m.resolvedUrl = '';
            continue;
        }

        const autoSlot = autoSlotByKey.get(m.key) || null;
        m.autoPoseKey = autoSlot?.key || '';
        m.autoPoseLabel = autoSlot?.label || 'Neutral';

        const rawOverride = (Object.hasOwn(moodOverrides, m.key) && typeof moodOverrides[m.key] === 'string')
            ? moodOverrides[m.key].trim()
            : '';
        if (rawOverride === 'neutral') {
            m.moodOverride = 'neutral';
            m.effectivePoseKey = '';
            m.effectivePoseLabel = 'Neutral';
            m.moodCue = 'calm neutral expression';
        } else if (rawOverride && isSafeAltRefKey(rawOverride) && (slotsByKey.has(rawOverride) || poseKeySet.has(rawOverride))) {
            const pinnedSlot = slotsByKey.get(rawOverride);
            m.moodOverride = rawOverride;
            m.effectivePoseKey = rawOverride;
            m.effectivePoseLabel = pinnedSlot?.label || formatPoseLabel('', rawOverride);
            m.moodCue = pinnedSlot?.paintPrompt || `${m.effectivePoseLabel.toLowerCase()} expression`;
        } else {
            m.moodOverride = '';
            m.effectivePoseKey = autoSlot?.key || '';
            m.effectivePoseLabel = autoSlot?.label || 'Neutral';
            m.moodCue = '';
        }

        const poseRec = (m.effectivePoseKey && m.posePortraits && Object.hasOwn(m.posePortraits, m.effectivePoseKey))
            ? m.posePortraits[m.effectivePoseKey]
            : null;
        const poseUrl = normalizePortraitUrl(poseRec?.url);
        m.hasMoodPortrait = Boolean(
            m.effectivePoseKey && (poseUrl || m.loraRule?.poseKeys?.includes(m.effectivePoseKey)),
        );
        m.displayPortraitUrl = poseUrl || m.portraitUrl;
        Object.defineProperty(poseOverrides, m.canonical, {
            value: m.effectivePoseKey || 'neutral',
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }

    // 8. Exact Reference Cap & Priority Allocation (mirrors painter.py:515-554)
    const refTagEntries = [];
    if (!caps.refsEnabled || caps.maxRefs <= 0) {
        const reason = caps.offReason || 'model';
        for (const m of activeCast) {
            m.refUsed = false;
            m.reason = reason;
            m.resolvedUrl = '';
        }
    } else {
        const activeLoras = activeCast.filter(m => m.loraRule);
        const addonLoras = activeLoras.filter(m => m.loraRule.addonFirst);
        const peopleWithPortrait = activeCast.filter(m => !m.loraRule?.hasRef && Boolean(m.portraitUrl));
        const addonBlocksRefs = addonLoras.length > 0 && !(
            (peopleWithPortrait.length > 0 || matchedRefOnlyLoras.length > 0 || activeLoras.some(m => m.loraRule.refAlways))
            && addonLoras.every(m => m.loraRule.hasRef)
        );
        if (addonBlocksRefs) {
            for (const m of activeCast) {
                m.refUsed = false;
                m.reason = m.loraRule ? 'lora' : 'model';
                m.resolvedUrl = '';
            }
        } else {
            const refCandidates = [];
            for (const m of activeCast) {
                if (m.loraRule?.hasRef) {
                    refCandidates.push({ member: m, tier: -2, order: m.loraRule.index });
                } else if (m.portraitUrl) {
                    const tier = m.isPlayer ? -1 : (m.deferred ? 1 : 0);
                    refCandidates.push({ member: m, tier, order: m.mentionPos });
                } else {
                    m.refUsed = false;
                    m.reason = m.loraRule ? 'lora' : 'no-portrait';
                    m.resolvedUrl = '';
                }
            }
            refCandidates.sort((a, b) => a.tier - b.tier || a.order - b.order);
            refCandidates.forEach(({ member: m, tier, order }, idx) => {
                if (idx < caps.maxRefs) {
                    m.refUsed = true;
                    m.reason = '';
                    m.resolvedUrl = m.loraRule?.hasRef ? '' : (m.displayPortraitUrl || m.portraitUrl);
                    if (m.resolvedUrl) {
                        refTagEntries.push({
                            name: m.name,
                            url: m.resolvedUrl,
                            tier,
                            where: (Number.isFinite(order) && order >= 0) ? order : (Number.MAX_SAFE_INTEGER - refCandidates.length + idx),
                        });
                    }
                } else {
                    m.refUsed = false;
                    m.reason = 'cap';
                    m.resolvedUrl = '';
                }
            });
        }
    }

    // 9. Deduplicated `allLooks` (Player -> species/kind Picture Cards -> active cast with scale/moodCue -> items -> locations)
    const allLooks = [];
    const seenLookNames = new Set();
    const pushLook = (name, line) => {
        const key = String(name || line).trim().toLowerCase();
        if (!line || seenLookNames.has(key)) return;
        seenLookNames.add(key);
        allLooks.push(line);
    };
    const memberLookLine = (m) => {
        const parts = [m.looks, m.moodCue ? `current expression: ${m.moodCue}` : ''].filter(Boolean);
        return parts.length ? `${m.name}: ${parts.join('; ')}` : '';
    };
    for (const m of activeCast) {
        if (m.isPlayer) pushLook(m.name, memberLookLine(m));
    }
    for (const c of matchedPicCards) {
        if (!c.named) pushLook(c.name, c.line);
    }
    for (const m of activeCast) {
        if (!m.isPlayer) pushLook(m.name, memberLookLine(m));
    }
    for (const ex of extraLooks) pushLook(ex.name, ex.line);
    for (const pl of placeLooks) pushLook(pl.name, pl.line);

    return {
        hasSee,
        primaryText,
        contextText,
        refCaps: caps,
        slots,
        cast,
        activeCast,
        excludedNames,
        poseOverrides,
        refTags: refTags('', refTagEntries, caps.maxRefs),
        refCount: activeCast.filter(m => m.refUsed).length,
        allLooks,
        placeLooks,
        matchedPicCards,
        matchedEntries: activeMatchedEntries,
    };
}
