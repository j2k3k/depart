/**
 * Pure-JS Prompt Assembler & Backend Driver Request Builder for Depart.
 * Renders Structured Turn IR directly per model family (Gemma 4, Qwen 4,
 * ChatML, Llama 3, Mistral) and re-exports presets/formatting helpers.
 */
import { mergeBreakers } from './lib/text.js';
import { STEADY_MIN_MESSAGES, preReadPrefix, jumpPrefix } from './lib/memory.js';
import {
    GEMMA_STOPS,
    applyQwen4Sampling,
    detectModelCapabilities,
    formatTurnSnippet,
    isModelFamily,
    llamaSlotParams,
    renderPromptTurns,
    promptPreReadSequences,
    promptPreReadSuffix,
} from './lib/model-capabilities.js';
import { scanStoryCards, substituteMacros } from './story-cards.mjs';
import {
    BANK_HEADING, SAMPLER_PRESETS, FAITHFUL_SAMPLERS, ROLE, STORY_BUFFER,
} from './prompt-presets.mjs';
import {
    renderStoryString, buildDepartPromptBlocks, resolveSteadyWindow, injectInChatPrompts,
} from './prompt-format.mjs';

export * from './prompt-presets.mjs';
export * from './prompt-format.mjs';

const DEFAULT_STOP_SEQUENCES = [
    '\n<|im_end|>',
    '\n<|im_start|>user',
    '\n<|im_start|>assistant',
    '\n<|im_start|>system',
];

function resolveEffectiveCaps({ modelName = '', modelState = null, capabilities = null, chatTemplate = '', nCtx = 0 } = {}) {
    const effectiveModelState = modelState || {
        current: modelName,
        switching: false,
        ...(capabilities ? { capabilities } : {}),
        ...(chatTemplate ? { chatTemplate } : {}),
    };
    const caps = capabilities || effectiveModelState.capabilities || detectModelCapabilities({
        modelName: effectiveModelState.current || modelName,
        chatTemplate: chatTemplate || effectiveModelState.chatTemplate || '',
        nCtx,
    });
    return { effectiveModelState, caps };
}

function tryContextFields(tryContext) {
    if (tryContext?.tryId) {
        return { depart_try_id: tryContext.tryId, depart_chat: tryContext.chat, depart_avatar: tryContext.avatar };
    }
    if (tryContext?.chat) {
        return { depart_chat: tryContext.chat, depart_avatar: tryContext.avatar };
    }
    return {};
}

function buildStoppingStrings({
    user = 'User',
    char = 'Narrator',
    isContinue = false,
    lastIsUser = false,
    gemma4 = false,
    extraStopStrings = [],
} = {}) {
    const base = [`\n${user}:`];
    if (isContinue && lastIsUser) base.push(`\n${char}:`);
    base.push(...DEFAULT_STOP_SEQUENCES);
    const extra = [...(gemma4 ? GEMMA_STOPS : []), ...extraStopStrings];
    return [...new Set([...extra, ...base])];
}

