/**
 * AI Dungeon adapter for Depart's External Importers add-on.
 * Emits canonical `ExternalItem` descriptors consumed by `../index.mjs`.
 */
import {
    IMPORT_LIMITS,
    SAY_PREFIX_RE,
    isPlainObj,
    cleanStr,
    cleanSingleLine,
    baseTitleFromFileName,
    parseLenientJson,
    normalizeCardType,
    parseCardKeys,
    assembleCardBook,
    extractUnifiedPlaceholders,
    applyUnifiedPlaceholders,
    normalizeSayActionText,
    normalizeDoActionText,
    makeNarratorMsg,
    makeUserMsg,
    parseAdventureTranscript,
} from './common.mjs';

const EXPORT_PLAYER_LINE_RE = /^>\s+(?:You\b|[^>\r\n]{1,60}?\s+says?\b)/i;

export function isAiDungeonCardLike(raw) {
    if (!isPlainObj(raw)) return false;
    if (Array.isArray(raw.actions) || Array.isArray(raw.history) || Array.isArray(raw.options)) return false;
    if (typeof raw.prompt === 'string' && (Array.isArray(raw.storyCards) || Array.isArray(raw.worldInfo))) return false;
    return typeof raw.keys === 'string' || Array.isArray(raw.keys)
        || typeof raw.triggers === 'string' || Array.isArray(raw.triggers)
        || typeof raw.value === 'string' || typeof raw.entry === 'string';
}

export function convertAiDungeonCardsToBook(
    rawCards,
    {
        includeCharCreator = 'auto',
        includeScriptCards = false,
        maxCards = IMPORT_LIMITS.maxCardsPerBook,
        makeSpeakerId = null,
        placeholderValues = null,
    } = {},
) {
    const sub = (s) => (placeholderValues && typeof s === 'string' ? applyUnifiedPlaceholders(s, placeholderValues) : s);
    const list = Array.isArray(rawCards) ? rawCards : [];
    const normalized = [];

    for (const raw of list) {
        if (!isPlainObj(raw)) continue;
        const rawKeys = typeof raw.keys === 'string' ? sub(raw.keys)
            : (Array.isArray(raw.keys) ? raw.keys.map(sub) : (typeof raw.triggers === 'string' ? sub(raw.triggers) : raw.triggers));
        const keys = parseCardKeys(rawKeys);
        const content = cleanStr(sub(raw.value ?? raw.entry ?? ''), IMPORT_LIMITS.maxCardFieldLen).trim();
        const rawNotes = cleanStr(raw.description ?? raw.notes ?? '', IMPORT_LIMITS.maxCardFieldLen).trim();
        let hiddenNotes = (rawNotes && rawNotes !== content) ? rawNotes : '';
        const { departType, customTypeLabel } = normalizeCardType(raw.type);
        if (customTypeLabel) hiddenNotes = hiddenNotes ? `[Imported type: ${customTypeLabel}]\n${hiddenNotes}` : `[Imported type: ${customTypeLabel}]`;
        const rawTitle = cleanSingleLine(sub(raw.title ?? raw.name ?? ''), IMPORT_LIMITS.maxTitleLen);
        if (!content && !hiddenNotes && !keys.length && !rawTitle) continue;

        const effectiveKeys = keys.length ? keys : (rawTitle ? [rawTitle] : []);
        normalized.push({
            title: rawTitle || keys[0] || 'Untitled Card',
            departType,
            keys: effectiveKeys,
            content,
            hiddenNotes,
            constant: Boolean(raw.isPinned),
            disable: false,
            order: 100,
            isCharacterCreator: Boolean(raw.useForCharacterCreation ?? raw.useForCharacterCreator),
            isScriptConfig: (!content && Boolean(rawNotes)) || (!keys.length && !content && Boolean(hiddenNotes)),
            hadEmptyValueWithNotes: !content && Boolean(rawNotes),
            dedupeKey: [[...effectiveKeys].map(k => k.toLowerCase()).sort().join('\u001f'), content, hiddenNotes].join('\u001e'),
        });
    }

    const totalCharCreator = normalized.filter(c => c.isCharacterCreator).length;
    const totalScriptConfig = normalized.filter(c => c.isScriptConfig).length;
    const totalRegular = normalized.filter(c => !c.isCharacterCreator && !c.isScriptConfig).length;
    const keepCharCreator = includeCharCreator === true || (includeCharCreator === 'auto' && totalRegular === 0 && totalCharCreator > 0);

    let skippedCharCreator = 0;
    let skippedScriptConfig = 0;
    let emptyValueNotesCount = 0;
    const kept = [];
    for (const item of normalized) {
        if (item.isScriptConfig && !includeScriptCards) { skippedScriptConfig++; continue; }
        if (item.isCharacterCreator && !keepCharCreator) { skippedCharCreator++; continue; }
        if (item.hadEmptyValueWithNotes) emptyValueNotesCount++;
        kept.push(item);
    }

    const extraWarnings = [];
    if (skippedCharCreator > 0) extraWarnings.push(`Skipped ${skippedCharCreator} Character Creator template card(s) (can be included under Advanced options).`);
    else if (totalCharCreator > 0 && totalRegular === 0 && includeCharCreator === 'auto') {
        extraWarnings.push(`All ${totalCharCreator} card(s) are marked for Character Creation and were included.`);
    }
    if (skippedScriptConfig > 0) extraWarnings.push(`Skipped ${skippedScriptConfig} script/notes-only card(s) with no AI entry text (can be included under Advanced options).`);
    if (emptyValueNotesCount > 0 && includeScriptCards) {
        extraWarnings.push(`${emptyValueNotesCount} imported card(s) had Notes without AI Entry text (saved under Hidden from AI).`);
    }

    const res = assembleCardBook(kept, { maxCards, makeSpeakerId, dedupe: true, extraWarnings });
    return {
        ...res,
        stats: {
            ...res.stats,
            totalRaw: list.length,
            charCreatorFound: totalCharCreator,
            scriptConfigFound: totalScriptConfig,
            skippedCharCreator,
            skippedScriptConfig,
        },
    };
}

