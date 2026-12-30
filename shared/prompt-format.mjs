/**
 * Story string rendering, scene voice reminders, prompt blocks,
 * steady-window slicing, and in-chat prompt injection.
 */
import {
    wordBoundaryRegex, replyShape, wantsPlayerSpeech, overusedPhrases,
} from './lib/text.js';
import {
    BANK_MAX_WORDS, STEADY_KEEP, STEADY_MARGIN, STEADY_MIN_MESSAGES,
    selectMemories, planSteadyWindow, summaryAt, continuityBank,
} from './lib/memory.js';
import { sceneForTurn, sceneGuidance } from './lib/gameplay.js';
import { substituteMacros } from './story-cards.mjs';
import {
    BANK_HEADING, FRESH_WORDING, LENGTHS, DEFAULT_RULES, LENGTH_WORDS,
    STYLE_GUARD, QUICK_EXCHANGE, BRIEF_REPLY, BRIEF_WEIGHT, EXCHANGE_VIBES, SAY_TONES, ROLE, STORY_BUFFER,
} from './prompt-presets.mjs';

const STORY_SECTIONS = [
    'anchorBefore', 'system', 'wiBefore', 'description',
    'personality', 'scenario', 'wiAfter', 'anchorAfter',
];

export function renderStoryString(params = {}) {
    const joined = STORY_SECTIONS
        .map(key => (params[key] ? `${params[key]}\n` : ''))
        .join('');
    return substituteMacros(joined, { user: params.user, char: params.char })
        .replace(/^\n+/, '')
        .replace(/(?:\r?\n)+$/, '');
}

function mentions(text, names) {
    return wordBoundaryRegex(names, 'iu', { boundary: '\\p{L}' }).test(text);
}