function buildGenerationParams({
    prompt,
    maxTokens = 500,
    maxContext = 20480,
    truncationLength = maxContext,
    samplers = SAMPLER_PRESETS.balanced.values,
    apiType = 'koboldcpp',
    apiServer = 'http://127.0.0.1:5001/v1',
    model = undefined,
    stopStrings = [],
    drySequenceBreakers = ['\\n', ':', '"', '*'],
    nameBreakers = [],
    bannedStrings = [],
    stream = true,
    faithful = false,
    qwen4ProfileName = 'default',
    isQwen4Model = false,
    totalSlots = 0,
    tryContext = null,
    preserveStory = false,
}) {
    const s = {
        temp: 0.9, top_p: 0.95, top_k: 0, min_p: 0.05,
        rep_pen: 1.03, rep_pen_range: 0, rep_pen_slope: 1,
        freq_pen: 0, presence_pen: 0, typical_p: 1, tfs: 1, top_a: 0,
        dry_multiplier: 0.8, dry_base: 1.75, dry_allowed_length: 2, dry_penalty_last_n: 0,
        xtc_threshold: 0.1, xtc_probability: 0, smoothing_factor: 0, smoothing_curve: 1,
        mirostat_mode: 0, mirostat_tau: 5, mirostat_eta: 0.1, min_length: 0,
        add_bos_token: true, ban_eos_token: false, skip_special_tokens: true, include_reasoning: true,
        ...samplers,
    };

    const breakers = s.dry_multiplier > 0 && nameBreakers.length
        ? mergeBreakers(drySequenceBreakers, nameBreakers, 120)
        : drySequenceBreakers;

    const cleanBanned = [...new Set(
        bannedStrings
            .map(x => String(x || '').trim())
            .filter(Boolean)
            .map(x => x.startsWith('"') && x.endsWith('"') ? x.slice(1, -1) : x),
    )];

    const finalStops = [...new Set(stopStrings || [])];

    const isOpenAiCompat = apiType === 'openai-compat';
    const common = {
        prompt,
        ...(model ? { model } : {}),
        max_tokens: maxTokens,
        temperature: s.temp,
        top_p: s.top_p,
        top_k: s.top_k,
        min_p: s.min_p,
        repeat_penalty: s.rep_pen,
        frequency_penalty: s.freq_pen,
        presence_penalty: s.presence_pen,
        stop: finalStops,
        api_type: apiType,
        api_server: apiServer,
        stream,
    };

    const params = isOpenAiCompat
        ? {
            ...common,
            ...(s.dry_multiplier > 0 ? {
                dry_multiplier: s.dry_multiplier,
                dry_base: s.dry_base,
                dry_allowed_length: s.dry_allowed_length,
                dry_penalty_last_n: s.dry_penalty_last_n,
                dry_sequence_breakers: breakers,
            } : { dry_multiplier: 0 }),
            ...llamaSlotParams({ apiType, totalSlots, faithful }),
        }
        : {
            ...common,
            max_new_tokens: maxTokens,
            n_predict: maxTokens,
            num_predict: maxTokens,
            typical_p: s.typical_p,
            typical: s.typical_p,
            repetition_penalty: s.rep_pen,
            rep_pen: s.rep_pen,
            rep_pen_range: s.rep_pen_range,
            repetition_penalty_range: s.rep_pen_range,
            repeat_last_n: s.rep_pen_range,
            rep_pen_slope: s.rep_pen_slope,
            min_tokens: s.min_length,
            add_bos_token: s.add_bos_token,
            smoothing_factor: s.smoothing_factor,
            smoothing_curve: s.smoothing_curve,
            dry_allowed_length: s.dry_allowed_length,
            dry_multiplier: s.dry_multiplier,
            dry_base: s.dry_base,
            dry_sequence_breakers: breakers,
            dry_penalty_last_n: s.dry_penalty_last_n,
            stopping_strings: finalStops,
            truncation_length: truncationLength,
            num_ctx: maxContext,
            ban_eos_token: s.ban_eos_token,
            ignore_eos: s.ban_eos_token,
            skip_special_tokens: s.skip_special_tokens,
            include_reasoning: s.include_reasoning,
            top_a: s.top_a,
            tfs: s.tfs,
            mirostat_mode: s.mirostat_mode,
            mirostat: s.mirostat_mode,
            mirostat_tau: s.mirostat_tau,
            mirostat_eta: s.mirostat_eta,
            custom_token_bans: '',
            banned_strings: cleanBanned,
            xtc_threshold: s.xtc_threshold,
            xtc_probability: s.xtc_probability,
            trim_stop: true,
        };

    if (isQwen4Model && !faithful) applyQwen4Sampling(params, qwen4ProfileName);
    if (faithful) {
        for (const [k, v] of Object.entries(FAITHFUL_SAMPLERS)) {
            if (k in params) params[k] = v;
        }
        if (isOpenAiCompat) {
            delete params.dry_base;
            delete params.dry_allowed_length;
            delete params.dry_penalty_last_n;
            delete params.dry_sequence_breakers;
        }
    }

    Object.assign(params, tryContextFields(tryContext));
    if (preserveStory) params.depart_memory = true;
    return params;
}

/**
 * Selects chronological turn entries under `historyLimit` in two stop-on-overflow
 * passes: injected notes first (newest to oldest), then story turns (newest to oldest).
 */
