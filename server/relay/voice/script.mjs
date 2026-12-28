/**
 * Layer 1: Passage lexical parsing, speaker resolution, scene history ledger,
 * speaker attribution, speech chunking/joins, and recent archetype scanning.
 *
 * Pure text + card-row analysis — never touches disk, HTTP, or audio buffers.
 */
import { createHash } from 'node:crypto';
import {
    compileSafeUserRegex,
    escapeRegex,
    HONORIFIC_TITLES_SRC,
    isUnsafeRegexPattern,
    matchSayLine,
    stripThinkingTags,
    SENTENCE_ABBREV_RE,
} from '../../../shared/lib/text.js';
import { compileMoodWordsPattern, parseMoodWords } from '../../../shared/lib/pictures.js';
import { isSafeDeliverySlotKey, STANDARD_DELIVERY_SLOTS } from '../../../shared/lib/voice-traits.js';
import { SAY_TONES } from '../../../shared/prompt-presets.mjs';
import { designRequest, isArchetypeRecipe } from './design.mjs';
import { archetypeIntroductions, matchArchetypeVoice } from './archetypes.mjs';

/* ================================================================== */
/* Lexical Passage Parser & Reaction Splitter                         */
/* ================================================================== */
const ROLE_MODIFIER_RE = '(?:very|tiny|small|little|young|younger|child|baby|teenage|adult|middle-aged|old|older|elderly|ancient|aged|wizened|frail|tall|short|stout|scarred|cloaked|hooded|armored|armoured|wounded|weary|masked|robed|bearded|grey|gray|dark|pale|male|female|boy|girl)';
const ROLE_COMPOUND_SUFFIX_OPT = '(?:-(?:king|queen|lord|lady|prince|princess|elder|captain|chief|master|guard|knight|ranger|warrior|boy|girl|child|man|woman|maid|servant))?';
const ROLE_BASE_NOUN_RE = '(?:knight|ranger|guard|watchman|soldier|captain|sergeant|officer|detective|inspector|constable|merchant|shopkeeper|innkeeper|barkeep|bartender|barmaid|barista|chef|servant|butler|maid|steward|healer|doctor|nurse|professor|teacher|scholar|mentor|coach|classmate|roommate|senpai|partner|rival|agent|hacker|android|receptionist|mechanic|elder|king|queen|prince|princess|lord|lady|stranger|traveler|traveller|courier|pilot|sailor|boatman|keeper|boy|girl|man|woman|child|figure|creature)';

function buildRolePhrase(extraNouns = []) {
    const nounRe = extraNouns.length
        ? `(?:${ROLE_BASE_NOUN_RE}|${extraNouns.map(p => `(?:${p})`).join('|')})`
        : ROLE_BASE_NOUN_RE;
    return '(?:[Tt]he |[Aa]n? )?(?:' + ROLE_MODIFIER_RE + ' +){0,4}' + nounRe + ROLE_COMPOUND_SUFFIX_OPT + String.raw`\b(?!['’]s\b|-\p{L})`;
}
const rolePhrase = buildRolePhrase();

const title = `(?:${HONORIFIC_TITLES_SRC})\\.`;
const word = String.raw`\p{Lu}[\p{L}\p{M}’'-]{0,35}`;
const name = '((?:' + title + ' +)?' + word + '(?: +' + word + '){0,2})';

// Derived from shared/prompt-presets.mjs SAY_TONES (single source of truth).
export const deliveries = Object.freeze(SAY_TONES.filter(t => t.voice === 'delivery').map(t => t.key));
export const styles = Object.freeze(SAY_TONES.filter(t => t.voice).map(t => t.key));
export const PLAYER = '@player';

const actions = {
    scream: 'screams?|screamed|shrieks?|shrieked|screeches?|screeched|lets? out a (?:(?:piercing|terrified|raw|bloodcurdling) )?(?:scream|shriek)',
    sob: 'sobs?|sobbed|wails?|wailed|breaks? down sobbing|broke down sobbing|bursts? into tears|burst into tears|lets? out a sob',
    cry: 'weeps?|wept|chokes? back tears|choked back tears|fights? back tears|fought back tears|blinks? back tears|wipes? away tears',
    pain: 'winces?|winced|groans?|groaned|yelps?|yelped|(?:hiss|hisses|hissed) in pain',
    yell: 'shouts?|shouted|yells?|yelled|bellows?|bellowed|roars?|roared|hollers?|hollered',
    whine: 'whines?|whined|whimpers?|whimpered|whinges?|whinged',
    beg: 'begs?|begged|pleads?|pleaded|pled|implores?|implored|beseeches?|besought',
    gasp: 'gasps?|gasped|pants?|panted|wheezes?|wheezed|splutters?|spluttered|lets? out a (?:sharp )?gasp',
};
const verb = '(?:' + Object.values(actions).join('|') + '|says?|said|asks?|asked|whispers?|whispered|adds?|added|mutters?|muttered|mumbles?|mumbled|grumbles?|grumbled|snarls?|snarled|growls?|growled|barks?|barked|croaks?|croaked|rasps?|rasped|calls?|called|reply|replies|replied|answers?|answered|cry|cries|cried|murmurs?|murmured|snaps?|snapped|laughs?|laughed|insists?|insisted|warns?|warned|continues?|continued|begins?|began|demands?|demanded|tells?|told|teases?|teased|quips?|quipped|flirts?|flirted|purrs?|purred|announces?|announced|squeaks?|squeaked|grunts?|grunted|breathes?|breathed|declares?|declared|orders?|ordered|retorts?|retorted|exclaims?|exclaimed)';
const actionCues = Object.entries(actions).map(([key, pattern]) => [key, new RegExp('\\b(?:' + pattern + ')\\b', 'i')]);
const manner = '(?:playful|mischievous|impish|teasing|flirtatious|sly|wicked|coy|pleading|whining|pained|breathless|gasping|strained|tearful|choked|breaking|trembling|cracking)';
const expression = '(?:' + manner + ' +)?(?:smile|grin|wink|lilt|tone)';
const delivery = '(?: +out\\b)?(?: +[a-z]+ly)?(?: +(?:to +|at +|for +)?(?:you|her|him|them|' + name + '))?'
    + '(?: +(?:across|over|through|down) the [a-z]+)?'
    + '(?:,? +(?:through (?:[a-z]+ )?(?:tears|sobs)|between sobs|in (?:tears|terror|panic|fear|grief)|(?:fighting|choking) back tears|sobbing|crying))?'
    + '(?:,? +(?:in (?:pain|agony|a ' + manner + ' (?:tone|voice))|through (?:the pain|gritted teeth)|out of breath|for (?:air|breath)|between (?:gasps|breaths)|gasping for (?:air|breath)|at the top of (?:his|her|their|your) lungs|with an? ' + expression + ')|, +(?:her|his|their|your) +(?:voice|tone) +(?:soft +and +)?' + manner + ')?';

function compileParserForPhrase(phrase) {
    const r = '(\\b' + phrase + ')';
    const nr = name + ' *, +' + phrase + ' *,? +' + verb + '\\b';
    const t = '(?:\\b([Yy]ou) +' + verb + '\\b|' + name + ' +' + verb + '\\b|' + verb + ' +' + r
        + '(?: +(?:named|called) +' + name + ')?|' + r + ' +' + verb + '\\b|' + verb + ' +' + name + '|' + nr + ')';
    return {
        before: new RegExp(t + delivery + '[,.:!— ]*$', 'u'),
        after: new RegExp('^[ ,—-]*' + t + delivery, 'u'),
        roleLabel: new RegExp('^(' + phrase + ') *: +(.+)$', 'iu'),
    };
}
function toNonCapturing(pattern) {
    let out = '', escaped = false, inClass = false;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (escaped) { out += ch; escaped = false; continue; }
        if (ch === '\\') { out += ch; escaped = true; continue; }
        if (ch === '[') { inClass = true; out += ch; continue; }
        if (ch === ']' && inClass) { inClass = false; out += ch; continue; }
        if (!inClass && ch === '(' && pattern[i + 1] !== '?') { out += '(?:'; continue; }
        out += ch;
    }
    return out;
}

const DEFAULT_ROLE_PARSER = compileParserForPhrase(rolePhrase);
const roleParserCache = new Map();

function compileRoleParser(worldRules = null) {
    const archetypes = worldRules?.voiceArchetypes?.enabled ? (worldRules.voiceArchetypes.archetypes || []) : [];
    if (!archetypes.length) return DEFAULT_ROLE_PARSER;
    const extras = [];
    for (const a of archetypes) {
        const rawPat = typeof a?.nounPattern === 'string' ? a.nounPattern.trim() : '';
        if (!rawPat || rawPat.length > 400 || isUnsafeRegexPattern(rawPat)) continue;
        const pat = toNonCapturing(rawPat);
        try { new RegExp(pat, 'iu'); extras.push(pat); } catch { /* ignore invalid pattern */ }
    }
    if (!extras.length) return DEFAULT_ROLE_PARSER;
    const key = extras.join('\u0000');
    const cached = roleParserCache.get(key);
    if (cached) return cached;
    let compiled = DEFAULT_ROLE_PARSER;
    try { compiled = compileParserForPhrase(buildRolePhrase(extras)); } catch { compiled = DEFAULT_ROLE_PARSER; }
    if (roleParserCache.size >= 64) roleParserCache.clear();
    roleParserCache.set(key, compiled);
    return compiled;
}

const pronounTag = new RegExp('^[ ,—-]*(he|she|they) +' + verb + '\\b' + delivery, 'u');

function reportedPronoun(text) {
    return pronounTag.exec(text)?.[1] ||
        /^[ ,—-]*(he|she|they) +\p{Ll}+(?: +\p{Ll}+ly)?[.!?,—]$/u.exec(text)?.[1];
}

