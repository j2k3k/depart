/**
 * KoboldAI & KoboldAI Lite adapter for Depart's External Importers add-on.
 * Supports Lite/Classic v1, United v2 (.json / .kaistory), legacy sharefiles, Lite scenarios,
 * standalone world_info, and all 4 opmodes (Story, Adventure, Chat, Instruct).
 * Emits canonical `ExternalItem` descriptors consumed by `../index.mjs`.
 */
import {
    IMPORT_LIMITS,
    isPlainObj,
    escapeRegex,
    cleanStr,
    cleanSingleLine,
    baseTitleFromFileName,
    normalizeCardType,
    parseCardKeys,
    assembleCardBook,
    normalizeDoActionText,
    makeNarratorMsg,
    makeUserMsg,
    chunkProseParagraphs,
    parseAdventureTranscript,
} from './common.mjs';

const MODE_LABELS = Object.freeze({ 1: 'Story', 2: 'Adventure', 3: 'Chat', 4: 'Instruct' });
const INLINE_MEDIA_PATTERNS = [
    /\[<\|h\|[\s\S]*?\|h\|>\]/g,
    /\[?<\|d\|[\s\S]*?\|d\|>\]?/g,
    /\[?<\|p\|[\s\S]*?\|p\|>\]?/g,
    /\[<\|[\s\S]*?\|>\]/g,
    /<t2i>[\s\S]*?<\/t2i>/gi,
    /<think>[\s\S]*?<\/think>/gi,
];
const STOCK_ANOTE_TEMPLATES = new Set(['<|>', '<$>', "[author's note: <|>]", "[author's note: <$>]", '[authors note: <|>]', '[authors note: <$>]']);

function isKoboldWorldInfoEntryLike(raw) {
    if (!isPlainObj(raw) || Array.isArray(raw.actions) || Array.isArray(raw.options) || typeof raw.prompt === 'string') return false;
    if (typeof raw.keys === 'string' && (typeof raw.value === 'string' || typeof raw.entry === 'string') && !Object.hasOwn(raw, 'content')) return false;
    return (typeof raw.key === 'string' || Array.isArray(raw.key)) && typeof raw.content === 'string';
}

export function detectKoboldFormat(data) {
    if (Array.isArray(data)) return (data.length > 0 && data.some(isKoboldWorldInfoEntryLike)) ? 'world-info' : null;
    if (!isPlainObj(data)) return null;
    if (data.format === 'koboldai-lite-browser-backup' || typeof data.kcpp_lzma_b64 === 'string') return 'browser-backup';
    if (data.file_version !== undefined && data.file_version !== null) {
        if (isPlainObj(data.actions?.actions) || isPlainObj(data.worldinfo_v2) || typeof data.authornote === 'string' || typeof data.prompt === 'string') {
            return 'united-v2';
        }
    }
    const hasAiDungeonMarkers = Array.isArray(data.storyCards) || Array.isArray(data.plotComponents) || Array.isArray(data.options)
        || typeof data.plotEssentials === 'string' || typeof data.aiInstructions === 'string'
        || typeof data.storySummary === 'string' || typeof data.authorsNote === 'string' || isPlainObj(data.state);

    if (typeof data.prompt === 'string' && !hasAiDungeonMarkers) {
        const hasStringActions = Array.isArray(data.actions) && data.actions.length > 0 && data.actions.every(a => typeof a === 'string');
        if (typeof data.gamestarted === 'boolean' || typeof data.authorsnote === 'string' || typeof data.anotetemplate === 'string'
            || Array.isArray(data.worldinfo) || isPlainObj(data.savedsettings) || hasStringActions) {
            return (!Array.isArray(data.actions) && data.gamestarted === undefined && data.opmode !== undefined) ? 'lite-scenario' : 'lite-save';
        }
        if (data.opmode !== undefined || typeof data.chatopponent === 'string' || typeof data.personalnotes === 'string') return 'lite-scenario';
    }
    if (!data.actions && (Array.isArray(data.ga) || typeof data.cm === 'string' || typeof data.ca === 'string' || Array.isArray(data.cwi))) return 'legacy-share';
    if ((Array.isArray(data.worldinfo) || isPlainObj(data.worldinfo_v2?.entries)) && !Object.hasOwn(data, 'prompt')) return 'world-info';
    return null;
}