async function budgetTurnEntries(turns, injectedPositions, { baseTokens, historyLimit, measure }) {
    let usedTokens = baseTokens;
    const kept = new Set();
    const injectedSet = new Set(injectedPositions);

    const keepIfFits = async (pos) => {
        const turn = turns[pos];
        if (turn === undefined || kept.has(pos)) return true;
        const nextTokens = usedTokens + await measure(turn);
        if (nextTokens >= historyLimit) return false;
        usedTokens = nextTokens;
        kept.add(pos);
        return true;
    };

    for (const pos of injectedPositions) {
        if (!await keepIfFits(pos)) break;
    }
    for (let pos = turns.length - 1; pos >= 0; pos--) {
        if (injectedSet.has(pos)) continue;
        if (!await keepIfFits(pos)) break;
    }

    const included = [];
    let keptInjected = 0;
    for (let pos = 0; pos < turns.length; pos++) {
        if (!kept.has(pos)) continue;
        included.push(turns[pos]);
        if (injectedSet.has(pos)) keptInjected++;
    }
    return {
        included,
        inContextMessages: included.length - keptInjected,
        fittedTokens: usedTokens,
    };
}

const REMOTE_CONTINUE_INSTRUCTION = 'Continue the story seamlessly from the exact last sentence above without repeating or recapping it.';

/**
 * Converts Depart's structured `turns` (`{ role, content, stable }`) into strict
 * chat-API `{ system, systemStable, messages, stablePrefixMsgCount }` suitable for
 * both OpenAI Chat Completions and native Anthropic Messages.
 *
 * - Extracts ONLY leading `system` turns into top-level `system` (preserving prefix caches).
 * - Folds mid-conversation `system` injections (Author's Note, depth Story Cards, `depart_bank`,
 *   `finalInstruction`) into `user` messages and merges adjacent same-role entries so Anthropic's
 *   strict `user`/`assistant` alternation is always satisfied.
 * - Computes `stablePrefixMsgCount` strictly up to the last message composed exclusively of
 *   `stable: true` turns.
 */
export function turnsToChatMessages(turns = [], { isContinue = false } = {}) {
    const leadingSystem = [];
    let idx = 0;
    while (idx < turns.length && turns[idx]?.role === 'system') {
        if (!turns[idx].stable && leadingSystem.length > 0) break;
        const text = String(turns[idx].content ?? '').trim();
        if (text) {
            if (!turns[idx].stable) break;
            leadingSystem.push(text);
        }
        idx++;
    }

    const merged = [];
    for (; idx < turns.length; idx++) {
        const t = turns[idx];
        const text = String(t?.content ?? '').trim();
        if (!text) continue;
        const role = t.role === 'assistant' ? 'assistant' : 'user';
        const isStable = Boolean(t.stable);
        const prev = merged.at(-1);
        if (prev && prev.role === role) {
            prev.content = `${prev.content}\n\n${text}`;
            prev.allStable = prev.allStable && isStable;
        } else {
            merged.push({ role, content: text, allStable: isStable });
        }
    }

    if (!merged.length) {
        merged.push({ role: 'user', content: 'Begin the story.', allStable: false });
    }
    if (merged[0].role === 'assistant') {
        merged.unshift({ role: 'user', content: '[Begin the story.]', allStable: true });
    }

    if (merged.at(-1).role === 'assistant') {
        merged.push({ role: 'user', content: REMOTE_CONTINUE_INSTRUCTION, allStable: false });
    } else if (isContinue) {
        const last = merged.at(-1);
        if (!last.content.includes(REMOTE_CONTINUE_INSTRUCTION)) {
            last.content = `${last.content}\n\n${REMOTE_CONTINUE_INSTRUCTION}`;
            last.allStable = false;
        }
    }

    let stablePrefixMsgCount = 0;
    while (stablePrefixMsgCount < merged.length && merged[stablePrefixMsgCount].allStable) {
        stablePrefixMsgCount++;
    }

    return {
        system: leadingSystem.join('\n\n'),
        systemStable: leadingSystem.length > 0,
        messages: merged.map(({ role, content }) => ({ role, content })),
        stablePrefixMsgCount,
    };
}

