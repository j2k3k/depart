/**
 * Layer 0: Modular, universe-agnostic voice archetype matcher.
 *
 * All species, factions, canon cast defaults, vocal-tract ranges, VoiceDesign
 * instruct templates, and optional regional anchor references live inside each
 * story's `worldRules.voiceArchetypes` — never hardcoded globally.
 */
import { compileSafeUserRegex, escapeRegex, HONORIFIC_TITLES_SRC, isUnsafeRegexPattern } from '../../../shared/lib/text.js';
import { normalizeVoiceArchetypes } from '../../../shared/lib/world-rules.js';

export { normalizeVoiceArchetypes };

const MODIFIER_RE = '(?:very|tiny|small|little|young|younger|child|baby|teenage|adult|middle-aged|old|older|elderly|ancient|aged|wizened|frail|tall|short|stout|great|high|dark|noble|grumpy|bitter|gentle|kind|male|female|boy|girl)';
const CLEAN = text => String(text || '').normalize('NFC').replace(/[‐‑–]/gu, '-').replace(/[*_]/g, '').trim();
const MAX_PATTERN = 400;

function safeRegex(pattern, flags = 'iu') {
    if (typeof pattern !== 'string' || !pattern.trim()) return null;
    return compileSafeUserRegex(pattern.trim(), flags, MAX_PATTERN);
}

function isSafePattern(pattern) {
    return typeof pattern === 'string' && pattern.trim().length > 0 && pattern.length <= MAX_PATTERN && !isUnsafeRegexPattern(pattern);
}

function compileInternal(pattern, flags = 'i') {
    if (typeof pattern !== 'string' || !pattern) return null;
    try { return new RegExp(pattern, flags); } catch { return null; }
}

function ageOf(value) {
    if (!value) return undefined;
    const years = /\b(?:age[d]? *:? *(\d{1,3})\b|(\d{1,3})[ -]years?[ -]old\b)/i.exec(value);
    if (years) {
        const n = Number(years[1] || years[2]);
        return n < 17 ? 'young' : n >= 60 ? 'old' : 'adult';
    }
    if (/\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen)[ -]years?[ -]old\b/i.test(value)) return 'young';
    if (/\b(?:young adult|middle[- ]aged|adult|grown[- ]?up)\b/i.test(value)) return 'adult';
    if (/\b(?:elderly|old|older|ancient|aged|wizened|elder|senior|grandmother|grandfather|decrepit)\b/i.test(value)) return 'old';
    if (/\b(?:young|younger|juvenile|child|baby|boy|girl|teen(?:age|ager)?|toddler)\b/i.test(value)) return 'young';
    return undefined;
}

function genderOf(value) {
    if (!value) return undefined;
    if (/\b(?:non[- ]?binary|androgynous)\b/i.test(value)) return 'neutral';
    if (/\b(?:female|feminine|woman|girl|grandmother|lady|madam|witch)\b/i.test(value)) return 'female';
    if (/\b(?:male|masculine|man|boy|grandfather|lord|sir|wizard)\b/i.test(value)) return 'male';
    return undefined;
}

const COMPOUND_AFTER_RE = /^[\s-]+(?:hunter|slayer|tracker|killer|catcher|trapper|keeper|master|mistress|owner|buyer|seller|trader|dealer|breeder|tamer|rights|welfare|politics|magic|silver|gold|steel|iron|blade|sword|dagger|armor|armour|language|tongue|lore|history|culture|law|laws|society|bane|curse|ward|charm|potion|brew|wine|ale|bread|craft|work|goods|wares|market|quarter|district|war|wars|rebellion|uprising|treaty|pact|council|court|bank|vault|goldsmith|smith)s?\b/i;
const THIRD_PARTY_AFTER_RE = /^\s+(?:named|called)\b/i;
const SURNAME_PREFIX_RE = /^(?:\s+\p{Lu}[\p{L}’\x27-]{1,35}){1,2}(?=\s)/u;
const CALL_TRANSITIVE_WORD_RE = /^\s+(?:to|into|from|out|back|over|down|up|away|in|inside|outside|for|about|upon|by|at|off|on|a|an|the|my|his|her|their|our|your|me|him|it|them|us|this|that)\b/i;
const NAME_TRANSITIVE_WORD_RE = /^\s+(?:as|to|for|my|his|her|their|our|your|a|an|the)\b/i;
const POSSESSIVE_AFTER_RE = /^(?:['’]s\b|['’](?=\s|$))/i;
const POSSESSIVE_SURNAME_RE = /^(?:\s+\p{Lu}[\p{L}’\x27-]{0,35})+(?:['’]s\b|['’](?=\s|$))/u;
const HONORIFIC_NAME_RE = new RegExp(`^(?:${HONORIFIC_TITLES_SRC}|Sir|Madam|Dame|Lord|Lady)\\.?$`, 'i');

