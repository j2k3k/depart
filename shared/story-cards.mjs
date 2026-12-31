/**
 * Pure isomorphic Story Card scanner and lorebook matching engine for Depart.
 * Zero DOM APIs, zero Node globals, and zero external dependencies.
 */
import { CARD_TYPES, narratorCard, enrichActiveCards } from './lib/cards.js';
import { compileSafeUserRegex, wordBoundaryRegex } from './lib/text.js';

// Slot codes defined by the lorebook JSON file format (positions 5-7 are accepted on import and ignored).
export const WI_POSITION = Object.freeze({ before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4 });

// Secondary-key combination modes defined by the lorebook JSON file format.
export const WI_LOGIC = Object.freeze({ AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 });

const DEFAULT_CARD_DEPTH = 4;
const STICKY_CARD_TURNS = 10;
const MAX_SCAN_DEPTH = 1000;
const OVERFLOW_SKIP_LIMIT = 8;
const INLINE_LORE_HEADING = '[Story Cards for the narrator. These are background facts. Characters know only what they have learned in the story.]';

/** Replaces case-insensitive {{user}} and {{char}} macros literally (safe against $& / $$ sequences). */
export function substituteMacros(text, { user = 'User', char = 'Narrator' } = {}) {
    if (typeof text !== 'string' || !text) return '';
    return text.replace(/\{\{user\}\}/gi, () => user).replace(/\{\{char\}\}/gi, () => char);
}

/**
 * Builds the recent transcript window (newest first) used for Depart's stateless
 * 10-turn Story Card lookback. Excludes the trailing passage on a swipe.
 */
export function recentCardHistory(chat, generationType = 'normal') {
    const end = generationType === 'swipe' ? chat.length - 1 : chat.length;
    const rows = [];
    let turns = 0;
    for (let i = end - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system || !m.mes?.trim()) continue;
        if (!m.is_user && ++turns > STICKY_CARD_TURNS) break;
        rows.push(m.mes);
    }
    return rows;
}

/**
 * Computes quantized inline-lore anchor placement for models that keep non-constant
 * Story Cards near the active scene without churning prompt prefix caches.
 */
function computeInlineLore({
    activatedEntries, coreContents, historyLength, messageCount, chatBook,
    previousCardPosition = null, storyGeneration = 0, isGemma4 = false,
    inlineLore = undefined, steadyWindow = true, stableCards = true,
}) {
    const empty = { selected: new Set(), depth: 0, heading: '', cardPosition: previousCardPosition };
    const useInlineLore = inlineLore !== undefined ? !!inlineLore : !!isGemma4;
    if (!useInlineLore || !steadyWindow || stableCards === false) return empty;
    if (!Number.isInteger(historyLength) || historyLength < 5) return empty;
    const first = historyLength - messageCount;
    const initial = Math.floor((historyLength - 5) / 12) * 12 + 1;
    if (initial <= first) return empty;

    const selected = new Set();
    for (const entry of activatedEntries) {
        if (!entry || entry.disable || entry.constant || (entry.position !== WI_POSITION.before && entry.position !== WI_POSITION.after)) continue;
        if (!(chatBook && entry.world === chatBook) && !CARD_TYPES.includes(entry.depart_type)) continue;
        selected.add(entry);
    }
    if (!selected.size) return empty;

    let signature = 0;
    for (const entry of selected) {
        const s = JSON.stringify([entry.world, entry.uid, coreContents?.get(entry) ?? entry.content]);
        for (let i = 0; i < s.length; i++) signature = Math.imul(signature, 31) + s.charCodeAt(i) | 0;
    }
    const prev = previousCardPosition;
    const reuse = prev && prev.generation === storyGeneration && prev.signature === signature
        && prev.first === first && historyLength >= prev.count && historyLength - prev.anchor <= 48;
    const anchor = reuse ? prev.anchor : initial;
    const cardPosition = { generation: storyGeneration, signature, first, count: historyLength, anchor };
    return { selected, depth: historyLength - anchor, heading: INLINE_LORE_HEADING, cardPosition };
}