function extractPlotComponents(obj) {
    if (!isPlainObj(obj)) return { essentials: '', authorsNote: '', storySummary: '', aiInstructions: '', thirdPerson: false };
    const details = isPlainObj(obj.details) ? obj.details : {};
    const stateMem = isPlainObj(obj.state?.memory) ? obj.state.memory : {};
    const fromArr = { essentials: '', authorsNote: '', storySummary: '', aiInstructions: '', thirdPerson: false };

    for (const comp of Array.isArray(obj.plotComponents) ? obj.plotComponents : []) {
        if (!isPlainObj(comp)) continue;
        const kind = String(comp.type || comp.key || comp.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        const text = cleanStr(comp.text ?? comp.value ?? comp.content ?? '').trim();
        if (!text && kind !== 'third_person' && kind !== 'thirdperson') continue;
        if (/^(?:memory|plot_?essentials|remember)$/.test(kind) && !fromArr.essentials) fromArr.essentials = text;
        else if (/^authors?_?note$/.test(kind) && !fromArr.authorsNote) fromArr.authorsNote = text;
        else if (/^(?:story_?)?summary$/.test(kind) && !fromArr.storySummary) fromArr.storySummary = text;
        else if (/^(?:ai_?)?instructions$/.test(kind) && !fromArr.aiInstructions) fromArr.aiInstructions = text;
        else if (/^third_?person$/.test(kind)) fromArr.thirdPerson = Boolean(comp.enabled ?? comp.value ?? true);
    }

    const pick = (...vals) => vals.map(v => cleanStr(v).trim()).find(Boolean) || '';
    return {
        essentials: pick(obj.plotEssentials, obj.memory, obj.remember, details.plotEssentials, details.memory, stateMem.context, fromArr.essentials),
        authorsNote: pick(obj.authorsNote, obj.authorNote, obj.authors_note, details.authorsNote, details.authorNote, stateMem.authorsNote, fromArr.authorsNote),
        storySummary: pick(obj.storySummary, obj.story_summary, details.storySummary, fromArr.storySummary),
        aiInstructions: pick(obj.aiInstructions, obj.instructions, details.aiInstructions, details.instructions, fromArr.aiInstructions),
        thirdPerson: Boolean(obj.thirdPerson ?? details.thirdPerson ?? fromArr.thirdPerson),
    };
}

function extractRawCardsFromObject(obj) {
    if (!isPlainObj(obj)) return [];
    const direct = obj.storyCards ?? obj.worldInfo ?? obj.world_info ?? obj.cards;
    if (Array.isArray(direct)) return direct.filter(isAiDungeonCardLike);
    if (Array.isArray(obj.details?.storyCards)) return obj.details.storyCards.filter(isAiDungeonCardLike);
    return [];
}

function extractMemoryBankTexts(obj) {
    const raw = obj?.memories ?? obj?.memoryBank ?? obj?.memory_bank ?? obj?.details?.memories;
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (out.length >= IMPORT_LIMITS.maxMemoryBankNotes) break;
        const text = typeof item === 'string'
            ? cleanStr(item, 4000).trim()
            : (isPlainObj(item) ? cleanStr(item.text ?? item.memory ?? item.content ?? '', 4000).trim() : '');
        if (!text || seen.has(text)) continue;
        seen.add(text);
        out.push(text);
    }
    return out;
}

