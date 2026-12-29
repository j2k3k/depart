/**
 * NovelAI adapter for Depart's External Importers add-on.
 * Supports `.lorebook` (v1-v6), `.scenario` (v0-v3), `.story` (Editor V1 & V2), and decoded PNG `naidata`.
 * Emits canonical `ExternalItem` descriptors consumed by `../index.mjs`.
 */
import {
    IMPORT_LIMITS,
    SAY_PREFIX_RE,
    isPlainObj,
    cleanStr,
    cleanSingleLine,
    baseTitleFromFileName,
    normalizeCardType,
    assembleCardBook,
    parseNovelAiHeaderPlaceholders,
    extractUnifiedPlaceholders,
    applyUnifiedPlaceholders,
    normalizeSayActionText,
    normalizeDoActionText,
    makeNarratorMsg,
    makeUserMsg,
    makeDirectionMsg,
    chunkProseParagraphs,
    parseAdventureTranscript,
} from './common.mjs';
import { MsgpackExt, base64ToUint8Array, unpackMsgpack } from './msgpack-unpack.mjs';

const MAX_HISTORY_DEPTH = 50000;
const REGEX_KEY_RE = /^\/([\s\S]+?)\/([gimsuy]*)$/;
const DOLLAR_REGEX_KEY_RE = /^\$\s*(\/[\s\S]+?\/[gimsuy]*)$/;
const NAI_SOURCE = Object.freeze({ story: 0, action: 1, dialogue: 2, instruction: 10 });

const asMap = (v) => (v instanceof Map ? v : new Map(isPlainObj(v) ? Object.entries(v) : []));
const unwrapExt = (v) => (v instanceof MsgpackExt ? v.value : v);

export function detectNovelAiFormat(data) {
    if (!isPlainObj(data)) return null;
    if (Object.hasOwn(data, 'storyContainerVersion')) return 'story';
    if (isPlainObj(data.content) && (typeof data.content.document === 'string' || isPlainObj(data.content.story))) return 'story';
    if (Object.hasOwn(data, 'scenarioVersion')) return 'scenario';
    if (Object.hasOwn(data, 'lorebookVersion') && Array.isArray(data.entries)) return 'lorebook';
    return null;
}

function normalizeNovelAiKeyList(rawKeys, { values = null, defaults = null } = {}) {
    const primary = [];
    const compoundPairs = [];
    let simplifiedCompound = false;

    const pushUnique = (arr, val) => {
        const clean = String(val || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, IMPORT_LIMITS.maxKeyLen);
        if (!clean || arr.length >= IMPORT_LIMITS.maxKeysPerCard) return;
        if (!arr.some(x => x.toLowerCase() === clean.toLowerCase())) arr.push(clean);
    };

    for (const raw of Array.isArray(rawKeys) ? rawKeys : []) {
        if (typeof raw !== 'string') continue;
        const k = applyUnifiedPlaceholders(raw, values, defaults).trim();
        if (!k) continue;
        const dollarRx = DOLLAR_REGEX_KEY_RE.exec(k);
        if (dollarRx) { pushUnique(primary, dollarRx[1]); continue; }
        if (REGEX_KEY_RE.test(k)) { pushUnique(primary, k); continue; }
        if (k.includes('&')) {
            const parts = k.split('&').map(s => s.trim()).filter(Boolean);
            if (parts.length >= 2) {
                if (parts.length > 2) simplifiedCompound = true;
                compoundPairs.push([parts[0], parts[1]]);
                continue;
            }
        }
        pushUnique(primary, k);
    }

    const secondary = [];
    if (compoundPairs.length > 0) {
        const distinctLefts = new Set(compoundPairs.map(([a]) => a.toLowerCase()));
        if (primary.length === 0 && distinctLefts.size === 1) {
            pushUnique(primary, compoundPairs[0][0]);
            for (const [, b] of compoundPairs) pushUnique(secondary, b);
        } else {
            simplifiedCompound = true;
            for (const [a, b] of compoundPairs) { pushUnique(primary, a); pushUnique(secondary, b); }
        }
    }

    return { keys: primary, secondaryKeys: secondary, selective: secondary.length > 0, selectiveLogic: 0, simplifiedCompound };
}

