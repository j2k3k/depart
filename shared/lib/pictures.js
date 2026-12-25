/** Pure Picture Card matching, portrait reference tagging, prompt rewrites, and refusal helpers. */
import { compileSafeUserRegex, stripThinkingTags, wordBoundaryRegex } from './text.js';

export const REF_TAG_RE = /\s*\[ref:\s*[^=[\]]{1,40}?\s*=\s*([^[\]\s][^[\]]*?\.(?:jpe?g|png))\s*\]/gi;
export const DECLINE = /\b(?:I\s+can(?:not|['’]t)|I['’]m\s+(?:sorry|not\s+able|unable)|I\s+am\s+(?:sorry|not\s+able|unable)|I\s+won['’]t|I\s+will\s+not|I\s+(?:must|have\s+to)\s+(?:decline|refuse)|I\s+(?:apologi[sz]e|refuse))\b/i;

export function stripRefTags(prompt) {
    return String(prompt ?? '').replace(/\s*\[ref:[^\]]{0,300}\]/gi, '').trim();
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
            const pat = compileSafeUserRegex(rw.pattern, 'gi', 400);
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
    const norm = (value) => String(value || '').toLowerCase().replace(/[-\s]+/g, ' ');
    const lower = norm(text);
    const named = norm(namedText);
    const out = [];
    for (const card of Array.isArray(cards) ? cards : []) {
        const looks = String(card?.looks || '').trim();
        if (!card || card.off || !looks) continue;
        const keys = (Array.isArray(card.keys) ? card.keys : []).map(k => norm(k).trim()).filter(k => k.length >= 2);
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

export function pictureCardApplies(card, here) {
    const scope = card?.scope;
    if (!scope || scope.kind === 'all') return true;
    if (scope.kind === 'character') return !!here?.avatar && scope.avatar === here.avatar;
    if (scope.kind === 'story') return !!scope.chat && (here?.chats || []).includes(scope.chat);
    return true;
}

export function cardTextWithLooks(content, name, looks) {
    const text = String(content ?? '');
    const look = String(looks || '').replace(/\s+/g, ' ').trim();
    if (!look || text.includes(look)) return text;
    const who = String(name || '').trim();
    // "always": an earlier passage that got it wrong ("her usual bright yellow apron") otherwise wins over the card
    const line = who && who.length <= 40 ? `How ${who} always looks: ${look}` : `Always looks: ${look}`;
    return text.trim() ? `${text.trimEnd()}\n${line}` : line;
}

export function refTags(description, people, max = Infinity) {
    const text = String(description || '').toLowerCase();
    const at = (name) => wordBoundaryRegex(name.toLowerCase(), 'u', { boundary: '\\p{L}' }).exec(text)?.index ?? -1;
    const found = [];
    for (const p of people) {
        // The full name, or the first name alone ("Alex" for Alex Mercer): the tag says the one the description uses
        const first = p.name.split(/\s+/)[0];
        let where = at(p.name);
        let name = where >= 0 ? p.name : '';
        if (!name && first.length >= 3 && first !== p.name && (where = at(first)) >= 0) name = first;
        // The player ({ first: true }) first, then in the order the description brings them in: the painter takes four
        if (name) found.push({ tag: `[ref: ${name} = ${p.url}]`, where: p.first ? -1 : where });
    }
    return found.sort((a, b) => a.where - b.where).slice(0, Math.max(0, max)).map(f => f.tag);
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
