/**
 * Pure-JS Story Card / World Info scanner matching Depart's Story Card scan rules:
 *  - Book precedence & deduplication: chatLore -> personaLore -> character/global (respecting isolate)
 *  - Author-only depart_hidden stripping + narratorCard() projection (depart_fixed + depart_looks)
 *  - Primary & secondary keyword matching (plaintext, whole-word, case-sensitive, /regex/flags, selectiveLogic 0..3)
 *  - Depart stateless 10-turn matchEarlier() over surviving transcript history
 *  - Recursive scanning (preventRecursion / excludeRecursion / maxRecursionSteps)
 *  - Token budget + Depart's 8-card overflow skip-and-continue
 *  - Dynamic continuity note enrichment (enrichActiveCards, up to 40% of remaining WI budget)
 *  - Gemma 4 inlineLore anchoring (moving non-constant before-position Story Cards near the scene)
 *
 * Zero DOM dependencies, zero browser globals. Runs identically in Node and browsers.
 */
import { CARD_TYPES, narratorCard, enrichActiveCards } from './lib/cards.js';
import { escapeRegex, compileSafeUserRegex } from './lib/text.js';

export const WI_POSITION = {
    before: 0,
    after: 1,
    ANTop: 2,
    ANBottom: 3,
    atDepth: 4,
    EMTop: 5,
    EMBottom: 6,
    outlet: 7,
};

export const WI_LOGIC = {
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
};

const DEFAULT_WI_DEPTH = 4;
const STICKY_CARD_TURNS = 10;
const MAX_SCAN_DEPTH = 1000;
const OVERFLOW_SKIP_LIMIT = 8;

const INLINE_LORE_HEADING = '[Story Cards for the narrator. These are background facts. Characters know only what they have learned in the story.]';

const SCAN_STATE = { NONE: 0, INITIAL: 1, RECURSION: 2 };

function parseRegexFromString(input) {
    if (typeof input !== 'string') return null;
    const match = input.match(/^\/([\w\W]+?)\/([gimsuy]*)$/);
    if (!match) return null;
    const [, pattern, flags] = match;
    return compileSafeUserRegex(pattern, flags, 400);
}

export function substituteMacros(text, { user = 'User', char = 'Narrator' } = {}) {
    if (typeof text !== 'string' || !text) return '';
    return text
        .replace(/\{\{user\}\}/gi, () => user)
        .replace(/\{\{char\}\}/gi, () => char);
}

/**
 * Reconstructs the recent transcript window for Depart's stateless sticky card matching.
 * Matches index.js recentCardHistory().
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

function cardKey(entry) {
    return `${entry?.world || ''}::${entry?.uid ?? ''}`;
}

function flattenBook(bookName, bookData) {
    if (!bookData?.entries || typeof bookData.entries !== 'object') return [];
    return Object.keys(bookData.entries)
        .map(k => bookData.entries[k])
        .filter(Boolean)
        .map(({ uid, ...rest }) => {
            const copy = structuredClone({ uid, world: bookName, ...rest });
            if (Object.hasOwn(copy, 'depart_hidden')) delete copy.depart_hidden;
            return copy;
        });
}

function sortOrderDesc(a, b) {
    return (b.order ?? 100) - (a.order ?? 100);
}

function matchKey(haystack, needle, entry, defaults) {
    if (!needle) return false;
    const regex = parseRegexFromString(needle);
    if (regex) return regex.test(haystack);

    const caseSensitive = entry.caseSensitive ?? defaults.caseSensitive;
    const matchWholeWords = entry.matchWholeWords ?? defaults.matchWholeWords;
    const h = caseSensitive ? haystack : haystack.toLowerCase();
    const n = caseSensitive ? needle : needle.toLowerCase();

    if (matchWholeWords) {
        const words = n.split(/\s+/);
        if (words.length > 1) return h.includes(n);
        const re = new RegExp(`(?<![\\p{L}\\p{N}_])(${escapeRegex(n)})(?![\\p{L}\\p{N}_])`, 'u');
        return re.test(h);
    }
    return h.includes(n);
}

function matchSecondary(haystack, entry, defaults, macros) {
    const logic = entry.selectiveLogic ?? WI_LOGIC.AND_ANY;
    let hasAny = false;
    let hasAll = true;
    for (const rawKey of entry.keysecondary) {
        const sub = substituteMacros(rawKey, macros).trim();
        const hit = !!sub && matchKey(haystack, sub, entry, defaults);
        if (hit) hasAny = true;
        else hasAll = false;
        if (logic === WI_LOGIC.AND_ANY && hit) return true;
        if (logic === WI_LOGIC.NOT_ALL && !hit) return true;
    }
    if (logic === WI_LOGIC.NOT_ANY && !hasAny) return true;
    if (logic === WI_LOGIC.AND_ALL && hasAll) return true;
    return false;
}

/**
 * Computes Gemma 4 inlineLore anchoring (matches index.js placeStoryCards()).
 * Returns `{ selected: Set, depth, heading, cardPosition }` without mutating caller state.
 */
