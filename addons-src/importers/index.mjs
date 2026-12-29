/**
 * Depart External Importers Add-on Entrypoint (AI Dungeon + NovelAI + KoboldAI / KoboldAI Lite).
 *
 * Pure in-memory parser & canonical Depart artifact compiler:
 *  - ZERO filesystem writes (Depart core owns all disk I/O, Try 409 locks, and atomic commits)
 *  - ZERO imports outside this add-on folder
 *  - ONE canonical `summarizeExternalItem` + ONE `buildCommitItem` shared across all 3 platforms
 */
import {
    IMPORT_LIMITS,
    isPlainObj,
    cleanSingleLine,
    parseLenientJson,
    applyUnifiedPlaceholders,
    buildDepartStoryHeader,
} from './lib/common.mjs';
import { isZipBuffer, readZipTextEntries, ZIP_LIMITS } from './lib/zip-reader.mjs';
import { isAiDungeonCardLike, convertAiDungeonCardsToBook, inspectAiDungeonBundle } from './lib/aidungeon.mjs';
import { detectNovelAiFormat, convertNovelAiLorebookToBook, inspectNovelAiData } from './lib/novelai.mjs';
import { detectKoboldFormat, convertKoboldWorldInfoToBook, inspectKoboldData } from './lib/koboldai.mjs';

export const LIMITS = IMPORT_LIMITS;
const MAX_BASE64_LEN = Math.ceil((ZIP_LIMITS.maxArchiveBytes * 4) / 3) + 128;
const MAX_TEXT_UPLOAD_BYTES = 25 * 1024 * 1024;

function rejectNonStoryFormat(data) {
    if (!isPlainObj(data)) return;
    if (data.format === 'koboldai-lite-browser-backup' || typeof data.kcpp_lzma_b64 === 'string') {
        throw Object.assign(new Error('This is a compressed KoboldAI Lite browser backup (LZMA). In KoboldAI Lite, open the individual story and use Save / Export Story (.json) instead.'), { status: 400 });
    }
    if (data.spec === 'chara_card_v2' || data.spec === 'chara_card_v3') {
        throw Object.assign(new Error('This is a SillyTavern V2/V3 Character Card JSON. Export it as a PNG card and use "Import Character Card (.png)" below.'), { status: 400 });
    }
    if (Object.hasOwn(data, 'presetVersion') || Object.hasOwn(data, 'moduleVersion')) {
        throw Object.assign(new Error('This looks like a NovelAI sampler preset or AI module, not a story, scenario, or lorebook.'), { status: 400 });
    }
    if (Array.isArray(data.bannedSequenceGroups) && !Object.hasOwn(data, 'content') && !Object.hasOwn(data, 'scenarioVersion')) {
        throw Object.assign(new Error('This is a NovelAI banned-tokens (.badwords) file, not a story, scenario, or lorebook.'), { status: 400 });
    }
}

const looksJsonText = (text) => {
    const t = String(text ?? '').replace(/^\uFEFF/, '').trimStart();
    return t.startsWith('{') || t.startsWith('[');
};

function summarizeBranch(branch) {
    const bookRes = branch.buildBook ? branch.buildBook({ includeCharCreator: 'auto', includeScriptCards: false }) : null;
    return {
        path: branch.path,
        label: branch.label,
        title: branch.title,
        description: branch.description,
        cardCount: bookRes?.stats?.imported || 0,
        charCreatorCardCount: bookRes?.stats?.charCreatorFound || 0,
        scriptCardCount: bookRes?.stats?.scriptConfigFound || 0,
        hasEssentials: Boolean(branch.essentials),
        hasAuthorsNote: Boolean(branch.authorsNote),
        hasStorySummary: Boolean(branch.storySummary),
        hasAiInstructions: Boolean(branch.aiInstructions),
        placeholders: branch.placeholders || [],
    };
}

