/**
 * Shared self-contained primitives for Depart's optional External Importers add-on
 * (AI Dungeon, NovelAI, KoboldAI / KoboldAI Lite).
 *
 * Zero imports from Depart core (decoupled from core refactors) and zero npm dependencies.
 * Provides ONE canonical implementation for:
 *  - Limits, BOM stripping, and safe outside-string Notepad JSON repair
 *  - Story Card type normalization + shared `assembleCardBook` loop
 *  - Depart `Say` / `Do` / `[Direction: ...]` turn formatting & `parseAdventureTranscript`
 *  - Unified placeholder engine (AI Dungeon `${key}` + NovelAI `%{...}` & `${order#key[default]:desc}`)
 *  - Pure-prose paragraph chunking & strictly allowlisted Depart JSONL header builder
 */

export const IMPORT_LIMITS = Object.freeze({
    maxCardsPerBook: 1000,
    maxPassagesPerStory: 10000,
    maxBatchItems: 25,
    maxOptionDepth: 8,
    maxOptionLeaves: 200,
    maxPlaceholders: 40,
    maxTitleLen: 160,
    maxFieldLen: 100000,
    maxCardFieldLen: 32000,
    maxKeysPerCard: 64,
    maxKeyLen: 160,
    maxMemoryBankNotes: 200,
    maxProseChunkChars: 1200,
});

const CARD_TYPES = Object.freeze(['character', 'location', 'item', 'faction', 'race', 'class', 'lore', 'other']);
const CARD_TYPE_SET = new Set(CARD_TYPES);
const CARD_TYPE_ALIASES = Object.freeze({
    character: 'character', characters: 'character', npc: 'character', npcs: 'character',
    person: 'character', people: 'character', companion: 'character', companions: 'character',
    protagonist: 'character', antagonist: 'character', villain: 'character', hero: 'character', cast: 'character',
    location: 'location', locations: 'location', place: 'location', places: 'location',
    setting: 'location', settings: 'location', region: 'location', regions: 'location',
    world: 'location', building: 'location', city: 'location', cities: 'location', town: 'location', kingdom: 'location',
    item: 'item', items: 'item', object: 'item', objects: 'item', weapon: 'item', weapons: 'item',
    artifact: 'item', artifacts: 'item', equipment: 'item', gear: 'item', relic: 'item',
    faction: 'faction', factions: 'faction', group: 'faction', groups: 'faction',
    organization: 'faction', organizations: 'faction', organisation: 'faction', organisations: 'faction',
    guild: 'faction', order: 'faction', clan: 'faction', house: 'faction',
    race: 'race', races: 'race', species: 'race', ancestry: 'race',
    creature: 'race', creatures: 'race', monster: 'race', monsters: 'race', bestiary: 'race',
    class: 'class', classes: 'class', job: 'class', role: 'class', profession: 'class', occupation: 'class',
    lore: 'lore', history: 'lore', magic: 'lore', concept: 'lore', concepts: 'lore',
    event: 'lore', events: 'lore', spell: 'lore', spells: 'lore', rule: 'lore', rules: 'lore',
    religion: 'lore', myth: 'lore', mythology: 'lore',
    other: 'other', custom: 'other', misc: 'other', miscellaneous: 'other',
});