function computeInlineLore({
    activatedEntries,
    coreContents,
    historyLength,
    messageCount,
    chatBook,
    previousCardPosition = null,
    storyGeneration = 0,
    isGemma4 = false,
    inlineLore = undefined,
    steadyWindow = true,
    stableCards = true,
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
        if (!entry || entry.disable || entry.constant || entry.position !== WI_POSITION.before) continue;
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
    return {
        selected,
        depth: historyLength - anchor,
        heading: INLINE_LORE_HEADING,
        cardPosition,
    };
}

/**
 * Runs a full World Info / Story Card scan matching Depart's Story Card scan rules.
 *
 * @param {object} opts
 * @param {object[]} opts.chat Full chat messages array (oldest -> newest)
 * @param {object[]} opts.coreChat Non-system messages in active prompt window (oldest -> newest)
 * @param {number} opts.historyLength Total non-system messages in story (before steady-window splice)
 * @param {string} [opts.generationType='normal'] 'normal' | 'continue' | 'swipe' | 'regenerate' | 'quiet' | 'impersonate'
 * @param {number} opts.maxContext Context budget used for WI (excludes Gemma's +4096 buffer)
 * @param {object} [opts.books] `{ chatBook, extraBooks: [], characterBooks: [], loadBook: (name) => bookJson }`
 * @param {boolean} [opts.isolate=false] True for self-contained stories / isolated Tries
 * @param {object} [opts.wiSettings] `{ depth, budgetPercent, budgetCap, caseSensitive, matchWholeWords, recursive, maxRecursionSteps, includeNames }`
 * @param {object} [opts.macros] `{ user, char }`
 * @param {string[]} [opts.scanInjects] Extra extension prompt strings marked `scan: true` (e.g. Author's Note if allowWIScan)
 * @param {object} [opts.globalScanData] `{ characterDescription, characterPersonality, characterDepthPrompt, scenario, creatorNotes }`
 * @param {(text: string) => Promise<number>} opts.countTokens Async token counter
 * @param {boolean} [opts.steadyWindow=true]
 * @param {boolean} [opts.stableCards=true]
 * @param {boolean} [opts.isGemma4=false]
 * @param {object|null} [opts.previousCardPosition=null]
 * @param {number} [opts.storyGeneration=0]
 * @param {boolean} [opts.allowInlineLore=true]
 */
export async function scanStoryCards({
    chat = [],
    coreChat = [],
    historyLength = coreChat.length,
    generationType = 'normal',
    maxContext = 20480,
    books = {},
    isolate = false,
    wiSettings = {},
    macros = { user: 'User', char: 'Narrator' },
    scanInjects = [],
    globalScanData = {},
    countTokens,
    steadyWindow = true,
    stableCards = true,
    isGemma4 = false,
    inlineLore = undefined,
    previousCardPosition = null,
    storyGeneration = 0,
    allowInlineLore = true,
}) {
    const defaults = {
        depth: wiSettings.depth ?? 2,
        budgetPercent: wiSettings.budgetPercent ?? 25,
        budgetCap: wiSettings.budgetCap ?? 0,
        caseSensitive: wiSettings.caseSensitive ?? false,
        matchWholeWords: wiSettings.matchWholeWords ?? true,
        recursive: wiSettings.recursive ?? false,
        maxRecursionSteps: wiSettings.maxRecursionSteps ?? 0,
        includeNames: wiSettings.includeNames ?? false,
    };

    const stats = { budget: 0, direct: 0, recursive: 0, sticky: 0, constant: 0, skipped: 0, notes: 0 };
    const loadBook = books.loadBook || (() => null);
    const chatBookName = books.chatBook || '';
    const extraBookNames = (books.extraBooks || []).filter(Boolean);
    const charBookNames = isolate ? [] : (books.characterBooks || []).filter(Boolean);

    // Load books with deterministic deduplication precedence: story book -> attached extraBooks -> shared characterBooks.
    const seenBooks = new Set();
    const loadUnique = async (name) => {
        if (!name || seenBooks.has(name)) return [];
        seenBooks.add(name);
        return flattenBook(name, await loadBook(name));
    };
    const chatLore = await loadUnique(chatBookName);
    const attachedLore = [];
    for (const name of [...extraBookNames, ...charBookNames]) {
        attachedLore.push(...(await loadUnique(name)));
    }

    // Depart prepareStoryCards: capture depart_context notes and transform via narratorCard().
    const cardNotes = new Map();
    for (const list of [chatLore, attachedLore]) {
        for (let i = 0; i < list.length; i++) {
            const entry = list[i];
            if (!entry) continue;
            if (!entry.disable && entry.depart_context) cardNotes.set(cardKey(entry), String(entry.depart_context));
            list[i] = narratorCard(entry);
        }
    }

    const sortedEntries = [...chatLore.sort(sortOrderDesc), ...attachedLore.sort(sortOrderDesc)];

    let budget = Math.round(defaults.budgetPercent * maxContext / 100) || 1;
    if (defaults.budgetCap > 0 && budget > defaults.budgetCap) budget = defaults.budgetCap;
    stats.budget = budget;

    const emptyResult = {
        worldInfoBefore: '',
        worldInfoAfter: '',
        ANTopEntries: [],
        ANBottomEntries: [],
        WIDepthEntries: [],
        inlineLore: { entries: [], depth: 0, heading: '' },
        cardPosition: previousCardPosition,
        activatedEntries: [],
        stats,
    };
    if (!sortedEntries.length) return emptyResult;

    // Build reverse depth buffer matching WorldInfoBuffer (newest first, trimmed).
    const chatForWI = coreChat.map(x => defaults.includeNames ? `${x.name}: ${x.mes}` : String(x.mes ?? '')).reverse();
    const depthBuffer = [];
    for (let d = 0; d < Math.min(MAX_SCAN_DEPTH, chatForWI.length); d++) {
        if (chatForWI[d]) depthBuffer[d] = chatForWI[d].trim();
    }

    const priorHistory = (steadyWindow && !['quiet', 'impersonate'].includes(generationType))
        ? recentCardHistory(chat, generationType)
        : null;
    const earlierCache = new Map();
    const recurseBuffer = [];
    const injectBuffer = scanInjects.filter(Boolean);

    function getBufferText(entry) {
        let depth = entry.scanDepth ?? defaults.depth;
        if (depth <= 0) return '';
        if (depth > MAX_SCAN_DEPTH) depth = MAX_SCAN_DEPTH;
        const MATCHER = '\x01';
        const JOINER = '\n' + MATCHER;
        let result = MATCHER + depthBuffer.slice(0, depth).join(JOINER);
        if (entry.matchCharacterDescription && globalScanData.characterDescription) result += JOINER + globalScanData.characterDescription;
        if (entry.matchCharacterPersonality && globalScanData.characterPersonality) result += JOINER + globalScanData.characterPersonality;
        if (entry.matchCharacterDepthPrompt && globalScanData.characterDepthPrompt) result += JOINER + globalScanData.characterDepthPrompt;
        if (entry.matchScenario && globalScanData.scenario) result += JOINER + globalScanData.scenario;
        if (entry.matchCreatorNotes && globalScanData.creatorNotes) result += JOINER + globalScanData.creatorNotes;
        if (injectBuffer.length) result += JOINER + injectBuffer.join(JOINER);
        if (recurseBuffer.length) result += JOINER + recurseBuffer.join(JOINER);
        return result;
    }

    let scanState = SCAN_STATE.INITIAL;
    let loopCount = 0;
    let tokenBudgetOverflowed = false;
    let budgetedText = '';
    const allActivatedEntries = new Map();
    const sortedIndex = new Map(sortedEntries.map((e, i) => [e, i]));

    while (scanState) {
        if (defaults.maxRecursionSteps && defaults.maxRecursionSteps <= loopCount) break;
        loopCount++;

        let nextScanState = SCAN_STATE.NONE;
        const activatedNow = new Set();
        const stickyHits = new Set();

        for (const entry of sortedEntries) {
            const idKey = cardKey(entry);
            if (allActivatedEntries.has(idKey)) continue;
            if (entry.disable === true) continue;
            if (Array.isArray(entry.triggers) && entry.triggers.length > 0) {
                const trigger = ['normal', 'continue', 'regenerate', 'impersonate', 'swipe', 'quiet'].includes(generationType) ? generationType : 'normal';
                if (!entry.triggers.includes(trigger)) continue;
            }
            if (scanState === SCAN_STATE.RECURSION && defaults.recursive && entry.excludeRecursion) continue;

            if (entry.constant) {
                activatedNow.add(entry);
                continue;
            }

            if (!Array.isArray(entry.key) || !entry.key.length) continue;

            const textToScan = getBufferText(entry);
            const primaryHit = entry.key.find(k => {
                const sub = substituteMacros(k, macros).trim();
                return sub && matchKey(textToScan, sub, entry, defaults);
            });

            const hasSecondary = !!(entry.selective && Array.isArray(entry.keysecondary) && entry.keysecondary.length);

            const matchEarlier = () => {
                if (scanState !== SCAN_STATE.INITIAL || !priorHistory?.length) return false;
                const depth = entry.scanDepth ?? defaults.depth;
                if (depth <= 0 || depth >= priorHistory.length) return false;
                const keys = entry.key.map(k => substituteMacros(k, macros).trim()).filter(Boolean);
                if (!keys.length) return false;
                if (!hasSecondary) {
                    if (!earlierCache.has(depth)) earlierCache.set(depth, priorHistory.slice(depth).join('\n\x01'));
                    return keys.some(k => matchKey(earlierCache.get(depth), k, entry, defaults));
                }
                for (let i = 1; i < priorHistory.length; i++) {
                    const win = priorHistory.slice(i, i + depth).join('\n\x01');
                    if (keys.some(k => matchKey(win, k, entry, defaults)) && matchSecondary(win, entry, defaults, macros)) {
                        return true;
                    }
                }
                return false;
            };

            if (!primaryHit) {
                if (matchEarlier()) {
                    activatedNow.add(entry);
                    stickyHits.add(entry);
                }
                continue;
            }

            if (!hasSecondary) {
                activatedNow.add(entry);
                continue;
            }

            if (!matchSecondary(textToScan, entry, defaults, macros)) {
                if (matchEarlier()) {
                    activatedNow.add(entry);
                    stickyHits.add(entry);
                }
                continue;
            }

            activatedNow.add(entry);
        }

        const newEntries = [...activatedNow].sort((a, b) => (sortedIndex.get(a) ?? -1) - (sortedIndex.get(b) ?? -1));
        let newBudgetedContent = '';
        const baseTokens = budgetedText ? await countTokens(budgetedText) : 0;
        let runningNewTokens = 0;
        const skipped = new Set();

        for (const entry of newEntries) {
            if (tokenBudgetOverflowed && !entry.ignoreBudget) {
                if (skipped.size >= OVERFLOW_SKIP_LIMIT) {
                    skipped.add(entry);
                    continue;
                }
            }

            entry.content = substituteMacros(entry.content || '', macros);
            let overBudget = false;
            let pieceTokens = 0;
            const prevLen = newBudgetedContent.length;
            if (!entry.ignoreBudget) {
                const piece = `${entry.content}\n`;
                pieceTokens = await countTokens(piece);
                newBudgetedContent += piece;
                const est = baseTokens + runningNewTokens + pieceTokens;
                // Only re-verify exact concatenated count when near the budget threshold (eliminates O(N^2) tokenization!)
                overBudget = est >= Math.floor(budget * 0.98)
                    ? (baseTokens + await countTokens(newBudgetedContent) >= budget)
                    : false;
            }
            if (overBudget) {
                tokenBudgetOverflowed = true;
                skipped.add(entry);
                newBudgetedContent = newBudgetedContent.slice(0, prevLen);
                continue;
            }
            runningNewTokens += pieceTokens;

            const reason = entry.constant ? 'constant' : stickyHits.has(entry) ? 'sticky'
                : scanState === SCAN_STATE.RECURSION ? 'recursive' : 'direct';
            stats[reason]++;
            allActivatedEntries.set(cardKey(entry), entry);
        }

        if (newBudgetedContent) budgetedText += newBudgetedContent;
        stats.skipped += skipped.size;
        const successfulNew = newEntries.filter(e => !skipped.has(e));
        const forRecursion = successfulNew.filter(e => !e.preventRecursion);

        if (defaults.recursive && !tokenBudgetOverflowed && forRecursion.length) {
            nextScanState = SCAN_STATE.RECURSION;
        }

        scanState = nextScanState;
        if (scanState) {
            const text = forRecursion.map(x => x.content).join('\n');
            if (text) recurseBuffer.push(text);
        }
    }

    // Dynamic Continuity Notes enrichment (matches index.js includeCardNotes()).
    const activatedList = [...allActivatedEntries.values()];
    const coreContents = new Map(activatedList.map(entry => [entry, entry.content || '']));
    const matchedNotes = new Map();
    for (const entry of activatedList) {
        const text = cardNotes.get(cardKey(entry));
        if (text) matchedNotes.set(entry, text);
    }
    if (matchedNotes.size) {
        const end = generationType === 'swipe' ? chat.length - 1 : chat.length;
        const scene = chat.slice(Math.max(0, end - 6), end)
            .filter(m => m && !m.is_system)
            .map(m => m.mes)
            .join('\n');
        const noteCost = await enrichActiveCards({
            entries: activatedList,
            notes: matchedNotes,
            scene,
            budget,
            count: countTokens,
            current: () => true,
        });
        if (Number.isSafeInteger(noteCost)) stats.notes = noteCost;
    }

    // Gemma 4 inlineLore placement override.
    const inlinePlan = allowInlineLore
        ? computeInlineLore({
            activatedEntries: activatedList,
            coreContents,
            historyLength,
            messageCount: coreChat.length,
            chatBook: chatBookName,
            previousCardPosition,
            storyGeneration,
            isGemma4,
            inlineLore,
            steadyWindow,
            stableCards,
        })
        : { selected: new Set(), depth: 0, heading: '', cardPosition: previousCardPosition };

    // Build prompt buckets matching world-info.js:5386-5458 (sort desc by order, unshift -> ascending order in output).
    const WIBeforeEntries = [];
    const WIAfterEntries = [];
    const ANTopEntries = [];
    const ANBottomEntries = [];
    const WIDepthEntries = [];
    const inlineEntries = [];

    activatedList.slice().sort(sortOrderDesc).forEach(entry => {
        const content = entry.content || '';
        if (!content) return;
        const pos = entry.position ?? WI_POSITION.before;
        switch (pos) {
            case WI_POSITION.before:
                if (inlinePlan.selected.has(entry) && Number.isInteger(inlinePlan.depth) && inlinePlan.depth > 0 && inlinePlan.depth < coreChat.length) {
                    inlineEntries.unshift(content);
                } else {
                    WIBeforeEntries.unshift(content);
                }
                break;
            case WI_POSITION.after:
                WIAfterEntries.unshift(content);
                break;
            case WI_POSITION.ANTop:
                ANTopEntries.unshift(content);
                break;
            case WI_POSITION.ANBottom:
                ANBottomEntries.unshift(content);
                break;
            case WI_POSITION.atDepth: {
                const depth = entry.depth ?? DEFAULT_WI_DEPTH;
                const role = entry.role ?? 0;
                const idx = WIDepthEntries.findIndex(e => e.depth === depth && e.role === role);
                if (idx !== -1) WIDepthEntries[idx].entries.unshift(content);
                else WIDepthEntries.push({ depth, entries: [content], role });
                break;
            }
            default:
                break;
        }
    });

    return {
        worldInfoBefore: WIBeforeEntries.length ? WIBeforeEntries.join('\n') : '',
        worldInfoAfter: WIAfterEntries.length ? WIAfterEntries.join('\n') : '',
        ANTopEntries,
        ANBottomEntries,
        WIDepthEntries,
        inlineLore: { entries: inlineEntries, depth: inlinePlan.depth, heading: inlinePlan.heading },
        cardPosition: inlinePlan.cardPosition,
        activatedEntries: activatedList,
        stats,
    };
}