function isTransitiveAfter(after, intro) {
    if (POSSESSIVE_AFTER_RE.test(after) || POSSESSIVE_SURNAME_RE.test(after)) return true;
    const rest = after.replace(SURNAME_PREFIX_RE, '');
    return intro === 'called' ? CALL_TRANSITIVE_WORD_RE.test(rest) : NAME_TRANSITIVE_WORD_RE.test(rest);
}

const TITLE_PREP_BLOCK = '(?<!\\b(?:of|to|for|from|with|by|against|among|between|not|no|without)\\s+)';
const HYPHEN_TITLE_OPT = '(?:-(?:king|queen|prince|princess|lord|lady|elder|child|boy|girl|man|woman|maid|maiden))?';
const HYPHEN_TITLE_WORD_RE = /^(?:king|queen|prince|princess|lord|lady|elder|child|boy|girl|man|woman|maid|maiden)$/i;

function compileMatchers(archetype) {
    if (!isSafePattern(archetype?.nounPattern)) {
        return {
            nounRe: null, bareNounRe: null, roleExactRe: null, titleRoleRes: [],
            excludeRe: null, explicitIntroRe: null, leadIntroRe: null, namedIntroRe: null,
            article: '', qualities: '',
        };
    }
    const noun = "(?<![\\p{L}\\p{N}])(?:" + archetype.nounPattern + ")" + HYPHEN_TITLE_OPT + "(?![\\p{L}\\p{N}])(?!['\u2019]s\\b|-\\p{L})";
    const roleExpr = '(?:[Tt]he |[Aa]n? )?(?:' + MODIFIER_RE + ' +){0,4}' + noun;
    const suffix = String.raw`(?:[, ]+((?:male|female|boy|girl|child|teenager|aged? +\d{1,3})\b))?`;
    const qualities = String.raw`((?:(?!(?:and|with|who|of|for|to|not|no|like|has|had|loves|serves|owns|helps|is|was|his|her|the|a|an)\b)[\p{L}0-9-]+(?:,? +)){0,6}` + noun + suffix + ')';
    const article = '(?:[0-9]{1,3} years? old and +)?(?:(?:an?|the) +)?';
    return {
        nounRe: compileInternal(noun, 'iu'),
        bareNounRe: compileInternal('^(?:' + archetype.nounPattern + ')' + HYPHEN_TITLE_OPT + '$', 'iu'),
        roleExactRe: compileInternal('^' + roleExpr + '$', 'iu'),
        titleRoleRes: [
            compileInternal('^[^,()]+,\\s*' + article + qualities + '$', 'iu'),
            compileInternal('^[^,()]+?\\s+' + TITLE_PREP_BLOCK + 'the\\s+' + qualities + '$', 'iu'),
            compileInternal('^[^()]+\\(\\s*' + article + qualities + '\\s*\\)$', 'iu'),
        ].filter(Boolean),
        excludeRe: archetype.excludePattern ? safeRegex(archetype.excludePattern, 'iu') : null,
        explicitIntroRe: compileInternal('^(?:(?:race|species|kind|type) *: *|(?:she|he|they) (?:is|was|are|were) +)' + article + qualities, 'iu'),
        leadIntroRe: compileInternal('^' + article + qualities, 'iu'),
        namedIntroRe: compileInternal('(?:^|[.!] +)(?<role>' + roleExpr + ') +(?<intro>named|called) +(?<name>[\\p{L}’\\x27-]{2,36})(?=[.!]?(?:$| ))', 'giu'),
        article,
        qualities,
    };
}