function buildSceneVoices(turn, voiceCards = []) {
    if (!voiceCards?.length || !turn) return '';
    const { focus = '', recent = '' } = turn;
    const ranked = [];
    const verb = /^(?:\s+(?:says?|said|asks?|asked|answers?|answered|repl(?:y|ies|ied)|whispers?|whispered|murmurs?|murmured|shouts?|shouted|calls?|called|adds?|added|cries|cried|mutters?|muttered|warns?|warned)\b|\s*[:]\s*["“])/iu;
    const exit = /^(?:\s*(?:,\s*(?:and\s+)?|\s+and\s+)\p{Lu}[\p{L}'’-]*){0,6}\s+(?:(?:leaves?|left)(?=\s*(?:[.!?,;:]|$)|\s+(?:for|through|via|without|the (?:room|hall|house|building|scene|ship))\b)|depart(?:s|ed)?|(?:walks?|walked|runs?|ran|heads?|headed)\s+(?:out|away)|vanish(?:es|ed)?)\b/u;

    for (const card of voiceCards) {
        const direct = focus && mentions(focus, card.names);
        if (!direct && !mentions(recent, card.names)) continue;
        const pattern = wordBoundaryRegex(card.names, 'giu', { boundary: '\\p{L}' });
        let last = -1, spoke = -1, gone = false, addressed = false;
        if (direct) {
            for (const m of focus.matchAll(pattern)) {
                if (/\b(?:ask|tell|answer|address|to|at|call|say to)\s+$/iu.test(focus.slice(0, m.index))
                    || /^\s*[,!]/u.test(focus.slice(m.index + m[0].length))) addressed = true;
            }
        }
        for (const m of recent.matchAll(pattern)) {
            last = m.index;
            const after = recent.slice(last + m[0].length, last + m[0].length + 130);
            gone = exit.test(after);
            if (verb.test(after) || /\b(?:said|asked|answered|replied|whispered|shouted)\s+$/iu.test(recent.slice(Math.max(0, last - 16), last))) spoke = last;
        }
        if (!direct && gone) continue;
        ranked.push({ card, priority: addressed ? 3 : direct ? 2 : spoke >= 0 ? 1 : 0, at: spoke >= 0 ? spoke : last });
    }

    const cast = ranked.sort((a, b) => b.priority - a.priority || b.at - a.at).slice(0, 4).map(x => x.card);
    if (!cast.length) return '';
    if (!cast.some(card => card.personality)) {
        const speech = cast.map(card => `${card.label}: ${card.voice.replace(/[\s.]+$/, '')}.`);
        return `[How characters talk (keep to this): ${speech.join(' ')}]`;
    }
    const lines = cast.map(card => {
        const traits = card.personality ? card.personality.replace(/[\s.]+$/, '') + '.' : '';
        const speech = card.voice ? 'Speech: ' + card.voice.replace(/[\s.]+$/, '') + '.' : '';
        return card.label + ': ' + [traits, speech].filter(Boolean).join(' ');
    });
    return '[Keep these characters distinct. Show traits through choices and wording. Let reactions change with events. Do not force anyone to speak.\n' + lines.join('\n') + ']';
}

function buildTurnReminder(turn, {
    length = 'auto',
    adaptiveLength,
    freshPhrasing = true,
    retryNote = '',
    qwen4 = false,
    shape = 'normal',
    speakForPlayer = false,
} = {}) {
    const cleanLen = Object.hasOwn(LENGTH_WORDS, length) ? length : 'auto';
    const isAuto = cleanLen === 'auto' && adaptiveLength !== false;
    const lengthWords = LENGTH_WORDS[cleanLen] || LENGTH_WORDS.auto;
    const target = turn.talk ? lengthWords.replace(' (one paragraph)', '') : lengthWords;
    const guidance = (qwen4TalkLength = '') => sceneGuidance(turn, {
        fresh: freshPhrasing !== false,
        hasNote: !!retryNote,
        adaptive: true,
        qwen4TalkLength,
    });

    if (turn.kind === 'direction' && !turn.talk) {
        const lengthCue = isAuto
            ? 'If no length is given, match the scale of the direction (quick beats stay brief; larger scenes run about 80 to 160 words).'
            : `If no length is given, write ${lengthWords}.`;
        return `[Narrator: ${guidance()} ${lengthCue} Follow the requested speakers, wording, format, length and stopping point exactly. For dialogue alone, give just the requested lines without tags or narration. Leave unrequested player speech, choices and actions unwritten. Stop without a closing beat.]`;
    }
    if (qwen4 && turn.talk) {
        const words = { auto: 60, short: 40, medium: 60, long: 100 }[cleanLen] ?? 60;
        return `[Narrator: ${guidance(isAuto ? `about ${words} words` : target)}]`;
    }
    let room = `Write ${target}.`;
    if (isAuto) {
        if (turn.talk) room = 'Four short lines of dialogue.';
        else if (turn.continuation) room = 'One paragraph.';
        if (turn.observation) room = 'One or two sentences.';
    }
    if (turn.talk || turn.continuation) {
        return `[Narrator: Second person, present tense. ${room} ${guidance()}]`;
    }
    if (speakForPlayer) {
        return `[Narrator: write ${lengthWords} in second person, present tense. The player prompted you to speak for them ("you"): BEGIN your response by writing out the player's ("you") actual spoken dialogue in quotation marks ("...") — do NOT skip straight to another character's reaction and do NOT paraphrase as "you explain that..." or "you tell them that...". After writing your ("you") spoken line(s), show how the other characters react and respond. Stop once the scene has played out without inventing unrelated new choices for the player. ${STYLE_GUARD}]`;
    }
    if (shape === 'brief') {
        if (qwen4 && turn.isSay) {
            if (turn.guide) return `[Narrator: Give the listener’s reply, with any speech in direct quotes. ${turn.guide} ${BRIEF_WEIGHT}]`;
            return `[Narrator: The player just said that. Give the other person’s reply, with any speech in direct quotes. Respond naturally without repeating the player’s words. ${BRIEF_WEIGHT}]`;
        }
        if (turn.guide) return `[Narrator: Give only the listener’s immediate reply in their own idiom, with any speech in direct quotes. ${turn.guide} No recap, new plot beat or player actions. ${BRIEF_WEIGHT}]`;
        return `[Narrator: Second person, present tense, full sentences; do not invent new actions or choices for the player beyond what they prompted. ${BRIEF_REPLY}]`;
    }
    if (turn.isSay) {
        return `[Narrator: Second person, present tense. ${room} The player has already spoken. Let the listener answer in their own words and show the physical reaction and atmosphere around them. Leave the player's thoughts, dialogue, actions and decisions unwritten. ${turn.guide || STYLE_GUARD}]`;
    }
    if (turn.kind === 'action' && /["“”]/.test(turn.playerText)) {
        return `[Narrator: write ${lengthWords} in second person, present tense. Carry out what the player asked for and show how the world and other characters respond. Stop after that without inventing unrelated actions or choices for the player. ${STYLE_GUARD}]`;
    }
    return `[Narrator: Second person, present tense. ${room} ${guidance()} The player has supplied their entire move. Leave their thoughts, conclusions, dialogue and next action unwritten.]`;
}

export function buildDepartPromptBlocks({
    chat = [],
    meta = {},
    generationType = 'normal',
    settings = {},
    voiceCards = [],
    cardNames = [],
    user = 'User',
    char = 'Depart Narrator',
    retryNote = '',
    qwen4 = false,
    windowStart = 0,
    steadyPin = null,
    beforeSend = false,
    submitted = '',
    steer = '',
    exchange = '',
}) {
    const s = {
        rulesEnabled: true,
        rules: '',
        length: 'auto',
        turnReminder: true,
        freshPhrasing: true,
        memoryEnabled: true,
        ...settings,
    };

    const cleanLen = Object.hasOwn(LENGTHS, s.length) ? s.length : 'auto';
    const isAutoLength = cleanLen === 'auto' && s.adaptiveLength !== false;
    const turn = sceneForTurn(chat, generationType, { beforeSend, submitted, steer, exchange });

    let rules = '';
    if (s.rulesEnabled) {
        const general = isAutoLength
            ? (s.turnReminder ? QUICK_EXCHANGE : LENGTHS.auto)
            : (s.turnReminder
                ? LENGTHS[cleanLen]
                : `Where the player's direction leaves length and format open, use this default. ${LENGTHS[cleanLen]}`);
        const lengthRule = generationType !== 'quiet' && general ? `- ${general}` : '';
        rules = [(s.rules || DEFAULT_RULES).trim(), lengthRule].filter(Boolean).join('\n');
    }

    let finalInstruction = '';
    let overused = [];
    if (s.rulesEnabled && generationType && !['quiet', 'impersonate'].includes(generationType)) {
        const speakForPlayer = turn.kind !== 'direction' && wantsPlayerSpeech(turn.playerText);
        const shape = !turn.talk && !speakForPlayer && isAutoLength ? replyShape(turn.playerText) : 'normal';
        const toneGuide = SAY_TONES.find(t => t.key === turn.tone)?.guide || '';
        const vibeKey = turn.exchange || (!turn.tone ? turn.steer : '');
        const vibeGuide = EXCHANGE_VIBES.find(v => v.key === vibeKey)?.guide || '';
        turn.guide = [toneGuide, vibeGuide].filter(Boolean).join(' ');

        let freshLine = '';
        if (s.freshPhrasing !== false) {
            const end = Math.max(0, turn.beforeIndex ?? chat.length);
            const passages = [];
            for (let i = end - 1; i >= 0 && passages.length < 12; i--) {
                const m = chat[i];
                if (m && !m.is_user && !m.is_system && m.mes) passages.push(m.mes);
            }
            const names = [...cardNames, user, meta.playerName, char, 'Depart Narrator'].filter(Boolean);
            overused = overusedPhrases(passages, { names });
            if (overused.length) freshLine = `[${FRESH_WORDING} ${overused.map(item => item.text).join(', ')}]`;
        }

        const reminder = (turn.continuation || turn.talk || s.turnReminder || speakForPlayer)
            ? buildTurnReminder(turn, {
                length: cleanLen,
                adaptiveLength: isAutoLength,
                freshPhrasing: s.freshPhrasing,
                retryNote,
                qwen4,
                shape,
                speakForPlayer,
            })
            : (turn.guide ? `[Narrator: ${turn.guide}]` : '');

        finalInstruction = [
            buildSceneVoices(turn, voiceCards),
            freshLine,
            reminder,
            retryNote && `[Player's note for this reply: ${retryNote}. Follow it, keeping everything consistent with the story so far.]`,
        ].filter(Boolean).join('\n');
    }

    const essentialsText = String(meta.essentials || '').trim();
    const essentials = essentialsText ? `[Plot Essentials]\n${essentialsText}` : '';

    let rawSummary = '';
    let summary = '';
    let bank = '';
    let recalledIds = [];
    if (s.memoryEnabled !== false) {
        const memState = {
            ...meta,
            memories: Array.isArray(meta.memories) ? meta.memories : [],
            factEdits: Array.isArray(meta.factEdits) ? meta.factEdits : [],
            storySummary: typeof meta.storySummary === 'string' ? meta.storySummary : '',
        };
        rawSummary = (steadyPin !== null && typeof memState.promptSummary === 'string')
            ? memState.promptSummary.trim()
            : summaryAt(memState, windowStart);
        const { ids, body } = continuityBank(
            memState,
            windowStart,
            rawSummary,
            turn.recent,
            turn.focus,
            selectMemories,
            BANK_MAX_WORDS,
            meta.playerName || user,
        );
        recalledIds = ids;
        if (rawSummary) summary = `[Story so far]\n${rawSummary}`;
        if (body) bank = `${BANK_HEADING}\n${body}`;
    }

    return { turn, rules, finalInstruction, essentials, rawSummary, summary, bank, recalledIds, overused };
}

export function resolveSteadyWindow({
    chat = [],
    meta = {},
    generationType = 'normal',
    windowStats = null,
    contextBudget = 20480,
    baseBudget = contextBudget,
    effectiveNCtx = 0,
    maxTokens = 0,
    tokenPadding = 64,
    steadyWindow = true,
    memoryEnabled = true,
    memorizedThrough = -1,
}) {
    const rawPin = meta.windowPin;
    let pin = (steadyWindow && memoryEnabled && Number.isInteger(rawPin) && rawPin > 0 && rawPin <= chat.length - STEADY_MIN_MESSAGES)
        ? rawPin
        : null;
    let updatedPin = undefined;
    let updatedPromptSummary = undefined;

    if (!steadyWindow || !memoryEnabled || generationType === 'impersonate') {
        return { pin: null, updatedPin, updatedPromptSummary };
    }

    const indices = [];
    for (let i = 0; i < chat.length; i++) if (!chat[i].is_system) indices.push(i);
    if (generationType === 'swipe') indices.pop();

    const msgTokens = (idx, cpt) => Math.ceil(String(chat[idx]?.mes || '').length / cpt) + 6;

    if (windowStats && generationType !== 'quiet' && generationType !== 'swipe') {
        const start = Math.max(pin ?? 0, windowStats.start);
        let added = 0;
        for (const idx of indices) if (idx > windowStats.lastIndex) added += msgTokens(idx, windowStats.charsPerToken);
        const projected = windowStats.tokens + added;

        if (pin !== null && projected < baseBudget * (STEADY_KEEP - 0.15)) {
            return { pin: null, updatedPin: null, updatedPromptSummary };
        }

        const messages = [];
        if (projected > contextBudget - STEADY_MARGIN) {
            for (const idx of indices) if (idx >= start) messages.push({ index: idx, tokens: msgTokens(idx, windowStats.charsPerToken) });
        }
        const next = planSteadyWindow({ start, messages, projected, budget: contextBudget, baseBudget });
        if (next > start && next > 0 && memorizedThrough >= next - 1) {
            pin = next;
            updatedPin = next;
            updatedPromptSummary = summaryAt(meta, next);
        } else if (next > start) {
            const lagCap = effectiveNCtx > 0
                ? Math.min(contextBudget + STORY_BUFFER, effectiveNCtx - maxTokens - tokenPadding)
                : contextBudget;
            if (projected > lagCap) pin = null;
        }
    }
    return { pin, updatedPin, updatedPromptSummary };
}

/**
 * Places notes and inline lore into the chat. Depth N means "before the last N chat messages".
 * Inputs are left untouched.
 *
 * Returns the combined messages (oldest first) and the position of each inserted one,
 * counted from the newest message, in the order a token budget should consume them.
 */
export function injectInChatPrompts(coreChat, injections, isContinue, inlineLore, { user, char }) {
    const speakers = {
        [ROLE.SYSTEM]: { name: '', is_user: false, is_narrator: true },
        [ROLE.USER]: { name: user, is_user: true, is_narrator: false },
        [ROLE.ASSISTANT]: { name: char, is_user: false, is_narrator: false },
    };
    const inserts = [];

    if (inlineLore?.entries?.length && Number.isInteger(inlineLore.depth) && inlineLore.depth >= 0) {
        const { heading, entries, depth } = inlineLore;
        const mes = [heading, ...entries].filter(Boolean).join('\n');
        if (mes) inserts.push({ depth, message: { ...speakers[ROLE.SYSTEM], mes } });
    }

    const notes = injections
        .filter(note => note.value && Number.isInteger(note.depth) && note.depth >= 0)
        .sort((a, b) => a.key.localeCompare(b.key));

    for (const role of [ROLE.ASSISTANT, ROLE.USER, ROLE.SYSTEM]) {
        const spoken = notes.filter(note => note.role === role);
        for (const depth of new Set(spoken.map(note => note.depth))) {
            const group = spoken.filter(note => note.depth === depth);
            const mes = group.map(note => note.value).join('\n').trimStart();
            if (!mes) continue;
            const message = { ...speakers[role], mes };
            if (group.some(note => note.dynamic)) message.is_dynamic = true;
            inserts.push({ depth, message });
        }
    }

    // Deepest first is chat order; the stable sort keeps lore, assistant, user, system within a depth.
    inserts.sort((a, b) => b.depth - a.depth);

    const messages = [];
    const positions = [];
    let copied = 0;
    for (const { depth, message } of inserts) {
        // When continuing, nothing may follow the last chat message.
        const slot = coreChat.length - Math.max(depth, isContinue ? 1 : 0);
        while (copied < slot) messages.push(coreChat[copied++]);
        positions.push(messages.push(message) - 1);
    }
    messages.push(...coreChat.slice(copied));

    const injectedIndices = positions.map(position => messages.length - 1 - position).reverse();
    return { messages, injectedIndices };
}