function stripKoboldInlineArtifacts(rawText) {
    let text = cleanStr(rawText, IMPORT_LIMITS.maxFieldLen * 20);
    let strippedCount = 0;
    for (const rx of INLINE_MEDIA_PATTERNS) {
        rx.lastIndex = 0;
        text = text.replace(rx, () => { strippedCount++; return ''; });
    }
    return { text, strippedCount };
}

function expandKoboldAuthorNote(noteText, templateText) {
    const note = cleanStr(noteText).trim();
    if (!note) return '';
    const tpl = cleanStr(templateText, 500).trim();
    if (!tpl || STOCK_ANOTE_TEMPLATES.has(tpl.toLowerCase())) return note;
    if (tpl.includes('<|>')) return tpl.replace(/<\|>/g, () => note);
    if (tpl.includes('<$>')) return tpl.replace(/<\$>/g, () => note);
    return note;
}

const unescapeRawTag = (tag, rawFlag) => (rawFlag ? String(tag ?? '').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t') : String(tag ?? ''));
const substituteMacros = (text, { userName = 'You', charName = 'Narrator' } = {}) =>
    text ? text.replace(/\{\{user\}\}/gi, () => userName).replace(/\{\{char\}\}/gi, () => charName) : '';

function extractFolderMap(rawFolders) {
    const map = new Map();
    if (Array.isArray(rawFolders)) {
        for (const f of rawFolders) {
            if (!isPlainObj(f)) continue;
            const id = f.uid ?? f.id ?? f.folder;
            const name = cleanSingleLine(f.name ?? f.title ?? '', 80);
            if (id !== undefined && id !== null && name) map.set(String(id), name);
        }
    } else if (isPlainObj(rawFolders)) {
        for (const [k, v] of Object.entries(rawFolders)) {
            const name = cleanSingleLine(typeof v === 'string' ? v : (v?.name ?? v?.title ?? ''), 80);
            if (name) map.set(String(isPlainObj(v) ? (v.uid ?? v.id ?? k) : k), name);
        }
    }
    return map;
}

export function convertKoboldWorldInfoToBook(rawWorldInfo, { folders = null, maxCards = IMPORT_LIMITS.maxCardsPerBook, makeSpeakerId = null } = {}) {
    const folderMap = extractFolderMap(folders);
    const list = Array.isArray(rawWorldInfo) ? rawWorldInfo
        : (isPlainObj(rawWorldInfo?.entries) ? Object.values(rawWorldInfo.entries)
            : (Array.isArray(rawWorldInfo?.worldinfo) ? rawWorldInfo.worldinfo
                : (isPlainObj(rawWorldInfo?.worldinfo_v2?.entries) ? Object.values(rawWorldInfo.worldinfo_v2.entries) : [])));

    const normalized = [];
    let probabilityCount = 0;
    let antiConflictCount = 0;

    for (const raw of list) {
        if (!isPlainObj(raw)) continue;
        const keys = parseCardKeys(raw.key ?? raw.keys);
        const secondaryKeys = parseCardKeys(raw.keysecondary ?? raw.secondary_keys);
        const antiKeys = parseCardKeys(raw.keyanti);
        const content = cleanStr(raw.content ?? '', IMPORT_LIMITS.maxCardFieldLen).trim();
        const rawComment = cleanSingleLine(raw.comment ?? raw.title ?? raw.name ?? '', IMPORT_LIMITS.maxTitleLen);
        if (!content && !keys.length && !rawComment) continue;

        const folderName = (raw.folder !== undefined && raw.folder !== null && folderMap.get(String(raw.folder))) || cleanSingleLine(raw.wigroup ?? '', 80);
        const { departType, customTypeLabel } = normalizeCardType(folderName, 'lore');
        const prob = Number(raw.probability);
        if (Number.isFinite(prob) && prob > 0 && prob < 100) probabilityCount++;

        let finalSecondary = [], selective = false, selectiveLogic = 0;
        const hiddenBits = customTypeLabel ? [`[Imported folder: ${customTypeLabel}]`] : [];
        if (secondaryKeys.length > 0 && raw.selective !== false) {
            finalSecondary = secondaryKeys; selective = true; selectiveLogic = 0;
            if (antiKeys.length > 0) { antiConflictCount++; hiddenBits.push(`[Original anti-keys: ${antiKeys.join(', ')}]`); }
        } else if (antiKeys.length > 0) {
            finalSecondary = antiKeys; selective = true; selectiveLogic = 2;
        }

        const effectiveKeys = keys.length ? keys : (rawComment ? [rawComment] : []);
        normalized.push({
            title: rawComment || effectiveKeys[0] || 'Untitled Card',
            departType,
            keys: effectiveKeys,
            secondaryKeys: finalSecondary,
            selective,
            selectiveLogic,
            content,
            hiddenNotes: hiddenBits.join('\n'),
            constant: Boolean(raw.constant || raw.alwaysOn),
            disable: Boolean(raw.widisabled || raw.disable || raw.disabled || raw.enabled === false),
            order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 100,
        });
    }

    const res = assembleCardBook(normalized, { maxCards, makeSpeakerId });
    const warnings = [...res.warnings];
    if (res.stats.disabledCount > 0) {
        warnings.push(`Preserved ${res.stats.disabledCount} disabled KoboldAI World Info entr${res.stats.disabledCount === 1 ? 'y' : 'ies'} as disabled Story Cards (you can re-enable them in Story Tools -> Cards).`);
    }
    if (probabilityCount > 0) {
        warnings.push(`${probabilityCount} World Info entr${probabilityCount === 1 ? 'y' : 'ies'} had activation probability < 100% (Depart triggers cards deterministically on keyword match).`);
    }
    if (antiConflictCount > 0) {
        warnings.push(`${antiConflictCount} World Info entr${antiConflictCount === 1 ? 'y' : 'ies'} had both secondary keys and anti-keys (kept secondary keys and noted anti-keys under Hidden from AI).`);
    }

    return { book: res.book, stats: { ...res.stats, totalRaw: list.length, probabilityCount, antiConflictCount }, warnings };
}

function parseChatModeText(fullText, { chatName, chatOpponents, playerName, narratorName, maxPassages, nowIso }) {
    const userLabel = cleanSingleLine(chatName || playerName || 'You', 80) || 'You';
    const opponents = (Array.isArray(chatOpponents) ? chatOpponents : []).map(s => cleanSingleLine(s, 80)).filter(Boolean);
    const primaryChar = opponents[0] || narratorName || 'Narrator';
    const isGroupChat = opponents.length > 1;
    const expanded = substituteMacros(fullText, { userName: userLabel, charName: primaryChar });
    const alt = [userLabel, ...opponents].sort((a, b) => b.length - a.length).map(escapeRegex).join('|');
    const speakerRe = alt ? new RegExp(`^(${alt}):\\s*(.*)$`, 'i') : null;

    const turns = [];
    for (const rawLine of expanded.split('\n')) {
        const m = speakerRe ? speakerRe.exec(rawLine.trimStart()) : null;
        if (m) turns.push({ role: m[1].toLowerCase() === userLabel.toLowerCase() ? 'user' : 'assistant', speaker: m[1], lines: [m[2]] });
        else if (turns.length > 0) turns[turns.length - 1].lines.push(rawLine);
        else if (rawLine.trim()) turns.push({ role: 'preamble', speaker: '', lines: [rawLine] });
    }

    const messages = [];
    let truncated = 0;
    for (const t of turns) {
        const body = t.lines.join('\n').trim();
        if (!body) continue;
        if (messages.length >= maxPassages) { truncated++; continue; }
        if (t.role === 'user') {
            const stripped = body.replace(/^["“]([\s\S]*)["”]$/, '$1').trim();
            const mes = (!body.includes('\n') && !body.startsWith('*') && !body.startsWith('>') && stripped && !stripped.includes('"'))
                ? `> You say "${stripped}"`
                : normalizeDoActionText(body, { playerName, preserveRawPrefixed: true });
            if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
        } else {
            messages.push(makeNarratorMsg(t.role === 'assistant' && isGroupChat ? `${t.speaker}: ${body}` : body, { narratorName, sendDate: nowIso }));
        }
    }
    return { messages, inlineSystemNotes: [], truncated };
}

function parseInstructModeText(fullText, { savedsettings = {}, playerName, narratorName, maxPassages, nowIso }) {
    const rawFlag = Boolean(savedsettings.raw_instruct_tags);
    const inputTags = ['{{[INPUT]}}'], outputTags = ['{{[OUTPUT]}}'], systemTags = ['{{[SYSTEM]}}'];
    const addTag = (arr, raw) => { const t = unescapeRawTag(raw, rawFlag).trim(); if (t && !arr.includes(t)) arr.push(t); };
    addTag(inputTags, savedsettings.instruct_starttag);
    addTag(outputTags, savedsettings.instruct_endtag);
    addTag(systemTags, savedsettings.systag);

    let cleaned = fullText;
    for (const endTag of ['{{[INPUT_END]}}', '{{[OUTPUT_END]}}', '{{[SYSTEM_END]}}']) cleaned = cleaned.split(endTag).join('');

    const markers = [
        ...inputTags.map(tag => ({ tag, role: 'input' })),
        ...outputTags.map(tag => ({ tag, role: 'output' })),
        ...systemTags.map(tag => ({ tag, role: 'system' })),
    ].sort((a, b) => b.tag.length - a.tag.length);

    const rx = new RegExp(markers.map(m => escapeRegex(m.tag)).join('|'), 'g');
    const segments = [];
    let lastIdx = 0, currentRole = 'preamble', match;
    while ((match = rx.exec(cleaned)) !== null) {
        const piece = cleaned.slice(lastIdx, match.index).trim();
        if (piece) segments.push({ role: currentRole, text: piece });
        currentRole = markers.find(m => m.tag === match[0])?.role || 'output';
        lastIdx = match.index + match[0].length;
    }
    if (cleaned.slice(lastIdx).trim()) segments.push({ role: currentRole, text: cleaned.slice(lastIdx).trim() });

    const messages = [], inlineSystemNotes = [];
    let truncated = 0;
    for (const seg of segments) {
        if (seg.role === 'system') { inlineSystemNotes.push(seg.text); continue; }
        if (messages.length >= maxPassages) { truncated++; continue; }
        if (seg.role === 'input') {
            const mes = normalizeDoActionText(seg.text, { playerName, preserveRawPrefixed: true });
            if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
        } else {
            messages.push(makeNarratorMsg(seg.text, { narratorName, sendDate: nowIso }));
        }
    }
    return { messages, inlineSystemNotes, truncated };
}

function parseKoboldTranscript(cleanFullText, { opmode, chatName, chatOpponents, savedsettings, playerName, narratorName, nowIso }) {
    const maxPassages = IMPORT_LIMITS.maxPassagesPerStory;
    if (!cleanFullText.trim()) return { messages: [], inlineSystemNotes: [], truncated: 0 };
    if (opmode === 4) return parseInstructModeText(cleanFullText, { savedsettings, playerName, narratorName, maxPassages, nowIso });
    if (opmode === 3) return parseChatModeText(cleanFullText, { chatName, chatOpponents, playerName, narratorName, maxPassages, nowIso });
    const expanded = substituteMacros(cleanFullText, { userName: chatName || playerName, charName: chatOpponents[0] || narratorName });
    if (opmode === 2) {
        const res = parseAdventureTranscript(expanded, { actionLineRe: /^>\s+\S/, preserveRawPrefixed: true, chunkProse: true, playerName, narratorName, maxPassages, nowIso });
        return { ...res, inlineSystemNotes: [] };
    }
    const { chunks, truncated } = chunkProseParagraphs(expanded.split(/\n{2,}/).map(p => p.trim()).filter(Boolean), { maxPassages });
    return { messages: chunks.map(c => makeNarratorMsg(c, { narratorName, sendDate: nowIso })), inlineSystemNotes: [], truncated };
}

function extractRawTextParts(data, fmt) {
    if (fmt === 'united-v2') {
        const prompt = cleanStr(data.prompt ?? '');
        const actObj = isPlainObj(data.actions?.actions) ? data.actions.actions : null;
        const parts = actObj
            ? Object.keys(actObj).sort((a, b) => Number(a) - Number(b)).map(k => (typeof actObj[k] === 'string' ? actObj[k] : String(actObj[k]?.['Selected Text'] ?? actObj[k]?.text ?? '')))
            : (Array.isArray(data.actions) ? data.actions.filter(a => typeof a === 'string') : []);
        return [prompt, ...parts].join('');
    }
    if (fmt === 'legacy-share') return (Array.isArray(data.ga) ? data.ga : []).filter(a => typeof a === 'string').join('');
    if (fmt === 'lite-scenario') return cleanStr(data.prompt ?? '');
    return [cleanStr(data.prompt ?? ''), ...(Array.isArray(data.actions) ? data.actions.filter(a => typeof a === 'string') : [])].join('');
}

export function inspectKoboldData(data, { fileName = '', fromKaistory = false, repaired = false } = {}) {
    const fmt = detectKoboldFormat(data);
    if (!fmt) throw Object.assign(new Error('Not a recognized KoboldAI or KoboldAI Lite file.'), { status: 400 });
    if (fmt === 'browser-backup') {
        throw Object.assign(new Error('This is a compressed KoboldAI Lite browser backup (LZMA). In KoboldAI Lite, open the individual story and use Save / Export Story (.json) instead.'), { status: 400 });
    }

    const baseWarnings = repaired ? ['Auto-repaired hand-edited JSON formatting.'] : [];
    if (fmt === 'world-info') {
        const folders = isPlainObj(data) ? data.wifolders_d : null;
        return {
            source: 'koboldai',
            kind: 'koboldai-world-info',
            isCardsOnly: true,
            title: baseTitleFromFileName(fileName, 'KoboldAI World Info'),
            description: '',
            essentials: '',
            authorsNote: '',
            storySummary: '',
            aiInstructions: '',
            placeholders: [],
            options: [],
            warnings: baseWarnings,
            buildBook: (opts) => convertKoboldWorldInfoToBook(data, { ...opts, folders }),
            buildMessages: null,
        };
    }

    const savedsettings = isPlainObj(data.savedsettings) ? data.savedsettings : {};
    const { text: cleanFullText, strippedCount } = stripKoboldInlineArtifacts(extractRawTextParts(data, fmt));
    const chatName = cleanSingleLine(savedsettings.chatname ?? data.chatname ?? '', 80);
    const chatOpponents = cleanStr(savedsettings.chatopponent ?? data.chatopponent ?? '', 400).split('||$||').map(s => cleanSingleLine(s, 80)).filter(Boolean);
    const rawMode = Number(savedsettings.opmode ?? data.opmode ?? 0);
    const opmode = (rawMode >= 1 && rawMode <= 4) ? rawMode
        : (/\{\{\[(?:INPUT|OUTPUT|SYSTEM)\]\}\}/.test(cleanFullText) ? 4 : (chatName && chatOpponents.length ? 3 : (/(?:^|\n)>\s+\S/.test(cleanFullText) ? 2 : 1)));
    const modeLabel = MODE_LABELS[opmode] || 'Story';

    const rawMemory = cleanStr(fmt === 'legacy-share' ? (data.cm ?? '') : (data.memory ?? '')).trim();
    const rawAN = fmt === 'legacy-share' ? (data.ca ?? '') : (fmt === 'united-v2' ? (data.authornote ?? data.authorsnote ?? '') : (data.authorsnote ?? data.authornote ?? ''));
    const rawTpl = fmt === 'united-v2' ? (data.authornotetemplate ?? data.anotetemplate ?? '') : (data.anotetemplate ?? data.authornotetemplate ?? '');
    const rawAuthorNote = expandKoboldAuthorNote(rawAN, rawTpl);
    const personalNotes = cleanStr(data.personal_notes ?? data.personalnotes ?? '').trim();
    const rawWorldInfo = fmt === 'legacy-share' ? data.cwi : (fmt === 'united-v2' ? (data.worldinfo_v2 ?? data.worldinfo) : (data.worldinfo ?? data.worldinfo_v2));
    const folders = data.wifolders_d ?? null;

    if (strippedCount > 0) baseWarnings.push(`Stripped ${strippedCount} KoboldAI inline media, comment, or <think> tag(s).`);
    if (Array.isArray(data.altbranches) && data.altbranches.length > 0) {
        baseWarnings.push(`Detected ${data.altbranches.length} KoboldAI alternate branch(es); imported the active main branch.`);
    }

    const previewInstructSys = opmode === 4 ? parseInstructModeText(cleanFullText, { savedsettings, playerName: 'Traveler', narratorName: 'Depart Narrator', maxPassages: IMPORT_LIMITS.maxPassagesPerStory, nowIso: '' }).inlineSystemNotes : [];
    const aiInstructions = [cleanStr(savedsettings.instruct_sysprompt ?? '').trim(), ...previewInstructSys].filter(Boolean).join('\n\n');
    const kind = fromKaistory ? 'koboldai-kaistory'
        : (fmt === 'united-v2' ? 'koboldai-united-v2' : (fmt === 'lite-scenario' ? 'koboldai-scenario' : (fmt === 'legacy-share' ? 'koboldai-legacy' : 'koboldai-lite')));

    return {
        source: 'koboldai',
        kind,
        isCardsOnly: false,
        title: cleanSingleLine(data.title || data.name || '', IMPORT_LIMITS.maxTitleLen) || baseTitleFromFileName(fileName, `KoboldAI ${modeLabel}`),
        description: cleanSingleLine(data.desc || data.description || '', 280),
        modeLabel,
        chatName,
        chatOpponents,
        essentials: rawMemory,
        authorsNote: rawAuthorNote,
        storySummary: '',
        aiInstructions,
        aiInstructionsHeading: 'Imported KoboldAI System Prompt',
        personalNotes,
        macroSub: ({ playerName, narratorName }) => ({ userName: chatName || playerName, charName: chatOpponents[0] || narratorName }),
        placeholders: [],
        options: [],
        warnings: baseWarnings,
        buildBook: rawWorldInfo ? (opts) => convertKoboldWorldInfoToBook(rawWorldInfo, { ...opts, folders }) : null,
        buildMessages: ({ playerName, narratorName, nowIso }) => {
            const parsed = parseKoboldTranscript(cleanFullText, { opmode, chatName, chatOpponents, savedsettings, playerName, narratorName, nowIso });
            const w = parsed.truncated > 0 ? [`Capped story at ${IMPORT_LIMITS.maxPassagesPerStory} passages (${parsed.truncated} extra turn(s) omitted).`] : [];
            return { messages: parsed.messages, warnings: w };
        },
    };
}