function cardKey(entry) {
    return `${entry?.world || ''}::${entry?.uid ?? ''}`;
}

async function loadBookCards(bookName, seenBooks, loadBook, cardNotes) {
    if (!bookName || seenBooks.has(bookName) || !loadBook) return [];
    seenBooks.add(bookName);
    const bookData = await loadBook(bookName);
    if (!bookData?.entries || typeof bookData.entries !== 'object') return [];
    const cards = [];
    for (const raw of Object.values(bookData.entries)) {
        if (!raw) continue;
        const clone = structuredClone(raw);
        clone.world = bookName;
        if ('depart_hidden' in clone) delete clone.depart_hidden;
        if (!clone.disable && clone.depart_context) cardNotes.set(cardKey(clone), String(clone.depart_context));
        cards.push(narratorCard(clone));
    }
    return cards;
}

async function prepareCandidateCards(books, isolate) {
    const src = books || {};
    const loadBook = typeof src.loadBook === 'function' ? src.loadBook : null;
    const chatBookName = src.chatBook || '';
    const attachedNames = [
        ...(Array.isArray(src.extraBooks) ? src.extraBooks : []),
        ...(!isolate && Array.isArray(src.characterBooks) ? src.characterBooks : []),
    ].filter(Boolean);

    const seenBooks = new Set();
    const cardNotes = new Map();
    const chatCards = await loadBookCards(chatBookName, seenBooks, loadBook, cardNotes);
    const attachedCards = [];
    for (const name of attachedNames) attachedCards.push(...await loadBookCards(name, seenBooks, loadBook, cardNotes));

    const byPriorityDesc = (a, b) => (b.order ?? 100) - (a.order ?? 100);
    chatCards.sort(byPriorityDesc);
    attachedCards.sort(byPriorityDesc);
    return { chatBookName, candidates: [...chatCards, ...attachedCards], cardNotes };
}

function buildBaseMessages(coreChat, includeNames) {
    const list = Array.isArray(coreChat) ? coreChat : [];
    const start = Math.max(0, list.length - MAX_SCAN_DEPTH);
    const messages = [];
    for (let i = list.length - 1; i >= start; i--) {
        const m = list[i];
        const body = String(m?.mes || '').trim();
        messages.push(includeNames && m?.name ? `${m.name}: ${body}` : body);
    }
    return messages;
}

function collectGlobalExtras(entry, globalScanData) {
    if (!globalScanData) return [];
    const extras = [];
    if (entry.matchCharacterDescription && globalScanData.characterDescription) extras.push(String(globalScanData.characterDescription));
    if (entry.matchCharacterPersonality && globalScanData.characterPersonality) extras.push(String(globalScanData.characterPersonality));
    if (entry.matchScenario && globalScanData.scenario) extras.push(String(globalScanData.scenario));
    return extras;
}

function compileKeyMatcher(rawKey, caseSensitive, matchWholeWords, macros) {
    const needle = substituteMacros(String(rawKey ?? ''), macros).trim();
    if (!needle) return null;

    if (needle.startsWith('/')) {
        const lastSlash = needle.lastIndexOf('/');
        const pattern = lastSlash > 0 ? needle.slice(1, lastSlash) : '';
        const flags = lastSlash > 0 ? needle.slice(lastSlash + 1) : '';
        if (pattern && /^[gimsuy]*$/.test(flags)) {
            const regex = compileSafeUserRegex(pattern, flags, 400);
            if (!regex) return null;
            const stateful = flags.includes('g') || flags.includes('y');
            return (segments) => segments.some((seg) => {
                if (!seg) return false;
                if (stateful) regex.lastIndex = 0;
                return regex.test(seg);
            });
        }
    }

    if (matchWholeWords && !/\s/.test(needle)) {
        const regex = wordBoundaryRegex(needle, caseSensitive ? 'u' : 'iu', { boundary: '\\p{L}\\p{N}_' });
        return (segments) => segments.some(seg => Boolean(seg) && regex.test(seg));
    }
    if (caseSensitive) return (segments) => segments.some(seg => Boolean(seg) && seg.includes(needle));
    const needleLower = needle.toLowerCase();
    return (segments) => segments.some(seg => Boolean(seg) && seg.toLowerCase().includes(needleLower));
}