function summarizeExternalItem(item, index) {
    const bookRes = item.buildBook
        ? item.buildBook({ includeCharCreator: 'auto', includeScriptCards: false, placeholderDefaults: item.defaultPlaceholderMap || null })
        : null;
    const msgRes = (!item.isCardsOnly && item.kind !== 'multiple-choice' && item.buildMessages)
        ? item.buildMessages({
            playerName: item.chatName || 'Traveler',
            narratorName: 'Depart Narrator',
            placeholderValues: null,
            placeholderDefaults: item.defaultPlaceholderMap || null,
            includeInstructions: true,
            nowIso: '',
        })
        : null;

    const warnings = [...new Set([...(item.warnings || []), ...(bookRes?.warnings || []), ...(msgRes?.warnings || [])])];
    return {
        index,
        source: item.source,
        kind: item.kind,
        isCardsOnly: Boolean(item.isCardsOnly),
        title: item.title,
        description: item.description || '',
        ...(item.modeLabel ? { modeLabel: item.modeLabel } : {}),
        ...(item.chatName ? { chatName: item.chatName } : {}),
        ...(Array.isArray(item.chatOpponents) && item.chatOpponents.length ? { chatOpponents: item.chatOpponents } : {}),
        passageCount: item.isCardsOnly ? 0 : (item.kind === 'multiple-choice' ? 1 : (msgRes?.messages?.length || 0)),
        cardCount: bookRes?.stats?.imported || 0,
        rawCardCount: bookRes?.stats?.totalRaw || 0,
        disabledCardCount: bookRes?.stats?.disabledCount || 0,
        cardsByType: bookRes?.stats?.byType || {},
        charCreatorCardCount: bookRes?.stats?.charCreatorFound || 0,
        scriptCardCount: bookRes?.stats?.scriptConfigFound || 0,
        hasEssentials: Boolean(item.essentials),
        hasAuthorsNote: Boolean(item.authorsNote),
        hasStorySummary: Boolean(item.storySummary),
        hasAiInstructions: Boolean(item.aiInstructions),
        memoryBankCount: Array.isArray(item.memoryBank) ? item.memoryBank.length : 0,
        hasPersonalNotes: Boolean(item.personalNotes),
        instructionCount: Number(item.instructionCount || 0),
        placeholders: item.placeholders || [],
        options: Array.isArray(item.options) ? item.options.map(summarizeBranch) : [],
        warnings,
    };
}

function extractSourceFiles({ fileName: rawFileName, text, contentBase64, isPngBuffer, readPngTextChunks }) {
    const fileName = String(rawFileName || 'upload.json').trim().slice(0, 200) || 'upload.json';
    const hasBase64 = typeof contentBase64 === 'string' && contentBase64.trim().length > 0;
    const hasText = typeof text === 'string';

    if (hasBase64) {
        const cleanB64 = contentBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
        if (!cleanB64 || cleanB64.length > MAX_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
            throw Object.assign(new Error('Invalid or oversized upload payload (max 25 MB).'), { status: 413 });
        }
        const buf = Buffer.from(cleanB64, 'base64');
        if (!buf.length || buf.length > ZIP_LIMITS.maxArchiveBytes) {
            throw Object.assign(new Error('Upload exceeds the 25 MB limit.'), { status: 413 });
        }
        if (isZipBuffer(buf) || /\.(?:zip|kaistory)$/i.test(fileName)) {
            return { fileName, fromZip: true, fromPng: false, ...readZipTextEntries(buf) };
        }
        if ((typeof isPngBuffer === 'function' && isPngBuffer(buf)) || /\.png$/i.test(fileName)) {
            if (typeof isPngBuffer === 'function' && !isPngBuffer(buf)) {
                throw Object.assign(new Error('Invalid PNG file.'), { status: 400 });
            }
            const texts = typeof readPngTextChunks === 'function' ? readPngTextChunks(buf) : {};
            if (texts.naidata) {
                const rawNaiB64 = String(texts.naidata).replace(/\s+/g, '');
                if (!rawNaiB64 || rawNaiB64.length > MAX_BASE64_LEN) {
                    throw Object.assign(new Error('Embedded NovelAI PNG metadata exceeds the 25 MB limit.'), { status: 413 });
                }
                const decodedBuf = Buffer.from(rawNaiB64, 'base64');
                if (!decodedBuf.length || decodedBuf.length > MAX_TEXT_UPLOAD_BYTES) {
                    throw Object.assign(new Error('Embedded NovelAI PNG metadata exceeds the 25 MB limit.'), { status: 413 });
                }
                return { fileName, fromZip: false, fromPng: true, files: [{ path: fileName, text: decodedBuf.toString('utf8') }], skippedBinaryCount: 0, warnings: [] };
            }
            if (texts.ccv3 || texts.chara) {
                throw Object.assign(new Error('This PNG is a V2/V3 Character Card. Use "Import Character Card (.png)" below instead.'), { status: 400 });
            }
            throw Object.assign(new Error('This PNG does not contain NovelAI lorebook or scenario metadata (naidata chunk).'), { status: 400 });
        }
        return { fileName, fromZip: false, fromPng: false, files: [{ path: fileName, text: buf.toString('utf8') }], skippedBinaryCount: 0, warnings: [] };
    }

    if (hasText) {
        if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_UPLOAD_BYTES) {
            throw Object.assign(new Error('Upload exceeds the 25 MB limit.'), { status: 413 });
        }
        return { fileName, fromZip: false, fromPng: false, files: [{ path: fileName, text }], skippedBinaryCount: 0, warnings: [] };
    }

    throw Object.assign(new Error('Missing file payload (provide text or contentBase64).'), { status: 400 });
}