function extractCardTexts(rawCards) {
    const out = [];
    for (const c of Array.isArray(rawCards) ? rawCards : []) {
        if (!isPlainObj(c)) continue;
        out.push(c.title, c.name, c.value, c.entry);
        if (typeof c.keys === 'string') out.push(c.keys);
        else if (Array.isArray(c.keys)) out.push(...c.keys);
    }
    return out;
}

function normalizeAiDungeonActions(
    actions,
    { playerName = 'Traveler', narratorName = 'Depart Narrator', thirdPerson = false, maxPassages = IMPORT_LIMITS.maxPassagesPerStory, nowIso = new Date().toISOString() } = {},
) {
    const messages = [];
    let skippedSee = 0;
    let truncated = 0;

    for (const raw of Array.isArray(actions) ? actions : []) {
        if (typeof raw === 'string') {
            const text = cleanStr(raw).trim();
            if (!text) continue;
            if (messages.length >= maxPassages) { truncated++; continue; }
            if (text.startsWith('>')) {
                const mes = SAY_PREFIX_RE.test(text) ? normalizeSayActionText(text, { playerName, thirdPerson }) : normalizeDoActionText(text, { playerName, thirdPerson });
                if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
            } else {
                messages.push(makeNarratorMsg(text, { narratorName, sendDate: nowIso }));
            }
            continue;
        }
        if (!isPlainObj(raw) || raw.undone || raw.undoneAt || raw.deletedAt) continue;
        const type = String(raw.type || 'unknown').trim().toLowerCase();
        if (type === 'see') { skippedSee++; continue; }
        const trimmed = cleanStr(raw.text ?? raw.content ?? '').trim();
        if (!trimmed) continue;
        if (messages.length >= maxPassages) { truncated++; continue; }
        const sendDate = cleanSingleLine(raw.createdAt || raw.created_at || '', 64) || nowIso;

        if (type === 'say') {
            const mes = normalizeSayActionText(trimmed, { playerName, thirdPerson });
            if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate }));
        } else if (type === 'do' || type === 'input' || type === 'action') {
            const mes = normalizeDoActionText(trimmed, { playerName, thirdPerson });
            if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate }));
        } else if (type === 'story') {
            messages.push(makeUserMsg(trimmed, 'story', { playerName, sendDate }));
        } else if (type === 'start' || type === 'continue' || type === 'output' || type === 'ai') {
            messages.push(makeNarratorMsg(trimmed, { narratorName, sendDate }));
        } else if (trimmed.startsWith('>')) {
            const mes = SAY_PREFIX_RE.test(trimmed) ? normalizeSayActionText(trimmed, { playerName, thirdPerson }) : normalizeDoActionText(trimmed, { playerName, thirdPerson });
            if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate }));
        } else {
            messages.push(makeNarratorMsg(trimmed, { narratorName, sendDate }));
        }
    }

    const warnings = [];
    if (skippedSee > 0) warnings.push(`Skipped ${skippedSee} AI Dungeon "See" image action(s).`);
    if (truncated > 0) warnings.push(`Capped story at ${maxPassages} passages (${truncated} extra turn(s) omitted).`);
    return { messages, warnings };
}