const beat = new RegExp('(?:^ *|[.!?] +)' + name + ' +(?:nods?|nodded|(?:smiles?|smiled|grins?|grinned|winks?|winked)(?: +[a-z]+ly)?|(?:gives?|gave) +you +an? +' + expression + '|frowns?|frowned|sighs?|sighed|leans? closer|leaned closer|shakes? (?:his|her|their) head|shook (?:his|her|their) head)\\.[ ]*$', 'u');
const label = new RegExp('^' + name + ' *: +(.+)$', 'u');
const generic = /^(?:I|He|She|They|You|It|We|His|Her|The|A|An|Then|Now|But|And|If|Unless|When|While|Imagine|Suppose|Someone|Nobody|Narrator|Scene|Chapter|Note|Story|Meanwhile|Suddenly|Finally|There|Here|At|From|In|On|As|This|That|Yes|No)(?: |$)/u;
const bareTitle = new RegExp(`^(?:${HONORIFIC_TITLES_SRC})\\.?$`, 'u');
const usable = s => s && !generic.test(s) && !bareTitle.test(s) ? s : '';

function tagged(match) {
    if (!match) return null;
    const [, you, beforeSpk, afterRole, named, beforeRole, afterSpk, introduced] = match;
    const matchedRole = afterRole || beforeRole;
    const direct = you ? PLAYER : usable(beforeSpk || named || afterSpk || introduced);
    const speaker = direct || matchedRole?.toLowerCase().replace(/^(?:the|an?) /, '');
    return speaker && { speaker, cue: match[0], role: !direct && !!matchedRole };
}