export function inspectUpload(payload) {
    const src = extractSourceFiles(payload);
    const { files, fileName, fromZip, fromPng, skippedBinaryCount, warnings: zipWarnings } = src;
    const warnings = [...zipWarnings];
    if (skippedBinaryCount > 0) warnings.push(`Skipped ${skippedBinaryCount} non-text/media file(s) inside the archive.`);

    let bundle;
    if (fromZip) {
        const storyJsonEntry = files.find(f => /(?:^|\/)story\.json$/i.test(String(f.path || '')));
        let koboldItem = null;
        if (storyJsonEntry && looksJsonText(storyJsonEntry.text)) {
            let parsed = null;
            try { parsed = parseLenientJson(storyJsonEntry.text); } catch { parsed = null; }
            if (parsed && detectKoboldFormat(parsed.data)) {
                koboldItem = inspectKoboldData(parsed.data, {
                    fileName: fileName || storyJsonEntry.path,
                    fromKaistory: /\.kaistory$/i.test(fileName) || parsed.data?.file_version != null,
                    repaired: parsed.repaired,
                });
            }
        }
        if (koboldItem) {
            bundle = { source: 'koboldai', kind: koboldItem.kind, items: [koboldItem], warnings, skippedBinaryCount };
        } else {
            const hasRisuCard = files.some(f => /(?:^|\/)card\.json$/i.test(String(f.path || '')))
                && !files.some(f => /(?:^|\/)(?:story|adventure|scenario)s?\.json$/i.test(String(f.path || '')));
            if (hasRisuCard && /\.charx$/i.test(fileName)) {
                throw Object.assign(new Error('RisuAI .charx character archives are not supported here. Export a V2/V3 PNG card and use "Import Character Card (.png)" below.'), { status: 400 });
            }
            bundle = inspectAiDungeonBundle(files, { fileName, skippedBinaryCount, zipWarnings });
        }
    } else if (!files.length) {
        throw Object.assign(new Error('No readable files were found in this upload.'), { status: 400 });
    } else {
        const single = files[0];
        const text = String(single?.text ?? '');
        if (looksJsonText(text)) {
            const parsed = parseLenientJson(text);
            rejectNonStoryFormat(parsed.data);
            if (detectNovelAiFormat(parsed.data)) {
                const item = inspectNovelAiData(parsed.data, { fileName: fileName || single.path, fromPng, repaired: parsed.repaired });
                bundle = { source: 'novelai', kind: item.kind, items: [item], warnings, skippedBinaryCount };
            } else if (detectKoboldFormat(parsed.data)) {
                const item = inspectKoboldData(parsed.data, { fileName: fileName || single.path, fromKaistory: false, repaired: parsed.repaired });
                bundle = { source: 'koboldai', kind: item.kind, items: [item], warnings, skippedBinaryCount };
            } else {
                const jsonHintPath = /\.json$/i.test(single.path || '') ? single.path : `${single.path || fileName || 'upload'}.json`;
                bundle = inspectAiDungeonBundle([{ path: jsonHintPath, text }], { fileName: fileName || single.path, skippedBinaryCount, zipWarnings });
            }
        } else {
            const txtHintPath = /\.(?:md|txt)$/i.test(single.path || '') ? single.path : `${single.path || fileName || 'transcript'}.txt`;
            bundle = inspectAiDungeonBundle([{ path: txtHintPath, text }], { fileName: fileName || single.path, skippedBinaryCount, zipWarnings });
        }
    }

    return {
        ...bundle,
        fileName,
        summaries: bundle.items.map((it, idx) => summarizeExternalItem(it, idx)),
    };
}

/**
 * Single canonical Depart story/book compiler for every external platform item.
 */