export function convertNovelAiLorebookToBook(
    rawLorebook,
    { maxCards = IMPORT_LIMITS.maxCardsPerBook, makeSpeakerId = null, placeholderValues = null, placeholderDefaults = null } = {},
) {
    if (!isPlainObj(rawLorebook)) {
        return { book: { entries: {} }, stats: { totalRaw: 0, imported: 0, disabledCount: 0, byType: {} }, warnings: [] };
    }
    const categoryMap = new Map();
    for (const cat of Array.isArray(rawLorebook.categories) ? rawLorebook.categories : []) {
        if (isPlainObj(cat) && cat.id) {
            categoryMap.set(String(cat.id), { name: cleanSingleLine(cat.name ?? '', 80), enabled: cat.enabled !== false });
        }
    }

    const rawEntries = Array.isArray(rawLorebook.entries) ? rawLorebook.entries : [];
    const normalized = [];
    let advancedConditionsCount = 0;
    let simplifiedCompoundCount = 0;

    for (const raw of rawEntries) {
        if (!isPlainObj(raw)) continue;
        const content = applyUnifiedPlaceholders(cleanStr(raw.text ?? '', IMPORT_LIMITS.maxCardFieldLen), placeholderValues, placeholderDefaults).trim();
        const rawTitle = applyUnifiedPlaceholders(cleanSingleLine(raw.displayName ?? '', IMPORT_LIMITS.maxTitleLen), placeholderValues, placeholderDefaults);
        const keyInfo = normalizeNovelAiKeyList(raw.keys, { values: placeholderValues, defaults: placeholderDefaults });
        if (!content && !rawTitle && !keyInfo.keys.length) continue;

        const cat = raw.category ? categoryMap.get(String(raw.category)) : null;
        const catDisabled = Boolean(cat && cat.enabled === false);
        const { departType, customTypeLabel } = normalizeCardType(cat?.name || '', 'lore');
        const hiddenBits = [];
        if (customTypeLabel) hiddenBits.push(`[Imported category: ${customTypeLabel}]`);
        if (catDisabled) hiddenBits.push(`[Imported disabled via NovelAI category "${cat.name || 'Category'}"]`);

        if ((Array.isArray(raw.advancedConditions) && raw.advancedConditions.length) || (Array.isArray(raw.conditions) && raw.conditions.length)) {
            advancedConditionsCount++;
        }
        if (keyInfo.simplifiedCompound) simplifiedCompoundCount++;

        const effectiveKeys = keyInfo.keys.length ? keyInfo.keys : (rawTitle ? [rawTitle] : []);
        const rawPriority = raw.contextConfig?.budgetPriority;
        normalized.push({
            title: rawTitle || effectiveKeys[0] || 'Untitled Card',
            departType,
            keys: effectiveKeys,
            secondaryKeys: keyInfo.secondaryKeys,
            selective: keyInfo.selective,
            selectiveLogic: keyInfo.selectiveLogic,
            content,
            hiddenNotes: hiddenBits.join('\n'),
            constant: Boolean(raw.forceActivation),
            disable: catDisabled || raw.enabled === false,
            order: Number.isFinite(Number(rawPriority)) ? Number(rawPriority) : 100,
        });
    }

    const res = assembleCardBook(normalized, { maxCards, makeSpeakerId });
    const warnings = [...res.warnings];
    if (res.stats.disabledCount > 0) {
        warnings.push(`Preserved ${res.stats.disabledCount} disabled NovelAI lorebook entr${res.stats.disabledCount === 1 ? 'y' : 'ies'} as disabled Story Cards (you can re-enable them in Story Tools -> Cards).`);
    }
    if (advancedConditionsCount > 0) {
        warnings.push(`${advancedConditionsCount} lorebook entr${advancedConditionsCount === 1 ? 'y uses' : 'ies use'} NovelAI v6 Advanced Conditions (imported as standard keyword/Always On cards).`);
    }
    if (simplifiedCompoundCount > 0) {
        warnings.push(`${simplifiedCompoundCount} lorebook entr${simplifiedCompoundCount === 1 ? 'y' : 'ies'} had multi-part "&" compound keys simplified into primary/secondary triggers.`);
    }

    return {
        book: res.book,
        stats: { ...res.stats, totalRaw: rawEntries.length, advancedConditionsCount, simplifiedCompoundCount },
        warnings,
    };
}

