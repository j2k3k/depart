/** Pure text formatting, input parsing, name protection, and prose-freshness helpers. */
import { SAY_TONES } from '../prompt-presets.mjs';

const SAY_TONE_BY_KEY = new Map(SAY_TONES.map(t => [t.key, t]));
const SAY_LEAD_TO_KEY = new Map([['say', ''], ...SAY_TONES.map(t => [t.lead, t.key])]);

const NAME_BREAKERS_MAX = 120;
const FIRST_TO_SECOND = [
    [/\b[Ii] am\b/gi, 'you are'],
    [/\bam [Ii]\b/gi, 'are you'],
    [/\bwas [Ii]\b/gi, 'were you'],
    [/\bwasn(['’])t [Ii]\b/gi, 'weren$1t you'],
    [/\b[Ii](['’])m\b/gi, 'you$1re'],
    [/\b[Ii] was\b/gi, 'you were'],
    [/\b[Ii](['’])ve\b/gi, 'you$1ve'],
    [/\b[Ii](['’])ll\b/gi, 'you$1ll'],
    [/\b[Ii](['’])d\b/gi, 'you$1d'],
    [/\b[Ii]\b(?!\.e\.)/g, 'you'],
    [/\bmyself\b/gi, 'yourself'],
    // "it's mine" → "it's yours", but leave the noun/verb alone: "the mine", "mine shaft", "mine the ore"
    [/(?<!\b(?:the|a|an|this|that|these|those|old|abandoned|gold|silver|coal|iron|copper|dwarven|deep|flooded|collapsed)\s+)\bmine\b(?=\s*(?:[.,!?;:)"'”’]|$)|\s+(?:too|now|again|alone|forever|and|but|or|anyway|already|instead)\b)/gi, 'yours'],
    [/\bmy\b/gi, 'your'],
    [/\bme\b/gi, 'you'],
];
export const NOT_NAMES_ALONE = new Set(('bridge street road lane avenue square court way path alley river lake sea ocean bay harbor harbour port ' +
    'island isle coast beach cliff hill hills mountain mountains peak valley forest wood woods grove field fields garden gardens park ' +
    'city town village district quarter ward market hall house manor palace castle keep tower gate gates wall walls temple ' +
    'church chapel abbey cathedral shrine academy school college university library inn tavern station dock docks mill well cross ' +
    'point bank tunnel mine pass ridge falls spring springs north south east west northern southern eastern western upper lower old new ' +
    'great little high saint captain lord lady king queen prince princess sir dame master mistress doctor professor sergeant general ' +
    'commander admiral father mother brother sister uncle aunt madam mister miss council guild order empire kingdom republic ' +
    'ship sector deck vault lantern lanterns lamp candle torch flame fire light shadow sun moon star stars sky wind rain snow storm mist fog ' +
    'dusk dawn day night stone rock iron steel gold silver brass copper glass mirror door window roof floor stairs room cellar attic ' +
    'key crown ring sword blade shield bow arrow cloak book tome scroll page ink quill bell watch hearth archive').split(' '));
export const NAME_STOPWORDS = new Set(('I You He She They We It The A An His Her Hers Him My Your Their Our Its This That These Those Then When What Why How Where Who '
    + 'Yes No Oh Ah Um Uh Okay Ok Please Thank Thanks Sorry Well Now Here There Just Still Even Only But And Or So If As At In On Of To For With By From '
    + 'Master Sir Madam Mister Mr Mrs Ms Miss Dr Lord Lady God Gods Mom Dad Mother Father Story Event Direction Summary Narrator Player '
    + 'Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July August September October November December '
    + 'English Morning Evening Night Today Tomorrow Yesterday Everything Nothing Something Someone Everyone Nobody '
    + 'Good Fine Great Right Sure Alright Very Excellent Perfect Come Go Stop Wait Look Listen Enough Again Also Not Never Always Maybe Perhaps').split(/\s+/));
export const HONORIFIC_TITLES_SRC = 'Mr|Mrs|Ms|Mx|Dr|St|Prof|Capt|Lt|Sgt|Col|Gen|Rev';
export const TITLE_ABBREV_SRC = `${HONORIFIC_TITLES_SRC}|Jr|Sr`;
const AUX_VERBS_SRC = "is|are|am|was|were|do|does|did|can|could|would|will|should|shall|may|might|have|has|had|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|don['’]t|doesn['’]t|didn['’]t|won['’]t|wouldn['’]t|can['’]t|couldn['’]t|shouldn['’]t|haven['’]t|hasn['’]t";

const QUESTION_WORD = /^(who|what|where|when|why|how|which|whose|whom)\b/i;
const QUESTION_AUX = new RegExp(`^(${AUX_VERBS_SRC})\\s+([\\w’'-]+)`, 'i');
const QUESTION_SUBJECTS = new Set(['you', 'i', 'we', 'they', 'he', 'she', 'it', 'there', 'this', 'that', 'these', 'those', 'the', 'a', 'an', 'my', 'your', 'his', 'her', 'our', 'their', 'its', 'any', 'some', 'anyone', 'someone', 'anybody', 'somebody', 'everyone', 'everybody', 'anything', 'something', 'everything', 'all']);
// "Do it", "Do the dishes", "Have a seat": orders, not questions
const IMPERATIVE_OBJECTS = new Set(['it', 'this', 'that', 'the', 'a', 'an', 'my', 'your', 'his', 'her', 'our', 'their', 'some', 'any', 'something', 'anything', 'everything', 'all']);

export const FRESH_STOP = new Set(('a an the and or but if then than so as at by for from in into of on onto off out over to up with without within about above after again against all am are is was were be been being do does did doing have has had having he him his she her hers it its they them their theirs you your yours we our i me my mine this that these those there here what which who whom whose when where why how not no nor only own same too very can will just should now one two own each few more most other some such any both s t don\'t isn\'t wasn\'t won\'t can\'t didn\'t doesn\'t while until though although because since before during under again further once like even still yet back down through across around toward towards upon against between beside behind beneath below near').split(/\s+/));
const NAME_STOPWORDS_LOWER = new Set([...NAME_STOPWORDS, ...FRESH_STOP].map(w => w.toLowerCase()));
// Prose tics that are worth a reminder on their own (as word families) when they keep coming up
const FRESH_TICS = ['trembl', 'shiver', 'whisper', 'palpabl', 'suffocat', 'hollow', 'testament', 'flicker', 'etch', 'ragged', 'frantic', 'desperat', 'shatter', 'pierc', 'jolt', 'tight', 'clench', 'knuckl', 'flinch', 'brittle', 'heavy', 'hum', 'echo', 'linger', 'tension', 'silence', 'breath', 'gaze', 'chirp', 'purr', 'stiffen', 'rigid', 'primal', 'visceral', 'weary', 'gentl', 'soft', 'grim', 'stark'];
const freshFamily = (w) => w.replace(/(ingly|ing|edly|ed|ies|es|ly|s)$/, '').replace(/(.)\1$/, '$1');
// The endings freshFamily leaves behind ("tremble", "soften", "grimness"). Without this check "hum" also
// claims "human", and "grim" claims "grimoire".
const TIC_ENDING = /^e?(?:|y|en|er|mer|est|mest|nes|les|lessnes|ion|ity|ing|al|ace?|tak)$/;
const isTicFamily = (family) => family !== 'grime' && family !== 'grimy'
    && FRESH_TICS.some(t => family.startsWith(t) && TIC_ENDING.test(family.slice(t.length)));
const freshNarration = (text) => String(text).replace(/"[^"]*"|“[^”]*”/g, ' ').toLowerCase();
const freshWords = (text) => (freshNarration(text).match(/[a-z’']+/g) || []).map(w => w.replace(/’/g, "'"));

/** Replaces ASCII control characters with spaces, collapses whitespace, trims, and optionally slices to `maxLen`. */
export function collapseCtrlWhitespace(raw, maxLen) {
    const clean = String(raw ?? '')
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return Number.isFinite(maxLen) && maxLen >= 0 ? clean.slice(0, maxLen) : clean;
}

/** Converts raw bytes (`Uint8Array` / `ArrayBufferView` / `ArrayBuffer`) into base64 safely in chunks. */
export function bytesToBase64(bytes) {
    const u8 = bytes instanceof Uint8Array
        ? bytes
        : (ArrayBuffer.isView(bytes)
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : new Uint8Array(bytes || 0));
    if (!u8.length) return '';
    if (typeof globalThis.btoa === 'function') {
        const CHUNK = 8192;
        const parts = [];
        for (let i = 0; i < u8.length; i += CHUNK) {
            parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
        }
        return globalThis.btoa(parts.join(''));
    }
    if (typeof globalThis.Buffer === 'function') {
        return globalThis.Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
    }
    throw new Error('Base64 encoding is unavailable in this environment.');
}

export function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a Unicode-aware whole-term boundary RegExp for a single term or array of terms.
 * Returns a never-matching RegExp with the requested `flags` when no non-empty terms are supplied.
 */
export function wordBoundaryRegex(term, flags = 'giu', { boundary = '\\p{L}\\p{N}' } = {}) {
    const safeFlags = flags.includes('u') || flags.includes('v') ? flags : `${flags}u`;
    const terms = (Array.isArray(term) ? term : [term]).map(t => String(t ?? '')).filter(Boolean);
    if (!terms.length) return new RegExp('(?!)', safeFlags);
    const body = terms.length === 1 ? escapeRegex(terms[0]) : `(?:${terms.map(escapeRegex).join('|')})`;
    return new RegExp(`(?<![${boundary}])${body}(?![${boundary}])`, safeFlags);
}

/** Converts free text into a lowercase hyphenated ASCII identifier slug. */
export function slugifyId(text, { fallback = '', maxLen = 0 } = {}) {
    let slug = String(text ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    if (maxLen > 0) slug = slug.slice(0, maxLen).replace(/-+$/, '');
    return slug || fallback;
}

/** Extracts NFC-normalized, lowercased alphanumeric terms separated by single spaces. */
export function normalizeTerms(text) {
    return String(text || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Counts whitespace-delimited words in `text`. */
export function wordCount(text) {
    const trimmed = String(text || '').trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
}

/**
 * Combines multiple optional AbortSignals into a single signal without leaking listeners
 * when a later signal is already aborted.
 */
export function anySignal(signals) {
    const unique = [...new Set((signals || []).filter(Boolean))];
    if (!unique.length) return undefined;
    if (unique.length === 1) return unique[0];
    if (typeof AbortSignal?.any === 'function') return AbortSignal.any(unique);
    for (const s of unique) {
        if (s.aborted) {
            const ctrl = new AbortController();
            ctrl.abort(s.reason);
            return ctrl.signal;
        }
    }
    const ctrl = new AbortController();
    const onAbort = (ev) => {
        for (const s of unique) s.removeEventListener?.('abort', onAbort);
        const reason = ev?.target?.reason ?? unique.find(s => s.aborted)?.reason;
        if (!ctrl.signal.aborted) ctrl.abort(reason);
    };
    for (const s of unique) s.addEventListener?.('abort', onAbort, { once: true });
    return ctrl.signal;
}

function parseQuantifierAt(pattern, index) {
    const ch = pattern[index];
    if (ch === '*' || ch === '+') {
        const next = pattern[index + 1] === '?' ? index + 2 : index + 1;
        return { isQuantifier: true, repeatsMoreThanOnce: true, unboundedOrLarge: true, maxReps: Infinity, nextIndex: next };
    }
    if (ch === '?') {
        const next = pattern[index + 1] === '?' ? index + 2 : index + 1;
        return { isQuantifier: true, repeatsMoreThanOnce: false, unboundedOrLarge: false, maxReps: 1, nextIndex: next };
    }
    if (ch === '{') {
        const m = /^\{\s*(\d+)(?:\s*,\s*(\d*))?\s*\}/.exec(pattern.slice(index));
        if (m) {
            const min = Number(m[1]);
            const hasComma = m[0].includes(',');
            const max = hasComma ? (m[2] === '' ? Infinity : Number(m[2])) : min;
            let next = index + m[0].length;
            if (pattern[next] === '?') next++;
            return { isQuantifier: true, repeatsMoreThanOnce: max > 1, unboundedOrLarge: max > 8, maxReps: max, nextIndex: next };
        }
    }
    return { isQuantifier: false, repeatsMoreThanOnce: false, unboundedOrLarge: false, maxReps: 1, nextIndex: index };
}

/**
 * Structural ReDoS screen for user/pack regex patterns.
 * Rejects backreferences, excessive nesting/repeating quantifiers, excessive sequential optional/repeating
 * chains within a single branch, nested quantified groups at any depth (e.g. `(a+)+`, `((a+))+`, `(?:a+a+){8}`),
 * and unbounded/large quantified alternations (e.g. `(a|aa)+`), while permitting flat noun alternations
 * with plural `s?` suffixes and small bounded clauses like `(?:(?:dirty|old),?\s+){0,4}`.
 */
export function isUnsafeRegexPattern(pattern) {
    const newFrame = () => ({
        hasQuantifier: false,
        hasRepeatingQuant: false,
        hasNonSpaceRepQuant: false,
        hasNonSpaceAtom: false,
        hasAlternation: false,
        hasRepeatedGroup: false,
        branchOptQuants: 0,
        maxBranchOptQuants: 0,
        branchRepQuants: 0,
        maxBranchRepQuants: 0,
    });
    const stack = [newFrame()];
    let inClass = false;
    let repQuants = 0;
    let prevWasQuant = false;
    let prevWasSpaceEscape = false;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\') {
            if (i + 1 >= pattern.length) return true;
            const next = pattern[i + 1];
            if (!inClass && ((next >= '1' && next <= '9') || next === 'k')) return true;
            if (!inClass) {
                prevWasSpaceEscape = next === 's';
                if (next !== 's' && next !== 'b' && next !== 'B') stack[stack.length - 1].hasNonSpaceAtom = true;
            }
            i++;
            prevWasQuant = false;
            continue;
        }
        if (inClass) {
            if (ch === ']') {
                inClass = false;
                prevWasSpaceEscape = false;
                stack[stack.length - 1].hasNonSpaceAtom = true;
            }
            continue;
        }
        if (ch === '[') {
            inClass = true;
            prevWasQuant = false;
            prevWasSpaceEscape = false;
            continue;
        }
        if (ch === '(') {
            if (stack.length >= 9) return true;
            stack.push(newFrame());
            prevWasQuant = false;
            prevWasSpaceEscape = false;
            if (pattern[i + 1] === '?') {
                if (pattern[i + 2] === ':' || pattern[i + 2] === '=' || pattern[i + 2] === '!') {
                    i += 2;
                } else if (pattern[i + 2] === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
                    i += 3;
                } else if (pattern[i + 2] === '<') {
                    const end = pattern.indexOf('>', i + 3);
                    if (end < 0) return true;
                    i = end;
                }
            }
            continue;
        }
        if (ch === '|') {
            const top = stack[stack.length - 1];
            top.hasAlternation = true;
            if (top.branchOptQuants > top.maxBranchOptQuants) top.maxBranchOptQuants = top.branchOptQuants;
            top.branchOptQuants = 0;
            if (top.branchRepQuants > top.maxBranchRepQuants) top.maxBranchRepQuants = top.branchRepQuants;
            top.branchRepQuants = 0;
            prevWasQuant = false;
            continue;
        }
        if (ch === ')') {
            if (stack.length <= 1) return true;
            const group = stack.pop();
            const parent = stack[stack.length - 1];
            const groupOpts = Math.max(group.maxBranchOptQuants, group.branchOptQuants);
            const groupReps = Math.max(group.maxBranchRepQuants, group.branchRepQuants);
            const q = parseQuantifierAt(pattern, i + 1);
            if (q.isQuantifier) {
                if (q.repeatsMoreThanOnce) {
                    repQuants++;
                    if (repQuants > 16) return true;
                    parent.branchRepQuants += groupReps + 1;
                    if (parent.branchRepQuants > 5) return true;
                } else {
                    parent.branchOptQuants += groupOpts + 1;
                    if (parent.branchOptQuants > 12) return true;
                    parent.branchRepQuants += groupReps;
                    if (parent.branchRepQuants > 5) return true;
                }
                if (q.unboundedOrLarge && (group.hasQuantifier || group.hasAlternation)) return true;
                if (q.repeatsMoreThanOnce && group.hasRepeatedGroup) return true;
                if (q.repeatsMoreThanOnce && group.hasRepeatingQuant
                    && (groupReps >= 2 || (q.maxReps > 4 && (group.hasNonSpaceRepQuant || !group.hasNonSpaceAtom)))) {
                    return true;
                }
                i = q.nextIndex - 1;
                prevWasQuant = true;
            } else {
                parent.branchOptQuants += groupOpts;
                if (parent.branchOptQuants > 12) return true;
                parent.branchRepQuants += groupReps;
                if (parent.branchRepQuants > 5) return true;
                prevWasQuant = false;
            }
            prevWasSpaceEscape = false;
            if (group.hasQuantifier || q.isQuantifier) parent.hasQuantifier = true;
            if (group.hasRepeatingQuant || q.repeatsMoreThanOnce) parent.hasRepeatingQuant = true;
            if (group.hasNonSpaceRepQuant) parent.hasNonSpaceRepQuant = true;
            if (group.hasNonSpaceAtom) parent.hasNonSpaceAtom = true;
            if (group.hasAlternation) parent.hasAlternation = true;
            if (group.hasRepeatedGroup || q.repeatsMoreThanOnce) parent.hasRepeatedGroup = true;
            continue;
        }
        const q = parseQuantifierAt(pattern, i);
        if (q.isQuantifier) {
            if (prevWasQuant) return true;
            const top = stack[stack.length - 1];
            if (q.repeatsMoreThanOnce) {
                repQuants++;
                if (repQuants > 16) return true;
                top.branchRepQuants++;
                if (top.branchRepQuants > 5) return true;
                top.hasRepeatingQuant = true;
                if (!prevWasSpaceEscape) top.hasNonSpaceRepQuant = true;
            } else {
                top.branchOptQuants++;
                if (top.branchOptQuants > 12) return true;
            }
            top.hasQuantifier = true;
            i = q.nextIndex - 1;
            prevWasQuant = true;
            prevWasSpaceEscape = false;
            continue;
        }
        if (!/\s/.test(ch) && ch !== '^' && ch !== '$') stack[stack.length - 1].hasNonSpaceAtom = true;
        prevWasQuant = false;
        prevWasSpaceEscape = false;
    }
    return inClass || stack.length !== 1;
}

/**
 * Compiles a user- or pack-supplied regex with length and structural ReDoS guards.
 * Returns `null` when invalid, over `maxLen`, or containing catastrophic backtracking shapes.
 */
export function compileSafeUserRegex(pattern, flags = 'i', maxLen = 400) {
    if (typeof pattern !== 'string' || !pattern || pattern.length > maxLen) return null;
    if (isUnsafeRegexPattern(pattern)) return null;
    try {
        return new RegExp(pattern, flags);
    } catch {
        return null;
    }
}

export function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
}

/**
 * True when the player's turn summarizes speech, an explanation, or a conversation they want
 * the narrator to actually play out in quoted dialogue (e.g. "I tell the guards about the map",
 * "we talk about the day", "I explain to Mira that...", "Mira and I have a conversation").
 * False when the player already supplied direct quoted speech ("...") or wrote no speech verb.
 */
export function wantsPlayerSpeech(playerText) {
    const t = String(playerText || '').trim();
    if (!t || /["“][^"”]+["”]/.test(t)) return false;
    const body = t.replace(/^>\s*/, '');
    // The speaker must be the player. A player pronoun elsewhere ("I listen
    // while she explains", "he asks you") never grants the narrator a line.
    const subject = /\b(?:i|we|you)(?:['’](?:m|re|ve|ll|d))?\s+(?:(?:both|just|then|also|each|\w+ly|try to|begin to|start to)\s+){0,3}/gi;
    const speech = /^(?:tell|told|explain|explained|talk|talked|speak|spoke|chat|chatted|discuss|discussed|converse|answer|answered|reply|replied|ask|asked|warn|warned|instruct|instructed|order|ordered|scold|scolded|praise|praised|reassure|reassured|promise|promised|inform|informed|describe|described|remind|reminded|admit|admitted|confess|confessed|lecture|lectured|tease|teased|joke|joked|say|said|telling|explaining|talking|speaking|chatting|discussing|conversing|answering|replying|asking|warning)\b/i;
    const conversation = /^(?:(?:have|had|start|begin)\s+(?:an?\s+)?(?:\w+\s+){0,2}(?:conversation|chat|talk)|(?:am|are|was|were)\s+(?:talking|speaking|chatting|discussing|asking|telling|answering|explaining))\b/i;
    for (const match of body.matchAll(subject)) {
        const clause = body.slice(match.index + match[0].length);
        if (!speech.test(clause) && !conversation.test(clause)) continue;
        if (/^\w+(?:\s+(?:him|her|them|me|us|you|[A-Z][\w’'-]*))?\s+(?:nothing|nobody|no one|no more|no words?|not a word)\b/i.test(clause)) continue;
        return true;
    }
    return false;
}

export function replyShape(playerText) {
    const t = String(playerText || '').trim();
    if (!t.startsWith('>')) return 'normal';
    const body = t.replace(/^>\s*/, '');
    // Short, but asking for a story or an explanation: that deserves a full turn
    const wantsTelling = (x, who = 'me|us') => new RegExp(`\\b(tell (${who})|explain|describe|what happened|the story|the legend|the history|teach (${who})|show (${who})|everything|(talk|walk) (${who}) through|fill (${who}) in|brief (${who})|go over|in detail)\\b`, 'i').test(x);
    // > You say "What is your name?" / > You say flirtatiously, "..." (whole turn is one spoken line)
    const parsedSay = parseSayLine(t);
    if (parsedSay) return wordCount(parsedSay.text) <= 20 && !wantsTelling(parsedSay.text) ? 'brief' : 'normal';
    const speech = body.match(/^You\s+(?:say|ask|reply|answer|whisper|mutter|call(?:\s+out)?|shout|yell)\b[^"“]*["“]([^"”]*)["”][.!?]?$/i);
    if (speech) return wordCount(speech[1]) <= 20 && !wantsTelling(speech[1]) ? 'brief' : 'normal';
    // > You ask Marrow where he is taking you.
    if (/^You\s+ask\b/i.test(body) && wordCount(body) <= 16 && !wantsTelling(body, 'me|us|you')) return 'brief';
    return 'normal';
}

const DIALOGUE_TAG_VERB = /^\s+(?:say|says|said|ask|asks|asked|reply|replies|replied|answer|answers|answered|whisper|whispers|whispered|mutter|mutters|muttered|mumble|mumbles|mumbled|shout|shouts|shouted|yell|yells|yelled|scream|screams|screamed|call|calls|called|cry|cries|cried|snap|snaps|snapped|warn|warns|warned|add|adds|added|insist|insists|insisted|continue|continues|continued|demand|demands|demanded|tell|tells|told|murmur|murmurs|murmured|sigh|sighs|sighed|laugh|laughs|laughed|hiss|hisses|hissed|groan|groans|groaned|gasp|gasps|gasped|exclaim|exclaims|exclaimed)\b/i;

export function toSecondPerson(text) {
    const parts = text.split(/("[^"]*"|“[^”]*”)/g);
    return parts.map((part, index) => {
        if (index % 2 === 1) return part; // quoted speech
        const prevQuote = index > 0 ? parts[index - 1] : '';
        const prevEndedSentence = /[.!?…]["”]$/.test(prevQuote);
        let out = part;
        for (const [pattern, replacement] of FIRST_TO_SECOND) {
            out = out.replace(pattern, (match, ...args) => {
                const offset = args[args.length - 2];
                const whole = args[args.length - 1];
                const expanded = replacement.replace(/\$1/g, () => (typeof args[0] === 'string' ? args[0] : ''));
                if (match.length > 1 && /^[A-Z\s'’]+$/.test(match)) return expanded.toUpperCase();
                const before = whole.slice(0, offset);
                const after = whole.slice(offset + match.length);
                const afterQuoteNewSentence = prevEndedSentence && /^\s*$/.test(before) && !DIALOGUE_TAG_VERB.test(after);
                const atStart = (index === 0 && offset === 0) || /(?:[.!?…]\s+|\n\s*)$/.test(before) || afterQuoteNewSentence;
                if (atStart && /^[A-Z]/.test(match)) return capitalize(expanded);
                return expanded;
            });
        }
        return out;
    }).join('');
}

const ABBREV_DOT_RE = new RegExp(`(?:^|[\\s("“‘])(?:${TITLE_ABBREV_SRC}|Mt|No|Vol|Fig|vs|etc|e\\.g|i\\.e|[A-Z](?:\\.[A-Z])*)\\.$`, 'i');

function closeOpenQuote(text) {
    // Only when the last quote mark opens speech (after a space or line start), so a quote that
    // runs on into the next paragraph by convention isn't "fixed"
    const lastStraight = text.lastIndexOf('"');
    if (lastStraight >= 0 && (text.match(/"/g) || []).length % 2 === 1 && /(^|[\s(—–-])$/.test(text.slice(0, lastStraight))) return `${text}"`;
    return text.lastIndexOf("“") > text.lastIndexOf("”") ? `${text}”` : text;
}

export function trimToLastSentence(raw) {
    const text = String(raw ?? '').replace(/\s+$/, '');
    if (!text) return '';
    if ((/[.!?…][\]"”’'*)_~]*$/.test(text) && !ABBREV_DOT_RE.test(text)) || /[—–-]["”’']$/.test(text)) return closeOpenQuote(text);
    let end = -1;
    for (const match of text.matchAll(/[.!?…]+[\]"”’'*)_~]*(?=\s|$)/g)) {
        const candEnd = match.index + match[0].length;
        if (match[0] === '.' && /\d$/.test(text.slice(0, match.index)) && /^\d/.test(text.slice(candEnd))) continue;
        if (match[0] === '.' && ABBREV_DOT_RE.test(text.slice(0, candEnd))) continue;
        end = candEnd;
    }
    if (end <= 0) return '';
    return closeOpenQuote(text.slice(0, end).replace(/\s+$/, ''));
}

function ensureEndPunctuation(text) {
    return /[.!?…"'”’)\]*_~—–-]$/.test(text) ? text : `${text}.`;
}

export function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

const PROPER_NOUN_MID_RE = new RegExp(`(?<=(?:[^.!?…"“”'’:\\s]|[,—–-]["”'’]|\\b(?:${TITLE_ABBREV_SRC})\\.)\\s+)([A-Z][A-Za-z’'-]*[A-Za-z])`, 'g');

export function properNouns(text) {
    const found = new Map(); // position → word, so a word matched by both rules counts once
    const str = String(text || '');
    for (const match of str.matchAll(PROPER_NOUN_MID_RE)) found.set(match.index, match[1].replace(/[’']s$/, ''));
    for (const match of str.matchAll(/(?<![A-Za-z’'-])([A-Z]{3,})(?:[’']s)?(?![A-Za-z’'-]|!)/g)) if (!found.has(match.index)) found.set(match.index, match[1]);
    return [...found.values()];
}

export function storyNameStats(messages) {
    const spellings = new Map();
    const lowerSeen = new Set();
    for (const message of (messages || []).slice(-80)) {
        const text = String(message?.mes || '');
        for (const word of properNouns(text)) {
            const key = word.replace(/’/g, "'").toLowerCase();
            const counts = spellings.get(key) || new Map();
            counts.set(word, (counts.get(word) || 0) + 1);
            spellings.set(key, counts);
        }
        if (message?.is_user) continue;
        for (const match of text.matchAll(/(?<![A-Za-z’'-])[a-z][a-z’'-]*[a-z](?![A-Za-z’'-])/g)) lowerSeen.add(match[0].replace(/[’']s$/, '').replace(/’/g, "'"));
    }
    const stats = [];
    for (const [key, counts] of spellings) {
        if (key.length < 3 || lowerSeen.has(key) || NOT_NAMES_ALONE.has(key) || NAME_STOPWORDS_LOWER.has(key)) continue;
        const sorted = [...counts].sort((a, b) => b[1] - a[1]);
        stats.push([key, { spelling: sorted[0][0], count: sorted.reduce((sum, [, c]) => sum + c, 0) }]);
    }
    return new Map(stats.sort((a, b) => b[1].count - a[1].count));
}

function storyNameSpellings(messages) {
    return new Map([...storyNameStats(messages)].map(([key, stat]) => [key, stat.spelling]));
}

function asksQuestion(speech) {
    const full = String(speech || '').trim();
    const sentences = full.split(/(?<=[.!?…])\s+/).filter(Boolean);
    const text = sentences.at(-1) || full;
    if (/,\s*(right|isn['’]t it|aren['’]t you|don['’]t you|won['’]t you|didn['’]t you|okay|ok|yeah)$/i.test(text)) return true;
    const clauses = [text, text.replace(/^[^,]{1,30},\s*/, '')];
    return clauses.some((clause) => {
        if (QUESTION_WORD.test(clause)) return true;
        const match = clause.match(QUESTION_AUX);
        if (!match) return false;
        const aux = match[1].toLowerCase();
        const next = match[2];
        const lower = next.toLowerCase();
        // "Don't move", "Won't happen again": only a question with a subject ("Don't you see")
        if (/n['’]t$/.test(aux)) return ['you', 'i', 'we', 'they', 'he', 'she', 'it', 'there', 'that', 'this'].includes(lower);
        // "Do it", "Have a seat": orders; "Do you…", "Have you…", "Do Mira and Rowan…": questions
        if (aux === 'do' || aux === 'have') return !IMPERATIVE_OBJECTS.has(lower) && (QUESTION_SUBJECTS.has(lower) || /^[A-Z]/.test(next));
        if (aux === 'may' && /^\d/.test(next)) return false; // "May 5th is tomorrow"
        if (/^(will|can) do$/i.test(clause.replace(/[.!]+$/, ''))) return false; // "Will do"
        return true; // "Is Mira okay", "Can we go", "Did it work"
    });
}

export function classifyMessage(message) {
    if (!message) return '';
    if (message.is_system) return 'system';
    if (message.is_user) {
        const text = String(message.mes || '').trim();
        // "[Direction: …]" (Direct mode) and the older "[Story Event: …]" are notes to the narrator
        if (/^\[(direction|story event)\s*:/i.test(text)) return 'direction';
        // "> You open the door." or the older "*Name does something*" style
        return text.startsWith('>') || /^\*[^*]+\*$/.test(text) ? 'action' : 'story';
    }
    return 'narration';
}

export function mergeBreakers(raw, extra, max = NAME_BREAKERS_MAX) {
    const asText = typeof raw === 'string';
    let list;
    try {
        list = asText ? JSON.parse(raw) : (Array.isArray(raw) ? [...raw] : []);
    } catch {
        return raw;
    }
    if (!Array.isArray(list)) return raw;
    for (const piece of extra || []) {
        if (list.length >= max) break;
        if (typeof piece === 'string' && piece && !list.includes(piece)) list.push(piece);
    }
    return asText ? JSON.stringify(list) : list;
}

export function overusedPhrases(passages, { names = [], max = 6, minPassages = 3, ticShare = 0.4 } = {}) {
    const nameSet = new Set(names.flatMap(n => String(n).toLowerCase().split(/\s+/)).filter(Boolean));
    // Words written with a capital in mid-sentence are names (proper nouns), whatever cards exist
    for (const text of passages) {
        for (const name of properNouns(text)) {
            const word = name.replace(/’/g, "'").toLowerCase();
            if (!FRESH_STOP.has(word)) nameSet.add(word);
        }
    }
    const isName = (w) => nameSet.has(w) || nameSet.has(w.replace(/'s$/, ''));
    const phraseHits = new Map();
    const ticHits = new Map();
    for (const text of passages) {
        const toks = freshWords(text);
        const seen = new Set();
        const seenTic = new Set();
        for (let n = 2; n <= 4; n++) {
            for (let i = 0; i + n <= toks.length; i++) {
                const gram = toks.slice(i, i + n);
                if (FRESH_STOP.has(gram[0]) || FRESH_STOP.has(gram[n - 1])) continue;
                const content = gram.filter(w => !FRESH_STOP.has(w));
                if (content.length < 2 || gram.some(isName)) continue;
                seen.add(gram.join(' '));
            }
        }
        for (const w of toks) {
            if (FRESH_STOP.has(w) || isName(w) || w.length < 4) continue;
            const f = freshFamily(w);
            if (isTicFamily(f)) seenTic.add(f);
        }
        for (const g of seen) phraseHits.set(g, (phraseHits.get(g) || 0) + 1);
        for (const f of seenTic) ticHits.set(f, (ticHits.get(f) || 0) + 1);
    }
    // Phrases in several passages; drop a phrase if a longer one with the same count covers it
    let phrases = [...phraseHits].filter(([, c]) => c >= minPassages).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
    phrases = phrases.filter(([g, c]) => !phrases.some(([h, d]) => h !== g && h.includes(g) && d >= c));
    // Tic families present in many passages, shown as the most common spelling
    const ticMin = Math.max(minPassages, Math.ceil(passages.length * ticShare));
    const spelled = new Map();
    for (const text of passages) for (const w of freshWords(text)) { const f = freshFamily(w); if (ticHits.has(f)) spelled.set(f, spelled.get(f) || w); }
    const tics = [...ticHits].filter(([, c]) => c >= ticMin).sort((a, b) => b[1] - a[1]).map(([f, c]) => [spelled.get(f) || f, c]);
    const out = [];
    for (const [text, count] of [...tics, ...phrases].sort((a, b) => b[1] - a[1])) {
        if (out.some(o => o.text.includes(text) || text.includes(o.text))) continue;
        out.push({ text, count });
        if (out.length >= max) break;
    }
    return out;
}

export function stripPairedQuotes(s) {
    let out = String(s || '').trim();
    while ((out.startsWith('"') && out.endsWith('"') && out.length >= 2)
        || (out.startsWith('“') && out.endsWith('”') && out.length >= 2)
        || (out.startsWith('\'') && out.endsWith('\'') && out.length >= 2)
        || (out.startsWith('‘') && out.endsWith('’') && out.length >= 2)) {
        out = out.slice(1, -1).trim();
    }
    return out;
}

export const SENTENCE_ABBREV_RE = new RegExp(`(?:\\b(?:${TITLE_ABBREV_SRC}|Sir|etc|vs|e\\.g|i\\.e)|\\b\\p{Lu}|\\.)$`, 'u');
const SENTENCE_END_RE = /[.!?…]+["”’'*)\]_~]*(?=\s|$)/g;

/**
 * Returns character end-offsets of complete sentences within `text`,
 * skipping leading ellipses ("...he whispered."), decimals ("3.5"),
 * and known abbreviations/initials ("Dr.", "U.S.S.").
 */
export function findSentenceBreaks(text, { prefix = '', complete = true } = {}) {
    const src = String(text || '');
    const breaks = [];
    for (const match of src.matchAll(SENTENCE_END_RE)) {
        const end = match.index + match[0].length;
        const fullBefore = prefix + src.slice(0, end);
        if (!/[\p{L}\p{N}]/u.test(fullBefore)) continue;
        if (match[0] === '.') {
            if (/\d\.$/.test(fullBefore) && /^\d/.test(src.slice(end))) continue;
            if (ABBREV_DOT_RE.test(fullBefore)) continue;
        }
        if (!complete && end === src.length) continue;
        breaks.push(end);
    }
    return breaks;
}

/**
 * Separates reasoning blocks (Gemma 4 `<|channel>thought...<channel|>`, `<think>...</think>`,
 * `<|thought|>...<|thought|>`, `<thought>...</thought>`, `<reasoning>...</reasoning>`,
 * and Mistral `[THINK]...[/THINK]`) from story/helper text, returning `{ text, reasoning, inThought }`.
 */
export function splitReasoning(raw) {
    let text = String(raw || '');
    const thoughts = [];
    let inThought = false;
    const capture = (_m, inner) => {
        if (inner && inner.trim()) thoughts.push(inner.trim());
        return '';
    };

    // 1. Completed Gemma 4 <|channel>thought...<channel|> blocks first (so mentions of <think> inside them don't truncate story text)
    text = text.replace(/<\|channel>thought([\s\S]*?)<channel\|>\s*/gi, capture);
    // 1b. Stray closing <channel|> (when prompt prefilled <|channel>thought)
    if (!/<\|channel>thought/i.test(text) && /<channel\|>/i.test(text)) {
        const closeIdx = text.search(/<channel\|>/i);
        const leading = text.slice(0, closeIdx).trim();
        if (leading) thoughts.push(leading);
        text = text.slice(closeIdx + 10).replace(/^\s+/, '');
    }
    // 2. Completed <think>...</think> blocks (innermost-first so nested tags never leak)
    const nestedThinkRe = /<think>((?:(?!<think>)[\s\S])*?)<\/think>\s*/gi;
    while (nestedThinkRe.test(text)) {
        nestedThinkRe.lastIndex = 0;
        text = text.replace(nestedThinkRe, capture);
    }
    // 2b. Stray closing </think> (when prompt prefilled an opening <think>)
    if (!/<think>/i.test(text) && /<\/think>/i.test(text)) {
        const closeIdx = text.search(/<\/think>/i);
        const leading = text.slice(0, closeIdx).trim();
        if (leading) thoughts.push(leading);
        text = text.slice(closeIdx + 8).replace(/^\s+/, '');
    }
    // 2c. Additional completed reasoning tag formats used by open reasoning models
    text = text.replace(/<\|thought\|>([\s\S]*?)<\|thought\|>\s*/gi, capture);
    text = text.replace(/<thought>([\s\S]*?)<\/thought>\s*/gi, capture);
    text = text.replace(/<reasoning>([\s\S]*?)<\/reasoning>\s*/gi, capture);
    text = text.replace(/\[THINK\]([\s\S]*?)\[\/THINK\]\s*/gi, capture);

    // 3. Unclosed reasoning blocks while streaming or truncated
    const openPatterns = [
        { re: /<think>/i, len: 7 },
        { re: /<\|channel>thought/i, len: 17 },
        { re: /<\|thought\|>/i, len: 11 },
        { re: /<thought>/i, len: 9 },
        { re: /<reasoning>/i, len: 11 },
        { re: /\[THINK\]/i, len: 7 },
    ];
    let firstOpen = -1;
    let firstLen = 0;
    for (const p of openPatterns) {
        const idx = text.search(p.re);
        if (idx >= 0 && (firstOpen < 0 || idx < firstOpen)) {
            firstOpen = idx;
            firstLen = p.len;
        }
    }
    if (firstOpen >= 0) {
        thoughts.push(text.slice(firstOpen + firstLen).trim());
        text = text.slice(0, firstOpen);
        inThought = true;
    }

    return { text, reasoning: thoughts.join('\n').trim(), inThought };
}

/** Strips both Qwen `<think>` and Gemma 4 `<|channel>thought` reasoning blocks cleanly. */
export function stripThinkingTags(raw) {
    return splitReasoning(raw).text;
}

/** Strips reasoning blocks AND leading/trailing markdown code fences cleanly. */
export function stripFencedOutput(raw) {
    return stripThinkingTags(raw)
        .replace(/^\s*```[^\n]*\n?|\n?```\s*$/g, '')
        .trim();
}

export function parseIdeas(text) {
    return stripThinkingTags(text)
        .split('\n')
        .map(line => stripPairedQuotes(line
            .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '')
            .replace(/^\s*>\s*/, '')
            .replace(/^\s*you\s+/i, '')
            .replace(/^[*_]+|[*_]+$/g, '')
            .trim())
            .replace(/\.$/, '')
            .trim())
        .filter(line => line.length >= 3 && line.length <= 90 && !/^(here|sure|ideas?|options?)\b/i.test(line))
        .map(line => line.charAt(0).toUpperCase() + line.slice(1))
        .filter((line, i, all) => all.indexOf(line) === i)
        .slice(0, 3);
}

export function storyToText(messages, title) {
    const parts = [];
    for (const message of messages) {
        if (!message || message.is_system) continue;
        const kind = classifyMessage(message);
        if (kind === 'direction') {
            const skip = String(message.mes || '').match(/^\s*\[\s*(?:Direction|Story Event)\s*:\s*Skip (?:ahead(?:\s+to)?|forward)\s*:?\s*(.+?)(?:\. Bridge the time in a sentence or two, then show the new scene\.|\.?\s*\]|\.?\s*$)/i);
            if (skip) parts.push(`--- ${skip[1].charAt(0).toUpperCase()}${skip[1].slice(1)}... ---`);
            continue;
        }
        let text = stripThinkingTags(message.mes).trim();
        if (!text) continue;
        if (kind === 'action' && /^\*[^*]+\*$/.test(text)) text = `> ${text.slice(1, -1).trim()}`;
        text = text
            .replace(/\*\*([^*\n]+)\*\*/g, '$1')
            .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, '$1$2')
            .replace(/(^|\W)_([^_\n]+)_(?!\w)/g, '$1$2')
            .replace(/^>\s*/gm, '> ');
        parts.push(text);
    }
    const heading = String(title || 'Story').trim();
    return `${heading}\n${'='.repeat(Math.min(Math.max(heading.length, 3), 18))}\n\n${parts.join('\n\n')}\n`;
}

export function defaultTriggers(name) {
    const words = name.split(/\s+/).filter(w => w.length > 2 && !/^(the|of|and)$/i.test(w));
    return [...new Set([name, ...(words.length > 1 ? [words[0]] : [])])].join(', ');
}

export function parseCardDraft(text) {
    const out = { card: '', talk: '', looks: '' };
    const label = /^\s*\**\s*(card|talk|looks)\s*\**\s*:\s*\**\s*/i;
    let current = null;
    // The model sometimes runs the parts together: "…a secret. Talk: low, gravelly. Looks: tall man…"
    const lines = String(text || '').replace(/([.!?])\s+(\*{0,2}(?:Talk|Looks)\*{0,2}\s*:)/g, '$1\n$2');
    for (const line of lines.split('\n')) {
        const m = line.match(label);
        if (m) {
            current = m[1].toLowerCase();
            out[current] = line.replace(label, '').trim();
        } else if (current && line.trim()) {
            out[current] = `${out[current]} ${line.trim()}`.trim();
        }
    }
    if (!out.card && !out.talk && !out.looks) out.card = String(text || '').trim();
    return out;
}


function isKnownName(word, messages = []) {
    if (!word || !Array.isArray(messages) || !messages.length) return false;
    const escaped = escapeRegex(word);
    const pattern = new RegExp(`[a-z,;:\\-—]\\s+${escaped}\\b`);
    for (let i = messages.length - 1, seen = 0; i >= 0 && seen < 80; i--, seen++) {
        if (pattern.test(String(messages[i]?.mes || ''))) return true;
    }
    return false;
}

let nameSpellingCache = { key: '', names: new Map() };
export function clearNameSpellingCache() {
    nameSpellingCache = { key: '', names: new Map() };
}
export function fixNameCase(text, messages = null, liveChat = []) {
    let names;
    if (messages) {
        names = storyNameSpellings(messages);
    } else {
        const last = liveChat[liveChat.length - 1];
        const key = `${liveChat.length}|${String(last?.mes || '').length}`;
        if (nameSpellingCache.key !== key) nameSpellingCache = { key, names: storyNameSpellings(liveChat) };
        names = nameSpellingCache.names;
    }
    if (!names.size) return text;
    return String(text).replace(/(?<![A-Za-z’'-])[a-z][a-z’'-]*[a-z](?![A-Za-z’'-])/g, (word) => {
        const possessive = word.match(/[’']s$/)?.[0] || '';
        const base = possessive ? word.slice(0, -possessive.length) : word;
        const name = names.get(base.replace(/’/g, "'"));
        return name ? name + possessive : word;
    });
}

// Keep a Talk cue in the turn itself, so a Retry can replay it and a later
// Continue has no standing permission to speak for the player.
export const TALK_LEAD = 'Write both sides of this conversation for a few exchanges, then pause. ';

function isBalancedCurly(s) {
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        if (s[i] === '“') depth++;
        else if (s[i] === '”') {
            depth--;
            if (depth < 0) return false;
        }
    }
    return depth === 0;
}

function isPureSayBody(body) {
    if (typeof body !== 'string' || !body.length) return false;
    if (!body.includes('"')) return true;
    let innerOpen = false;
    for (let i = 0; i < body.length; i++) {
        if (body[i] !== '"') continue;
        const prev = i > 0 ? body[i - 1] : '';
        const next = i + 1 < body.length ? body[i + 1] : '';
        if (!innerOpen) {
            const canOpen = (!prev || /[\s(\[{—–:-]/.test(prev)) && Boolean(next) && !/\s/.test(next);
            if (!canOpen) return false;
            innerOpen = true;
        } else {
            const canClose = !next || /[\s.,!?;:)\]}—–-]/.test(next);
            if (!canClose) return false;
            innerOpen = false;
        }
    }
    return !innerOpen;
}

export function sayLeadFor(tone = '') {
    return SAY_TONE_BY_KEY.get(tone)?.lead || 'say';
}

export function parseSayLine(mes) {
    const s = String(mes ?? '').trim();
    if (!s.startsWith('> You ') || !s.endsWith('"') || /[\r\n]/.test(s)) return null;
    const open = s.indexOf(' "', 6);
    if (open < 6 || open >= s.length - 2) return null;
    const lead = s.slice(6, open);
    const tone = SAY_LEAD_TO_KEY.get(lead);
    if (tone === undefined) return null;
    const text = s.slice(open + 2, -1);
    if (!isPureSayBody(text)) return null;
    return { text, tone };
}

export function matchSayLine(mes) {
    return parseSayLine(mes)?.text ?? null;
}

export function isSayLine(message) {
    return !!message?.is_user && !message.is_system && matchSayLine(message.mes) !== null;
}

const FRONTED_PREPS_SRC = 'without|with|in|into|on|onto|at|by|from|under|over|behind|beside|between|beyond|inside|outside|through|across|along|around|against|amid|among|upon|beneath|within|despite|during|near';
const FRONTED_ADVERBS_SRC = 'maybe|perhaps|then|now|first|next|finally|instead|otherwise|meanwhile|together|still';
const HONORIFIC_PREFIX_SRC = `(?:(?:${HONORIFIC_TITLES_SRC})\\.\\s+)?`;

const PLAYER_DIRECT_LEAD_RE = /^(?:you|you['’](?:re|ve|ll|d)|your|yours|we|we['’](?:re|ve|ll|d)|our|ours|let['’]s|i|i['’](?:m|ve|ll|d)|my|mine)\b/i;
const PLAYER_SUBORDINATE_OPENER_RE = /^(?:if|when|while|before|after|unless|although|though|since|once|because|as|until|whenever|wherever)\b/i;
const PLAYER_AUX_QUESTION_RE = new RegExp(`^(?:${AUX_VERBS_SRC})\\s+(?:i|we|you)\\b`, 'i');
const FRONTED_PREP_CLAUSE_RE = new RegExp(`^(?:${FRONTED_PREPS_SRC}|towards?|for|to|out\\s+of|on\\s+top\\s+of)\\b[^.!?;\\n,]{0,100}`, 'i');
const FRONTED_ADVERB_CLAUSE_RE = new RegExp(`^(?:[a-z]{2,}ly|${FRONTED_ADVERBS_SRC}|soon|later|tonight|tomorrow|here|there|alone|breathless|silent)\\b`, 'i');
const FRONTED_PARTICIPLE_CLAUSE_RE = /^(?:[a-z]{2,}(?:ing|ed)\b[^.!?;\n,]{0,90}|(?:(?:my|his|her|their|our|the)\s+)?[a-z'’-]+\s+(?:[a-z]{2,}(?:ing|ed)|drawn|clenched|wide|shut|closed|tight|raised|lowered|bowed|bent|poised|ready|set)\b[^.!?;\n,]{0,50})/i;
const PLAYER_COMMA_MODIFIER_RE = new RegExp(
    `(?:${FRONTED_PREP_CLAUSE_RE.source}|${FRONTED_ADVERB_CLAUSE_RE.source}|${FRONTED_PARTICIPLE_CLAUSE_RE.source}),\\s*(?:i|we|you)(?:['’](?:m|re|ve|ll|d))?\\b`,
    'i',
);
const PLAYER_PREP_POSSESSIVE_RE = new RegExp(`^(?:(?:${FRONTED_PREPS_SRC})\\b[^.!?;\\n,]{0,100}|[a-z]+ly),\\s*(?:my|your|our)\\b`, 'i');
const PLAYER_ADVERB_OPENER_RE = new RegExp(`^(?:[a-z]+ly|${FRONTED_ADVERBS_SRC})\\s+(?:i|we|you)(?:['’](?:m|re|ve|ll|d))?\\b`, 'i');
const PLAYER_COMPOUND_SUBJECT_RE = new RegExp(
    `^(?:(?:(?:[Tt]he|[Aa]n?|[Mm]y|[Yy]our|[Hh]is|[Hh]er|[Oo]ur|[Tt]heir)\\s+[a-zA-Z][\\w’'-]*(?:\\s+[a-zA-Z][\\w’'-]*)?)|(?:${HONORIFIC_PREFIX_SRC}[A-Z][\\w’'-]*(?:(?:\\s+|,\\s*)(?:and\\s+)?${HONORIFIC_PREFIX_SRC}[A-Z][\\w’'-]*){0,4})),?\\s+and\\s+(?:I|[Ww]e|[Yy]ou)\\b`,
);

function hasMainClausePlayerSubject(rawText) {
    if (PLAYER_DIRECT_LEAD_RE.test(rawText) || PLAYER_SUBORDINATE_OPENER_RE.test(rawText) || PLAYER_AUX_QUESTION_RE.test(rawText)) {
        return true;
    }
    // Mask quoted dialogue so pronouns inside speech ('say "I refuse"') never count as main-clause subjects.
    const unquoted = rawText.replace(/"[^"]*"|“[^”]*”/g, '""');
    if (/^\s*""\s*(?:i|we|you)\b/i.test(unquoted)) return true;
    return PLAYER_COMMA_MODIFIER_RE.test(unquoted)
        || PLAYER_PREP_POSSESSIVE_RE.test(unquoted)
        || PLAYER_ADVERB_OPENER_RE.test(unquoted)
        || PLAYER_COMPOUND_SUBJECT_RE.test(unquoted);
}

export function formatInput(raw, mode, liveChat = [], { tone = '' } = {}) {
    let text = String(raw ?? '').trim();
    if (!text) return { text, kind: 'story' };
    if (mode === 'story') return { text, kind: 'story' };
    if (mode === 'direct') {
        const direction = text.replace(/^\[\s*(direction|story event)\s*:\s*/i, '').replace(/^\[|\]$/g, '').trim();
        return { text: direction ? `[Direction: ${direction}]` : '', kind: 'direction' };
    }
    if (text.startsWith('>')) return { text: text.slice(1).trim() ? text : '', kind: 'action' };
    text = fixNameCase(text, null, liveChat);
    if (mode === 'say') {
        let speech = text.replace(/^(you\s+say|say|i\s+say)\s*[:,]?\s*/i, '').trim();
        while (speech.length >= 2 && (
            (speech.startsWith('"') && speech.endsWith('"') && (!speech.slice(1, -1).trim() || isPureSayBody(speech.slice(1, -1))))
            || (speech.startsWith('“') && speech.endsWith('”') && isBalancedCurly(speech.slice(1, -1)))
        )) {
            speech = speech.slice(1, -1).trim();
        }
        if (!/[^"“”\s]/.test(speech)) return { text: '', kind: 'action' };
        speech = capitalize(speech);
        const toneSpec = SAY_TONE_BY_KEY.get(tone) || null;
        if (!/[.!?…,~—–-]["”’']*$/.test(speech)) {
            speech += asksQuestion(speech) ? '?' : (toneSpec?.exclaim ? '!' : '.');
        }
        const lead = toneSpec ? toneSpec.lead : 'say';
        return { text: `> You ${lead} "${speech}"`, kind: 'action' };
    }
    let body;
    if (hasMainClausePlayerSubject(text)) {
        body = capitalize(toSecondPerson(text));
    } else {
        const firstWord = text.match(/^[A-Z][a-z'’-]+/)?.[0];
        if (firstWord && !/^I\b/.test(text) && !isKnownName(firstWord, liveChat)) {
            text = text.charAt(0).toLowerCase() + text.slice(1);
        }
        body = toSecondPerson(text);
        if (!PLAYER_DIRECT_LEAD_RE.test(body)) body = `you ${body}`;
        body = capitalize(body);
    }
    return { text: `> ${ensureEndPunctuation(body)}`, kind: 'action' };
}