function buildEntryMatchers(entry, defaults, macros) {
    const caseSensitive = entry.caseSensitive ?? defaults.caseSensitive;
    const matchWholeWords = entry.matchWholeWords ?? defaults.matchWholeWords;
    const compile = raw => compileKeyMatcher(raw, caseSensitive, matchWholeWords, macros);
    const hasSecondary = Boolean(entry.selective) && Array.isArray(entry.keysecondary) && entry.keysecondary.length > 0;
    return {
        primary: Array.isArray(entry.key) ? entry.key.map(compile) : [],
        secondary: hasSecondary ? entry.keysecondary.map(compile) : null,
        logic: entry.selectiveLogic ?? WI_LOGIC.AND_ANY,
    };
}

function matchesSecondary(secondaryMatchers, logic, segments) {
    const hit = matcher => Boolean(matcher && matcher(segments));
    switch (logic) {
        case WI_LOGIC.AND_ANY: return secondaryMatchers.some(hit);
        case WI_LOGIC.NOT_ALL: return !secondaryMatchers.every(hit);
        case WI_LOGIC.NOT_ANY: return !secondaryMatchers.some(hit);
        case WI_LOGIC.AND_ALL: return secondaryMatchers.every(hit);
        default: return false;
    }
}

function matchesSegments(matchers, segments) {
    if (!matchers.primary.some(matcher => Boolean(matcher && matcher(segments)))) return false;
    return !matchers.secondary || matchesSecondary(matchers.secondary, matchers.logic, segments);
}

function matchesLookback(matchers, priorHistory, depth) {
    if (!priorHistory.length || depth <= 0 || depth >= priorHistory.length) return false;
    if (!matchers.secondary) {
        const older = priorHistory.slice(depth);
        return matchers.primary.some(matcher => Boolean(matcher && matcher(older)));
    }
    for (let start = 1; start < priorHistory.length; start++) {
        if (matchesSegments(matchers, priorHistory.slice(start, start + depth))) return true;
    }
    return false;
}

function partitionActivatedEntries(activatedList, inlinePlan, coreChatLength) {
    const ordered = activatedList
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => (a.entry.order ?? 100) - (b.entry.order ?? 100) || (b.index - a.index));

    const beforeEntries = [], afterEntries = [], ANTopEntries = [], ANBottomEntries = [], inlineEntries = [];
    const depthBuckets = new Map();
    const canRouteInline = Number.isInteger(inlinePlan.depth) && inlinePlan.depth > 0 && inlinePlan.depth < coreChatLength;

    for (const { entry } of ordered) {
        const content = entry.content || '';
        if (!content) continue;
        switch (entry.position ?? WI_POSITION.before) {
            case WI_POSITION.before:
                (canRouteInline && inlinePlan.selected.has(entry) ? inlineEntries : beforeEntries).push(content);
                break;
            case WI_POSITION.after:
                (canRouteInline && inlinePlan.selected.has(entry) ? inlineEntries : afterEntries).push(content);
                break;
            case WI_POSITION.ANTop: ANTopEntries.push(content); break;
            case WI_POSITION.ANBottom: ANBottomEntries.push(content); break;
            case WI_POSITION.atDepth: {
                const depth = entry.depth ?? DEFAULT_CARD_DEPTH;
                const role = entry.role ?? 0;
                const bucketKey = `${depth}:${role}`;
                if (!depthBuckets.has(bucketKey)) depthBuckets.set(bucketKey, { depth, role, entries: [] });
                depthBuckets.get(bucketKey).entries.push(content);
                break;
            }
            default: break;
        }
    }

    return {
        worldInfoBefore: beforeEntries.join('\n'),
        worldInfoAfter: afterEntries.join('\n'),
        ANTopEntries, ANBottomEntries,
        WIDepthEntries: [...depthBuckets.values()],
        inlineLore: { entries: inlineEntries, depth: inlinePlan.depth, heading: inlinePlan.heading },
    };
}