/** Assembles a complete story generation prompt + backend request payload. */
export async function buildStoryRequest({
    chat = [],
    chatMetadata = {},
    character = {},
    user = 'User',
    systemPrompt = '',
    generationType = 'normal',
    maxContext = 20480,
    maxTokens = 500,
    tokenPadding = 64,
    extraHistory = 0,
    nCtx = 0,
    coldStory = false,
    wiSettings = {},
    books = {},
    settings = {},
    samplers = SAMPLER_PRESETS.balanced.values,
    modelName = '',
    modelState = null,
    capabilities = null,
    chatTemplate = '',
    voiceCards = [],
    cardNames = [],
    nameBreakers = [],
    bannedStrings = [],
    retryNote = '',
    windowStats = null,
    memorizedThrough = -1,
    previousCardPosition = null,
    storyGeneration = 0,
    apiType = 'koboldcpp',
    apiServer = 'http://127.0.0.1:5001/v1',
    tryContext = null,
    beforeSend = false,
    submitted = '',
    steer = '',
    exchange = '',
    countTokens,
    stream = true,
}) {
    const meta = chatMetadata.depart || {};
    const isolate = !!meta.isolate;
    const charName = character.name || 'Depart Narrator';
    const isContinue = generationType === 'continue';
    const effectiveNCtx = Number(nCtx || capabilities?.nCtx || modelState?.capabilities?.nCtx || (maxContext + extraHistory));
    const { effectiveModelState, caps } = resolveEffectiveCaps({
        modelName, modelState, capabilities, chatTemplate, nCtx: effectiveNCtx,
    });
    const gemma4 = isModelFamily('gemma4', { ...effectiveModelState, capabilities: caps }, modelName);
    const qwen4 = isModelFamily('qwen4', { ...effectiveModelState, capabilities: caps }, modelName);
    const qwen4Prof = settings.qwen4Profile || 'default';

    const rawCoreEntries = [];
    for (let i = 0; i < chat.length; i++) {
        if (chat[i] && !chat[i].is_system) rawCoreEntries.push({ idx: i, msg: chat[i] });
    }
    if (generationType === 'swipe' && rawCoreEntries.length > 0) rawCoreEntries.pop();
    const historyLength = rawCoreEntries.length;

    const baseBudget = maxContext - maxTokens;
    const contextBudget = maxContext + extraHistory - maxTokens;
    const steady = resolveSteadyWindow({
        chat, meta, generationType, windowStats, contextBudget, baseBudget,
        effectiveNCtx, maxTokens, tokenPadding,
        steadyWindow: settings.steadyWindow !== false,
        memoryEnabled: settings.memoryEnabled !== false,
        memorizedThrough,
    });

    let coreEntries = rawCoreEntries.slice();
    if (steady.pin !== null) {
        let drop = 0;
        for (let i = 0; i < chat.length && i < steady.pin; i++) {
            if (chat[i] && !chat[i].is_system) drop++;
        }
        if (drop > 0 && coreEntries.length - drop >= STEADY_MIN_MESSAGES) {
            coreEntries = coreEntries.slice(drop);
        }
    }
    const coreChat = coreEntries.map(e => e.msg);
    const effectiveMeta = steady.updatedPromptSummary !== undefined
        ? { ...meta, promptSummary: steady.updatedPromptSummary }
        : meta;

    const windowStart = steady.pin !== null
        ? Math.max(steady.pin, windowStats?.start ?? 0)
        : (windowStats?.start ?? (Number.isFinite(Number(chatMetadata.lastInContextMessageId))
            ? Number(chatMetadata.lastInContextMessageId)
            : Math.max(0, chat.length - 60)));

    const blocks = buildDepartPromptBlocks({
        chat, meta: effectiveMeta, generationType, settings, voiceCards, cardNames,
        user, char: charName, retryNote, qwen4, windowStart, steadyPin: steady.pin,
        beforeSend, submitted, steer, exchange,
    });

    const allowInlineLore = ['normal', 'swipe', 'continue', 'regenerate'].includes(generationType);
    const notePrompt = String(chatMetadata.note_prompt || '').trim();
    const noteDepth = Number.isInteger(chatMetadata.note_depth) ? chatMetadata.note_depth : 4;
    const noteRole = Number.isInteger(chatMetadata.note_role) ? chatMetadata.note_role : ROLE.SYSTEM;

    const wi = await scanStoryCards({
        chat, coreChat, historyLength, generationType, maxContext,
        books: {
            ...books,
            chatBook: tryContext?.book || chatMetadata.book || books.chatBook || '',
            extraBooks: Array.isArray(books.extraBooks) ? books.extraBooks : (Array.isArray(meta.extraBooks) ? meta.extraBooks : []),
        },
        isolate, wiSettings, macros: { user, char: charName },
        scanInjects: wiSettings.scanNote && notePrompt ? [notePrompt] : [],
        globalScanData: {
            characterDescription: character.description || '',
            characterPersonality: character.personality || '',
            scenario: character.scenario || '',
        },
        countTokens,
        steadyWindow: settings.steadyWindow !== false && settings.memoryEnabled !== false,
        stableCards: settings.stableCards !== false,
        isGemma4: gemma4,
        inlineLore: caps.inlineLore,
        previousCardPosition,
        storyGeneration,
        allowInlineLore,
    });

    const storyStringRaw = renderStoryString({
        anchorBefore: blocks.rules.trim(),
        system: systemPrompt || '',
        wiBefore: wi.worldInfoBefore,
        description: character.description || '',
        personality: character.personality || '',
        scenario: character.scenario || '',
        wiAfter: wi.worldInfoAfter,
        anchorAfter: [blocks.essentials, blocks.summary].filter(Boolean).join('\n').trim(),
        char: charName, user,
    });

    const injections = [];
    const dynamicBank = [blocks.bank, wi.cardContinuityNotes].filter(Boolean).join('\n\n');
    if (dynamicBank) injections.push({ key: 'depart_bank', depth: 1, role: ROLE.SYSTEM, value: dynamicBank, dynamic: true });
    const fullNote = [wi.ANTopEntries.join('\n'), notePrompt, wi.ANBottomEntries.join('\n')].join('\n').replace(/^\n+|\n+$/g, '');
    if (fullNote) injections.push({ key: '1_authors_note', depth: noteDepth, role: noteRole, value: fullNote, ...(noteDepth <= 4 ? { dynamic: true } : {}) });
    for (const d of wi.WIDepthEntries) {
        injections.push({ key: `2_card_depth_${d.depth}_${d.role}`, depth: d.depth, role: d.role, value: d.entries.join('\n'), ...(d.depth <= 4 ? { dynamic: true } : {}) });
    }

    const { messages: injectedChat, injectedIndices: rawInjectedIndices } = injectInChatPrompts(
        coreChat, injections, isContinue, wi.inlineLore, { user, char: charName },
    );

    // Build chronological turns once and convert newest-first injected offsets to chronological positions.
    const chatTurns = injectedChat.map((m) => {
        const isNarrator = !!m.is_narrator;
        return {
            role: isNarrator ? 'system' : (m.is_user ? 'user' : 'assistant'),
            name: m.is_user ? user : (isNarrator ? '' : (m.name || charName)),
            content: String(m.mes ?? '').replace(/\r/g, ''),
            stable: !m.is_dynamic,
        };
    });

    const isChatApi = apiType === 'remote-api' || Boolean(caps?.chatCompletions);
    let injectedPositions = rawInjectedIndices.map(revIdx => chatTurns.length - 1 - revIdx);
    let continueTail = null;
    if (isContinue && !isChatApi && chatTurns.length > 0) {
        continueTail = chatTurns.pop();
        injectedPositions = injectedPositions.filter(pos => pos < chatTurns.length);
    }

    const cleanStory = storyStringRaw.replace(/\r/g, '');
    const cleanFinal = blocks.finalInstruction ? blocks.finalInstruction.replace(/\r/g, '') : '';
    const basePieces = [];
    if (cleanStory) basePieces.push(formatTurnSnippet('system', cleanStory, caps));
    if (continueTail) basePieces.push(formatTurnSnippet(continueTail.role, continueTail.content, caps));
    if (cleanFinal) basePieces.push(formatTurnSnippet('system', cleanFinal, caps));

    const lagHeadroom = (!coldStory && steady.pin !== null && effectiveNCtx > 0)
        ? Math.max(contextBudget, Math.min(contextBudget + STORY_BUFFER, effectiveNCtx - maxTokens - tokenPadding))
        : contextBudget;
    const historyLimit = coldStory ? baseBudget : lagHeadroom;
    const budgeted = await budgetTurnEntries(chatTurns, injectedPositions, {
        baseTokens: (await countTokens(basePieces.join(''))) + tokenPadding,
        historyLimit,
        measure: item => countTokens(formatTurnSnippet(item.role, item.content, caps)),
    });

    const totalCoreIncluded = budgeted.inContextMessages + (continueTail ? 1 : 0);
    steady.start = coreEntries.length > 0
        ? coreEntries[Math.max(0, coreEntries.length - Math.max(1, totalCoreIncluded))].idx
        : 0;

    const skipThinking = settings.skipThinking !== false;
    const turns = [];
    if (cleanStory) turns.push({ role: 'system', content: cleanStory, stable: true });
    for (const t of budgeted.included) turns.push(t);
    const tailRole = continueTail ? continueTail.role : 'assistant';
    if (cleanFinal && (!continueTail || tailRole === 'assistant')) {
        turns.push({ role: 'system', content: cleanFinal, stable: false });
    }
    if (isChatApi) {
        const chatMessages = turnsToChatMessages(turns, {
            isContinue: isContinue || (coreChat.length > 0 && !coreChat.at(-1)?.is_user),
        });
        const s = { ...SAMPLER_PRESETS.balanced.values, ...(samplers || {}) };
        const stopStrings = user ? [`\n${user}:`] : [];
        const params = {
            api_type: 'remote-api',
            ...(modelName ? { model: modelName } : {}),
            system: chatMessages.system,
            systemStable: chatMessages.systemStable,
            messages: chatMessages.messages,
            stablePrefixMsgCount: chatMessages.stablePrefixMsgCount,
            max_tokens: maxTokens,
            temperature: s.temperature ?? s.temp,
            top_p: s.top_p,
            stop: stopStrings,
            stream,
            skip_thinking: Boolean(skipThinking),
            ...tryContextFields(tryContext),
        };
        return {
            prompt: '',
            messages: chatMessages.messages,
            system: chatMessages.system,
            systemStable: chatMessages.systemStable,
            stablePrefixMsgCount: chatMessages.stablePrefixMsgCount,
            stablePrefixEnd: null,
            params,
            inContextMessages: budgeted.inContextMessages,
            fittedTokens: budgeted.fittedTokens,
            steady, wi, blocks, gemma4: false, qwen4: false, capabilities: caps,
        };
    }

    const rendered = renderPromptTurns({
        turns,
        tailText: continueTail ? continueTail.content : '',
        tailRole,
        isContinue: !!continueTail,
        hadEmptyThink: false,
    }, caps, {
        skipThinking: Boolean(skipThinking) && caps.thinkingStyle !== 'none',
        qwen4Profile: qwen4Prof,
        emptyThinkText: '<think>\n\n</think>\n\n',
    });

    const appliedGemma = rendered.appliedFormat === 'gemma4';
    const extraStops = rendered.extraStops;
    const lastIsUser = !!coreChat.at(-1)?.is_user;
    const stopStrings = buildStoppingStrings({
        user, char: charName, isContinue, lastIsUser,
        gemma4: appliedGemma, extraStopStrings: extraStops,
    });

    const rawTruncation = historyLimit > contextBudget
        ? Math.max(maxContext + extraHistory, historyLimit + maxTokens + tokenPadding)
        : (maxContext + extraHistory);
    const params = buildGenerationParams({
        prompt: rendered.prompt,
        maxTokens, maxContext, truncationLength: effectiveNCtx > 0 ? Math.min(rawTruncation, effectiveNCtx) : rawTruncation,
        samplers, apiType, apiServer, stopStrings, nameBreakers, bannedStrings, stream,
        qwen4ProfileName: qwen4Prof, isQwen4Model: qwen4,
        totalSlots: caps.totalSlots || 0, tryContext,
    });

    return {
        prompt: rendered.prompt,
        stablePrefixEnd: rendered.stablePrefixEnd,
        params,
        inContextMessages: budgeted.inContextMessages,
        fittedTokens: budgeted.fittedTokens,
        steady, wi, blocks, gemma4, qwen4, capabilities: caps,
    };
}