function unwrapGraphQlObject(root) {
    if (!isPlainObj(root)) return root;
    if (isPlainObj(root.data)) {
        const inner = root.data.adventure ?? root.data.scenario ?? root.data.content;
        if (isPlainObj(inner)) return inner;
    }
    if (isPlainObj(root.adventure) && !Array.isArray(root.actions) && !Array.isArray(root.history)) return root.adventure;
    if (isPlainObj(root.scenario) && !Array.isArray(root.actions) && !Array.isArray(root.options)) return root.scenario;
    return root;
}

function flattenScenarioOptions(node, inherited = {}, pathTrail = [], labelTrail = [], depth = 0, out = []) {
    if (depth > IMPORT_LIMITS.maxOptionDepth || out.length >= IMPORT_LIMITS.maxOptionLeaves) return out;
    const rawOptions = Array.isArray(node?.options) ? node.options : [];
    const nodePlots = extractPlotComponents(node);
    const merged = {
        prompt: cleanStr(node?.prompt ?? '').trim() || inherited.prompt || '',
        essentials: nodePlots.essentials || inherited.essentials || '',
        authorsNote: nodePlots.authorsNote || inherited.authorsNote || '',
        storySummary: nodePlots.storySummary || inherited.storySummary || '',
        aiInstructions: nodePlots.aiInstructions || inherited.aiInstructions || '',
        thirdPerson: Boolean(nodePlots.thirdPerson || inherited.thirdPerson),
        rawCards: [...(inherited.rawCards || []), ...extractRawCardsFromObject(node)],
    };

    if (!rawOptions.length) {
        if (pathTrail.length > 0) {
            out.push({
                path: pathTrail.join('.'),
                label: labelTrail.join(' > '),
                title: cleanSingleLine(node?.title || labelTrail.at(-1) || 'Option', IMPORT_LIMITS.maxTitleLen),
                description: cleanSingleLine(node?.description || '', 280),
                ...merged,
            });
        }
        return out;
    }

    for (let i = 0; i < rawOptions.length && out.length < IMPORT_LIMITS.maxOptionLeaves; i++) {
        const entry = rawOptions[i];
        if (!isPlainObj(entry)) continue;
        const child = isPlainObj(entry.subScenario) ? entry.subScenario : entry;
        const optLabel = cleanSingleLine(child.title || entry.title || `Option ${i + 1}`, 80);
        flattenScenarioOptions(child, merged, [...pathTrail, String(i)], [...labelTrail, optLabel], depth + 1, out);
    }
    return out;
}

function isAdventureOrScenarioObj(obj) {
    if (!isPlainObj(obj)) return false;
    if (Array.isArray(obj.actions) || Array.isArray(obj.history) || (Array.isArray(obj.options) && obj.options.length > 0)) return true;
    if (typeof obj.prompt === 'string' || (Array.isArray(obj.plotComponents) && obj.plotComponents.length > 0)) return true;
    const plots = extractPlotComponents(obj);
    return Boolean(plots.essentials || plots.authorsNote || plots.storySummary || plots.aiInstructions);
}

function isMemoriesArray(arr) {
    return Array.isArray(arr) && arr.length > 0
        && arr.every(x => isPlainObj(x) && typeof (x.text ?? x.memory) === 'string' && !isAiDungeonCardLike(x) && !Array.isArray(x.actions));
}

function makeBranchItem(branch, parentTitle) {
    const title = branch.title && branch.title !== parentTitle ? `${parentTitle} - ${branch.title}` : (branch.title || parentTitle);
    const placeholders = extractUnifiedPlaceholders({
        texts: [branch.prompt, branch.essentials, branch.authorsNote, branch.storySummary, ...extractCardTexts(branch.rawCards)],
    });
    return {
        path: branch.path,
        label: branch.label,
        title,
        description: branch.description,
        essentials: branch.essentials,
        authorsNote: branch.authorsNote,
        storySummary: branch.storySummary,
        aiInstructions: branch.aiInstructions,
        placeholders,
        buildBook: branch.rawCards.length
            ? (opts) => convertAiDungeonCardsToBook(branch.rawCards, opts)
            : null,
        buildMessages: ({ narratorName, placeholderValues, nowIso }) => {
            const opening = applyUnifiedPlaceholders(branch.prompt, placeholderValues).trim();
            return { messages: opening ? [makeNarratorMsg(opening, { narratorName, sendDate: nowIso })] : [], warnings: [] };
        },
    };
}