function applyDiffToSection(diffExt, sec) {
    const outer = unwrapExt(diffExt);
    const d = outer instanceof MsgpackExt ? outer : diffExt;
    const type = d instanceof MsgpackExt ? d.type : 0;
    const v = unwrapExt(d) || {};
    if (type === 42 && isPlainObj(v.to)) return { ...v.to };
    const out = { ...sec };
    let text = typeof out.text === 'string' ? out.text : '';
    let pos = 0;
    for (const part of Array.isArray(v.parts) ? v.parts : []) {
        if (!isPlainObj(part)) continue;
        pos = Math.max(0, Math.min(text.length, pos + Number(part.from || 0)));
        const delLen = typeof part.delete === 'string' ? part.delete.length : 0;
        const ins = typeof part.insert === 'string' ? part.insert : '';
        text = text.slice(0, pos) + ins + text.slice(pos + delLen);
        pos += ins.length;
    }
    out.text = text;
    if (v.source !== undefined) out.source = Number(sec.source || 0) + Number(v.source || 0);
    return out;
}

function applyChangeMap(state, rawChanges) {
    const changes = asMap(rawChanges);
    const creates = [], updates = [], removes = [];
    for (const [k, raw] of changes) {
        const id = Number(k), c = unwrapExt(raw);
        if (!isPlainObj(c)) continue;
        if (c.type === 0) creates.push([id, c]);
        else if (c.type === 1) updates.push([id, c]);
        else if (c.type === 2) removes.push(id);
    }
    for (const [id, c] of creates) {
        const sec = unwrapExt(c.section);
        if (!isPlainObj(sec)) continue;
        state.sections.set(id, { ...sec });
        const clean = state.order.filter(x => x !== id);
        const afterId = Number(c.after || 0);
        const idx = afterId ? clean.indexOf(afterId) : -1;
        state.order = !afterId ? [id, ...clean] : (idx < 0 ? [...clean, id] : [...clean.slice(0, idx + 1), id, ...clean.slice(idx + 1)]);
    }
    for (const [id, c] of updates) {
        const cur = state.sections.get(id);
        if (cur && c.diff) state.sections.set(id, applyDiffToSection(c.diff, cur));
    }
    for (const id of removes) {
        state.sections.delete(id);
        state.order = state.order.filter(x => x !== id);
    }
}

function decodeNovelAiDocumentSections(documentBase64) {
    const docObj = unwrapExt(unpackMsgpack(base64ToUint8Array(documentBase64)));
    if (!isPlainObj(docObj)) throw Object.assign(new Error('NovelAI document payload did not decode to a valid document object.'), { status: 400 });

    const sectionMap = asMap(docObj.sections);
    const order = Array.isArray(docObj.order) ? docObj.order.map(Number) : [];
    let orderedSections = [];

    if (sectionMap.size > 0 && order.length > 0) {
        for (const id of order) {
            const sec = unwrapExt(sectionMap.get(id) ?? sectionMap.get(String(id)));
            if (isPlainObj(sec)) orderedSections.push(sec);
        }
    } else {
        const hist = unwrapExt(docObj.history);
        if (isPlainObj(hist)) {
            const byId = new Map();
            for (const [k, v] of asMap(hist.nodes)) {
                const node = unwrapExt(v);
                if (isPlainObj(node)) byId.set(Number(k), node);
            }
            const rootId = Number(hist.root);
            const path = [];
            const visited = new Set();
            let cur = Number(hist.current);
            while (cur !== undefined && byId.has(cur)) {
                if (visited.has(cur) || path.length >= MAX_HISTORY_DEPTH) {
                    throw Object.assign(new Error('NovelAI document history contains a cycle or exceeds depth limits.'), { status: 400 });
                }
                visited.add(cur);
                path.push(cur);
                if (cur === rootId) break;
                const parent = byId.get(cur).parent;
                cur = (parent === undefined || parent === null) ? undefined : Number(parent);
            }
            path.reverse();
            const state = { sections: new Map(), order: [] };
            for (const nodeId of path) applyChangeMap(state, byId.get(nodeId)?.changes);
            if (docObj.dirtySections) applyChangeMap(state, docObj.dirtySections);
            orderedSections = state.order.map(id => state.sections.get(id)).filter(Boolean);
        }
    }

    return orderedSections
        .filter(sec => (sec.type === undefined || sec.type === 1) && typeof sec.text === 'string')
        .map(sec => ({ text: cleanStr(sec.text), source: Number(sec.source || 0) }));
}