/**
 * Scans story-local, attached, and character lorebooks against the active chat window,
 * applies token budgeting and optional multi-pass recursion, enriches continuity notes,
 * and partitions activated Story Cards into prompt injection buckets.
 */
export async function scanStoryCards({
    chat = [], coreChat = [], historyLength = coreChat.length, generationType = 'normal', maxContext = 20480,
    books = {}, isolate = false, wiSettings = {}, macros = { user: 'User', char: 'Narrator' },
    scanInjects = [], globalScanData = {},
    countTokens = text => Math.ceil(String(text || '').length / 4),
    steadyWindow = true, stableCards = true, isGemma4 = false, inlineLore = undefined,
    previousCardPosition = null, storyGeneration = 0, allowInlineLore = true,
} = {}) {
    const cfg = wiSettings || {};
    const defaults = {
        depth: cfg.depth ?? 2, budgetPercent: cfg.budgetPercent ?? 25, budgetCap: cfg.budgetCap ?? 0,
        caseSensitive: cfg.caseSensitive ?? false, matchWholeWords: cfg.matchWholeWords ?? true,
        recursive: cfg.recursive ?? false, maxRecursionSteps: cfg.maxRecursionSteps ?? 0,
        includeNames: cfg.includeNames ?? false,
    };
    const safeMacros = macros || { user: 'User', char: 'Narrator' };
    let budget = Math.round(defaults.budgetPercent * maxContext / 100) || 1;
    if (defaults.budgetCap > 0 && budget > defaults.budgetCap) budget = defaults.budgetCap;

    const stats = { budget, direct: 0, recursive: 0, sticky: 0, constant: 0, skipped: 0, notes: 0 };
    const { chatBookName, candidates, cardNotes } = await prepareCandidateCards(books, isolate);
    if (!candidates.length) {
        return {
            worldInfoBefore: '', worldInfoAfter: '', ANTopEntries: [], ANBottomEntries: [], WIDepthEntries: [],
            inlineLore: { entries: [], depth: 0, heading: '' },
            cardContinuityNotes: '',
            cardPosition: previousCardPosition, activatedEntries: [], stats,
        };
    }

    const baseMessages = buildBaseMessages(coreChat, defaults.includeNames);
    const baseInjects = Array.isArray(scanInjects) ? scanInjects.filter(s => typeof s === 'string' && s.length > 0) : [];
    const triggerType = ['normal', 'continue', 'regenerate', 'impersonate', 'swipe', 'quiet'].includes(generationType) ? generationType : 'normal';
    const priorHistory = steadyWindow && generationType !== 'quiet' && generationType !== 'impersonate'
        ? recentCardHistory(chat, generationType) : [];

    const matcherCache = new WeakMap();
    const getMatchers = (entry) => matcherCache.get(entry)
        ?? matcherCache.set(entry, buildEntryMatchers(entry, defaults, safeMacros)).get(entry);

    const activated = new Map(), budgetedTexts = [], recursiveTexts = [];
    const budgetCheckThreshold = Math.floor(budget * 0.98);
    let estimatedTokens = 0, overflowed = false, skippedCount = 0;

    for (let pass = 0; ; pass++) {
        if (defaults.maxRecursionSteps > 0 && pass >= defaults.maxRecursionSteps) break;
        const passCandidates = [];

        for (const entry of candidates) {
            const id = cardKey(entry);
            if (activated.has(id) || entry.disable === true) continue;
            if (Array.isArray(entry.triggers) && entry.triggers.length > 0 && !entry.triggers.includes(triggerType)) continue;
            if (pass > 0 && defaults.recursive && entry.excludeRecursion) continue;

            let reason = '';
            if (entry.constant) {
                reason = 'constant';
            } else if (Array.isArray(entry.key) && entry.key.length > 0) {
                const depth = Math.min(entry.scanDepth ?? defaults.depth, MAX_SCAN_DEPTH);
                if (depth > 0) {
                    const segments = [...baseMessages.slice(0, depth), ...collectGlobalExtras(entry, globalScanData), ...baseInjects, ...recursiveTexts];
                    const matchers = getMatchers(entry);
                    if (matchesSegments(matchers, segments)) reason = pass === 0 ? 'direct' : 'recursive';
                    else if (pass === 0 && matchesLookback(matchers, priorHistory, depth)) reason = 'sticky';
                }
            }
            if (reason) passCandidates.push({ entry, id, reason });
        }

        const passRecursiveTexts = [];
        for (const { entry, id, reason } of passCandidates) {
            entry.content = substituteMacros(entry.content || '', safeMacros);
            if (entry.ignoreBudget !== true) {
                if (overflowed && skippedCount >= OVERFLOW_SKIP_LIMIT) {
                    stats.skipped++;
                    continue;
                }
                const cost = await countTokens(`${entry.content}\n`);
                const tentative = estimatedTokens + cost;
                if (tentative >= budgetCheckThreshold) {
                    const exact = await countTokens(`${[...budgetedTexts, entry.content].join('\n')}\n`);
                    if (exact >= budget) {
                        overflowed = true;
                        skippedCount++;
                        stats.skipped++;
                        continue;
                    }
                    estimatedTokens = exact;
                } else {
                    estimatedTokens = tentative;
                }
                budgetedTexts.push(entry.content);
            }
            activated.set(id, entry);
            stats[reason]++;
            if (!entry.preventRecursion && entry.content) passRecursiveTexts.push(entry.content);
        }

        if (defaults.recursive && !overflowed && passRecursiveTexts.length > 0) recursiveTexts.push(...passRecursiveTexts);
        else break;
    }

    const activatedList = [...activated.values()];
    const coreContents = new Map(activatedList.map(entry => [entry, entry.content || '']));
    const matchedNotes = new Map(activatedList.flatMap(e => (cardNotes.has(cardKey(e)) ? [[e, cardNotes.get(cardKey(e))]] : [])));

    let cardContinuityNotes = '';
    if (matchedNotes.size > 0) {
        const end = generationType === 'swipe' ? chat.length - 1 : chat.length;
        const scene = chat.slice(Math.max(0, end - 6), Math.max(0, end))
            .filter(m => m && !m.is_system).map(m => m.mes).join('\n');
        const noteRes = await enrichActiveCards({
            entries: activatedList, notes: matchedNotes, scene, budget, count: countTokens, current: () => true,
        });
        if (Number.isSafeInteger(noteRes?.tokens)) stats.notes = noteRes.tokens;
        if (noteRes?.text) cardContinuityNotes = substituteMacros(noteRes.text, safeMacros);
    }

    const inlinePlan = allowInlineLore
        ? computeInlineLore({
            activatedEntries: activatedList, coreContents, historyLength, messageCount: coreChat.length,
            chatBook: chatBookName, previousCardPosition, storyGeneration, isGemma4,
            inlineLore, steadyWindow, stableCards,
        })
        : { selected: new Set(), depth: 0, heading: '', cardPosition: previousCardPosition };

    const partitioned = partitionActivatedEntries(activatedList, inlinePlan, coreChat.length);
    return { ...partitioned, cardContinuityNotes, cardPosition: inlinePlan.cardPosition, activatedEntries: activatedList, stats };
}