export function buildCommitItem(
    item,
    {
        title = '',
        bookName = '',
        playerName = 'Traveler',
        narratorName = 'Depart Narrator',
        optionPath = '',
        placeholderValues = null,
        includeCharCreator = 'auto',
        includeScriptCards = false,
        aiInstructionsMode = 'skip',
        includeMemoryBank = false,
        includeInstructions = true,
        includePersonalNotes = false,
        makeIntegrity = () => `ext-${Date.now().toString(36)}`,
        makeSpeakerId = null,
        nowIso = new Date().toISOString(),
        nowMs = Date.now(),
    } = {},
) {
    if (!item || typeof item !== 'object') throw Object.assign(new Error('Invalid import selection.'), { status: 400 });
    const cleanPlayer = cleanSingleLine(playerName, 80) || 'Traveler';
    const cleanNarrator = cleanSingleLine(narratorName, 80) || 'Depart Narrator';

    if (item.isCardsOnly) {
        const finalBookName = cleanSingleLine(bookName || title || item.title, IMPORT_LIMITS.maxTitleLen) || 'Imported Story Cards';
        const converted = item.buildBook({ includeCharCreator, includeScriptCards, makeSpeakerId });
        return { kind: 'story-cards', bookName: finalBookName, book: converted.book, cardStats: converted.stats, warnings: converted.warnings };
    }

    let active = item;
    if (item.kind === 'multiple-choice') {
        const chosen = (optionPath && item.options.find(o => o.path === String(optionPath))) || item.options[0];
        if (!chosen) throw Object.assign(new Error('This Multiple Choice scenario has no importable options.'), { status: 400 });
        active = { ...item, ...chosen };
    }

    const pVals = isPlainObj(placeholderValues) ? placeholderValues : null;
    const pDefs = isPlainObj(active.defaultPlaceholderMap) ? active.defaultPlaceholderMap : null;
    const macroPair = typeof active.macroSub === 'function' ? active.macroSub({ playerName: cleanPlayer, narratorName: cleanNarrator }) : null;
    const sub = (s) => {
        let out = applyUnifiedPlaceholders(s || '', pVals, pDefs);
        if (macroPair) out = out.replace(/\{\{user\}\}/gi, () => macroPair.userName).replace(/\{\{char\}\}/gi, () => macroPair.charName);
        return out;
    };

    const finalTitle = cleanSingleLine(title || active.title, IMPORT_LIMITS.maxTitleLen) || 'Imported Story';
    let essentials = sub(active.essentials).trim();
    const authorsNote = sub(active.authorsNote).trim();
    let storySummary = sub(active.storySummary).trim();

    if (aiInstructionsMode === 'essentials' && active.aiInstructions) {
        const heading = active.aiInstructionsHeading || 'Imported Scenario Guidance';
        essentials = essentials ? `${essentials}\n\n[${heading}]\n${active.aiInstructions}` : active.aiInstructions;
    }
    if (includeMemoryBank && Array.isArray(active.memoryBank) && active.memoryBank.length) {
        const block = active.memoryBank.map(m => `- ${m}`).join('\n');
        storySummary = storySummary ? `${storySummary}\n\n${block}` : block;
    }
    if (includePersonalNotes && active.personalNotes) {
        storySummary = storySummary ? `${storySummary}\n\n${active.personalNotes}` : active.personalNotes;
    }

    const convertedBook = active.buildBook
        ? active.buildBook({ includeCharCreator, includeScriptCards, makeSpeakerId, placeholderValues: pVals, placeholderDefaults: pDefs })
        : null;
    const hasBook = Boolean(convertedBook && convertedBook.stats.imported > 0);
    const msgRes = active.buildMessages
        ? active.buildMessages({ playerName: cleanPlayer, narratorName: cleanNarrator, placeholderValues: pVals, placeholderDefaults: pDefs, includeInstructions, nowIso })
        : { messages: [], warnings: [] };

    const header = buildDepartStoryHeader({
        title: finalTitle,
        playerName: cleanPlayer,
        narratorName: cleanNarrator,
        essentials,
        authorsNote,
        storySummary,
        bookName: hasBook && bookName ? bookName : '',
        makeIntegrity,
        nowMs,
    });

    return {
        kind: 'story',
        title: finalTitle,
        lines: [header, ...(msgRes.messages || [])],
        book: hasBook ? convertedBook.book : null,
        cardStats: convertedBook?.stats || null,
        warnings: [...(convertedBook?.warnings || []), ...(msgRes.warnings || [])],
    };
}

export function convertStandaloneBook(rawInput, { makeSpeakerId = null } = {}) {
    const rawData = typeof rawInput === 'string' ? parseLenientJson(rawInput).data : rawInput;

    if (detectNovelAiFormat(rawData) === 'lorebook') {
        const converted = convertNovelAiLorebookToBook(rawData, { makeSpeakerId });
        return { format: 'novelai', book: converted.book, warnings: converted.warnings };
    }
    if (detectKoboldFormat(rawData) === 'world-info') {
        const converted = convertKoboldWorldInfoToBook(rawData, { folders: isPlainObj(rawData) ? rawData.wifolders_d : null, makeSpeakerId });
        return { format: 'koboldai', book: converted.book, warnings: converted.warnings };
    }
    let aidList = null;
    if (Array.isArray(rawData)) {
        if (!rawData.length || rawData.some(isAiDungeonCardLike)) aidList = rawData;
    } else if (isPlainObj(rawData) && !Object.hasOwn(rawData, 'entries')) {
        if (Array.isArray(rawData.storyCards)) aidList = rawData.storyCards;
        else if (Array.isArray(rawData.worldInfo)) aidList = rawData.worldInfo;
    }
    if (aidList !== null) {
        const converted = convertAiDungeonCardsToBook(aidList, { includeCharCreator: 'auto', includeScriptCards: false, makeSpeakerId });
        return { format: 'aidungeon', book: converted.book, warnings: converted.warnings };
    }
    return null;
}