function extractV1StoryText(storyObj) {
    if (!isPlainObj(storyObj)) return '';
    if (Array.isArray(storyObj.fragments) && storyObj.fragments.length > 0) {
        return storyObj.fragments.filter(f => isPlainObj(f) && typeof f.data === 'string').map(f => cleanStr(f.data)).join('');
    }
    if (Array.isArray(storyObj.datablocks) && storyObj.datablocks.length > 0) {
        const blocks = storyObj.datablocks;
        const chain = [];
        const visited = new Set();
        const curIdx = Number(storyObj.currentBlock);
        if (Number.isInteger(curIdx) && curIdx >= 0 && curIdx < blocks.length) {
            let idx = curIdx;
            while (Number.isInteger(idx) && idx >= 0 && idx < blocks.length && !visited.has(idx) && chain.length < MAX_HISTORY_DEPTH) {
                visited.add(idx); chain.push(blocks[idx]);
                const prev = blocks[idx]?.prevBlock;
                idx = (prev === null || prev === undefined || prev === -1) ? -1 : Number(prev);
            }
            chain.reverse();
        } else {
            let idx = 0;
            while (Number.isInteger(idx) && idx >= 0 && idx < blocks.length && !visited.has(idx) && chain.length < MAX_HISTORY_DEPTH) {
                visited.add(idx); chain.push(blocks[idx]);
                const next = Array.isArray(blocks[idx]?.nextBlock) ? blocks[idx].nextBlock[0] : blocks[idx]?.nextBlock;
                idx = (next === null || next === undefined || next === -1) ? -1 : Number(next);
            }
        }
        return chain.filter(b => isPlainObj(b) && typeof b.data === 'string').map(b => cleanStr(b.data)).join('');
    }
    return '';
}