function deliveryFor(words, cue) {
    const explicit = actionCues.find(([, re]) => re.test(cue))?.[0];
    if (explicit === 'scream') return explicit;
    if (explicit === 'sob' || /\b(?:sobbing|sobs)\b/i.test(cue)) return 'sob';
    if (explicit === 'cry' || /\b(?:crying|tears|tearful(?:ly)?|in grief|voice (?:breaking|cracking))\b/i.test(cue)) return 'cry';
    if (/\bin (?:terror|panic)\b/i.test(cue)) return 'scream';
    if (/\b(?:in pain|in agony|through (?:the pain|gritted teeth)|pained|painfully)\b/i.test(cue)) return 'pain';
    if (/\b(?:cry|cries|cried)\b/i.test(cue)) {
        if (/^(?:ow+|ouch|ar+gh+)\b/i.test(words)) return 'pain';
        if (/\bout\b/.test(cue) || /\b(?:run|get back|watch out|look out|duck|hurry|help)\b/i.test(words)) return 'yell';
        if (/\b(?:miss|sorry|gone|lost|wake up|come back|goodbye)\b/i.test(words)) return 'cry';
        if (/!\s*$/.test(words)) return 'yell';
        return 'cry';
    }
    if (/\b(?:pleading(?:ly)?|begging)\b/i.test(cue)) return 'beg';
    if (/\b(?:whining|whinily|petulantly)\b/i.test(cue)) return 'whine';
    if (/\b(?:breathless(?:ly)?|gasping|out of breath|between (?:gasps|breaths))\b/i.test(cue)) return 'gasp';
    if (/\bat the top of\b/i.test(cue)) return 'yell';
    if (explicit) return explicit;
    if (/\b(?:whispers?|whispered|murmurs?|murmured)\b/i.test(cue)) return 'whisper';
    if (/\b(?:quietly|calmly|evenly|flatly|deadpan)\b/i.test(cue)) return 'normal';
    if (/\b(?:snaps?|snapped|snarls?|snarled|growls?|growled|barks?|barked|scowls?|scowled|angrily|furiously|sharply|hissed)\b/i.test(cue)) return 'angry';
    if (/\b(?:laughs?|laughed|chuckl(?:es|ed)|excitedly|eagerly|delightedly)\b/i.test(cue)) return 'excited';
    if (/\b(?:softly|tenderly|fondly|warmly|gently)\b/i.test(cue)) return 'tender';
    if (/\b(?:shyly|hesitantly|timidly)\b/i.test(cue)) return 'shy';
    if (/^(?:ow+|ouch|ar+gh+)\b(?:[!,.…— -]|$)/i.test(words)) return 'pain';
    if (/\b(?:I(?:['’]m| am) begging you|I beg you|please[,.…! —-]+please)\b/i.test(words)) return 'beg';
    if (/^(?:a{2,}h+|a+h{3,}|e{3,}k+)\b[!…]/i.test(words)) return 'scream';
    if (/\b(?:I|we)\s+(?:can['’]t|cannot)\s*(?:\.{3}|…|—)?\s*(?:breathe|catch (?:my|our) breath)\b/i.test(words)) return 'gasp';
    if (/^(?:oh[,! ]+)?(?:my (?:arm|leg|head|foot|shoulder|back|hand|chest) hurts|it hurts so much)\b/i.test(words)) return 'pain';
    if (/^(?:but|oh)[, ]+.{0,36}\b(?:not fair|don['’]t wanna|why me)\b/i.test(words)) return 'whine';
    if (/!\s*$/.test(words) && /[A-Z]{3}/.test(words) && !/[a-z]/.test(words)) return 'yell';
    if (/\b(?:are you (?:all right|okay|hurt)|can you move (?:it|your)|where does it hurt|let me (?:see|help))\b/i.test(words)) return 'normal';
    if (/\b(?:get away|look out|watch out|get back|run|help|let me go|hurry|no)\b[^.!?]{0,32}!/i.test(words)
        || /\b(?:I miss|lost (?:him|her|you|them)|come back|wake up|gone|goodbye|dying|dead|death)\b/i.test(words)) return 'urgent';
    if (/\b(?:warns?|warned|cried|sternly|coldly|bitterly|sadly|nervously|grimly|shouts?|shouted|seriously|urgently|frantically)\b/i.test(cue)
        || /\b(?:serious(?:ly)?|stop|no|never|don['’]t|not|afraid|scared|danger|hurry|help|hurt|dying|dead|death|leave me alone|let me go|get away)\b/i.test(words)) return 'normal';
    if (/\b(?:flirts?|flirted|flirtatious(?:ly)?|purrs?|purred|coy(?:ly)?|seductively)\b/i.test(cue)
        || /\b(?:come (?:a little )?closer\b.{0,32}\bfind out|if you wanted (?:a kiss|to kiss me)\b.{0,48}\bask)\b/i.test(words)) return 'flirty';
    if (/\b(?:teases?|teased|teasing(?:ly)?|playful(?:ly)?|mischievous(?:ly)?|impish(?:ly)?|winks?|winked|quips?|quipped|(?:sly|wicked) (?:smile|grin))\b/i.test(cue)
        || /\b(?:is that your (?:idea|way) of flirting|(?:trying|hoping) to make me blush|are you flirting with me)\b/i.test(words)) return 'playful';
}

function betweenQuotes(gap, previous, next, parser = DEFAULT_ROLE_PARSER) {
    const left = previous && parser.after.exec(gap);
    const right = next && parser.before.exec(gap);
    const shared = left && right && right.index < left[0].length;
    if (shared) {
        const attribution = tagged(right);
        if (/\b(?:lets? out a|breaks? down|bursts? into|fights? back|chokes? back)\b/.test(right[0]) && /\.\s*$/.test(gap)) return [null, attribution];
        if (/[,—]\s*$/u.test(gap) && (/[,—]\s*["”’']$/u.test(previous)
            || (/^[ ,—-]+/u.test(gap) && /^\s*["“'‘]\p{Ll}/u.test(next[0])))) return [attribution, attribution];
        if (/[:,—]\s*$/u.test(gap)) return [null, attribution];
        return [tagged(left), null];
    }
    const action = next && beat.exec(gap);
    const actor = action?.[1] === 'You' ? PLAYER : usable(action?.[1]);
    return [tagged(left), tagged(right) || (actor && { speaker: actor, cue: action[0], action: true })];
}

function findQuotes(line) {
    const out = [];
    const n = line.length;
    const isLetter = (ch) => Boolean(ch && /\p{L}/u.test(ch));
    const isOpenBoundary = (ch) => !ch || /[\s(\[—–-]/.test(ch);
    const isCloseBoundary = (ch) => !ch || /[\s.,!?;:)\]}—–-]/.test(ch);
    let i = 0;
    while (i < n) {
        const ch = line[i];
        let close = '';
        let single = false;
        if (ch === '“') close = '”';
        else if (ch === '"') close = '"';
        else if (ch === '‘') { close = '’'; single = true; }
        else if (ch === '\'' && isOpenBoundary(line[i - 1])) { close = '\''; single = true; }
        if (!close) { i++; continue; }

        let j = i + 1;
        let found = -1;
        while (j < n) {
            if (line[j] === close) {
                if (single) {
                    const midWord = isLetter(line[j - 1]) && isLetter(line[j + 1]);
                    const okEnd = close === '’' ? !midWord : (!midWord && isCloseBoundary(line[j + 1]));
                    if (okEnd) { found = j; break; }
                } else {
                    found = j;
                    break;
                }
            }
            j++;
        }
        if (found > i + 1) {
            out.push({ 0: line.slice(i, found + 1), 1: line.slice(i + 1, found), index: i });
            i = found + 1;
        } else {
            i++;
        }
    }
    return out;
}

export function parsePassage(text, worldRules = null) {
    const parser = compileRoleParser(worldRules);
    const spans = [];
    let paragraph = 0;
    const add = (value, dialogue = false, speaker = '', cue = '', action = false, role = false) => {
        const clean = value.trim();
        if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return;
        const style = dialogue && deliveryFor(clean, cue);
        spans.push({
            text: clean, dialogue, paragraph, label: usable(speaker), action,
            ...(role && { role: true }),
            ...(style === 'normal' ? { neutral: true } : style === 'urgent' ? { urgent: true } : style && { style }),
        });
    };
    const clean = stripThinkingTags(String(text).slice(0, 30000))
        .replace(/!\[[^\]]*]\([^)]*\)|https?:\/\/\S+|<\/?[a-zA-Z][^>\n]{0,299}>/gi, '').replace(/[*_`]/g, '');
    for (const line of clean.split(/\n+/).map(t => t.trim())) {
        paragraph++;
        const unnamed = parser.roleLabel.exec(line);
        if (unnamed) {
            add(unnamed[2].replace(/^[“"]|[”"]$/gu, ''), true, unnamed[1].toLowerCase().replace(/^(?:the|an?) /, ''));
            continue;
        }
        const labeled = label.exec(line);
        if (labeled && (labeled[1] === 'You' || usable(labeled[1]))) {
            add(labeled[2].replace(/^[“"]|[”"]$/gu, ''), true, labeled[1] === 'You' ? PLAYER : labeled[1]);
            continue;
        }
        let cursor = 0;
        const matches = findQuotes(line);
        const gaps = Array.from({ length: matches.length + 1 }, (_, i) => {
            const prev = matches[i - 1], next = matches[i];
            return betweenQuotes(line.slice(prev ? prev.index + prev[0].length : 0, next?.index ?? line.length), prev?.[0], next, parser);
        });
        for (const [i, m] of matches.entries()) {
            const prior = line.slice(cursor, m.index);
            add(prior);
            cursor = m.index + m[0].length;
            const owner = gaps[i + 1][0] || gaps[i][1];
            const cue = owner?.cue ?? pronounTag.exec(line.slice(cursor, matches[i + 1]?.index))?.[0];
            add(m[1], true, owner?.speaker, cue, !!owner?.action, !!owner?.role);
        }
        add(line.slice(cursor));
    }
    return spans;
}

export function literalSpans(parts) {
    return parts.map(({ label: lbl, action: _action, role: _role, ...part }) => ({ ...part, speaker: lbl }));
}

export function splitSpeech(text, worldRules = null) {
    return literalSpans(parsePassage(text, worldRules));
}

const reactionSentence = new RegExp('(?:^|(?<=[.!?]) +)' + name
    + ' +(' + actions.scream + '|sobs?|sobbed|weeps?|wept|cry|cries|cried|bursts? into tears|breaks? down sobbing|broke down sobbing|lets? out a sob|starts? crying|begins? to cry|starts? to sob)'
    + '(?: +(?:in (?:terror|agony|pain|grief)|uncontrollably))?[.!]+(?= |$)', 'gu');
const isScream = new RegExp('^(?:' + actions.scream + ')$');

export function withReactions(spans, opts = null) {
    const result = [];
    const same = opts?.sameSpeaker || ((a, b) => a === b);
    let matchIdx = 0;
    for (const [i, span] of spans.entries()) {
        if (span.dialogue) { result.push(span); continue; }
        let cursor = 0;
        for (const m of span.text.matchAll(reactionSentence)) {
            const speaker = m[1] === 'You' ? PLAYER : usable(m[1]);
            const end = m.index + m[0].length;
            const emit = opts?.replay
                ? Boolean(opts.replay[matchIdx++])
                : Boolean(speaker
                    && !(!m.index && spans[i - 1]?.dialogue && same(spans[i - 1].speaker, speaker))
                    && !(end === span.text.length && spans[i + 1]?.dialogue && same(spans[i + 1].speaker, speaker)));
            if (opts?.record) opts.record.push(emit);
            if (!emit) continue;
            result.push({ ...span, text: span.text.slice(cursor, end).trim() });
            result.push({ speaker, text: '', reaction: true, style: isScream.test(m[2]) ? 'scream' : 'sob' });
            cursor = end;
        }
        if (!cursor) result.push(span);
        else if (cursor < span.text.length) result.push({ ...span, text: span.text.slice(cursor).trim() });
    }
    return result;
}

/* ================================================================== */
/* Card Speaker Resolution & Card Design Request                      */
/* ================================================================== */
const nameOf = s => typeof s === 'string' ? s.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
const literalAliases = entry => Array.isArray(entry.key) ? entry.key.filter(k => typeof k === 'string' && !k.trim().startsWith('/')) : [];

export function resolveSpeaker(attribution, rows) {
    if (attribution?.kind !== 'dialogue' || attribution.confirmed !== true) return null;
    const speaker = nameOf(attribution.speaker);
    if (!speaker || speaker.length > 100) return null;
    const matches = [];
    for (const { book, entry } of rows) {
        if (!entry || entry.depart_type !== 'character') continue;
        const aliases = literalAliases(entry);
        if (![entry.comment, ...aliases].some(n => nameOf(n) === speaker)) continue;
        if (entry.disable || !book || entry.uid == null) return null;
        matches.push({ book, entry, canonical: nameOf(entry.comment) || nameOf(aliases[0]) });
    }
    if (matches.length > 1) return null;
    if (!matches.length) return { identity: speaker, card: null };
    const [{ book, entry, canonical }] = matches;
    if (rows.some(r => r.entry !== entry && r.entry?.depart_type === 'character'
        && nameOf(r.entry.comment) === canonical)) return null;
    return { identity: canonical, card: { book, uid: entry.uid } };
}

function speakerRoster(rows, names) {
    const seen = new Set(Array.from(names, nameOf).filter(Boolean));
    const cache = new Map();
    function resolve(n) {
        const key = nameOf(n);
        if (!cache.has(key)) cache.set(key, resolveSpeaker({ kind: 'dialogue', confirmed: true, speaker: key }, rows));
        return cache.get(key);
    }
    return {
        has(n) {
            const match = resolve(n);
            return !!match && (!!match.card || seen.has(match.identity));
        },
        same(a, b) {
            const match = resolve(a);
            return !!match && match.identity === resolve(b)?.identity;
        },
        labels(n) {
            const card = resolve(n)?.card;
            if (!card) return [n];
            const row = rows.find(r => r.book === card.book && r.entry.uid === card.uid);
            return [row.entry.comment, ...literalAliases(row.entry)].map(nameOf).filter(s => s && s.length <= 100);
        },
    };
}

/** Only these selected fields reach the local voice designer, never the whole book. */
export function cardDesignRequest(entry, { directions, context, defaultAccent = '' } = {}) {
    if (entry && (entry.disable || entry.depart_type !== 'character')) throw new Error('Choose an active character');
    const character = [entry?.content, entry?.depart_fixed, entry?.depart_looks].filter(Boolean).join(' ');
    return designRequest({ directions, context, defaultAccent, character, speechStyle: entry?.depart_voice });
}

/* ================================================================== */
/* Scene History Ledger                                               */
/* ================================================================== */
export const LOOKBACK = 11;
export const ARCHETYPE_HISTORY = LOOKBACK - 1;
export const sceneBreak = /\b(?:later that|the next (?:morning|day|night)|(?:minutes?|hours?|days?|weeks?|years?) (?:pass(?:ed)?|later)|at dawn|by morning|meanwhile|back at|afterwards?|elsewhere|a new scene)\b/i;

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export function priorStamp(chat, index) {
    return digest(chat.slice(Math.max(1, index + 1 - LOOKBACK), index + 1)
        .map(m => [!!m.is_user, !!m.is_system, m.mes]));
}

export function createSceneHistory(limit = 128) {
    const records = new Map();
    function remember(index, key, profile, spans, decisions) {
        const quotes = [];
        let q = 0;
        for (const [i, span] of spans.entries()) {
            if (!span.dialogue) continue;
            if (!span.speaker) return;
            const gap = spans[i + 1];
            const pronoun = gap && !gap.dialogue && gap.paragraph === span.paragraph
                ? reportedPronoun(gap.text) : undefined;
            const { source, listener } = decisions[q++];
            quotes.push(Object.freeze({ id: span.speaker, source, pronoun, listener, style: span.style }));
        }
        if (!quotes.length) return;
        if (records.size >= limit && !records.has(index)) records.delete(records.keys().next().value);
        records.set(index, Object.freeze({ key, profile, quotes: Object.freeze(quotes) }));
    }
    function get(index, key) {
        const record = records.get(index);
        if (record?.key === key) return record.quotes;
    }
    function recent(chat, index, profile, keyAt, labelFn) {
        const prior = new Map(), active = new Set();
        let last, intervening = '', immediate = true;
        for (let i = index - 1; i >= Math.max(0, index - LOOKBACK); i--) {
            const m = chat[i + 1];
            if (!m || m.is_system) break;
            if (m.is_user) {
                const words = matchSayLine(m.mes);
                if (!words || intervening) immediate = false;
                if (immediate) intervening = words;
                continue;
            }
            const item = records.get(i);
            if (!item || item.profile !== profile || item.key !== keyAt(i)) break;
            const quotes = item.quotes.map(q => ({ ...q, name: q.id === PLAYER ? 'You' : labelFn(q.id) }));
            if (quotes.some(q => !q.name)) break;
            prior.set(i, quotes);
            for (const q of quotes) {
                if (q.id !== PLAYER) active.add(q.name);
                const listener = q.listener && labelFn(q.listener);
                if (listener) active.add(listener);
            }
            if (immediate && quotes.every(q => q.id === quotes[0].id) && quotes[0].id !== PLAYER) {
                const end = quotes.at(-1);
                const pronoun = quotes.findLast(q => q.pronoun)?.pronoun;
                if (pronoun) last = { name: end.name, pronoun, intervening };
            }
            immediate = false;
            intervening = '';
            if (sceneBreak.test(m.mes)) break;
        }
        return { prior, active: [...active].slice(0, 8), last };
    }
    return { remember, get, recent, clear: () => records.clear() };
}

/* ================================================================== */
/* Speaker Attribution Engine                                         */
/* ================================================================== */
function continueSpeaker(spans, parser = DEFAULT_ROLE_PARSER) {
    for (let i = 2; i < spans.length; i++) {
        const line = spans[i], gap = spans[i - 1], prev = spans[i - 2];
        if (!line.dialogue || line.speaker || gap.dialogue || !prev.dialogue || !prev.speaker
            || prev.paragraph !== line.paragraph || gap.text.length > 180) continue;
        const tag = parser.after.exec(gap.text);
        if (!tag || tagged(tag)?.speaker !== prev.speaker) continue;
        const rest = gap.text.slice(tag[0].length);
        if (/^(?: out)?(?:, [^.!?]*)?[.!?]$/u.test(rest) && !/\p{Lu}|\b(?:he|she|they|you|I)\b/u.test(rest)) {
            line.speaker = prev.speaker;
        }
    }
}

const subjectNamePrefix = new RegExp('^' + name, 'u');
const subjectName = new RegExp('^[ ,—-]*' + name + ' +(?=\\p{Ll})', 'u');
const subjectOf = text => usable(subjectName.exec(text)?.[1]?.replace(/[’']s$/u, ''));

function addresses(words, speaker, known) {
    return (known?.labels?.(speaker) ?? [speaker]).some(lbl => {
        const esc = escapeRegex(lbl);
        return new RegExp('(?:^|[.!?…] +|, +)' + esc + '(?:[,!?:]|…(?! +' + esc + '\\b)|[.]?$)', 'iu').test(words);
    });
}
const sameActor = (known, a, b) => a === b || !!known.same?.(a, b);
const pronouns = { he: /^(?:he|his)$/, she: /^(?:she|her)$/, they: /^(?:they|their)$/ };
const subjectChange = /\b(?:another|someone|stranger|sister|brother|mother|father|friend|companion|girl|boy|woman|man|maid|meanwhile|elsewhere|later that|the next (?:day|morning|night)|hours? later|turns? to face)\b/i;
const descriptionStart = /^(?:Their|Your|With|Across|Beside|Near|Past|Through|Although|Below|By|Above|Only|Into|Despite|Even|Each|Every|Behind|Under|Some|Against|Around|Upon|Like|Along|Over|Between|Beneath|Beyond|To|For|Before|After|Once|Both|All|Neither|Just|One|Where|Yet|Perhaps|Without)\b/;
const personalAction = /^(?:adjusts?|adjusted|checks?|checked|closes?|closed|folds?|folded|unfolds?|unfolded|holds?|held|lifts?|lifted|lowers?|lowered|opens?|opened|pulls?|pulled|raises?|raised|reaches?|reached|shakes?|shook|takes?|took|turns?|turned|tucks?|tucked|wraps?|wrapped)\b.{0,60}\b(?:his|her|their)\s+\p{L}/iu;
const personalFeature = /^(?:eyes|face|expression|voice|lips|gaze|smile|brows?|tone|ears?|hands?|fingers?|shoulders?|head|chin|jaw|chest|mouth|throat|breath)\b/i;
const personVerb = /^(?:watches?|watched|stares?|stared|looks?|looked|glances?|glanced|smiles?|smiled|grins?|grinned|frowns?|frowned|scowls?|scowled|chuckles?|chuckled|laughs?|laughed|sighs?|sighed|nods?|nodded|blinks?|blinked|shrugs?|shrugged|leans?|leaned|stands?|stood|sits?|sat|steps?|stepped|walks?|walked|enters?|entered|approaches?|approached|pauses?|paused|waits?|waited|freezes?|froze|flinches?|flinched|trembles?|trembled|listens?|listened|replies|replied|answers?|answered|speaks?|spoke|says?|said|asks?|asked|whispers?|whispered|mutters?|muttered|snaps?|snapped|snarls?|snarled|murmurs?|murmured|calls?|called|shouts?|shouted|screams?|screamed|sobs?|sobbed|weeps?|wept|groans?|groaned|gasps?|gasped|winces?|winced)\b/i;
const nonPersonSubject = /^(?:Silence|Darkness|Light|Shadow|Shadows|Rain|Wind|Snow|Fire|Smoke|Water|Blood|Time|Fear|Dread|Terror|Relief|Anger|Grief|Pain|Warmth|Cold|Morning|Afternoon|Evening|Night|Midnight|Dawn|Dusk|Winter|Autumn|Spring|Summer|Nothing|Everything|Something|Everyone|Anyone|Someone|Nobody|Outside|Inside|Upstairs|Downstairs)\b/;
const selfIntroFull = new RegExp('\\b(?:I am|I[’\']m|my name is|call me) +(' + word + ' +' + word + ')\\b', 'gu');
const selfIntroNamed = new RegExp('\\b(?:my name is|call me) +(' + word + ')\\b', 'giu');

function extractSelfIntros(text) {
    const out = [];
    for (const re of [selfIntroFull, selfIntroNamed]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
            const candidate = usable(m[1]);
            if (candidate && !descriptionStart.test(candidate) && !nonPersonSubject.test(candidate)) {
                out.push(candidate);
            }
        }
    }
    return out;
}

function passageRoster(spans, rows, defaults) {
    const names = new Set(defaults);
    for (const s of spans) {
        if (s.speaker && s.speaker !== PLAYER) names.add(s.speaker);
        if (s.dialogue) {
            for (const intro of extractSelfIntros(s.text)) names.add(intro);
            continue;
        }
        if (s.reaction) continue;
        const sentences = s.text.split(/(?<=[.!?])\s+/u);
        for (let si = 0; si < sentences.length; si++) {
            const sentence = sentences[si];
            const match = subjectName.exec(sentence);
            if (!match || descriptionStart.test(sentence)) continue;
            const actor = subjectOf(sentence);
            if (!actor || nonPersonSubject.test(actor)) continue;
            const action = sentence.slice(match[0].length);
            const nextStartsPersonalPronoun = si + 1 < sentences.length && /^(?:He|She|They)\s+\p{Ll}/u.test(sentences[si + 1]);
            if (personalAction.test(action)
                || (/[’']s$/u.test(match[1]) && personalFeature.test(action))
                || (!/[’']s$/u.test(match[1]) && (personVerb.test(action) || nextStartsPersonalPronoun))) {
                names.add(actor);
            }
        }
    }
    return speakerRoster(rows, names);
}

function conflictingCue(text, pronoun) {
    return subjectChange.test(text) || /\bher(?:[.,!?]| +(?:the|an?)\b)/i.test(text)
        || (text.toLowerCase().match(/\b(?:he|she|they|his|her|their|him|them)\b/g) || [])
            .some(cue => !pronouns[pronoun].test(cue));
}

function describedActor(spans, i, known, pronoun) {
    let length = 0;
    for (let distance = 1; distance <= 2; distance++) {
        const lead = spans[i - distance];
        if (!lead || lead.dialogue || lead.reaction || lead.paragraph !== spans[i].paragraph - distance) return;
        if (spans[i - distance - 1]?.paragraph === lead.paragraph) return;
        length += lead.text.length;
        if (length > 1600 || conflictingCue(lead.text, pronoun)) return;
        let actor, evidence = false, linked = false;
        for (const sentence of lead.text.split(/(?<=[.!?])\s+/u)) {
            const subject = subjectOf(sentence);
            if (subject && known.has(subject)) {
                if (actor && !sameActor(known, actor, subject)) return;
                actor = subject;
                linked = false;
            } else if (subject && !descriptionStart.test(sentence)) {
                return;
            }
            if (/\p{Lu}/u.test(sentence.slice(actor && subject === actor ? actor.length : 1))
                || /^(?:You|I|We)\b|\b(?:you|they) (?:say|ask|answer|reply|speak)\b/.test(sentence)) return;
            if (sentence.toLowerCase().startsWith(pronoun + ' ')) linked = true;
            if (actor && /\b(?:he|his|she|her|they|their)\b/i.test(sentence)) evidence = true;
        }
        if (distance === 1 && !linked) return;
        if (actor) return evidence ? actor : undefined;
    }
}

function continuePronounSpeech(spans, i, actor, pronoun, known) {
    for (let j = i + 2; j < spans.length; j += 2) {
        const gap = spans[j - 1], line = spans[j];
        if (line.paragraph !== spans[i].paragraph || !line.dialogue || line.speaker
            || gap.dialogue || gap.reaction || gap.text.length > 180 || addresses(line.text, actor, known)) return;
        const tag = pronounTag.exec(gap.text);
        if (tag ? tag[1] !== pronoun : !gap.text.toLowerCase().startsWith(pronoun + ' ')) return;
        if (!tag && /\b(?:waits?|waited|pauses?|paused|listens?|listened)\b/i.test(gap.text)) return;
        if (conflictingCue(gap.text, pronoun) || /\p{Lu}|[.!?] +|\b(?:you|your|I|we)\b/u.test(gap.text.slice(1))) return;
        const tail = spans[j + 1];
        const nextTag = tail?.paragraph === line.paragraph && !tail.dialogue && pronounTag.exec(tail.text);
        if (nextTag && nextTag[1] !== pronoun) return;
        line.speaker = actor;
    }
}

function identifyPronounSpeakers(spans, known) {
    for (let i = 1; i + 1 < spans.length; i++) {
        const line = spans[i], lead = spans[i - 1], tail = spans[i + 1];
        if (!line.dialogue || line.speaker || lead.dialogue || tail.dialogue || lead.reaction || tail.reaction ||
            tail.paragraph !== line.paragraph) continue;
        const tag = pronounTag.exec(tail.text);
        if (!tag) continue;
        if (lead.paragraph !== line.paragraph) {
            const actor = describedActor(spans, i, known, tag[1]);
            if (actor && !addresses(line.text, actor, known)) {
                line.speaker = actor;
                continuePronounSpeech(spans, i, actor, tag[1], known);
            }
            continue;
        }
        if (lead.text.length > 480) continue;
        const subject = subjectName.exec(lead.text);
        const actor = subjectOf(lead.text);
        if (!actor || !known.has(actor) || addresses(line.text, actor, known) || subjectChange.test(lead.text)) continue;
        const action = lead.text.slice(subject[0].length);
        const cues = action.toLowerCase().match(/\b(?:he|she|they|his|her|their|him|them|you)\b/g);
        if (!cues?.every(cue => pronouns[tag[1]].test(cue))) continue;
        if (/\bher(?:[.,!?]| +(?:the|an?)\b)/i.test(action)) continue;
        const continued = action.replace(/[.!?] +(?:He|She|They) /gu, ' ');
        if (/\p{Lu}|[.!?] +|\b(?:and|while|as|but) (?:the|an?)\b/u.test(continued)) continue;
        const rest = spans[i + 2];
        if (rest?.dialogue && rest.paragraph === line.paragraph && /[,—]$/.test(line.text)
            && /^[,—]$/.test(tail.text.slice(tag[0].length))) {
            if (rest.speaker || addresses(rest.text, actor, known)) continue;
            rest.speaker = actor;
        }
        line.speaker = actor;
        continuePronounSpeech(spans, i, actor, tag[1], known);
    }
}

const viewpoint = /^(?:You|I|We)\b|\b(?:you|we) (?:say|ask|answer|reply|speak)\b/;
const handoff = /\b(?:waits?|waited|pauses?|paused|listens?|listened|interrupts?|interrupted|falls? silent|answering voice)\b/i;
const voiceBeat = /^(?:her|his|their) (?:voice|tone|words|whisper)\b/i;

function connectsQuotes(gap, known, parser = DEFAULT_ROLE_PARSER) {
    if (!gap || gap.dialogue || gap.reaction || gap.text.length > 240) return false;
    if (/[:,—]$/.test(gap.text) && parser.before.test(gap.text)) return false;
    if (pronounTag.test(gap.text) || voiceBeat.test(gap.text) || /^(?:She|He|They)\b/.test(gap.text)) return true;
    const n = subjectOf(gap.text);
    return (n && known.has(n)) || !!tagged(parser.after.exec(gap.text));
}

function speechEvidence(group, known) {
    let actor, pronoun, reporting = false;
    for (const s of group) {
        if (s.reaction) return;
        if (s.dialogue) {
            if (!s.speaker) continue;
            if (s.speaker === PLAYER || (actor && !sameActor(known, actor, s.speaker))) return;
            actor = s.speaker;
            continue;
        }
        if (s.text.length > 1200 || handoff.test(s.text) || subjectChange.test(s.text)) return;
        if (pronounTag.test(s.text) || voiceBeat.test(s.text) ||
            (group.length === 2 && group[0].dialogue && reportedPronoun(s.text))) reporting = true;
        for (const sentence of s.text.split(/(?<=[.!?])\s+/u)) {
            if (viewpoint.test(sentence)) return;
            const subject = subjectOf(sentence);
            if (subject && known.has(subject)) {
                if (actor && !sameActor(known, actor, subject)) return;
                actor = subject;
            } else if (subject && !descriptionStart.test(sentence)) return;
            if (/\p{Lu}/u.test(sentence.slice(subject && subject === actor ? subject.length : 1))) return;
            const cue = /\b(he|his|she|her|they|their)\b/i.exec(sentence)?.[1]?.toLowerCase();
            if (cue) pronoun ??= ({ his: 'he', her: 'she', their: 'they' })[cue] || cue;
            if (/\b(?:him|them)\b/i.test(sentence) || (pronoun && conflictingCue(sentence, pronoun))) return;
        }
    }
    return { actor, pronoun, reporting };
}

function linkSpeech(spans, known, previous, parser = DEFAULT_ROLE_PARSER) {
    let usedPrevious = false;
    for (let start = 0, end; start < spans.length; start = end) {
        end = start + 1;
        while (end < spans.length && spans[end].paragraph === spans[start].paragraph) end++;
        const group = spans.slice(start, end);
        const quotes = group.filter(s => s.dialogue);
        if (!quotes.some(s => !s.speaker) || quotes.length > 8) continue;
        if (quotes.slice(1).some((quote, i) => {
            const at = group.indexOf(quote);
            return group[at - 2] !== quotes[i] || !connectsQuotes(group[at - 1], known, parser);
        })) continue;
        const info = speechEvidence(group, known);
        if (!info || (!info.reporting && quotes.length === 1)) continue;
        let { actor } = info;
        let fromPrior = false;
        if (!actor && info.pronoun && info.reporting) {
            const lead = spans[start - 1];
            if (lead && (quotes.length < 2 || lead.dialogue || lead.paragraph !== group[0].paragraph - 1
                || spans[start - 2]?.paragraph === lead.paragraph)) continue;
            const prior = lead ? { spans: [lead], known } : previous?.();
            if (!prior?.spans.length) continue;
            const context = speechEvidence(prior.spans, prior.known);
            if (!context?.actor) continue;
            if ((!lead || context.pronoun) && context.pronoun !== info.pronoun) continue;
            actor = context.actor;
            fromPrior = !lead;
        }
        if (!actor || quotes.some(s => addresses(s.text, actor, known))) continue;
        if (info.pronoun) {
            const established = establishedPronounFor(spans, spans.indexOf(quotes[0]), actor, known);
            if (established && established !== info.pronoun) continue;
        }
        for (const s of quotes) if (!s.speaker) s.speaker = actor;
        usedPrevious ||= fromPrior;
    }
    return usedPrevious;
}

function castingCue(line, spans, names, known) {
    const group = spans.filter(s => s.paragraph === line.paragraph);
    const actors = new Set();
    const addressed = [];
    for (const n of names) {
        if (n !== 'You' && addresses(line.text, n, known)) addressed.push(n);
        const subject = new RegExp('^(?:[ ,—-]*)' + escapeRegex(n) + '(?:[’\']s)? +\\p{Ll}', 'u');
        const coord = new RegExp('^(?:[ ,—-]*)' + escapeRegex(n) + ' +(?:and|or) +\\p{Lu}', 'u');
        if (group.some(s => !s.dialogue && subject.test(s.text) && !coord.test(s.text))) actors.add(n);
    }
    const actor = actors.size === 1 && !group.some(s => s.dialogue && s.speaker) ? [...actors][0] : undefined;
    const i = spans.indexOf(line), prevSpan = spans[i - 1], nextSpan = spans[i + 1];
    let replyTo;
    if (names.size === 2 && group.length === 1 && prevSpan?.dialogue && nextSpan?.dialogue
        && prevSpan.speaker && prevSpan.speaker === nextSpan.speaker && line.text.length <= 100
        && (line.text.endsWith('?') || prevSpan.text.endsWith('?'))) {
        replyTo = prevSpan.speaker === PLAYER ? 'You' : prevSpan.speaker;
    }
    return { actor, addressed, replyTo };
}

export function identifyThirdPersonSpeakers(spans, introductions) {
    if (!introductions.size) return;
    const groups = new Map();
    for (const span of spans) {
        if (!groups.has(span.paragraph)) groups.set(span.paragraph, []);
        groups.get(span.paragraph).push(span);
    }
    for (const group of groups.values()) {
        const quotes = group.filter(s => s.dialogue);
        if (!quotes.length || quotes.some(s => s.speaker)) continue;
        const actors = [];
        for (const [who, role] of introductions) {
            if (!usable(who)) continue;
            const escWho = escapeRegex(who);
            const subject = new RegExp('(?:^|[.!?…] +)' + escWho + ' +(?:will|would|shall|must|has|had|is|was|can|cannot|can[’\\x27]t|does|did|needs|wants|knows|promises|begs|asks|thinks|likes|loves|tries|hopes|means|wishes|says|helps)\\b', 'u');
            const mentions = new RegExp('\\b' + escWho + '\\b', 'gu');
            const address = new RegExp('(?:^|[.!?] +)' + escWho + ',|, +' + escWho + '[.!?…]?$', 'u');
            if (quotes.some(s => address.test(s.text))) continue;
            const anchors = quotes.filter(s => subject.test(s.text) && [...s.text.matchAll(mentions)].length >= 2);
            if (!anchors.length) continue;
            const pronoun = /\bfemale\b/.test(role) ? 'she' : /\bmale\b/.test(role) ? 'he' : '(?:she|he|they)';
            if (group.some(s => !s.dialogue && !new RegExp('^[ ,—-]*(?:' + escWho + '|' + pronoun + ')\\b', 'iu').test(s.text))) continue;
            const nearby = spans.filter(s => !s.dialogue && [quotes[0].paragraph - 1, quotes[0].paragraph].includes(s.paragraph));
            if (!nearby.some(s => new RegExp('(?:^|[.!?] +)' + escWho + ' +\\p{Ll}', 'u').test(s.text))) continue;
            actors.push({ who, anchors });
        }
        if (actors.length !== 1) continue;
        const { who, anchors } = actors[0];
        for (const s of anchors) {
            s.speaker = who;
            const i = group.indexOf(s);
            for (const step of [-1, 1]) {
                const beatSpan = group[i + step], other = group[i + 2 * step];
                if (other?.dialogue && !beatSpan.dialogue && beatSpan.text.length <= 160 &&
                    /^(?:she|he|they)\b[^.!?]*(?:\bvoice\b|\b(?:says?|said|asks?|asked|whispers?|whispered|squeaks?|squeaked|cries|cried)\b)[^.!?]*[,.!?—]?$/iu.test(beatSpan.text)) {
                    other.speaker = who;
                }
            }
        }
    }
}

const objectRelative = new RegExp('\\b(?:the|a|an|this|that|your|his|her|their|our) +(?:\\p{Ll}+ +){1,4}'
    + name + ' +(?:(?:has|had) +)?\\p{Ll}{2,}ed[.!?]$', 'u');

function reportedContinuation(spans, line, known) {
    const i = spans.indexOf(line);
    const first = spans[i - 2], gap = spans[i - 1], tail = spans[i + 1];
    if (!first?.dialogue || !first.speaker || first.speaker === PLAYER || first.paragraph !== line.paragraph ||
        gap.dialogue || gap.reaction || gap.text.length > 180 || !known.has(first.speaker)) return;
    const tag = pronounTag.exec(gap.text);
    if (!tag || handoff.test(gap.text) || conflictingCue(gap.text, tag[1])) return;
    const action = /^[.!?] +(He|She|They) +([^.!?]+[.!?])$/u.exec(gap.text.slice(tag[0].length));
    if (!action || action[1].toLowerCase() !== tag[1]) return;
    if (/\b(?:and|but|while|then|instead|someone|(?:you|to) +(?:say|ask|answer|reply|respond|speak))\b/u.test(action[2])) return;
    if (/\p{Lu}/u.test(action[2].replace(objectRelative, ''))) return;
    if (tail?.paragraph === line.paragraph && !tail.dialogue && pronounTag.test(tail.text)) return;
    if (!addresses(line.text, first.speaker, known)) return first.speaker;
}

const speechLeadComma = /\b(?:says?|said|asks?|asked|calls?|called|shouts?|shouted|yells?|yelled|whispers?|whispered|mutters?|muttered|cries|cried|adds?|added|pleads?|pleaded|begs?|begged|snaps?|snapped|breathes?|breathed|murmurs?|murmured|exclaims?|exclaimed|calling|shouting|yelling|whispering|adding|saying|asking|pleading|begging|muttering|murmuring)\b[^.!?]{0,48}[,:—]$/iu;
const clauseConjCap = /\b(?:and|but|while|as|when|before|after|until|then)\s+\p{Lu}/u;

function establishedPronounFor(spans, quoteIdx, speaker, known) {
    const line = spans[quoteIdx];
    for (let k = quoteIdx - 1; k >= Math.max(0, quoteIdx - 2); k--) {
        const s = spans[k];
        if (!s || s.dialogue || s.reaction) break;
        if (s.paragraph < line.paragraph - 1) break;
        const text = s.text;
        const namesSpeaker = s.text.split(/(?<=[.!?])\s+/u).some(sent => {
            const sub = subjectOf(sent);
            return sub && sameActor(known, sub, speaker);
        });
        if (!namesSpeaker) continue;
        const cues = (text.toLowerCase().match(/\b(?:he|his|she|her|they|their)\b/g) || [])
            .map(c => ({ his: 'he', her: 'she', their: 'they' }[c] || c));
        if (cues.length && cues.every(c => c === cues[0])) return cues[0];
    }
    return '';
}

const otherSpeechAct = new RegExp('\\b' + name + ' +(?:says?|said|asks?|asked|whispers?|whispered|shouts?|shouted|yells?|yelled|calls?|called|mutters?|muttered|murmurs?|murmured|replies|replied|answers?|answered|snaps?|snapped|screams?|screamed|cries|cried|interrupts?|interrupted|speaks?|spoke|cuts? in|chimes? in)\\b', 'gu');
const maleEpithet = /\b(?:male|boy|man|gentleman|lad|father|brother|king|prince|lord|sir|master|butler)\b/i;
const femaleEpithet = /\b(?:female|girl|woman|lady|maid|mother|sister|queen|princess|mistress|madam)\b/i;

function resolveRoleEpithets(spans, parts, rows, known, parser = DEFAULT_ROLE_PARSER) {
    for (let i = 1; i < spans.length; i++) {
        const line = spans[i], lead = spans[i - 1];
        if (!line.dialogue || !line.speaker || !parts[i]?.role) continue;
        if (lead.dialogue || lead.reaction || lead.paragraph !== line.paragraph) continue;
        // Keep the role label if a character card explicitly uses it.
        if (resolveSpeaker({ kind: 'dialogue', confirmed: true, speaker: line.speaker }, rows)?.card) continue;
        const sentences = lead.text.split(/(?<=[.!?])\s+/u).map(s => s.trim()).filter(Boolean);
        if (!sentences.length) continue;
        // Walk back from the final sentence of the lead-in to find its unambiguous named character subject.
        let actor = '', pronoun = '', ok = true;
        const seenConjSubs = [];
        for (let si = sentences.length - 1; si >= 0; si--) {
            const sent = sentences[si];
            if (viewpoint.test(sent)) { ok = false; break; }
            if (si === sentences.length - 1 && /,\s*who\b/i.test(sent)) { ok = false; break; }
            const conj = clauseConjCap.exec(sent);
            if (conj) {
                const afterConj = sent.slice(conj.index).replace(/^\S+\s+/, '');
                const conjSub = subjectOf(afterConj);
                if (!conjSub) { ok = false; break; }
                seenConjSubs.push(conjSub);
            }
            const cues = (sent.toLowerCase().match(/\b(?:he|his|she|her|they|their)\b/g) || [])
                .map(c => ({ his: 'he', her: 'she', their: 'they' }[c] || c));
            if (cues.length && cues.every(c => c === cues[0])) {
                if (pronoun && pronoun !== cues[0]) { ok = false; break; }
                pronoun = cues[0];
            }
            const sub = subjectOf(sent);
            if (sub && known.has(sub)) {
                if (new RegExp('^[ ,—-]*' + escapeRegex(sub) + ' +(?:and|or|with) +\\p{Lu}', 'u').test(sent)) { ok = false; break; }
                if (seenConjSubs.some(cs => !sameActor(known, cs, sub))) { ok = false; break; }
                actor = sub;
                break;
            }
            const leadPro = /^(He|His|She|Her|They|Their)\b/.exec(sent)?.[1]?.toLowerCase();
            if (!leadPro) { ok = false; break; }
            const norm = ({ his: 'he', her: 'she', their: 'they' }[leadPro] || leadPro);
            if (pronoun && pronoun !== norm) { ok = false; break; }
            pronoun = norm;
        }
        if (!ok || !actor || addresses(line.text, actor, known)) continue;
        // Guard against gender conflict between role epithet and narration pronouns.
        const roleLabel = line.speaker;
        const effPronoun = pronoun || establishedPronounFor(spans, i, actor, known);
        if (maleEpithet.test(roleLabel) && effPronoun === 'she') continue;
        if (femaleEpithet.test(roleLabel) && effPronoun === 'he') continue;
        line.speaker = actor;
        // Carry promotion to any immediately following unattributed quote linked by the same role tag.
        const gap = spans[i + 1], next = spans[i + 2];
        if (next?.dialogue && !next.speaker && next.paragraph === line.paragraph
            && gap && !gap.dialogue && !gap.reaction && gap.text.length <= 180) {
            const tag = parser.after.exec(gap.text);
            if (tag && tagged(tag)?.speaker === roleLabel) {
                const rest = gap.text.slice(tag[0].length);
                if (/^(?: out)?(?:, [^.!?]*)?[.!?]$/u.test(rest) && !/\p{Lu}|\b(?:he|she|they|you|I)\b/u.test(rest)) {
                    next.speaker = actor;
                }
            }
        }
    }
}

function identifyActionBeatSpeakers(spans, known, parser = DEFAULT_ROLE_PARSER) {
    for (let start = 0, end; start < spans.length; start = end) {
        end = start + 1;
        while (end < spans.length && spans[end].paragraph === spans[start].paragraph) end++;
        const group = spans.slice(start, end);
        const lead = group[0], line = group[1];
        if (!lead || !line || lead.dialogue || lead.reaction || !line.dialogue || line.speaker) continue;
        if (lead.text.length > 600 || handoff.test(lead.text) || subjectChange.test(lead.text)) continue;
        const sentences = lead.text.split(/(?<=[.!?])\s+/u).map(s => s.trim()).filter(Boolean);
        if (!sentences.length || sentences.length > 4) continue;
        const s0 = sentences[0];
        if (viewpoint.test(s0) || descriptionStart.test(s0)) continue;
        const actor = subjectOf(s0);
        if (!actor || !known.has(actor)) continue;
        if (new RegExp('^[ ,—-]*' + escapeRegex(actor) + ' +(?:and|or|with) +\\p{Lu}', 'u').test(s0)) continue;

        let pronoun = '';
        let ok = true;
        for (let si = 0; si < sentences.length; si++) {
            const sent = sentences[si];
            if (viewpoint.test(sent)) { ok = false; break; }
            if (si === sentences.length - 1 && /,\s*who\b/i.test(sent)) { ok = false; break; }
            for (const m of sent.matchAll(otherSpeechAct)) {
                const who = usable(m[1]);
                if (who && !sameActor(known, who, actor)) { ok = false; break; }
            }
            if (!ok) break;
            const conj = clauseConjCap.exec(sent);
            if (conj) {
                const afterConj = sent.slice(conj.index).replace(/^\S+\s+/, '');
                const conjSub = subjectOf(afterConj);
                if (!conjSub || !sameActor(known, conjSub, actor)) { ok = false; break; }
            }
            const sub = subjectOf(sent);
            const subMatches = Boolean(sub && sameActor(known, sub, actor));
            const leadPro = /^(He|His|She|Her|They|Their)\b/.exec(sent)?.[1]?.toLowerCase();
            const normPro = leadPro ? ({ his: 'he', her: 'she', their: 'they' }[leadPro] || leadPro) : '';
            if (si > 0) {
                if (!subMatches) {
                    if (!normPro || (pronoun && pronoun !== normPro)) { ok = false; break; }
                    pronoun = normPro;
                }
            }
            const cues = (sent.toLowerCase().match(/\b(?:he|his|she|her|they|their)\b/g) || [])
                .map(c => ({ his: 'he', her: 'she', their: 'they' }[c] || c));
            if (cues.length) {
                if (cues.some(c => c !== cues[0]) || (pronoun && pronoun !== cues[0])) { ok = false; break; }
                pronoun = cues[0];
            }
        }
        if (!ok || addresses(line.text, actor, known)) continue;
        if (pronoun) {
            const established = establishedPronounFor(spans, start + 1, actor, known);
            if (established && established !== pronoun) continue;
        }
        const tail = group[2];
        if (tail && !tail.dialogue && !tail.reaction) {
            const pTag = pronounTag.exec(tail.text);
            if (pTag && pronoun && pTag[1].toLowerCase() !== pronoun) continue;
            const explicitAfter = tagged(parser.after.exec(tail.text));
            if (explicitAfter && !sameActor(known, explicitAfter.speaker, actor)) continue;
        }
        line.speaker = actor;
        for (let j = 3; j < group.length; j += 2) {
            const nextLine = group[j];
            if (!nextLine?.dialogue || nextLine.speaker) break;
            const carried = sameParagraphPronounContinuation(spans, nextLine, known, false, parser);
            if (carried && sameActor(known, carried, actor)) nextLine.speaker = actor;
            else break;
        }
    }
}

const strongBridge = (text) => speechLeadComma.test(text) || pronounTag.test(text) || voiceBeat.test(text)
    || /,\s+(?:his|her|their)\s+(?:voice|tone|whisper)\b/i.test(text);

function sameParagraphPronounContinuation(spans, line, known, vocativeRejected = false, parser = DEFAULT_ROLE_PARSER) {
    const i = spans.indexOf(line);
    const first = spans[i - 2], gap = spans[i - 1], tail = spans[i + 1];
    if (!first?.dialogue || !first.speaker || first.speaker === PLAYER || first.paragraph !== line.paragraph) return;
    if (!gap || gap.dialogue || gap.reaction || gap.paragraph !== line.paragraph || gap.text.length > 280) return;
    if (!known.has(first.speaker) || addresses(line.text, first.speaker, known)) return;
    if (handoff.test(gap.text) || subjectChange.test(gap.text)) return;

    const beforeTag = parser.before.exec(gap.text);
    const beforeSpk = beforeTag && tagged(beforeTag)?.speaker;
    if (beforeSpk && !sameActor(known, beforeSpk, first.speaker)) return;
    const afterTag = parser.after.exec(gap.text);
    const afterSpk = afterTag && tagged(afterTag)?.speaker;
    if (afterSpk && !sameActor(known, afterSpk, first.speaker)) return;

    const sentences = gap.text.split(/(?<=[.!?])\s+/u).map(s => s.trim()).filter(Boolean);
    if (!sentences.length) return;

    let pronoun = '';
    let requireNamed = false;
    for (let si = 0; si < sentences.length; si++) {
        const sent = sentences[si];
        if (viewpoint.test(sent)) return;
        const pTag = si === 0 ? pronounTag.exec(sent) : null;
        const leadPronoun = pTag ? pTag[1].toLowerCase()
            : (/^(He|She|They)\b/.exec(sent)?.[1]?.toLowerCase() || '');
        const sub = subjectOf(sent);
        const matchesFirstSubject = Boolean(sub && sameActor(known, sub, first.speaker));
        if (leadPronoun && !requireNamed) {
            if (pronoun && pronoun !== leadPronoun) return;
            pronoun = leadPronoun;
        } else if (matchesFirstSubject || (si === 0 && afterSpk && sameActor(known, afterSpk, first.speaker))) {
            if (si === 0) {
                const established = establishedPronounFor(spans, i - 2, first.speaker, known);
                if (established) pronoun = established;
                else requireNamed = true;
            }
        } else {
            return;
        }
        const conjMatch = clauseConjCap.exec(sent);
        if (conjMatch) {
            const afterConj = sent.slice(conjMatch.index).replace(/^\S+\s+/, '');
            const conjSub = subjectOf(afterConj);
            if (!conjSub || !sameActor(known, conjSub, first.speaker)) return;
        }
    }

    if (!pronoun || conflictingCue(gap.text, pronoun)) return;
    const established = establishedPronounFor(spans, i - 2, first.speaker, known);
    if (established && established !== pronoun) return;
    if (tail?.paragraph === line.paragraph && !tail.dialogue) {
        const tailTag = pronounTag.exec(tail.text);
        if (tailTag && tailTag[1].toLowerCase() !== pronoun) return;
    }

    if (!strongBridge(gap.text) && !vocativeRejected) return;
    return first.speaker;
}

async function attribute(spans, rows, infer, { player = false, defaults = [], previous = '', active = [], parser = DEFAULT_ROLE_PARSER, roleFallbacks = new Map() } = {}) {
    continueSpeaker(spans, parser);
    const unsure = spans.filter(s => s.dialogue && !s.speaker);
    if (!unsure.length || unsure.length > 20) return;
    const names = new Set();
    function candidate(n) {
        if (n && n !== PLAYER && usable(n) && n.length <= 100 && names.size < 32) names.add(n);
    }
    const paragraphs = [], questions = [];
    let paragraph, lastDialogueParagraph = -1;
    for (const span of spans) {
        if (!paragraphs.length || paragraph !== span.paragraph) paragraphs.push([]);
        paragraph = span.paragraph;
        let text = span.text;
        if (span.dialogue) {
            lastDialogueParagraph = paragraphs.length - 1;
            candidate(span.speaker);
            for (const intro of extractSelfIntros(span.text)) candidate(intro);
            const lbl = span.speaker === PLAYER ? 'You' : span.speaker;
            if (!lbl) questions.push((questions.length + 1) + ': ' + text.slice(0, 150));
            text = (lbl ? lbl + ': ' : '[' + questions.length + ']') + '“' + text + '”';
        }
        paragraphs.at(-1).push(text);
    }
    const trimmed = lastDialogueParagraph >= 0 ? paragraphs.slice(0, lastDialogueParagraph + 1) : paragraphs;
    const passage = trimmed.map(parts => parts.join(' '));
    const prose = previous + '\n' + passage.join('\n');
    if (prose.length > 7500) return;
    const mentions = new Set();
    for (const match of prose.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{M}’'-]{0,35}(?![\p{L}\p{N}])/gu)) {
        const tail = prose.slice(match.index, match.index + 110);
        const phrase = subjectNamePrefix.exec(tail)?.[1];
        if (!phrase) continue;
        const words = phrase.split(/ +/);
        while (words.length) {
            mentions.add(words.join(' ').replace(/[’']s$/u, '').normalize('NFC').toLowerCase());
            words.pop();
        }
    }
    const mentioned = n => typeof n === 'string' && mentions.has(n.normalize('NFC').trim().toLowerCase());
    const known = passageRoster(spans, rows, [...defaults, ...active]);
    for (const n of active) if (known.has(n)) candidate(n);
    for (const n of defaults) if (mentioned(n) && known.has(n)) candidate(n);
    for (const { entry } of rows) {
        if (entry.disable || !entry.comment) continue;
        const aliases = Array.isArray(entry.key) ? entry.key : [];
        const match = [entry.comment, ...aliases].find(n => mentioned(n) && known.has(n));
        if (match) candidate(match);
    }
    for (const match of previous.matchAll(/^(\p{Lu}[\p{L}'’ -]{0,99}): /gmu)) candidate(match[1]);
    for (const s of spans) {
        if (s.dialogue) continue;
        for (const sent of s.text.split(/(?<=[.!?])\s+/u)) {
            const actor = subjectOf(sent);
            if (actor && known.has(actor)) candidate(actor);
        }
    }
    if (!names.size && !(player && spans.some(s => s.speaker === PLAYER || (!s.dialogue && /\byou\b/i.test(s.text))))) return;
    if (player) names.add('You');
    const cues = unsure.map(s => {
        const cue = castingCue(s, spans, names, known);
        const epithet = roleFallbacks.get(s);
        return epithet ? { ...cue, epithet } : cue;
    });
    const answers = await infer({
        candidates: [...names], previous, paragraphs: passage,
        questions: questions.map((quote, i) => ({ quote, ...cues[i] })),
    });
    if (!answers || Array.isArray(answers) || typeof answers !== 'object') return;
    unsure.forEach((s, i) => {
        const continued = reportedContinuation(spans, s, known);
        if (continued) { s.speaker = continued; return; }
        const { actor, addressed, replyTo } = cues[i];
        let answer = answers[i + 1];
        if (!names.has(answer)) {
            const carried = sameParagraphPronounContinuation(spans, s, known, false, parser);
            if (carried) s.speaker = carried;
            return;
        }
        if (answer === replyTo) answer = [...names].find(n => n !== replyTo);
        let vocativeRejected = false;
        if (addressed.includes(answer)) {
            vocativeRejected = true;
            answer = actor;
        }
        if (!answer || addressed.includes(answer)) {
            const carried = sameParagraphPronounContinuation(spans, s, known, vocativeRejected, parser);
            if (carried) s.speaker = carried;
            return;
        }
        s.speaker = answer === 'You' ? PLAYER : answer;
    });
    linkSpeech(spans, known, undefined, parser);
}

export function startAttribution(parts, { rows, defaults, thirdPersonSpeakers = new Map(), player, scene, prior, worldRules = null }) {
    const parser = compileRoleParser(worldRules);
    const spans = literalSpans(parts);
    const active = scene?.active || [];
    const roster = [...defaults, ...thirdPersonSpeakers.keys(), ...active];
    const known = passageRoster(spans, rows, roster);
    const initialRoles = new Map();
    for (const [i, s] of spans.entries()) {
        if (s.dialogue && parts[i]?.role && s.speaker) initialRoles.set(s, s.speaker);
    }
    resolveRoleEpithets(spans, parts, rows, known, parser);
    const votes = new Map(), sources = new Map(), roleFallbacks = new Map();
    for (const [i, s] of spans.entries()) {
        if (!s.dialogue) continue;
        if (parts[i].action && s.speaker && addresses(s.text, s.speaker, known)) s.speaker = '';
        const origRole = initialRoles.get(s);
        if (origRole && s.speaker === origRole
            && !resolveSpeaker({ kind: 'dialogue', confirmed: true, speaker: s.speaker }, rows)?.card) {
            roleFallbacks.set(s, s.speaker);
        }
        if (s.speaker) sources.set(s, parts[i].action ? 'action' : 'explicit');
        else votes.set(i, []);
    }
    function propose(source, apply) {
        const copy = spans.map(s => ({ ...s }));
        apply(copy);
        for (const [i, list] of votes) {
            if (copy[i].speaker) list.push({ speaker: copy[i].speaker, source });
        }
    }
    if (votes.size) {
        propose('self', copy => identifyThirdPersonSpeakers(copy, thirdPersonSpeakers));
        propose('pronoun', copy => identifyPronounSpeakers(copy, known));
        propose('action', copy => identifyActionBeatSpeakers(copy, known, parser));
        propose('continuation', copy => continueSpeaker(copy, parser));
        propose('paragraph', copy => linkSpeech(copy, known, undefined, parser));
        if (prior && !spans.some(s => !s.dialogue && sceneBreak.test(s.text))) {
            const earlier = splitSpeech(prior, worldRules);
            const last = scene?.last;
            const listeners = [...new Set([...roster, ...rows.map(r => r.entry.comment)])].filter(Boolean);
            const switchTo = last?.intervening && listeners.some(n => !sameActor(known, n, last.name)
                && addresses(last.intervening, n, known));
            if (last && !switchTo) {
                for (const s of earlier) if (s.dialogue && !s.speaker) s.speaker = last.name;
            }
            if (!switchTo) propose('history', copy => linkSpeech(copy, known, () => ({
                spans: earlier, known: passageRoster(earlier, rows, roster),
            }), parser));
        }
        for (const [i, list] of votes) {
            const first = list[0], line = spans[i];
            if (!first || !list.every(v => sameActor(known, v.speaker, first.speaker))) continue;
            if (addresses(line.text, first.speaker, known)) continue;
            line.speaker = first.speaker;
            sources.set(line, first.source);
            if ([...roleFallbacks.entries()].some(([rs, role]) => rs.paragraph === line.paragraph && sameActor(known, first.speaker, role))) {
                roleFallbacks.set(line, first.speaker);
            }
        }
    }
    const hasNamedCandidates = () => roster.some(n => usable(n))
        || rows.some(r => r.entry && !r.entry.disable && r.entry.depart_type === 'character' && usable(r.entry.comment))
        || spans.some(s => s.dialogue && s.speaker && s.speaker !== PLAYER && !roleFallbacks.has(s));
    const needsRoleResolution = () => roleFallbacks.size > 0 && hasNamedCandidates();
    const unresolved = () => spans.some(s => s.dialogue && !s.speaker) || needsRoleResolution();
    function decisions() {
        const names = new Set([...roster, ...spans.map(s => s.speaker)].filter(n => n && n !== PLAYER));
        return spans.filter(s => s.dialogue).map(s => {
            const listeners = [...names].filter(n => !sameActor(known, n, s.speaker) && addresses(s.text, n, known));
            const source = !s.speaker ? 'unresolved' : sources.get(s) || 'helper';
            return { source, listener: listeners.length === 1 ? listeners[0] : undefined };
        });
    }
    async function finish(infer, previous) {
        if (unresolved()) {
            const clearedRoles = [];
            if (needsRoleResolution()) {
                for (const [s, role] of roleFallbacks) {
                    if (s.speaker === role) {
                        s.speaker = '';
                        clearedRoles.push([s, role]);
                    }
                }
            }
            try {
                await attribute(spans, rows, infer, { player, defaults: roster, previous, active, parser, roleFallbacks });
            } finally {
                let restored = false;
                for (const [s, role] of clearedRoles) {
                    if (!s.speaker) {
                        s.speaker = role;
                        restored = true;
                    } else {
                        sources.delete(s);
                    }
                }
                if (restored) continueSpeaker(spans, parser);
            }
        }
        return decisions();
    }
    return { spans, unresolved, decisions, finish };
}

/* ================================================================== */
/* Speech Chunking, Silence Joins & Archetype History Scanning        */
/* ================================================================== */
export function speechJoins(chunks) {
    const urgent = style => style === 'yell' || style === 'scream';
    return chunks.slice(1).map((right, i) => {
        const left = chunks[i];
        if (/[—–-]$/u.test(left.text)) return 'cut';
        if (left.style === 'gasp' && !urgent(right.style)) return 'linger';
        if (['sob', 'cry', 'beg', 'pain'].includes(left.style) && right.style === 'gasp') return 'linger';
        if (urgent(right.style) || urgent(left.style)) return 'rush';
        if (right.style === 'gasp') return 'reply';
        if (/(?:…|\.{3})$/u.test(left.text) || ['sob', 'cry', 'beg', 'pain', 'whisper', 'tearful', 'tender', 'shy'].includes(left.style)) return 'linger';
        if (left.speaker && right.speaker && left.speaker !== right.speaker) return 'reply';
        if (left.speaker !== right.speaker && /[,;:]$/u.test(left.text)) return 'tag';
        return '';
    });
}

export function speechChunks(spans, mode, expressive, sources) {
    const result = [];
    for (const span of spans) {
        if (span.reaction) {
            if (mode !== 'narrator' && expressive?.has(span.speaker)) {
                result.push({ text: '', reaction: true, speaker: span.speaker, style: span.style });
                sources?.push(span);
            }
            continue;
        }
        if (!span.dialogue && mode === 'dialogue') continue;
        const speaker = mode === 'narrator' ? '' : span.speaker;
        const style = speaker && expressive?.has(speaker) ? span.style : undefined;
        let line = span.text;
        while (line) {
            const limit = 255;
            let end = line.length;
            if (end > limit) {
                const head = line.slice(0, limit);
                end = Math.max(...['. ', '? ', '! ', '; '].map(mark => head.lastIndexOf(mark))) + 1;
                if (end < 70) end = head.lastIndexOf(' ');
                if (end < 1) end = limit;
            }
            const text = line.slice(0, end).trim();
            line = line.slice(end).trim();
            const last = result.at(-1);
            const exprVal = expressive?.get?.(speaker);
            const separate = !style && Boolean(exprVal && exprVal !== '@auto') && !/[,—]$/u.test(last?.text);
            if (last && !last.reaction && !separate && last.speaker === speaker && last.style === style && last.text.length + text.length < limit) last.text += ' ' + text;
            else if (text) {
                result.push({ text, speaker, ...(style && { style }) });
                sources?.push(span);
            }
        }
    }
    const first = result[0];
    if (first && first.text.length >= (first.speaker ? 135 : 90)) {
        const head = first.text.slice(0, Math.min(121, first.text.length - 35));
        const ends = [...head.matchAll(/[.!?](?= +\p{Lu})/gu)].filter(m =>
            !SENTENCE_ABBREV_RE.test(head.slice(0, m.index)));
        const pause = ends.find(m => m.index >= (first.speaker ? 48 : 39))
            ?? (!first.speaker && first.text.length >= 135 && [...head.matchAll(/[,;:](?= )/g)].find(m => m.index >= 75));
        if (pause) {
            result.splice(1, 0, { ...first, text: first.text.slice(pause.index + 1).trim() });
            first.text = first.text.slice(0, pause.index + 1);
            sources?.splice(1, 0, sources[0]);
            const [, tail, next] = result;
            if (!tail.speaker && next && !next.speaker && !next.reaction && tail.text.length + next.text.length < 255) {
                tail.text += ' ' + next.text;
                result.splice(2, 1);
                sources?.splice(2, 1);
            }
        }
    }
    return result;
}

function scanRecentArchetypes(chat, index, worldRules, thirdPersonOnly) {
    const names = new Map();
    const archRules = worldRules?.voiceArchetypes;
    if (!archRules?.enabled) return names;
    for (const m of chat.slice(Math.max(1, index - ARCHETYPE_HISTORY), index + 2)) {
        if (m?.is_user || m?.is_system || !m?.mes) continue;
        for (const [who, info] of archetypeIntroductions(splitSpeech(m.mes, worldRules), archRules)) {
            if (thirdPersonOnly && !info.thirdPersonSpeech) continue;
            if (names.size >= 32 && !names.has(who)) names.delete(names.keys().next().value);
            names.set(who, info.role);
        }
    }
    return names;
}

export function recentArchetypeSpeakers(chat, index, worldRules = undefined) {
    return scanRecentArchetypes(chat, index, worldRules, true);
}

export function automaticArchetype(nameStr, entry, chat, index, prevRecipe, worldRules = undefined) {
    const archRules = worldRules?.voiceArchetypes;
    if (!archRules?.enabled) return null;
    const card = matchArchetypeVoice(nameStr, entry, [], prevRecipe, archRules);
    if (card || isArchetypeRecipe(prevRecipe)) return card;
    const parts = [];
    for (let i = index + 1; i > 0 && i > index - 5; i--) {
        const m = chat[i];
        if (m?.is_user || m?.is_system || !m?.mes) continue;
        for (const span of splitSpeech(m.mes, worldRules)) if (!span.dialogue) parts.push(span.text);
    }
    const role = scanRecentArchetypes(chat, index, worldRules, false).get(nameStr);
    if (role) parts.unshift(role + ' named ' + nameStr);
    return matchArchetypeVoice(nameStr, entry, parts, prevRecipe, archRules);
}

const moodRegexCache = new Map();
function compileCachedMoodRegex(wordsOrPattern, isPattern = false) {
    const key = (isPattern ? 'p:' : 'w:') + (Array.isArray(wordsOrPattern) ? wordsOrPattern.join('|') : String(wordsOrPattern || ''));
    if (!key || key.length <= 2) return null;
    if (moodRegexCache.has(key)) return moodRegexCache.get(key);
    const pattern = isPattern
        ? String(wordsOrPattern || '')
        : compileMoodWordsPattern(Array.isArray(wordsOrPattern) ? wordsOrPattern : parseMoodWords(wordsOrPattern), { maxLen: 800 });
    const re = pattern ? compileSafeUserRegex(pattern, 'i', 800) : null;
    if (moodRegexCache.size >= 128) moodRegexCache.clear();
    moodRegexCache.set(key, re);
    return re;
}

const STANDARD_DELIVERY_MATCHERS = STANDARD_DELIVERY_SLOTS.map(slot => ({
    key: slot.key,
    re: compileCachedMoodRegex(slot.defaultMoodWords, false),
})).filter(m => m.re);

/**
 * Zero-Apple deterministic mood matcher for NPC dialogue spans without an explicit style tag.
 * Inspects immediately adjacent same-paragraph narration (<= 220 chars) against per-card
 * `depart_delivery_mood_words`, World Rules `voiceDeliveries`, and `STANDARD_DELIVERY_SLOTS`.
 */
export function applyMoodDeliveries(spans, { worldRules = null, findRow = null } = {}) {
    if (!Array.isArray(spans) || !spans.length) return;
    const worldMatchers = Array.isArray(worldRules?.voiceDeliveries)
        ? worldRules.voiceDeliveries.map(d => {
            const key = String(d?.key || '').trim().toLowerCase();
            return {
                key,
                re: isSafeDeliverySlotKey(key) ? compileCachedMoodRegex(d.matchPattern || d.words, Boolean(d.matchPattern)) : null,
            };
        }).filter(m => m.key && m.re)
        : [];
    for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        if (!span?.dialogue || !span.speaker || span.style || span.reaction) continue;
        const prev = i > 0 ? spans[i - 1] : null;
        const next = i + 1 < spans.length ? spans[i + 1] : null;
        const parts = [];
        if (prev && !prev.dialogue && prev.paragraph === span.paragraph && prev.text) parts.push(prev.text.slice(-220));
        if (next && !next.dialogue && next.paragraph === span.paragraph && next.text) parts.push(next.text.slice(0, 220));
        if (!parts.length) continue;
        const clause = parts.join(' ');
        const row = typeof findRow === 'function' ? findRow(span.speaker) : null;
        const cardWords = row?.entry?.depart_delivery_mood_words;
        let matched = '';
        if (cardWords && typeof cardWords === 'object' && !Array.isArray(cardWords)) {
            let checked = 0;
            for (const [rawSlotKey, rawWords] of Object.entries(cardWords)) {
                if (++checked > 16) break;
                const slotKey = String(rawSlotKey || '').trim().toLowerCase();
                if (!isSafeDeliverySlotKey(slotKey)) continue;
                const re = compileCachedMoodRegex(rawWords, false);
                if (re?.test(clause)) { matched = slotKey; break; }
            }
        }
        if (!matched) {
            for (const m of worldMatchers) {
                if (m.re.test(clause)) { matched = m.key; break; }
            }
        }
        if (!matched) {
            for (const m of STANDARD_DELIVERY_MATCHERS) {
                if (m.re.test(clause)) { matched = m.key; break; }
            }
        }
        if (matched && !(span.neutral && (matched === 'playful' || matched === 'flirty'))) {
            span.style = matched;
        }
    }
}
