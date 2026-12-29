/** Pure story memory, steady-window, pre-read, fork metadata, and sync helpers. */
import {
    FRESH_STOP, NAME_STOPWORDS, NOT_NAMES_ALONE, TITLE_ABBREV_SRC,
    findSentenceBreaks, normalizeTerms, wordBoundaryRegex, wordCount,
} from './text.js';
import { detectPromptFormat, escapeControlTokens } from './model-capabilities.js';

import { inspectJsonText, invalidateRange, refreshRecap } from './continuity.js';
export * from './continuity.js';

const TITLE_DOT_RE = new RegExp(`\\b(${TITLE_ABBREV_SRC}|Mt)\\.`, 'g');

export const MEMORY_CHUNK = 10;
export const MEMORY_LAG = 4;
// A ceiling, not a target. A reply cut off here is unreadable JSON, and the whole memory is lost.
export const MEMORY_REPLY_TOKENS = 800;
const BANK_MAX_ITEMS = 5;
export const BANK_MAX_WORDS = 450;
export const STEADY_KEEP = 0.8;
export const STEADY_MARGIN = 500;
export const STEADY_MIN_MESSAGES = 12;

export function findStoryNames(messages, exclude = [], minCount = 3) {
    const excludeLower = new Set(exclude.flatMap(n => String(n || '').toLowerCase().split(/\s+/)).filter(Boolean));
    const lowerSeen = new Set();
    const found = new Map();
    messages.forEach((message, index) => {
        const raw = String(message?.mes || '');
        if (!raw || /^\s*\[(direction|story event)\s*:/i.test(raw)) return;
        const text = raw.replace(/<[^>]+>/g, ' ').replace(/[*_#>[\]()]/g, ' ')
            .replace(TITLE_DOT_RE, '$1'); // "Mrs. Gable" is one sentence
        if (!message?.is_user) {
            for (const match of text.matchAll(/(?<![\p{L}'’-])\p{Ll}[\p{L}'’-]*\p{Ll}(?![\p{L}'’-])/gu)) {
                lowerSeen.add(match[0].replace(/[’']s$/, '').replace(/’/g, "'"));
            }
        }
        for (const sentence of text.split(/(?<=[.!?…])["”’]?\s+|\n+/)) {
            const tokens = sentence.trim().split(/\s+/).filter(Boolean);
            for (let j = 1; j < tokens.length; j++) {
                const clean = (t) => t.replace(/^[^\p{L}]+/u, '').replace(/['’]s$/, '').replace(/[^\p{L}'’-]+$/u, '').replace(/['’]s$/, '');
                let word = clean(tokens[j]);
                if (!/^\p{Lu}[\p{L}'’-]*\p{Ll}[\p{L}'’-]*$/u.test(word) || NAME_STOPWORDS.has(word)) continue;
                if (/^(Mr|Mrs|Ms|Mx|Miss|Mister|Dr|Prof|Capt|Lt|Sgt|Rev)$/.test(word)) continue; // a title: the name follows
                if (/['’](ll|m|ve|re|d|t)$/i.test(word)) continue; // "I'll", "Don't" aren't names
                if (/^["“‘(]/.test(tokens[j]) || /[—–:]$/.test(tokens[j - 1]) || !/[\p{L}\p{N}]/u.test(tokens[j - 1])) continue; // speech or a phrase starts here
                if (/:$/.test(tokens[j - 1])) continue; // "Length: Approximately…" starts a new phrase
                if (excludeLower.has(word.toLowerCase())) continue; // the player's or narrator's own name
                const parts = [word];
                let k = j + 1;
                while (k < tokens.length && !/[.,!?;:"”]$/.test(tokens[k - 1])) {
                    const next = clean(tokens[k]);
                    if (/^\p{Lu}[\p{L}'’-]*\p{Ll}[\p{L}'’-]*$/u.test(next) && !NAME_STOPWORDS.has(next) && !excludeLower.has(next.toLowerCase())) {
                        parts.push(next);
                        k++;
                    } else break;
                }
                j = k - 1;
                const name = parts.join(' ');
                if (parts.every(p => excludeLower.has(p.toLowerCase()))) continue;
                const entry = found.get(name) || { name, count: 0, first: index, last: index };
                entry.count++;
                entry.last = index;
                found.set(name, entry);
            }
        }
    });
    // Fold single words into a frequent multi-word name that contains them ("Isra" into "Isra Vell")
    const list = [...found.values()];
    for (const multi of list.filter(e => e.name.includes(' '))) {
        for (const part of multi.name.split(' ')) {
            const single = found.get(part);
            if (single && single.count < multi.count * 3) {
                multi.count += single.count;
                multi.first = Math.min(multi.first, single.first);
                multi.last = Math.max(multi.last, single.last);
                found.delete(part);
            }
        }
    }
    // Fold plurals into the singular ("Lanterns" into "Lantern")
    for (const entry of [...found.values()]) {
        const singular = found.get(entry.name.replace(/s$/, ''));
        if (singular && singular !== entry && entry.name.endsWith('s')) {
            singular.count += entry.count;
            singular.first = Math.min(singular.first, entry.first);
            singular.last = Math.max(singular.last, entry.last);
            found.delete(entry.name);
        }
    }
    return [...found.values()]
        .filter((e) => {
            if (e.count < minCount) return false;
            if (!e.name.includes(' ')) {
                const lower = e.name.replace(/’/g, "'").toLowerCase();
                if (lowerSeen.has(lower) || NOT_NAMES_ALONE.has(lower)) return false;
            }
            return true;
        })
        .sort((a, b) => b.count - a.count);
}

export function cardNames(entry) {
    const names = [entry?.comment, ...(entry?.key || [])].map(x => String(x || '').trim()).filter(x => x.length >= 2 && !/^\/.*\/[a-z]*$/.test(x));
    return [...new Set(names.map(x => x.toLowerCase()))];
}

export function cardEvidence(entry, memories, max = 10) {
    const names = cardNames(entry);
    if (!names.length) return [];
    const pattern = wordBoundaryRegex(names, 'iu');
    const hits = (memories || []).filter(m => m?.text && (pattern.test(m.text) || (m.keys || []).some(k => names.includes(String(k).toLowerCase()))));
    return hits.slice(-max);
}

function splitSentencesSafe(text) {
    const src = String(text || '');
    const out = [];
    let start = 0;
    for (const end of findSentenceBreaks(src)) {
        const piece = src.slice(start, end).trim();
        if (piece) out.push(piece);
        start = end;
    }
    const tail = src.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

export function mentionSentences(text, names) {
    const sentences = splitSentencesSafe(text);
    const pattern = wordBoundaryRegex(names || [], 'iu');
    const kept = [];
    let following = false;
    for (const raw of sentences) {
        const sentence = raw.trim();
        if (!sentence) continue;
        if (pattern.test(sentence)) {
            kept.push(sentence);
            following = true;
        } else if (following && /^(he|she|they|it|his|her|their|its)\b/i.test(sentence)) {
            kept.push(sentence);
        } else {
            following = false;
        }
    }
    return kept.join(' ');
}

export function isStructuredCard(text) {
    const lines = String(text || '').split('\n').map(l => l.replace(/^[\s{[(\-*•]+/, ''));
    return lines.filter(l => /^[A-Z][A-Za-z ]{1,30}:\s*\S/.test(l)).length >= 3;
}

/**
 * Extracts clean prose for Catch-Up Recap / Story Summary, rejecting raw JSON payloads
 * unless a readable summary/recap/text string field can be safely unwrapped.
 */
export function sanitizeRecapProse(raw) {
    const { text, isJson, parsed } = inspectJsonText(raw);
    if (!text) return '';
    if (!isJson) return text;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of ['summary', 'recap', 'text', 'arc']) {
            const v = typeof parsed[key] === 'string' ? parsed[key].trim() : '';
            if (v && !inspectJsonText(v).isJson) return v;
        }
    }
    return '';
}

export function recapText(memories, perMemory = 2) {
    const recent = (memories || []).map(m => sanitizeRecapProse(m?.text)).filter(Boolean).slice(-2);
    return recent.map(text => {
        const parts = splitSentencesSafe(text);
        return (parts.length ? parts : [text]).slice(0, perMemory).join(' ').trim();
    }).join(' ').trim();
}

export function storyRecap(meta) {
    return sanitizeRecapProse(meta?.storySummary) || recapText(meta?.memories) || '';
}

export function planMemoryChunks(total, through, chunk = MEMORY_CHUNK, lag = MEMORY_LAG) {
    const ranges = [];
    const lastAllowed = total - 1 - lag;
    let start = through + 1;
    while (start + chunk - 1 <= lastAllowed) {
        ranges.push([start, start + chunk - 1]);
        start += chunk;
    }
    return ranges;
}

export function parseMemoryOutput(raw) {
    let { text, isJson } = inspectJsonText(raw);
    if (isJson) return { text: '', keys: [] };
    let keys = [];
    // Handle Keys: appearing as its own line anywhere (before or after Memory:) or run-on at end
    const lineMatch = text.match(/^\s*\*{0,2}keys\*{0,2}\s*:\s*([^\n]+)$/im);
    const tailMatch = !lineMatch ? text.match(/(?:^|\s)\*{0,2}keys\*{0,2}\s*:\s*([^\n]+?)\s*$/i) : null;
    const match = lineMatch || tailMatch;
    if (match) {
        keys = match[1].split(/[,;]/).map(k => k.replace(/[*_."“”]/g, '').trim()).filter(k => k.length >= 2 && k.length <= 40);
        if (lineMatch) {
            text = (text.slice(0, match.index) + '\n' + text.slice(match.index + match[0].length)).trim();
        } else {
            text = text.slice(0, match.index + match[0].search(/\*{0,2}keys/i)).trim();
        }
    }
    text = text.replace(/^\s*\*{0,2}(?:memory|summary)\*{0,2}\s*:\s*\*{0,2}\s*/i, '').replace(/\s+/g, ' ').trim();
    if (inspectJsonText(text).isJson) return { text: '', keys: [] };
    return { text, keys: [...new Set(keys)].slice(0, 8) };
}

// Token boundaries, including names outside ASCII, are significant. Treat
// hyphens, curly apostrophes and spaces alike in both the keys and the turn.
function memoryTerms(text) {
    return ' ' + normalizeTerms(text) + ' ';
}

export function selectMemories(memories, recentText, windowFrom, { focus = '', maxItems = BANK_MAX_ITEMS, maxWords = BANK_MAX_WORDS } = {}) {
    const recent = memoryTerms(recentText);
    const move = memoryTerms(focus);
    if (!recent.trim() && !move.trim()) return [];
    const candidates = memories.filter(m => m.text && !m.dirty && (windowFrom == null || m.to < windowFrom));
    const keys = candidates.map(m => new Set((m.keys || []).map(memoryTerms).filter(k => k.trim().length >= 3)));
    const frequency = new Map();
    for (const group of keys) for (const key of group) frequency.set(key, (frequency.get(key) || 0) + 1);

    // A crowded scene can mention several rare names in passing. First rank
    // memories about the move itself. Break ties for a recurring character by
    // checking the concrete details of this move against the memory's prose.
    const details = new Set(move.split(' ').filter(w => w.length >= 4 && !FRESH_STOP.has(w)));
    // Recover an unindexed detail only when the player's own wording
    // identifies one eligible event. Never index the raw transcript, fact
    // values, or other branches. No cache survives this selection.
    const phrases = new Set();
    const wordsInMove = move.trim().split(' ');
    for (let i = 1; i < wordsInMove.length && phrases.size < 24; i++) {
        const a = wordsInMove[i-1], b = wordsInMove[i];
        if (details.has(a) && details.has(b) && a.length + b.length >= 9) phrases.add(' ' + a + ' ' + b + ' ');
    }
    const owners = new Map();
    const scored = [];
    candidates.forEach((m, i) => {
        let direct = 0, nearby = 0;
        for (const key of keys[i]) {
            const weight = Math.log(1 + candidates.length / frequency.get(key));
            if (move.includes(key)) direct += weight;
            else if (recent.includes(key)) nearby += weight;
        }
        if (!direct && !nearby && !phrases.size) return;
        const body = memoryTerms(m.text);
        let matches = false;
        for (const phrase of phrases) {
            if (!body.includes(phrase)) continue;
            matches = true;
            owners.set(phrase, owners.has(phrase) ? null : m);
        }
        if (!direct && !nearby && !matches) return;
        let overlap = 0;
        for (const word of details) if (body.includes(' ' + word + ' ')) overlap++;
        const score = direct * 2 + nearby + Math.min(4, overlap) * 1.5;
        scored.push({ m, body, direct: direct > 0, keyed: !!(direct || nearby), score });
    });
    const unique = new Set(owners.values());
    for (const hit of scored) if (unique.has(hit.m)) hit.score += 2;
    scored.sort((a, b) => Number(b.direct) - Number(a.direct) || b.score - a.score || b.m.to - a.m.to);
    const picked = [], seen = new Set();
    let words = 0;
    for (const { m, body, keyed } of scored) {
        if (!keyed && !unique.has(m)) continue;
        if (picked.length >= maxItems) break;
        const w = wordCount(m.text);
        if (seen.has(body) || words + w > maxWords) continue;
        seen.add(body);
        picked.push(m);
        words += w;
    }
    return picked.sort((a, b) => a.from - b.from);
}

export function planSteadyWindow({ start, messages, projected, budget, baseBudget = budget, keep = STEADY_KEEP, margin = STEADY_MARGIN, minMessages = STEADY_MIN_MESSAGES }) {
    if (!(budget > 0) || projected <= budget - margin) return start;
    const usable = messages.filter(m => m.index >= start);
    // Growth room delays a jump. Keep the usual amount of history after it.
    let toFree = projected - Math.floor(Math.min(baseBudget, budget) * keep);
    let i = 0;
    while (toFree > 0 && usable.length - i > minMessages) {
        toFree -= usable[i].tokens;
        i++;
    }
    return usable.length ? usable[Math.min(i, usable.length - 1)].index : start;
}

export function preReadPrefix(prompt, { bankHeading, lastText, sequences }) {
    const seqs = (sequences || []).map(x => String(x || '').trim()).filter(x => x.length >= 3);
    if (!prompt || !seqs.length) return null;
    const blockStartBefore = (pos) => Math.max(...seqs.map(seq => prompt.lastIndexOf(seq, pos)));
    let cut = -1;
    const bankAt = bankHeading ? prompt.lastIndexOf(bankHeading) : -1;
    if (bankAt >= 0) {
        cut = blockStartBefore(bankAt);
    } else if (lastText) {
        const at = prompt.lastIndexOf(lastText.trim());
        if (at >= 0) {
            const after = at + lastText.trim().length;
            const next = seqs.map(seq => prompt.indexOf(seq, after)).filter(i => i >= 0);
            cut = next.length ? Math.min(...next) : -1;
            // Mistral user turns end with `[/INST]` with no following `[INST]` before generation.
            if (cut < 0 && prompt.startsWith('[INST]')) {
                const closeInst = prompt.indexOf('[/INST]', after);
                if (closeInst >= 0) cut = closeInst + 7;
            }
        }
    }
    // Only cut where a new message starts (or Mistral's closing [/INST] generation boundary)
    if (cut <= 0 || !/(?:\n|<\|eot_id\|>|<\/s>|\[\/INST\])$/.test(prompt.slice(0, cut))) return null;
    return cut > 2000 ? prompt.slice(0, cut) : null;
}

export function jumpPrefix(base, { messages, nextIndex, lastIndex, oldSummary, newSummary, sequences }) {
    const seqs = (sequences || []).map(x => String(x || '').trim()).filter(x => x.length >= 3);
    if (!base || !seqs.length || !Array.isArray(messages) || !messages.length) return null;
    const blockStartBefore = (pos) => Math.max(...seqs.map(seq => base.lastIndexOf(seq, pos)));
    let pos = base.length;
    let anchored = false;
    let nextPos = -1;
    let earliest = -1;
    for (let k = messages.length - 1; k >= 0; k--) {
        const { index, text } = messages[k];
        if (index > lastIndex) continue; // after the cut
        const full = String(text || '').trim();
        const probe = full.slice(0, 200);
        if (!anchored) {
            // The passage the prefix ends with must sit right at the end (only its closing marker after it)
            const end = base.lastIndexOf(full);
            if (index !== lastIndex || full.length < 4 || end < 0 || base.length - (end + full.length) > 64) return null;
            anchored = true;
            pos = end;
            if (index === nextIndex) nextPos = end;
            earliest = end;
            continue;
        }
        if (probe.length < 4) {
            if (index >= nextIndex) return null;
            continue;
        }
        const at = base.lastIndexOf(probe, pos - probe.length);
        if (at < 0) {
            if (index >= nextIndex) return null; // a gap inside the part we keep: don't guess
            break; // walked past the first passage of the history
        }
        pos = at;
        if (index === nextIndex) nextPos = at;
        earliest = at;
    }
    if (nextPos < 0 || earliest < 0) return null;
    const headEnd = blockStartBefore(earliest);
    const newStart = blockStartBefore(nextPos);
    if (headEnd <= 0 || newStart < headEnd) return null;
    let head = base.slice(0, headEnd);
    const oldText = String(oldSummary || '').trim();
    const newText = String(newSummary || '').trim();
    if (oldText !== newText) {
        if (!newText) return null;
        const closeRe = /(<\|im_end\|>\r?\n?|<turn\|>\r?\n?|<\|eot_id\|>|\s*\[\/INST\]|<\/s>)$/;
        const closeMatch = closeRe.exec(head);
        const fmt = detectPromptFormat(head, closeMatch?.[1] || '');
        const safeNew = escapeControlTokens(newText, fmt);
        const safeOld = escapeControlTokens(oldText, fmt);
        if (oldText) {
            const marker = '[Story so far]\n';
            const markerAt = head.lastIndexOf(marker);
            if (markerAt >= 0) {
                const bodyStart = markerAt + marker.length;
                const afterMarker = head.slice(bodyStart);
                const needle = afterMarker.includes(safeOld) ? safeOld : (afterMarker.includes(oldText) ? oldText : '');
                if (!needle) return null;
                const relIdx = afterMarker.indexOf(needle);
                head = head.slice(0, bodyStart + relIdx) + safeNew + head.slice(bodyStart + relIdx + needle.length);
            } else if (closeMatch) {
                // Formatted system block without a [Story so far] block: never match earlier world/system text.
                return null;
            } else {
                const idx = head.indexOf(oldText);
                if (idx < 0) return null;
                head = head.slice(0, idx) + safeNew + head.slice(idx + oldText.length);
            }
        } else {
            if (!closeMatch) return null;
            const before = head.slice(0, closeMatch.index).replace(/\n+$/, '');
            head = `${before}${before.length ? '\n' : ''}[Story so far]\n${safeNew}${closeMatch[1]}`;
        }
    }
    return head + base.slice(newStart);
}

export function localOnlyMessages(messages, serverKeys) {
    const server = new Map((serverKeys || []).map(k => [`${k.d}|${!!k.u}`, Number(k.s) || 1]));
    return (messages || []).filter((m) => {
        if (!m || m.is_system) return false;
        const known = server.get(`${String(m.send_date ?? '')}|${!!m.is_user}`);
        const versions = Array.isArray(m.swipes) ? m.swipes.length : 1;
        return known === undefined || versions > known;
    });
}

export function forkMetadata(source, { index, total, parentId, parentTitle, title, rootTitle, integrity, temporary = false, now = Date.now() }) {
    // Deep-clone via JSON so only plain serializable story metadata is carried into the fork.
    const metadata = JSON.parse(JSON.stringify(source || {}));
    metadata.integrity = integrity;
    metadata.main_chat = parentId;
    if (!metadata['depart'] || typeof metadata['depart'] !== 'object') metadata['depart'] = {};
    const meta = metadata['depart'];
    meta.title = title;
    meta.forkOf = { chat: parentId, title: parentTitle, at: index, rootTitle, created: now, ...(temporary ? { temporary: true } : {}) };
    meta.lastPlayedAt = now;
    delete meta.forks;
    delete meta.forkNeedsSummary;
    delete meta.pendingPictures; // pictures still being painted belong to the story they were asked for
    if (index < total - 1 && Array.isArray(meta.bookmarks)) {
        meta.bookmarks = meta.bookmarks.filter(b => b && b.index <= index);
    }
    let needsSummaryRebuild = false;
    if (index < total - 1 && meta.continuityVersion) {
        invalidateRange(meta, index + 1, index + 1);
        if (meta.summaryBase?.to > index) delete meta.summaryBase;
        if (meta.arcDigest?.to > index) delete meta.arcDigest;
        delete meta.windowStats;
        delete meta.windowPin;
        refreshRecap(meta);
    } else if (index < total - 1) {
        const memories = Array.isArray(meta.memories) ? meta.memories : [];
        const gone = memories.filter(m => m.to > index);
        meta.memories = memories.filter(m => m.to <= index);
        let summary = typeof meta.storySummary === 'string' ? meta.storySummary : '';
        for (const m of gone) {
            const text = String(m.text || '').trim();
            if (!text) continue;
            const lines = summary.split('\n');
            const kept = lines.filter(line => line.trim() !== text);
            if (kept.length === lines.length) needsSummaryRebuild = true; // already folded into a rewritten summary
            summary = kept.join('\n');
        }
        // A condensed recap can include events beyond the fork.
        if (needsSummaryRebuild) summary = meta.memories.map(m => m.text).filter(Boolean).join('\n');
        if (typeof meta.storySummary === 'string') meta.storySummary = summary;
        if (typeof meta.promptSummary === 'string') meta.promptSummary = summary;
        // The story window is measured again on the fork's first turn
        delete meta.windowStats;
        delete meta.windowPin;
    }
    if (needsSummaryRebuild) meta.forkNeedsSummary = true;
    return { metadata, needsSummaryRebuild };
}

/** Highest contiguous non-dirty passage index summarized in memory blocks (for Steady Window). */
export function memorizedThrough(memories) {
    let through = -1;
    for (const m of (Array.isArray(memories) ? memories : []).slice().sort((a, b) => a.from - b.from)) {
        if (!m || m.dirty) break;
        if (m.from > through + 1) break;
        if (Number.isInteger(m.to) && m.to > through) through = m.to;
    }
    return through;
}