/**
 * Builds a background faithful request (memories, summary compression, Story Card drafts, Ideas, Expand).
 */
export function buildRawRequest({
    prompt = '',
    systemPrompt = '',
    prefill = undefined,
    responseLength = 500,
    maxContext = 20480,
    user = 'User',
    char = 'Depart Narrator',
    modelName = '',
    modelState = null,
    capabilities = null,
    chatTemplate = '',
    skipThinking = true,
    apiType = 'koboldcpp',
    apiServer = 'http://127.0.0.1:5001/v1',
    tryContext = null,
    preserveStory = false,
}) {
    const { caps } = resolveEffectiveCaps({
        modelName, modelState, capabilities, chatTemplate, nCtx: maxContext,
    });

    const messages = typeof prompt === 'string'
        ? [{ role: 'user', content: prompt.trim() }]
        : prompt.map(m => ({ ...m }));

    const effectiveSkipThinking = Boolean(skipThinking) && caps.thinkingStyle !== 'none';
    const isEmptyThinkPrefill = typeof prefill === 'string' && /^\s*<think>\s*<\/think>\s*$/i.test(prefill);
    const turns = [];
    if (systemPrompt) turns.push({ role: 'system', content: substituteMacros(systemPrompt, { user, char }).replace(/\r/g, ''), stable: true });
    for (const m of messages) {
        const role = m.role === 'user' ? 'user' : (m.role === 'assistant' ? 'assistant' : 'system');
        turns.push({ role, content: substituteMacros(m.content ?? '', { user, char }).replace(/\r/g, ''), stable: true });
    }
    let hadEmptyThink = false;
    let tailText = '';
    if (prefill !== undefined && !(isEmptyThinkPrefill && !effectiveSkipThinking)) {
        const sub = substituteMacros(prefill ?? '', { user, char }).replace(/\r/g, '');
        const leadThink = /^\s*<think>\s*<\/think>\s*([\s\S]*)$/i.exec(sub);
        if (leadThink) {
            hadEmptyThink = effectiveSkipThinking;
            tailText = leadThink[1] ? `${leadThink[1].trimStart().trimEnd()}\n` : '';
        } else if (sub.trim()) {
            tailText = `${sub.trimStart().trimEnd()}\n`;
        }
    } else if (effectiveSkipThinking) {
        hadEmptyThink = true;
    }
    const rendered = renderPromptTurns(
        { turns, tailText, tailRole: 'assistant', isContinue: false, hadEmptyThink },
        caps,
        { skipThinking: effectiveSkipThinking, qwen4Profile: 'standard', emptyThinkText: '<think>\n\n</think>\n' },
    );
    const finalPrompt = rendered.prompt;
    const appliedGemma = rendered.appliedFormat === 'gemma4';
    const extraStops = rendered.extraStops;

    const stopStrings = buildStoppingStrings({ user, char, gemma4: appliedGemma, extraStopStrings: extraStops });
    const params = buildGenerationParams({
        prompt: finalPrompt, maxTokens: responseLength, maxContext, apiType, apiServer,
        stopStrings, stream: false, faithful: true,
        totalSlots: caps.totalSlots || 0, tryContext, preserveStory,
    });
    return { prompt: finalPrompt, params, gemma4: appliedGemma, capabilities: caps };
}