function buildStoryItem(rawObj, { sourcePath = '', fileName = '', extraCards = [], extraMemories = [], repaired = false } = {}) {
    const obj = unwrapGraphQlObject(rawObj);
    const title = cleanSingleLine(obj.title || obj.name || '', IMPORT_LIMITS.maxTitleLen)
        || baseTitleFromFileName(sourcePath || fileName, 'AI Dungeon Story');
    const description = cleanSingleLine(obj.description || '', 280);
    const plots = extractPlotComponents(obj);
    const actions = Array.isArray(obj.actions) ? obj.actions : (Array.isArray(obj.history) ? obj.history : []);
    const rawCards = [...extractRawCardsFromObject(obj), ...extraCards];
    const memoryBank = [...extractMemoryBankTexts(obj), ...extraMemories];
    const rawOptions = Array.isArray(obj.options) && obj.options.length > 0 ? flattenScenarioOptions(obj) : [];
    const prompt = cleanStr(obj.prompt ?? '').trim();

    const kind = rawOptions.length > 0 ? 'multiple-choice' : (actions.length > 0 ? 'adventure' : 'scenario');
    const options = rawOptions.map(opt => makeBranchItem(opt, title));
    const placeholders = kind === 'multiple-choice'
        ? (options[0]?.placeholders || [])
        : extractUnifiedPlaceholders({
            texts: [prompt, plots.essentials, plots.authorsNote, plots.storySummary, ...extractCardTexts(rawCards)],
        });
    const warnings = repaired ? ['Auto-repaired hand-edited JSON formatting (trailing commas or merged arrays).'] : [];

    return {
        source: 'aidungeon',
        kind,
        isCardsOnly: false,
        title,
        description,
        essentials: plots.essentials,
        authorsNote: plots.authorsNote,
        storySummary: plots.storySummary,
        aiInstructions: plots.aiInstructions,
        aiInstructionsHeading: 'Imported Scenario Guidance',
        memoryBank,
        thirdPerson: plots.thirdPerson,
        placeholders,
        options,
        warnings,
        buildBook: rawCards.length ? (opts) => convertAiDungeonCardsToBook(rawCards, opts) : null,
        buildMessages: ({ playerName, narratorName, placeholderValues, nowIso }) => {
            if (kind === 'adventure') {
                return normalizeAiDungeonActions(actions, { playerName, narratorName, thirdPerson: plots.thirdPerson, nowIso });
            }
            const opening = applyUnifiedPlaceholders(prompt, placeholderValues).trim();
            return { messages: opening ? [makeNarratorMsg(opening, { narratorName, sendDate: nowIso })] : [], warnings: [] };
        },
    };
}

function buildCardsItem(rawCards, { sourcePath = '', fileName = '', repaired = false } = {}) {
    const warnings = [];
    if (repaired) warnings.push('Auto-repaired hand-edited JSON formatting (trailing commas or merged arrays).');
    if (!rawCards.length) warnings.push('This Story Cards file is empty (0 cards).');
    return {
        source: 'aidungeon',
        kind: 'story-cards',
        isCardsOnly: true,
        title: baseTitleFromFileName(sourcePath || fileName, 'AI Dungeon Story Cards'),
        description: '',
        essentials: '',
        authorsNote: '',
        storySummary: '',
        aiInstructions: '',
        placeholders: [],
        options: [],
        warnings,
        buildBook: (opts) => convertAiDungeonCardsToBook(rawCards, opts),
        buildMessages: null,
    };
}