const NAME_PLACEHOLDER_RE = /^(?:character\.name|(?:what\s+is\s+)?your\s+(?:character(?:'s)?\s+)?name\??|(?:enter\s+)?(?:your|character(?:'s)?)\s+name|player(?:\s*|_)name|mc(?:\s*|_)name|protagonist(?:\s*|_)name|name)$/i;
export const SAY_PREFIX_RE = /^>?\s*You\s+say[,:]?\s*(["“])([\s\S]*?)["”]\s*$/i;
const SAY_UNQUOTED_RE = /^>?\s*You\s+say[,:]?\s+([\s\S]+)$/i;
const THIRD_SAY_RE = /^>?\s*([^">\r\n]{1,60}?)\s+says?[,:]?\s*["“]([\s\S]*?)["”]\s*$/i;

// Matches both AI Dungeon `${token}` and NovelAI `${order#key[default]:desc}`
const UNIFIED_PH_RE = /\$\{(?:(\d+)#)?([^[\]:}\r\n]{1,160})(?:\[([^\]\r\n]{0,300})\])?(?::([^}\r\n]{0,500}))?\}/g;
const NAI_HEADER_PH_LINE_RE = /^%\{\s*([^[\]:}\r\n]{1,160})(?:\[([^\]\r\n]{0,300})\])?(?::([^:\r\n}]{0,500}))?(?::([^}\r\n]{0,1000}))?\s*\}\s*$/;

export function isPlainObj(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanStr(v, maxLen = IMPORT_LIMITS.maxFieldLen) {
    if (typeof v !== 'string') return '';
    return v.replace(/\r\n?/g, '\n').slice(0, maxLen);
}

export function cleanSingleLine(v, maxLen = IMPORT_LIMITS.maxTitleLen) {
    return cleanStr(v, maxLen * 2)
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

export function baseTitleFromFileName(fileName, fallback = 'Imported Story') {
    const raw = String(fileName || '').replace(/\\/g, '/').split('/').pop() || '';
    const stem = raw
        .replace(/\.(?:json|zip|kaistory|story|scenario|lorebook|png|md|txt|jsonl)$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
    return cleanSingleLine(stem, IMPORT_LIMITS.maxTitleLen) || fallback;
}

function repairHandEditedJson(text) {
    const src = text.trim();
    const out = [];
    let inString = false;
    let escaped = false;
    const len = src.length;
    const looksMergedArrays = src.startsWith('[') && src.endsWith(']');

    for (let i = 0; i < len; i++) {
        const ch = src[i];
        if (inString) {
            out.push(ch);
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; out.push(ch); continue; }
        if (ch === ',') {
            let j = i + 1;
            while (j < len && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j++;
            if (j < len && (src[j] === '}' || src[j] === ']')) continue;
        }
        if (looksMergedArrays && ch === ']') {
            let j = i + 1;
            while (j < len && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j++;
            if (j < len && src[j] === '[') { out.push(','); i = j; continue; }
        }
        out.push(ch);
    }
    return out.join('');
}

export function parseLenientJson(rawText) {
    const cleaned = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
    if (!cleaned) throw Object.assign(new Error('The uploaded JSON file is empty.'), { status: 400 });
    try {
        return { data: JSON.parse(cleaned), repaired: false };
    } catch (firstErr) {
        const repairedText = repairHandEditedJson(cleaned);
        if (repairedText !== cleaned) {
            try { return { data: JSON.parse(repairedText), repaired: true }; } catch { /* fall through */ }
        }
        const detail = String(firstErr?.message || 'Invalid JSON').slice(0, 140);
        throw Object.assign(new Error(`Could not parse JSON (${detail}).`), { status: 400 });
    }
}

export function normalizeCardType(rawType, defaultType = 'other') {
    const fallback = CARD_TYPE_SET.has(defaultType) ? defaultType : 'other';
    const original = cleanSingleLine(rawType, 40);
    const lower = original.toLowerCase();
    if (!lower) return { departType: fallback, customTypeLabel: '' };
    if (Object.hasOwn(CARD_TYPE_ALIASES, lower)) return { departType: CARD_TYPE_ALIASES[lower], customTypeLabel: '' };
    if (CARD_TYPE_SET.has(lower)) return { departType: lower, customTypeLabel: '' };
    return { departType: fallback, customTypeLabel: original };
}

export function parseCardKeys(rawKeys, { maxKeys = IMPORT_LIMITS.maxKeysPerCard, maxLen = IMPORT_LIMITS.maxKeyLen } = {}) {
    const tokens = Array.isArray(rawKeys)
        ? rawKeys.map(k => String(k ?? ''))
        : (typeof rawKeys === 'string' ? rawKeys.split(',') : []);
    const out = [];
    const seen = new Set();
    for (const tok of tokens) {
        const clean = tok.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(clean);
        if (out.length >= maxKeys) break;
    }
    return out;
}

/**
 * Canonical Depart Story Card entry builder (self-contained schema parity with `shared/lib/cards.js`).
 */
function buildCardEntry({
    uid = 0,
    title = 'Untitled Card',
    departType = 'other',
    keys = [],
    secondaryKeys = [],
    selective = false,
    selectiveLogic = 0,
    content = '',
    hiddenNotes = '',
    constant = false,
    disable = false,
    order = 100,
    makeSpeakerId = null,
} = {}) {
    const safeType = CARD_TYPE_SET.has(departType) ? departType : 'other';
    const speakerId = (safeType === 'character' && typeof makeSpeakerId === 'function')
        ? String(makeSpeakerId() || '')
        : '';
    const clampedOrder = Number.isFinite(Number(order))
        ? Math.max(0, Math.min(1000, Math.round(Number(order))))
        : 100;
    const cleanTitle = cleanSingleLine(title, IMPORT_LIMITS.maxTitleLen) || 'Untitled Card';
    const cleanContent = cleanStr(content, IMPORT_LIMITS.maxCardFieldLen).trim();
    const cleanHidden = cleanStr(hiddenNotes, IMPORT_LIMITS.maxCardFieldLen).trim();
    const sec = Array.isArray(secondaryKeys) ? secondaryKeys : [];

    return {
        uid,
        key: Array.isArray(keys) ? keys : [],
        keysecondary: sec,
        comment: cleanTitle,
        content: cleanContent,
        constant: Boolean(constant),
        vectorized: false,
        selective: Boolean(selective && sec.length > 0),
        selectiveLogic: Number.isInteger(selectiveLogic) && selectiveLogic >= 0 && selectiveLogic <= 3 ? selectiveLogic : 0,
        addMemo: true,
        order: clampedOrder,
        position: 0,
        disable: Boolean(disable),
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
        probability: 100,
        useProbability: true,
        depth: 4,
        group: '',
        groupOverride: false,
        groupWeight: 100,
        scanDepth: null,
        caseSensitive: null,
        matchWholeWords: null,
        useGroupScoring: null,
        automationId: '',
        role: 0,
        sticky: 0,
        cooldown: 0,
        delay: 0,
        depart_type: safeType,
        depart_fixed: cleanContent,
        depart_looks: '',
        depart_voice: '',
        depart_hidden: cleanHidden,
        depart_portrait: '',
        ...(speakerId ? { depart_speaker_id: speakerId } : {}),
    };
}

/**
 * Shared Story Card book assembly loop used by AI Dungeon, NovelAI, and KoboldAI adapters.
 */
export function assembleCardBook(
    normalizedCards,
    {
        maxCards = IMPORT_LIMITS.maxCardsPerBook,
        makeSpeakerId = null,
        dedupe = false,
        extraWarnings = [],
    } = {},
) {
    const entries = {};
    const byType = Object.create(null);
    const seen = dedupe ? new Set() : null;
    let uid = 0;
    let disabledCount = 0;
    let constantCount = 0;
    let skippedDuplicates = 0;
    let truncated = 0;

    for (const c of Array.isArray(normalizedCards) ? normalizedCards : []) {
        if (!c) continue;
        if (seen && c.dedupeKey) {
            if (seen.has(c.dedupeKey)) { skippedDuplicates++; continue; }
            seen.add(c.dedupeKey);
        }
        if (uid >= maxCards) { truncated++; continue; }
        const entry = buildCardEntry({ ...c, uid, makeSpeakerId });
        entries[String(uid)] = entry;
        byType[entry.depart_type] = (byType[entry.depart_type] || 0) + 1;
        if (entry.disable) disabledCount++;
        if (entry.constant) constantCount++;
        uid++;
    }

    const warnings = [...extraWarnings];
    if (skippedDuplicates > 0) warnings.push(`Deduplicated ${skippedDuplicates} exact duplicate card(s).`);
    if (truncated > 0) warnings.push(`Capped Story Cards at ${maxCards} (${truncated} extra card(s) skipped).`);

    return {
        book: { entries },
        stats: {
            imported: uid,
            disabledCount,
            constantCount,
            skippedDuplicates,
            byType: { ...byType },
            truncated,
        },
        warnings,
    };
}

/* ------------------------------------------------------------------ */
/* Unified Placeholder Engine (AI Dungeon + NovelAI)                  */
/* ------------------------------------------------------------------ */

export function parseNovelAiHeaderPlaceholders(promptText) {
    const raw = cleanStr(promptText);
    const lines = raw.split('\n');
    const definitions = [];
    let idx = 0;
    while (idx < lines.length) {
        const line = lines[idx].trim();
        if (!line && definitions.length > 0) { idx++; continue; }
        const m = NAI_HEADER_PH_LINE_RE.exec(line);
        if (!m) break;
        const key = cleanSingleLine(m[1], 160);
        if (key) {
            definitions.push({
                key,
                defaultValue: cleanSingleLine(m[2] ?? '', 300),
                description: cleanSingleLine(m[3] ?? '', 300),
                longDescription: cleanSingleLine(m[4] ?? '', 500),
            });
        }
        idx++;
    }
    if (!definitions.length) return { definitions: [], strippedPrompt: raw };
    return { definitions, strippedPrompt: lines.slice(idx).join('\n').replace(/^\n+/, '') };
}

export function extractUnifiedPlaceholders({ texts = [], definitions = [], structured = [] } = {}) {
    const byKey = new Map();
    let seq = 0;

    const upsert = (key, meta = {}) => {
        const cleanKey = cleanSingleLine(key, 160);
        if (!cleanKey) return;
        const existing = byKey.get(cleanKey);
        if (existing) {
            if (!existing.defaultValue && meta.defaultValue) existing.defaultValue = meta.defaultValue;
            if (!existing.description && meta.description) existing.description = meta.description;
            if (existing.orderHint === null && Number.isFinite(meta.orderHint)) existing.orderHint = meta.orderHint;
            return;
        }
        if (byKey.size >= IMPORT_LIMITS.maxPlaceholders) return;
        byKey.set(cleanKey, {
            token: cleanKey,
            defaultValue: cleanSingleLine(meta.defaultValue ?? '', 300),
            description: cleanSingleLine(meta.description || meta.longDescription || '', 300),
            orderHint: Number.isFinite(meta.orderHint) ? meta.orderHint : null,
            seq: seq++,
            isPlayerName: NAME_PLACEHOLDER_RE.test(cleanKey),
        });
    };

    for (const p of Array.isArray(structured) ? structured : []) {
        if (!isPlainObj(p)) continue;
        const orderNum = p.orderHint !== undefined && p.orderHint !== null && p.orderHint !== '' ? Number(p.orderHint) : NaN;
        upsert(p.key, {
            defaultValue: p.defaultValue ?? '',
            description: p.description ?? '',
            longDescription: p.longDescription ?? '',
            orderHint: Number.isFinite(orderNum) ? orderNum : null,
        });
    }
    for (const def of Array.isArray(definitions) ? definitions : []) upsert(def.key, def);

    for (const str of Array.isArray(texts) ? texts : []) {
        if (typeof str !== 'string' || !str.includes('${')) continue;
        UNIFIED_PH_RE.lastIndex = 0;
        let m;
        while ((m = UNIFIED_PH_RE.exec(str)) !== null) {
            const orderNum = m[1] !== undefined ? Number(m[1]) : NaN;
            upsert(m[2], {
                defaultValue: m[3] ?? '',
                description: m[4] ?? '',
                orderHint: Number.isFinite(orderNum) ? orderNum : null,
            });
        }
    }

    return [...byKey.values()]
        .sort((a, b) => {
            const aHas = a.orderHint !== null;
            const bHas = b.orderHint !== null;
            if (aHas && bHas && a.orderHint !== b.orderHint) return a.orderHint - b.orderHint;
            if (aHas !== bHas) return aHas ? -1 : 1;
            return a.seq - b.seq;
        })
        .map(({ seq: _seq, orderHint: _orderHint, ...rest }) => rest);
}

export function applyUnifiedPlaceholders(text, values = null, defaults = null) {
    if (typeof text !== 'string' || !text.includes('${')) return text;
    const valObj = isPlainObj(values) ? values : null;
    const defObj = isPlainObj(defaults) ? defaults : null;
    UNIFIED_PH_RE.lastIndex = 0;
    return text.replace(UNIFIED_PH_RE, (full, _order, rawKey, inlineDefault) => {
        const key = cleanSingleLine(rawKey, 160);
        if (!key) return full;
        if (valObj && Object.hasOwn(valObj, key)) {
            const chosen = String(valObj[key] ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
            if (chosen) return chosen;
        }
        if (defObj && Object.hasOwn(defObj, key)) {
            const defVal = String(defObj[key] ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
            if (defVal) return defVal;
        }
        const inlineVal = String(inlineDefault ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
        return inlineVal || full;
    });
}

/* ------------------------------------------------------------------ */
/* Depart Turn Formatters & Shared Adventure Transcript Parser        */
/* ------------------------------------------------------------------ */

export function normalizeSayActionText(rawText, { playerName = 'Traveler', thirdPerson = false } = {}) {
    const trimmed = cleanStr(rawText, IMPORT_LIMITS.maxFieldLen).trim();
    if (!trimmed) return '';
    const sayMatch = SAY_PREFIX_RE.exec(trimmed);
    if (sayMatch) {
        const body = sayMatch[2].replace(/\s*\n+\s*/g, ' ').trim();
        return body ? `> You say "${body}"` : '';
    }
    const unquoted = SAY_UNQUOTED_RE.exec(trimmed);
    if (unquoted) {
        const body = unquoted[1].replace(/^["“]|["”]$/g, '').replace(/\s*\n+\s*/g, ' ').trim();
        return body ? `> You say "${body}"` : '';
    }
    const thirdMatch = THIRD_SAY_RE.exec(trimmed);
    if (thirdMatch) {
        const body = thirdMatch[2].replace(/\s*\n+\s*/g, ' ').trim();
        return body ? `> ${thirdMatch[1].trim()} says "${body}"` : '';
    }
    const single = trimmed.replace(/^>\s*/, '').replace(/^["“]|["”]$/g, '').replace(/\s*\n+\s*/g, ' ').trim();
    if (!single) return '';
    return (thirdPerson && playerName) ? `> ${playerName} says "${single}"` : `> You say "${single}"`;
}

export function normalizeDoActionText(rawText, { playerName = 'Traveler', thirdPerson = false, preserveRawPrefixed = false } = {}) {
    const trimmed = cleanStr(rawText, IMPORT_LIMITS.maxFieldLen).trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('>')) {
        const body = trimmed.slice(1).trim();
        if (!body) return '';
        if (SAY_PREFIX_RE.test(trimmed)) return normalizeSayActionText(trimmed, { playerName, thirdPerson });
        return `> ${body}`;
    }
    if (preserveRawPrefixed) return `> ${trimmed}`;
    if (/^You\b/i.test(trimmed)) return `> ${trimmed}`;
    if (thirdPerson && playerName) {
        return trimmed.toLowerCase().startsWith(playerName.toLowerCase()) ? `> ${trimmed}` : `> ${playerName} ${trimmed}`;
    }
    return `> You ${trimmed}`;
}

export function makeNarratorMsg(text, { narratorName = 'Depart Narrator', sendDate = '' } = {}) {
    return {
        name: narratorName,
        is_user: false,
        is_system: false,
        send_date: sendDate,
        mes: text,
        swipe_id: 0,
        swipes: [text],
    };
}

export function makeUserMsg(text, departKind, { playerName = 'Traveler', sendDate = '' } = {}) {
    return {
        name: playerName,
        is_user: true,
        is_system: false,
        send_date: sendDate,
        mes: text,
        extra: { depart: departKind },
    };
}

export function makeDirectionMsg(text, { playerName = 'Traveler', sendDate = '' } = {}) {
    const clean = cleanStr(text, IMPORT_LIMITS.maxFieldLen)
        .replace(/^\[\s*(?:direction|story event)\s*:\s*/i, '')
        .replace(/^\[|\]$/g, '')
        .trim();
    if (!clean) return null;
    return makeUserMsg(`[Direction: ${clean}]`, 'direction', { playerName, sendDate });
}

export function chunkProseParagraphs(
    paragraphs,
    { maxChunkChars = IMPORT_LIMITS.maxProseChunkChars, maxPassages = IMPORT_LIMITS.maxPassagesPerStory } = {},
) {
    const chunks = [];
    let current = '';
    let truncated = 0;

    const pushChunk = (txt) => {
        if (!txt) return;
        if (chunks.length >= maxPassages) { truncated++; return; }
        chunks.push(txt);
    };

    for (const raw of Array.isArray(paragraphs) ? paragraphs : []) {
        const para = cleanStr(raw, IMPORT_LIMITS.maxFieldLen).trim();
        if (!para) continue;
        if (!current) current = para;
        else if (current.length + 2 + para.length <= maxChunkChars) current = `${current}\n\n${para}`;
        else { pushChunk(current); current = para; }
    }
    if (current) pushChunk(current);
    return { chunks, truncated };
}

/**
 * Shared adventure transcript parser used across AI Dungeon Export Text, NovelAI V1, and KoboldAI Adventure mode.
 */
export function parseAdventureTranscript(
    rawText,
    {
        actionLineRe = /^>\s+\S/,
        preserveRawPrefixed = true,
        chunkProse = true,
        playerName = 'Traveler',
        narratorName = 'Depart Narrator',
        maxPassages = IMPORT_LIMITS.maxPassagesPerStory,
        nowIso = new Date().toISOString(),
    } = {},
) {
    const messages = [];
    let proseParas = [];
    let curPara = [];
    let truncated = 0;

    const flushPara = () => {
        const joined = curPara.join('\n').trim();
        curPara = [];
        if (joined) proseParas.push(joined);
    };

    const flushProse = () => {
        flushPara();
        if (!proseParas.length) return;
        if (chunkProse) {
            const { chunks, truncated: tr } = chunkProseParagraphs(proseParas, {
                maxChunkChars: IMPORT_LIMITS.maxProseChunkChars,
                maxPassages: Math.max(0, maxPassages - messages.length),
            });
            truncated += tr;
            for (const c of chunks) messages.push(makeNarratorMsg(c, { narratorName, sendDate: nowIso }));
        } else {
            const block = proseParas.join('\n\n').trim();
            if (block) {
                if (messages.length >= maxPassages) truncated++;
                else messages.push(makeNarratorMsg(block, { narratorName, sendDate: nowIso }));
            }
        }
        proseParas = [];
    };

    for (const line of String(rawText ?? '').replace(/\r\n?/g, '\n').split('\n')) {
        const trimmed = line.trim();
        if (actionLineRe && actionLineRe.test(trimmed)) {
            flushProse();
            if (messages.length >= maxPassages) { truncated++; continue; }
            const mes = SAY_PREFIX_RE.test(trimmed) || THIRD_SAY_RE.test(trimmed)
                ? normalizeSayActionText(trimmed, { playerName })
                : normalizeDoActionText(trimmed, { playerName, preserveRawPrefixed });
            if (mes) messages.push(makeUserMsg(mes, 'action', { playerName, sendDate: nowIso }));
        } else if (!trimmed) {
            flushPara();
        } else {
            curPara.push(line.replace(/\s+$/, ''));
        }
    }
    flushProse();
    return { messages, truncated };
}

export function buildDepartStoryHeader({
    title = 'Imported Story',
    playerName = 'Traveler',
    narratorName = 'Depart Narrator',
    essentials = '',
    authorsNote = '',
    storySummary = '',
    bookName = '',
    makeIntegrity = () => `ext-${Date.now().toString(36)}`,
    nowMs = Date.now(),
} = {}) {
    const cleanTitle = cleanSingleLine(title, IMPORT_LIMITS.maxTitleLen) || 'Imported Story';
    const cleanPlayer = cleanSingleLine(playerName, 80) || 'Traveler';
    const cleanNarrator = cleanSingleLine(narratorName, 80) || 'Depart Narrator';
    return {
        user_name: cleanPlayer,
        character_name: cleanNarrator,
        chat_metadata: {
            integrity: String(makeIntegrity()),
            ...(bookName ? { book: cleanSingleLine(bookName, IMPORT_LIMITS.maxTitleLen) } : {}),
            note_prompt: cleanStr(authorsNote, IMPORT_LIMITS.maxFieldLen).trim(),
            note_depth: 4,
            note_role: 0,
            depart: {
                title: cleanTitle,
                playerName: cleanPlayer,
                playerLooks: '',
                essentials: cleanStr(essentials, IMPORT_LIMITS.maxFieldLen).trim(),
                storySummary: cleanStr(storySummary, IMPORT_LIMITS.maxFieldLen).trim(),
                isolate: true,
                extraBooks: [],
                worldRules: null,
                memories: [],
                factEdits: [],
                lastPlayedAt: nowMs,
            },
        },
    };
}