function convertSectionsToDepartMessages(sections, { isAdventure = false, includeInstructions = true, playerName = 'Traveler', narratorName = 'Depart Narrator', nowIso = new Date().toISOString() } = {}) {
    const messages = [];
    let proseBuf = [];
    let truncated = 0;
    const maxPassages = IMPORT_LIMITS.maxPassagesPerStory;

    const flushProse = () => {
        if (!proseBuf.length) return;
        const { chunks, truncated: tr } = chunkProseParagraphs(proseBuf, { maxPassages: Math.max(0, maxPassages - messages.length) });
        proseBuf = [];
        truncated += tr;
        for (const chunk of chunks) messages.push(makeNarratorMsg(chunk, { narratorName, sendDate: nowIso }));
    };
    const pushUser = (msg) => {
        if (!msg) return;
        if (messages.length >= maxPassages) { truncated++; return; }
        messages.push(msg);
    };

    for (const sec of sections) {
        const text = cleanStr(sec.text).trim();
        if (!text) continue;
        const src = sec.source || 0;
        if (src === NAI_SOURCE.action) {
            flushProse();
            const mes = SAY_PREFIX_RE.test(text) ? normalizeSayActionText(text, { playerName }) : normalizeDoActionText(text, { playerName, preserveRawPrefixed: true });
            if (mes) pushUser(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
        } else if (src === NAI_SOURCE.dialogue) {
            flushProse();
            const mes = normalizeSayActionText(text, { playerName });
            if (mes) pushUser(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
        } else if (src === NAI_SOURCE.instruction) {
            if (includeInstructions) { flushProse(); pushUser(makeDirectionMsg(text, { playerName, sendDate: nowIso })); }
        } else if (isAdventure && /^>\s+/.test(text)) {
            flushProse();
            const mes = SAY_PREFIX_RE.test(text) ? normalizeSayActionText(text, { playerName }) : normalizeDoActionText(text, { playerName, preserveRawPrefixed: true });
            if (mes) pushUser(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
        } else {
            for (const p of text.split(/\n{2,}/)) if (p.trim()) proseBuf.push(p.trim());
        }
    }
    flushProse();
    const warnings = truncated > 0 ? [`Capped story at ${maxPassages} passages (${truncated} extra block(s) omitted).`] : [];
    return { messages, warnings };
}

function extractNovelAiSystemGuidance(contentObj) {
    if (!isPlainObj(contentObj)) return '';
    const bits = [];
    const sysPrompts = contentObj.messageSettings?.systemPrompts;
    if (isPlainObj(sysPrompts)) {
        const model = String(contentObj.settings?.model || '');
        const picked = cleanStr((model && sysPrompts[model]) || Object.values(sysPrompts).find(v => typeof v === 'string' && v.trim()) || '').trim();
        if (picked) bits.push(picked);
    }
    if (isPlainObj(contentObj.attg)) {
        const genres = Array.isArray(contentObj.attg.genre) ? contentObj.attg.genre.map(s => cleanSingleLine(s, 60)).filter(Boolean) : [];
        const tags = Array.isArray(contentObj.attg.tags) ? contentObj.attg.tags.map(s => cleanSingleLine(s, 60)).filter(Boolean) : [];
        const parts = [...(genres.length ? [`Genre: ${genres.join(', ')}`] : []), ...(tags.length ? [`Tags: ${tags.join(', ')}`] : [])];
        if (parts.length) bits.push(`[ ${parts.join('; ')} ]`);
    }
    return bits.join('\n\n').trim();
}

export function inspectNovelAiData(data, { fileName = '', fromPng = false, repaired = false } = {}) {
    const fmt = detectNovelAiFormat(data);
    if (!fmt) throw Object.assign(new Error('Not a recognized NovelAI .lorebook, .scenario, or .story file.'), { status: 400 });

    const baseWarnings = [];
    if (fromPng) baseWarnings.push(`Decoded NovelAI ${fmt === 'scenario' ? 'Scenario' : 'Lorebook'} embedded inside PNG (naidata chunk).`);
    if (repaired) baseWarnings.push('Auto-repaired hand-edited JSON formatting.');

    if (fmt === 'lorebook') {
        const hasEntries = Array.isArray(data.entries) && data.entries.length > 0;
        if (!hasEntries) baseWarnings.push('This NovelAI Lorebook has 0 importable entries.');
        return {
            source: 'novelai',
            kind: fromPng ? 'novelai-png-lorebook' : 'novelai-lorebook',
            isCardsOnly: true,
            title: baseTitleFromFileName(fileName, 'NovelAI Lorebook'),
            description: '',
            essentials: '',
            authorsNote: '',
            storySummary: '',
            aiInstructions: '',
            placeholders: [],
            options: [],
            warnings: baseWarnings,
            buildBook: (opts) => convertNovelAiLorebookToBook(data, opts),
            buildMessages: null,
        };
    }

    if (fmt === 'scenario') {
        const ctx = Array.isArray(data.context) ? data.context : [];
        const memory = cleanStr(ctx[0]?.text ?? data.memory ?? '').trim();
        const authorsNote = cleanStr(ctx[1]?.text ?? data.authorsNote ?? '').trim();
        const { definitions, strippedPrompt } = parseNovelAiHeaderPlaceholders(data.prompt ?? '');
        const loreTexts = isPlainObj(data.lorebook) && Array.isArray(data.lorebook.entries)
            ? data.lorebook.entries.flatMap(e => (isPlainObj(e) ? [e.displayName, e.text, ...(Array.isArray(e.keys) ? e.keys : [])] : []))
            : [];
        const placeholders = extractUnifiedPlaceholders({
            texts: [strippedPrompt, memory, authorsNote, ...loreTexts],
            definitions,
            structured: data.placeholders,
        });
        const defaultPlaceholderMap = Object.fromEntries(placeholders.filter(p => p.defaultValue).map(p => [p.token, p.defaultValue]));
        const isAdventure = Boolean(data.isTA || data.settings?.prefix === 'special_openings' || data.settings?.mode === 1);

        return {
            source: 'novelai',
            kind: fromPng ? 'novelai-png-scenario' : 'novelai-scenario',
            isCardsOnly: false,
            title: cleanSingleLine(data.title || '', IMPORT_LIMITS.maxTitleLen) || baseTitleFromFileName(fileName, 'NovelAI Scenario'),
            description: cleanSingleLine(data.description || '', 280),
            essentials: memory,
            authorsNote,
            storySummary: '',
            aiInstructions: '',
            placeholders,
            defaultPlaceholderMap,
            options: [],
            warnings: baseWarnings,
            buildBook: isPlainObj(data.lorebook) ? (opts) => convertNovelAiLorebookToBook(data.lorebook, opts) : null,
            buildMessages: ({ playerName, narratorName, placeholderValues, placeholderDefaults, nowIso }) => {
                const opening = applyUnifiedPlaceholders(strippedPrompt, placeholderValues, placeholderDefaults).trim();
                if (!opening) return { messages: [], warnings: [] };
                return convertSectionsToDepartMessages(
                    opening.split(/\n{2,}/).map(p => ({ text: p, source: NAI_SOURCE.story })),
                    { isAdventure, playerName, narratorName, nowIso },
                );
            },
        };
    }

    // NovelAI `.story` (Editor V2 or V1)
    const meta = isPlainObj(data.metadata) ? data.metadata : {};
    const content = isPlainObj(data.content) ? data.content : {};
    const ctx = Array.isArray(content.context) ? content.context : [];
    const memory = cleanStr(ctx[0]?.text ?? content.memory ?? '').trim();
    const authorsNote = cleanStr(ctx[1]?.text ?? content.authorsNote ?? '').trim();
    const isAdventure = Boolean(meta.isTA || content.settings?.mode === 1 || content.settings?.prefix === 'special_openings');
    const isV2 = typeof content.document === 'string' && content.document.trim().length > 0;
    const decodedSections = isV2 ? decodeNovelAiDocumentSections(content.document) : null;
    const v1Text = isV2 ? '' : extractV1StoryText(content.story);
    const instructionCount = isV2 ? decodedSections.filter(s => s.source === NAI_SOURCE.instruction).length : 0;

    if (Array.isArray(content.ephemeralContext) && content.ephemeralContext.length > 0) {
        baseWarnings.push(`Skipped ${content.ephemeralContext.length} NovelAI ephemeral context rule(s) (Depart uses Plot Essentials and Author's Note).`);
    }

    return {
        source: 'novelai',
        kind: isV2 ? 'novelai-story-v2' : 'novelai-story-v1',
        isCardsOnly: false,
        title: cleanSingleLine(meta.title || data.title || '', IMPORT_LIMITS.maxTitleLen) || baseTitleFromFileName(fileName, 'NovelAI Story'),
        description: cleanSingleLine(meta.description || '', 280),
        essentials: memory,
        authorsNote,
        storySummary: '',
        aiInstructions: extractNovelAiSystemGuidance(content),
        aiInstructionsHeading: 'Imported NovelAI Guidance',
        instructionCount,
        placeholders: [],
        options: [],
        warnings: baseWarnings,
        buildBook: isPlainObj(content.lorebook) ? (opts) => convertNovelAiLorebookToBook(content.lorebook, opts) : null,
        buildMessages: ({ playerName, narratorName, includeInstructions = true, nowIso }) => {
            if (isV2) {
                return convertSectionsToDepartMessages(decodedSections, { isAdventure, includeInstructions, playerName, narratorName, nowIso });
            }
            const res = parseAdventureTranscript(v1Text, {
                actionLineRe: isAdventure ? /^>\s+\S/ : null,
                preserveRawPrefixed: true,
                chunkProse: true,
                playerName,
                narratorName,
                nowIso,
            });
            const w = res.truncated > 0 ? [`Capped story at ${IMPORT_LIMITS.maxPassagesPerStory} passages (${res.truncated} extra block(s) omitted).`] : [];
            return { messages: res.messages, warnings: w };
        },
    };
}