function buildExportTextItem(combinedText, { sourcePath = '', fileName = '', partCount = 1 } = {}) {
    let text = String(combinedText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    let title = '';
    const h1 = /^#\s+([^\n]{1,160})\n+/.exec(text);
    if (h1) {
        title = cleanSingleLine(h1[1], IMPORT_LIMITS.maxTitleLen);
        text = text.slice(h1[0].length).trim();
    }
    if (!title) title = baseTitleFromFileName(sourcePath || fileName, 'Imported AI Dungeon Story');

    const warnings = partCount > 1 ? [`Combined ${partCount} ordered text part(s) from the archive.`] : [];
    return {
        source: 'aidungeon',
        kind: 'export-text',
        isCardsOnly: false,
        title,
        description: '',
        essentials: '',
        authorsNote: '',
        storySummary: '',
        aiInstructions: '',
        placeholders: [],
        options: [],
        warnings,
        buildBook: null,
        buildMessages: ({ playerName, narratorName, nowIso }) => {
            const res = parseAdventureTranscript(text, {
                actionLineRe: EXPORT_PLAYER_LINE_RE,
                preserveRawPrefixed: false,
                chunkProse: false,
                playerName,
                narratorName,
                nowIso,
            });
            const w = res.truncated > 0 ? [`Capped transcript at ${IMPORT_LIMITS.maxPassagesPerStory} passages (${res.truncated} extra block(s) omitted).`] : [];
            return { messages: res.messages, warnings: w };
        },
    };
}

function dirKeyOf(entryPath) {
    const norm = String(entryPath || '').replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return idx >= 0 ? norm.slice(0, idx) : '';
}

export function inspectAiDungeonBundle(files, { fileName = '', skippedBinaryCount = 0, zipWarnings = [] } = {}) {
    const list = Array.isArray(files) ? files : [];
    const warnings = [...zipWarnings];
    if (skippedBinaryCount > 0) warnings.push(`Skipped ${skippedBinaryCount} non-text/media file(s) inside the archive.`);

    const jsonFiles = list.filter(f => /\.json$/i.test(f.path || ''));
    const textFiles = list.filter(f => /\.(?:md|txt)$/i.test(f.path || ''));

    if (!jsonFiles.length && textFiles.length) {
        const sorted = [...textFiles].sort((a, b) =>
            String(a.path || '').localeCompare(String(b.path || ''), undefined, { numeric: true, sensitivity: 'base' }));
        const combined = sorted.map(f => String(f.text || '').replace(/^\uFEFF/, '').trim()).filter(Boolean).join('\n\n');
        if (!combined) throw Object.assign(new Error('The uploaded text file is empty.'), { status: 400 });
        return {
            source: 'aidungeon',
            kind: 'export-text',
            items: [buildExportTextItem(combined, { sourcePath: sorted[0].path, fileName: fileName || sorted[0].path, partCount: sorted.length })],
            warnings,
            skippedBinaryCount,
        };
    }

    if (!jsonFiles.length) {
        throw Object.assign(new Error('No supported JSON, Markdown, or text files were found in this upload.'), { status: 400 });
    }

    const parsedEntries = [];
    for (const jf of jsonFiles) {
        try {
            const parsed = parseLenientJson(jf.text);
            parsedEntries.push({ path: jf.path, dir: dirKeyOf(jf.path), data: parsed.data, repaired: parsed.repaired });
        } catch (err) {
            if (jsonFiles.length === 1) throw err;
            warnings.push(`Skipped unreadable JSON file "${jf.path}".`);
        }
    }
    if (!parsedEntries.length) throw Object.assign(new Error('No valid JSON files were found in this upload.'), { status: 400 });

    const bucketsByDir = new Map();
    const standaloneItems = [];
    let sawSillyTavernOnly = false;
    const getBucket = (dir) => {
        if (!bucketsByDir.has(dir)) bucketsByDir.set(dir, { stories: [], cardPacks: [], memories: [] });
        return bucketsByDir.get(dir);
    };

    for (const entry of parsedEntries) {
        const root = unwrapGraphQlObject(entry.data);
        if (Array.isArray(root)) {
            if (!root.length) getBucket(entry.dir).cardPacks.push({ path: entry.path, cards: [], repaired: entry.repaired });
            else if (root.some(isAdventureOrScenarioObj)) {
                root.forEach((el, i) => {
                    if (isAdventureOrScenarioObj(el)) {
                        standaloneItems.push(buildStoryItem(el, { sourcePath: `${entry.path}#${i + 1}`, fileName: fileName || entry.path, repaired: entry.repaired }));
                    }
                });
            } else if (root.some(isAiDungeonCardLike)) {
                getBucket(entry.dir).cardPacks.push({ path: entry.path, cards: root.filter(isAiDungeonCardLike), repaired: entry.repaired });
            } else if (isMemoriesArray(root)) {
                getBucket(entry.dir).memories.push(...extractMemoryBankTexts({ memories: root }));
            }
            continue;
        }
        if (!isPlainObj(root)) continue;
        if (isPlainObj(root.entries) && !isAdventureOrScenarioObj(root) && !Array.isArray(root.storyCards) && !Array.isArray(root.worldInfo)) {
            sawSillyTavernOnly = true;
            continue;
        }
        if (Array.isArray(root.adventures) || Array.isArray(root.scenarios)) {
            for (const adv of Array.isArray(root.adventures) ? root.adventures : []) {
                if (isAdventureOrScenarioObj(adv)) standaloneItems.push(buildStoryItem(adv, { sourcePath: entry.path, fileName, repaired: entry.repaired }));
            }
            for (const sc of Array.isArray(root.scenarios) ? root.scenarios : []) {
                if (isAdventureOrScenarioObj(sc)) standaloneItems.push(buildStoryItem(sc, { sourcePath: entry.path, fileName, repaired: entry.repaired }));
            }
            const topCards = extractRawCardsFromObject(root);
            if (topCards.length) standaloneItems.push(buildCardsItem(topCards, { sourcePath: entry.path, fileName, repaired: entry.repaired }));
            continue;
        }
        if (isAdventureOrScenarioObj(root)) {
            getBucket(entry.dir).stories.push({ path: entry.path, obj: root, repaired: entry.repaired });
            continue;
        }
        const wrappedCards = extractRawCardsFromObject(root);
        if (wrappedCards.length || Array.isArray(root.storyCards) || Array.isArray(root.worldInfo)) {
            getBucket(entry.dir).cardPacks.push({ path: entry.path, cards: wrappedCards, repaired: entry.repaired });
        } else if (isAiDungeonCardLike(root)) {
            getBucket(entry.dir).cardPacks.push({ path: entry.path, cards: [root], repaired: entry.repaired });
        } else {
            const mems = extractMemoryBankTexts(root);
            if (mems.length) getBucket(entry.dir).memories.push(...mems);
        }
    }

    const items = [...standaloneItems];
    const allStories = [...bucketsByDir.values()].flatMap(b => b.stories);
    if (!standaloneItems.length && allStories.length === 1) {
        const allPacks = [...bucketsByDir.values()].flatMap(b => b.cardPacks);
        const allMems = [...bucketsByDir.values()].flatMap(b => b.memories);
        const st = allStories[0];
        items.push(buildStoryItem(st.obj, {
            sourcePath: st.path, fileName: fileName || st.path,
            extraCards: allPacks.flatMap(p => p.cards), extraMemories: allMems,
            repaired: st.repaired || allPacks.some(p => p.repaired),
        }));
    } else {
        for (const bucket of bucketsByDir.values()) {
            if (bucket.stories.length === 1) {
                const st = bucket.stories[0];
                items.push(buildStoryItem(st.obj, {
                    sourcePath: st.path, fileName: fileName || st.path,
                    extraCards: bucket.cardPacks.flatMap(p => p.cards), extraMemories: bucket.memories,
                    repaired: st.repaired || bucket.cardPacks.some(p => p.repaired),
                }));
            } else {
                for (const st of bucket.stories) items.push(buildStoryItem(st.obj, { sourcePath: st.path, fileName: fileName || st.path, repaired: st.repaired }));
                for (const cp of bucket.cardPacks) items.push(buildCardsItem(cp.cards, { sourcePath: cp.path, fileName: fileName || cp.path, repaired: cp.repaired }));
            }
        }
    }

    if (!items.length) {
        if (sawSillyTavernOnly) {
            throw Object.assign(new Error('This looks like a Depart or SillyTavern Story Cards book ({ entries }). Use "Import Story Cards" instead.'), { status: 400 });
        }
        throw Object.assign(new Error('Unrecognized file format. Expected AI Dungeon, NovelAI, or KoboldAI / KoboldAI Lite exports.'), { status: 400 });
    }

    return {
        source: 'aidungeon',
        kind: items.length > 1 ? 'archive' : items[0].kind,
        items,
        warnings,
        skippedBinaryCount,
    };
}