/**
 * Builds a 1-token pre-read request to warm KoboldCpp / llama-server's KV cache for the next turn.
 * Uses exact `stablePrefixEnd` when available (and not jumping windows), falling back to `preReadPrefix`.
 */
export function buildPreReadRequest({
    lastStoryPrompt,
    stablePrefixEnd = null,
    lastStoryText = '',
    nextWindowJump = null,
    apiType = 'koboldcpp',
    apiServer = 'http://127.0.0.1:5001/v1',
    totalSlots = 0,
    tryContext = null,
}) {
    if (!lastStoryPrompt) return null;
    const sequences = promptPreReadSequences(lastStoryPrompt);
    let prefix = null;
    if (!nextWindowJump && Number.isInteger(stablePrefixEnd)) {
        if (stablePrefixEnd <= 2000 || stablePrefixEnd > lastStoryPrompt.length) return null;
        prefix = lastStoryPrompt.slice(0, stablePrefixEnd);
    } else {
        prefix = preReadPrefix(lastStoryPrompt, { bankHeading: BANK_HEADING, lastText: lastStoryText, sequences });
    }
    if (!prefix) return null;
    if (nextWindowJump) {
        prefix = jumpPrefix(prefix, { ...nextWindowJump, sequences });
        if (!prefix) return null;
    }
    const suffix = promptPreReadSuffix(lastStoryPrompt);
    const prompt = prefix + suffix;
    const isOpenAiCompat = apiType === 'openai-compat';
    return {
        prompt,
        stablePrefixChars: prefix.length,
        params: {
            prompt,
            max_tokens: 1,
            ...(isOpenAiCompat ? {} : { max_new_tokens: 1, n_predict: 1 }),
            temperature: 0,
            stream: false,
            api_type: apiType,
            api_server: apiServer,
            ...llamaSlotParams({ apiType, totalSlots, faithful: false }),
            ...tryContextFields(tryContext),
        },
    };
}