const matcherCache = new WeakMap();
function getMatchers(archetype) {
    let cached = matcherCache.get(archetype);
    if (!cached) {
        cached = compileMatchers(archetype);
        matcherCache.set(archetype, cached);
    }
    return cached;
}

function findDescription(archetype, names, { isCard = false, allowReverse = true } = {}) {
    const m = getMatchers(archetype);
    if (!m.nounRe) return () => '';
    const match = [...names].sort((a, b) => b.length - a.length).map(escapeRegex).join('|');
    const speaker = '(?<![\\p{L}\\p{N}])(?:' + match + ')(?![\\p{L}\\p{N}])';
    const forward = compileInternal(speaker + "(?: +(?:is|was) +| *, *| *[:(—] *| +- +|(?= +the )) *" + m.article + m.qualities, 'giu');
    const reverse = allowReverse ? compileInternal('(?:^|\\b(?:an?|the) +)' + m.qualities + '(?<tail> +(?:(?<intro>named|called) +)?(?<spk>' + speaker + '))', 'giu') : null;
    const startsWithSpeaker = compileInternal('^(?:(?:she|he|they)\\s+(?:is|was|are|were)\\s+)?(?:(?:an?|the)\\s+)?' + speaker, 'iu');
    const selfNamedAfter = compileInternal('^\\s+named\\s+' + speaker, 'iu');
    return text => {
        const d = CLEAN(text);
        if (!m.nounRe.test(d)) return '';
        if (forward) {
            for (const fwd of d.matchAll(forward)) {
                const after = d.slice(fwd.index + fwd[0].length);
                if (!COMPOUND_AFTER_RE.test(after) && !THIRD_PARTY_AFTER_RE.test(after)) return fwd[1];
            }
        }
        if (reverse) {
            for (const rev of d.matchAll(reverse)) {
                const after = d.slice(rev.index + rev[0].length);
                if (POSSESSIVE_AFTER_RE.test(after) || POSSESSIVE_SURNAME_RE.test(after)) continue;
                if (rev.groups.intro) {
                    if (isTransitiveAfter(after, rev.groups.intro.toLowerCase())) continue;
                } else {
                    if (COMPOUND_AFTER_RE.test(rev.groups.tail)) continue;
                    if (/^\p{Ll}/u.test(rev.groups.spk)) continue;
                }
                return rev[1];
            }
        }
        if (isCard && (m.explicitIntroRe || m.leadIntroRe)) {
            const parts = d.split(/[\n.;|]+/).map(s => s.trim()).filter(Boolean);
            for (let idx = 0; idx < parts.length; idx++) {
                const trimmed = parts[idx];
                if (startsWithSpeaker?.test(trimmed)) continue;
                const exp = m.explicitIntroRe?.exec(trimmed);
                const hit = exp || m.leadIntroRe?.exec(trimmed);
                if (hit) {
                    const after = trimmed.slice(hit.index + hit[0].length);
                    if (COMPOUND_AFTER_RE.test(after)) continue;
                    if (THIRD_PARTY_AFTER_RE.test(after)) {
                        const selfHit = selfNamedAfter?.exec(after);
                        if (!selfHit || isTransitiveAfter(after.slice(selfHit[0].length), 'named')) continue;
                    } else if (idx > 0 && !exp) {
                        continue;
                    }
                    return hit[1];
                }
            }
        }
        return '';
    };
}

/** Scans narration spans for explicit archetype introductions (`"an elderly automaton named Brasswick"`). */
export function archetypeIntroductions(spans, rules) {
    const names = new Map();
    if (!rules?.enabled || !Array.isArray(rules.archetypes) || !rules.archetypes.length) return names;
    for (const archetype of rules.archetypes) {
        const m = getMatchers(archetype);
        if (!m.nounRe || !m.namedIntroRe) continue;
        for (const span of spans) {
            const cleaned = CLEAN(span.text);
            if (!m.nounRe.test(cleaned)) continue;
            m.namedIntroRe.lastIndex = 0;
            for (const hit of cleaned.matchAll(m.namedIntroRe)) {
                const rawName = hit.groups.name;
                const after = cleaned.slice(hit.index + hit[0].length);
                if (!/^\p{Lu}/u.test(rawName) || /['’]s?$/i.test(rawName) || HONORIFIC_NAME_RE.test(rawName)) continue;
                if (after.startsWith('.')) {
                    if (/^\.\s+\p{Lu}[\p{L}’\x27-]{1,35}\s+(?:to|into|from|out|back|over|down|up|away|in|for|about|upon|by|at|off|on|a|an|the|my|his|her|their|our|your)\b/u.test(after)) continue;
                }
                if (isTransitiveAfter(after, hit.groups.intro.toLowerCase())) continue;
                if (span.dialogue && !/^(?:[.!](?: |$)|$)/.test(after)) continue;
                names.set(rawName, { role: hit.groups.role, archetypeId: archetype.id, thirdPersonSpeech: archetype.thirdPersonSpeech });
            }
        }
    }
    return names;
}

function resolveSpeciesEvidence(archetype, { label, names, bioFields, contextField, details, narration, priorAge, priorGender, canon = '' }) {
    const m = getMatchers(archetype);
    if (!m.nounRe) return null;
    const safeNames = names.filter(n => {
        if (n.toLowerCase() === label.toLowerCase()) return true;
        const trimmed = n.trim();
        if (m.bareNounRe?.test(trimmed)) return false;
        try {
            const esc = escapeRegex(trimmed);
            if (COMPOUND_AFTER_RE.test(' ' + trimmed)
                && new RegExp(`(?:^|(?<![\\p{L}\\p{N}]))(?:${archetype.nounPattern})[\\s-]+${esc}(?![\\p{L}\\p{N}])`, 'iu').test(label)) {
                return false;
            }
            if (!HYPHEN_TITLE_WORD_RE.test(trimmed)
                && new RegExp(`(?:^|(?<![\\p{L}\\p{N}]))(?:${archetype.nounPattern})-${esc}(?![\\p{L}\\p{N}])`, 'iu').test(label)) {
                return false;
            }
            return true;
        } catch {
            return true;
        }
    });
    const inCardDirect = findDescription(archetype, safeNames, { isCard: true, allowReverse: false });
    const inStoryDirect = findDescription(archetype, safeNames, { isCard: false, allowReverse: false });
    const inStory = findDescription(archetype, safeNames, { isCard: false, allowReverse: true });
    let titleHit = '';
    for (const re of m.titleRoleRes || []) {
        const hit = re.exec(label);
        if (hit?.[1]) { titleHit = hit[1]; break; }
    }
    const directCard = bioFields.map(inCardDirect).find(Boolean) || inStoryDirect(label) || titleHit;
    const weakCard = !directCard && (bioFields.map(inStory).find(Boolean) || (contextField ? inStory(contextField) : '') || inStory(label));
    const card = directCard || weakCard || '';
    const implied = m.roleExactRe?.test(label) ? label : '';
    const recent = !card && !implied && narration.map(inStory).find(Boolean);
    if (!card && !implied && !recent && !canon) return null;
    if (!directCard && !implied && m.excludeRe?.test(details)) return null;

    const evidence = card || implied || recent || '';
    const explicit = details.match(/(?:^|[\n.,;|])\s*(?:age|gender|sex|pronouns?)\s*:[^.,;|\n]{1,32}/giu)?.join(' ') || '';
    const pronoun = /(?:^|[.!?\n] +|pronouns?:\s*)(she|he)\b/im.exec(details)?.[1]?.toLowerCase();
    const age = ageOf(explicit) || ageOf(evidence) || ageOf(details.match(/\b\d{1,3}[ -]years?[ -]old\b/i)?.[0]) || ageOf(canon) || priorAge || 'adult';
    const gender = genderOf(explicit) || genderOf(evidence) || (pronoun === 'she' ? 'female' : pronoun === 'he' ? 'male' : genderOf(canon)) || priorGender || 'neutral';
    return { evidence, age, gender };
}

function extractSpeakerContext(name, entry) {
    const label = CLEAN(name);
    const seenNames = new Set();
    const names = [label, ...(Array.isArray(entry?.key) ? entry.key : [])]
        .filter(n => typeof n === 'string' && n.trim().length && n.length <= 100 && !n.startsWith('/'))
        .map(n => CLEAN(n))
        .filter(n => {
            const k = n.toLowerCase();
            if (!k || seenNames.has(k)) return false;
            seenNames.add(k);
            return true;
        })
        .slice(0, 12);
    const bioFields = [entry?.depart_fixed, entry?.content, entry?.depart_looks, entry?.depart_voice]
        .filter(Boolean).map(s => CLEAN(s).slice(0, 2800));
    const contextField = entry?.depart_context ? CLEAN(entry.depart_context).slice(0, 2800) : '';
    const details = [...bioFields, ...(contextField ? [contextField] : [])].join('\n');
    return { label, names, bioFields, contextField, details };
}

function scoreSubtype(subtype, { age, gender, cueText }) {
    const { age: ages, gender: genders, cuePattern } = subtype.match || {};
    if (ages?.length && !ages.includes(age)) return -1;
    if (genders?.length && !genders.includes(gender)) return -1;
    let score = 1;
    if (ages?.length) score += 2;
    if (genders?.length) score += 2;
    if (cuePattern) {
        const re = safeRegex(cuePattern, 'iu');
        if (!re || !re.test(cueText)) return -1;
        score += 4;
    }
    return score;
}

/**
 * Resolves a story-scoped procedural archetype match for a character.
 * Returns null if `voiceArchetypes` is disabled or the character does not match any active archetype.
 */
export function matchArchetypeVoice(name, entry, narration = [], previous = null, rules = undefined) {
    if (!rules?.enabled || !Array.isArray(rules.archetypes) || !rules.archetypes.length) return null;
    if (!name || entry?.disable) return null;
    const speakerCtx = extractSpeakerContext(name, entry);
    if (!speakerCtx.names.length) return null;
    const priorAge = previous?.age === 'elderly' ? 'old' : previous?.age === 'child' ? 'young' : previous?.age === 'adult' ? 'adult' : undefined;
    const priorGender = previous?.register === 'masculine' ? 'male' : previous?.register === 'feminine' ? 'female' : previous?.register === 'androgynous' ? 'neutral' : undefined;

    for (const archetype of rules.archetypes) {
        const labelKey = speakerCtx.label.toLowerCase();
        const canon = (archetype.known && Object.hasOwn(archetype.known, labelKey)) ? archetype.known[labelKey] : '';
        const resolved = resolveSpeciesEvidence(archetype, {
            ...speakerCtx,
            narration,
            priorAge,
            priorGender,
            canon,
        });
        if (!resolved) continue;
        const { evidence, age, gender } = resolved;
        const cueText = [speakerCtx.label, canon, evidence, speakerCtx.details, ...narration].filter(Boolean).join('\n');

        let best = null;
        let bestScore = -1;
        for (const sub of archetype.subtypes) {
            const sc = scoreSubtype(sub, { age, gender, cueText });
            if (sc > bestScore) {
                bestScore = sc;
                best = sub;
            }
        }
        if (!best) best = archetype.subtypes[archetype.subtypes.length - 1];

        return {
            archetype: archetype.id,
            subtype: best.id,
            accent: best.accent,
            age: best.age,
            register: best.register,
            pitch: best.pitch,
            texture: best.texture,
            pace: best.pace,
            tone: best.tone,
            vtlRange: best.vtlShift,
            spec: best,
        };
    }
    return null;
}

/** Looks up the active synthesis spec for a persisted `version: 3` archetype recipe in the current story. */
export function resolveArchetypeSpec(recipe, rules) {
    if (!recipe?.archetype || !recipe?.subtype || !rules?.enabled || !Array.isArray(rules.archetypes)) return null;
    const arch = rules.archetypes.find(a => a.id === recipe.archetype);
    if (!arch) return null;
    return arch.subtypes.find(s => s.id === recipe.subtype) || arch.subtypes[arch.subtypes.length - 1] || null;
}
