/**
 * Server-Authoritative Prompt Builder (/api/depart/build-prompt),
 * Read-Only KV Pre-Read Warm-Up (/api/depart/pre-read),
 * Faithful Background Helper (/api/depart/helper), and
 * Live Model Props (/api/backends/text-completions/props).
 */
import fs from 'node:fs';
import { buildStoryRequest, buildPreReadRequest, buildRawRequest } from '../../shared/prompt-builder.mjs';
import { SAMPLER_PRESETS, REPLY_TOKENS, WINDOW_PRESETS, STORY_BUFFER } from '../../shared/prompt-presets.mjs';
import { STEADY_MARGIN, planSteadyWindow, summaryAt, memorizedThrough as calcMemorizedThrough } from '../../shared/lib/memory.js';
import { continuityGrammar } from '../../shared/lib/continuity.js';
import { VOICE_TRAITS_GRAMMAR } from '../../shared/lib/gbnf.js';
import { normalizeModelName } from '../../shared/lib/model-capabilities.js';
import { resolveServerModelCapabilities } from '../relay/model-profiles.mjs';
import { runHelperCompletion } from '../relay/llm-backend.mjs';
import { isAdminRole, tenantContext } from '../relay/tenant.mjs';
import {
    safeErrMsg, resolveChatPath, resolveBookPath, readJsonlFile, extractBookVoiceAndNames,
} from '../story-files.mjs';

const MAX_CUSTOM_GRAMMAR_CHARS = 16384;
const PUBLIC_ROUTE_ERROR_CODES = new Set(['remote-tries-blocked', 'local_unavailable', 'no_engine']);

function sendPromptRouteError(req, res, err, fallback, {
    tryFallback = fallback, defaultStatus = 500, ignoreAbort = false, fixedStatus = 0, includeCode = true,
} = {}) {
    if (ignoreAbort && (err?.name === 'AbortError' || res.writableEnded)) return;
    const isTry = !!(req.body?.tryId || req.headers['x-depart-try'] === '1');
    const code = includeCode && typeof err?.code === 'string' && err.code ? err.code : '';
    const safeMsg = (code && PUBLIC_ROUTE_ERROR_CODES.has(code))
        ? err.message
        : (isTry ? tryFallback : safeErrMsg(err, fallback));
    return res.status(fixedStatus || err?.status || defaultStatus).json({ error: safeMsg, ...(code ? { code } : {}) });
}

function isCompatBackend(relay) {
    return relay?.engine?.capabilities ? !relay.engine.capabilities.canSwitch : relay?.backend === 'openai-compat';
}

function normModelKey(raw) {
    return normalizeModelName(raw).toLowerCase().replace(/\.gguf$/i, '');
}

async function resolveLiveModel(relay, b = {}, { role = 'member', purpose = 'story', tryId = '', heldStory = null } = {}) {
    const admin = isAdminRole(role);
    const route = relay?.llm
        ? relay.llm.resolve(purpose, { tryId, isTry: Boolean(tryId || heldStory?.isolated), heldStory, isAdmin: admin })
        : null;
    if (route && !route.ok) {
        throw Object.assign(new Error(route.error || 'AI engine unavailable.'), {
            status: route.status || 503,
            code: route.code || '',
        });
    }
    if (route?.isRemote) {
        const effCtx = route.effectiveContext || route.maxContext || 32768;
        return {
            modelName: route.model || '',
            capabilities: {
                promptFormat: 'remote-api',
                label: route.providerLabel || 'Remote API',
                chatCompletions: true,
                thinkingStyle: 'none',
                inlineLore: true,
                storyBuffer: true,
                kvBorrow: false,
                supportsGrammar: false,
                nCtx: effCtx,
            },
            nCtx: effCtx,
            apiType: 'remote-api',
            totalSlots: 0,
            route,
        };
    }

    const clientCaps = admin && b.capabilities && typeof b.capabilities === 'object' && !Array.isArray(b.capabilities) && !b.capabilities.chatCompletions
        ? b.capabilities
        : null;
    const liveModel = (!clientCaps && relay?.models?.currentCapabilities)
        ? await relay.models.currentCapabilities().catch(() => null)
        : null;
    const isCompat = isCompatBackend(relay);
    // On openai-compat backends, members must never override the active server model name
    // (prevents bypassing admin-only model switching via JIT model loading).
    const allowClientModel = !(isCompat && !admin);
    const clientModelName = allowClientModel ? (b.modelName || '') : '';
    const requestedName = normModelKey(clientModelName);
    const loadedNorm = normModelKey(liveModel?.loadedName || '');
    const loadedId = normModelKey(liveModel?.id || '');
    const liveMatches = !!(liveModel?.loaded && (
        !requestedName
        || (!!loadedNorm && requestedName === loadedNorm)
        || (!!loadedId && requestedName === loadedId)
    ));
    const modelName = clientModelName || (liveMatches ? liveModel.loadedName : '') || liveModel?.loadedName || '';
    const requestedApiType = (admin && b.apiType && b.apiType !== 'remote-api') ? b.apiType : '';
    const apiType = requestedApiType || (isCompat ? 'openai-compat' : 'koboldcpp');
    let totalSlots = Number(
        (admin ? (b.totalSlots || clientCaps?.totalSlots) : 0)
        || liveModel?.capabilities?.totalSlots
        || 0,
    );
    if (!totalSlots && apiType === 'openai-compat' && relay?.engine?.modelProps) {
        const props = await relay.engine.modelProps(modelName || undefined).catch(() => null);
        totalSlots = Number(props?.total_slots || 0);
    }
    const liveNCtx = Number(liveModel?.nCtx || liveModel?.capabilities?.nCtx || 0);
    const clientNCtx = admin ? Number(b.nCtx || 0) : 0;
    const nCtx = Number(clientNCtx || liveNCtx || ((b.maxContext ?? 20480) + (b.extraHistory ?? 0)));
    const capArgs = { modelName, nCtx, ...(totalSlots > 0 ? { totalSlots } : {}) };
    const baseCaps = clientCaps
        || (liveMatches && liveModel?.capabilities
            ? liveModel.capabilities
            : (relay?.engine?.resolveCapabilities
                ? relay.engine.resolveCapabilities(capArgs)
                : resolveServerModelCapabilities(capArgs)));
    const capabilities = totalSlots > 0 && baseCaps && !baseCaps.totalSlots
        ? { ...baseCaps, totalSlots }
        : baseCaps;
    return {
        modelName,
        capabilities,
        nCtx: Number(clientNCtx || liveNCtx || capabilities?.nCtx || 0),
        apiType,
        totalSlots: Number(capabilities?.totalSlots || totalSlots || 0),
        route,
    };
}

function resolveHelperGrammar(b, capabilities) {
    const skipThinking = b.skipThinking !== false;
    if (!skipThinking && capabilities?.thinkingStyle && capabilities.thinkingStyle !== 'none') return null;
    if (b.schema === 'continuity') return continuityGrammar();
    if (b.schema === 'voice-traits') return VOICE_TRAITS_GRAMMAR;
    if (typeof b.grammar === 'string') {
        const trimmed = b.grammar.trim();
        if (trimmed && trimmed.length <= MAX_CUSTOM_GRAMMAR_CHARS) return trimmed;
    }
    return null;
}

/**
 * Shared Try validation and context resolution for /build-prompt, /pre-read, and /helper.
 */
function resolveTryContext(req, relay, user, { avatar = '', file = '', tryId = '', requireMatchingScope = false } = {}) {
    const cleanTryId = String(tryId || '');
    if (req.headers['x-depart-try'] === '1' && !cleanTryId) {
        return { error: { status: 409, message: 'Try request requires an active tryId.' } };
    }
    if (!cleanTryId) {
        if (file) {
            const existingHeld = relay?.memory?.get(user, file, avatar || undefined);
            if (existingHeld?.isolated) {
                return { error: { status: 409, message: 'This Try is no longer open.' } };
            }
        }
        return {
            privateTry: false,
            tryId: '',
            heldStory: null,
            tryContext: (file && avatar) ? { chat: String(file), avatar: String(avatar) } : null,
        };
    }
    const heldStory = relay?.memory?.byId(user, cleanTryId) || null;
    if (!heldStory) {
        return { error: { status: 409, message: 'This Try is no longer open.' } };
    }
    const cleanAvatar = String(avatar || '');
    const cleanFile = String(file || '').replace(/\.jsonl$/, '');
    if (requireMatchingScope) {
        if (heldStory.avatar !== cleanAvatar || heldStory.file !== cleanFile) {
            return { error: { status: 409, message: 'This Try is no longer open.' } };
        }
    } else if ((cleanAvatar && heldStory.avatar !== cleanAvatar) || (cleanFile && heldStory.file !== cleanFile)) {
        return { error: { status: 409, message: 'This Try is no longer open.' } };
    }
    relay.memory.touch?.(heldStory);
    return {
        privateTry: true,
        tryId: cleanTryId,
        heldStory,
        tryContext: {
            tryId: heldStory.id,
            chat: heldStory.file,
            avatar: heldStory.avatar,
            book: heldStory.book,
        },
    };
}

export function registerPromptRoutes(router, { tokenizer, getRelay }) {
    /* -------------------------------------------------------------- */
    /* Server-Authoritative Prompt Builder (/api/depart/build-prompt) */
    /* -------------------------------------------------------------- */
    router.post('/depart/build-prompt', { allowTry: true }, async (req, res) => {
        try {
            const dirs = req.user.directories;
            const b = req.body || {};
            const relay = getRelay?.();
            const { user, role } = tenantContext(req);
            const resolvedTry = resolveTryContext(req, relay, user, {
                avatar: String(b.avatar || ''),
                file: String(b.file || ''),
                tryId: String(b.tryId || ''),
                requireMatchingScope: false,
            });
            if (resolvedTry.error) {
                return res.status(resolvedTry.error.status).json({ error: resolvedTry.error.message });
            }
            const { privateTry, heldStory, tryContext } = resolvedTry;

            let chat = b.chat;
            let chatMetadata = b.chatMetadata;

            if (privateTry) {
                const heldChat = heldStory.chat || [];
                chat = chat ?? heldChat.slice(1);
                chatMetadata = chatMetadata ?? (heldChat[0]?.chat_metadata || {});
            } else {
                const metaTry = chatMetadata?.depart?.tryId || chatMetadata?.depart?.forkOf?.temporary;
                if (metaTry) return res.status(409).json({ error: 'Try metadata requires an active tryId.' });
                if (!Array.isArray(chat) && b.avatar && b.file) {
                    const filePath = resolveChatPath(dirs, b.avatar, b.file);
                    const lines = fs.existsSync(filePath) ? readJsonlFile(filePath) : [];
                    chatMetadata = chatMetadata ?? (lines[0]?.chat_metadata || {});
                    chat = lines.slice(1);
                }
            }

            const bookCache = new Map();
            const readBook = (name) => {
                if (privateTry && heldStory) {
                    if (heldStory.books?.has(name)) return heldStory.books.get(name);
                    if (heldStory.shared?.has(name)) {
                        const held = heldStory.shared.get(name);
                        return held?.data ?? held ?? null;
                    }
                    if (heldStory.originals?.has(name)) return heldStory.originals.get(name);
                }
                const { file } = resolveBookPath(dirs, name);
                return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
            };
            const loadBook = (name) => {
                if (!name) return null;
                if (!bookCache.has(name)) bookCache.set(name, readBook(name));
                return bookCache.get(name);
            };

            const settings = b.settings || {};
            const { modelName: effectiveModelName, capabilities: effectiveCapabilities, nCtx: effectiveNCtx, apiType, route } = await resolveLiveModel(relay, b, {
                role,
                purpose: 'story',
                tryId: resolvedTry.tryId,
                heldStory,
            });
            const isRemoteRoute = Boolean(route?.isRemote);
            const winPreset = WINDOW_PRESETS[settings.windowPreset] || WINDOW_PRESETS.standard;
            let maxContext;
            if (isRemoteRoute) {
                const presetLimit = settings.windowPreset === 'full'
                    ? effectiveNCtx
                    : Math.min(winPreset.tokens, effectiveNCtx);
                maxContext = b.maxContext !== undefined
                    ? Math.min(Math.max(4096, Number(b.maxContext) || presetLimit), effectiveNCtx)
                    : presetLimit;
            } else {
                maxContext = b.maxContext ?? winPreset.tokens;
            }
            const basePresetTokens = REPLY_TOKENS[settings.length] || REPLY_TOKENS.auto;
            const alwaysReasoningRemote = isRemoteRoute
                && /(?:^|\/)(?:o[134](?:[-.]|$)|deepseek-reasoner|deepseek-r1|qwq|gemini-2\.5-pro)/i.test(String(effectiveModelName || '').trim());
            const needsThinkingHeadroom = b.maxTokens === undefined && (
                alwaysReasoningRemote
                || (settings.skipThinking === false && (isRemoteRoute || effectiveCapabilities?.thinkingStyle !== 'none'))
            );
            const rawMaxTokens = b.maxTokens ?? (basePresetTokens + (needsThinkingHeadroom ? 1024 : 0));
            const maxReplyCap = Math.max(64, Math.min(isRemoteRoute ? (isAdminRole(role) ? 4096 : 2048) : 4096, Math.floor(maxContext / 2)));
            const maxTokens = Math.max(16, Math.min(maxReplyCap, Number(rawMaxTokens) || REPLY_TOKENS.auto));
            const samplers = b.samplers ?? (SAMPLER_PRESETS[settings.style] || SAMPLER_PRESETS.balanced).values;
            const extraHistory = b.extraHistory !== undefined
                ? (isRemoteRoute ? Math.min(Number(b.extraHistory) || 0, Math.max(0, effectiveNCtx - maxContext)) : b.extraHistory)
                : ((effectiveCapabilities?.storyBuffer && settings.storyBuffer !== false
                    && effectiveNCtx >= maxContext + STORY_BUFFER)
                    ? STORY_BUFFER : 0);
            const bannedStrings = b.bannedStrings !== undefined
                ? b.bannedStrings
                : (settings.skipThinking !== false ? ['<think>', '</think>'] : []);

            const tokKind = tokenizer.selectTokenizerKind(effectiveModelName, effectiveCapabilities);
            let localCache = null;
            if (privateTry) {
                if (heldStory) {
                    heldStory.tokenCache ||= new Map();
                    localCache = heldStory.tokenCache;
                } else {
                    localCache = new Map();
                }
            }
            const countTokens = text => tokenizer.count(text, { kind: tokKind, privateTry, localCache });

            const chatBookName = tryContext?.book || chatMetadata?.book || b.chatBook || '';
            const extraBooks = Array.isArray(chatMetadata?.depart?.extraBooks)
                ? chatMetadata.depart.extraBooks.filter(Boolean)
                : [];
            const isolated = privateTry || !!chatMetadata?.depart?.isolate;
            const charBooks = isolated ? [] : (Array.isArray(b.characterBooks) ? b.characterBooks.filter(Boolean) : []);
            let voiceCards = Array.isArray(b.voiceCards) ? b.voiceCards : null;
            let cardNames = Array.isArray(b.cardNames) ? b.cardNames : null;
            if (!voiceCards || !cardNames) {
                const allVoiceCards = [];
                const allCardNames = [];
                const seenBooks = new Set();
                for (const bn of [chatBookName, ...extraBooks, ...charBooks]) {
                    if (!bn || seenBooks.has(bn)) continue;
                    seenBooks.add(bn);
                    const extracted = extractBookVoiceAndNames(loadBook(bn));
                    allVoiceCards.push(...extracted.voiceCards);
                    allCardNames.push(...extracted.cardNames);
                }
                if (!voiceCards) voiceCards = allVoiceCards;
                if (!cardNames) cardNames = [...new Set(allCardNames)];
            }

            const chatList = Array.isArray(chat) ? chat : [];
            const metaDepart = chatMetadata?.depart || {};
            const memorizedThrough = b.memorizedThrough ?? calcMemorizedThrough(metaDepart.memories);

            const built = await buildStoryRequest({
                chat: chatList,
                chatMetadata: chatMetadata || {},
                character: b.character || {},
                user: b.user || metaDepart.playerName || settings.userName || 'User',
                systemPrompt: b.systemPrompt || '',
                generationType: b.generationType || 'normal',
                maxContext,
                maxTokens,
                nCtx: effectiveNCtx,
                extraHistory,
                wiSettings: b.wiSettings || {},
                books: {
                    chatBook: chatBookName,
                    extraBooks,
                    characterBooks: charBooks,
                    loadBook,
                },
                settings,
                samplers,
                modelName: effectiveModelName,
                capabilities: effectiveCapabilities,
                voiceCards: voiceCards || [],
                cardNames: cardNames || [],
                nameBreakers: isRemoteRoute ? [] : (b.nameBreakers || []),
                bannedStrings,
                retryNote: b.retryNote || '',
                windowStats: b.windowStats || null,
                memorizedThrough,
                previousCardPosition: b.previousCardPosition || null,
                storyGeneration: b.storyGeneration ?? 0,
                apiType,
                tryContext,
                beforeSend: !!b.beforeSend,
                submitted: b.submitted || '',
                steer: b.steer || '',
                exchange: b.exchange || '',
                countTokens,
                stream: b.stream !== false,
            });

            const startIdx = Number.isInteger(built.steady?.start)
                ? built.steady.start
                : Math.max(0, chatList.length - (built.inContextMessages || chatList.length));
            const charsInWin = chatList.slice(startIdx).reduce((sum, m) => sum + String(m?.mes || '').length, 0);
            const fitted = Number(built.fittedTokens) || 0;
            const windowStats = fitted > 0 ? {
                start: startIdx,
                tokens: fitted,
                budget: Math.max(1, maxContext + extraHistory - maxTokens),
                baseBudget: Math.max(1, maxContext - maxTokens),
                charsPerToken: Math.max(2, Math.min(6, charsInWin / Math.max(1, fitted))),
                lastIndex: chatList.length - 1,
                summary: built.blocks.rawSummary || '',
            } : null;

            let responseParams = built.params;
            let promptToken = '';
            const putPrompt = relay?.promptCache?.put || relay?.turns?.putPrompt;
            const canMintToken = Boolean(
                b.usePromptToken === true
                && putPrompt
                && (typeof built.params?.prompt === 'string' || Array.isArray(built.params?.messages)),
            );
            if (canMintToken) {
                const scopeMeta = {
                    user,
                    avatar: privateTry ? String(tryContext?.avatar || '') : String(b.avatar || tryContext?.avatar || ''),
                    chat: privateTry ? String(tryContext?.chat || '') : String(b.file || tryContext?.chat || ''),
                    tryId: String(tryContext?.tryId || ''),
                };
                if (Array.isArray(built.params?.messages)) {
                    promptToken = putPrompt({
                        prompt: '',
                        messages: built.params.messages,
                        system: built.params.system || '',
                        systemStable: Boolean(built.params.systemStable),
                        stablePrefixMsgCount: built.params.stablePrefixMsgCount || 0,
                        routeMode: 'api',
                        model: effectiveModelName,
                        routeEpoch: route?.routeEpoch || 0,
                        ...scopeMeta,
                    });
                    const { messages: _m, system: _s, systemStable: _ss, stablePrefixMsgCount: _sc, ...restParams } = built.params;
                    responseParams = { ...restParams, depart_prompt_token: promptToken };
                } else {
                    promptToken = putPrompt({
                        prompt: built.params.prompt,
                        stablePrefixEnd: built.stablePrefixEnd,
                        routeMode: 'local',
                        routeEpoch: route?.routeEpoch || 0,
                        ...scopeMeta,
                    });
                    const { prompt: _omitted, ...restParams } = built.params;
                    responseParams = { ...restParams, depart_prompt_token: promptToken };
                }
            }

            return res.json({
                params: responseParams,
                ...(promptToken ? { promptToken } : {}),
                ...(Number.isInteger(built.stablePrefixEnd) ? { stablePrefixEnd: built.stablePrefixEnd } : {}),
                ...(route ? {
                    route: {
                        mode: route.mode,
                        provider: route.provider,
                        providerLabel: route.providerLabel,
                        model: effectiveModelName,
                        isPrivateEndpoint: route.isPrivateEndpoint,
                        externalWarning: route.externalWarning,
                    },
                } : {}),
                inContextMessages: built.inContextMessages,
                fittedTokens: built.fittedTokens,
                steady: built.steady,
                windowStats,
                cardPosition: built.wi.cardPosition,
                cardStats: built.wi.stats,
                recalledIds: built.blocks.recalledIds,
                overused: built.blocks.overused,
                gemma4: built.gemma4,
                qwen4: built.qwen4,
                capabilities: built.capabilities,
            });
        } catch (err) {
            return sendPromptRouteError(req, res, err, 'Prompt build failed');
        }
    });

    /* -------------------------------------------------------------- */
    /* Read-Only KV Pre-Read Warm-Up (/api/depart/pre-read)           */
    /* -------------------------------------------------------------- */
    router.post('/depart/pre-read', { allowTry: true }, async (req, res) => {
        try {
            const dirs = req.user.directories;
            const b = req.body || {};
            const relay = getRelay?.();
            const { user, role } = tenantContext(req);
            const avatar = String(b.avatar || '');
            const file = String(b.file || '');
            const resolvedTry = resolveTryContext(req, relay, user, {
                avatar,
                file,
                tryId: String(b.tryId || ''),
                requireMatchingScope: true,
            });
            if (resolvedTry.error) {
                return res.status(resolvedTry.error.status).json({ error: resolvedTry.error.message });
            }
            const { tryId, heldStory, tryContext } = resolvedTry;
            if (relay?.llm) {
                const preRoute = relay.llm.resolve('story', { tryId, isTry: Boolean(tryId || heldStory?.isolated), heldStory, isAdmin: role === 'admin' });
                if (!preRoute.ok || preRoute.isRemote) return res.status(204).end();
            }

            const scope = { user, avatar, chat: file, tryId };
            const cachedPrompt = (typeof b.promptToken === 'string' && b.promptToken)
                ? (relay?.promptCache?.get?.(b.promptToken, scope)
                    || (() => {
                        const p = relay?.turns?.resolvePrompt?.(b.promptToken, scope);
                        return p !== null && p !== undefined ? { prompt: p, stablePrefixEnd: null } : null;
                    })())
                : null;
            const lastStoryPrompt = cachedPrompt?.prompt || null;
            if (!lastStoryPrompt) return res.status(204).end();

            let nextWindowJump = b.nextWindowJump || null;
            let jumpResult = null;
            if (!nextWindowJump && b.steadyWindow !== false && b.windowStats && typeof b.windowStats === 'object') {
                const ws = b.windowStats;
                const cpt = ws.charsPerToken || 4;
                const knownReplyLen = Number(b.lastReplyLength) || 0;
                const needsJumpCheck = !(knownReplyLen > 0 && ws.budget > 0
                    && (ws.tokens + Math.ceil(knownReplyLen / cpt)) <= ws.budget - STEADY_MARGIN);
                const lines = !needsJumpCheck
                    ? []
                    : (heldStory
                        ? (heldStory.chat || [])
                        : ((avatar && file) ? (() => {
                            const filePath = resolveChatPath(dirs, avatar, file);
                            return fs.existsSync(filePath) ? readJsonlFile(filePath) : [];
                        })() : []));
                if (lines.length > 1) {
                    const meta = lines[0]?.chat_metadata?.depart || {};
                    const allMsgs = lines.slice(1);
                    const sizedMsgs = allMsgs
                        .map((m, idx) => m?.is_system ? null : { index: idx, tokens: Math.ceil(String(m?.mes || '').length / cpt) + 6 })
                        .filter(Boolean);
                    const replyLen = knownReplyLen || String(allMsgs.at(-1)?.mes || '').length;
                    const nextStart = planSteadyWindow({
                        start: ws.start,
                        messages: sizedMsgs,
                        projected: ws.tokens + Math.ceil(replyLen / cpt),
                        budget: ws.budget,
                        baseBudget: ws.baseBudget,
                    });
                    const memThrough = b.memorizedThrough ?? calcMemorizedThrough(meta.memories);
                    if (Number.isInteger(nextStart) && nextStart > ws.start && memThrough >= nextStart - 1) {
                        const newSummary = summaryAt(meta, nextStart);
                        const droppedTokens = sizedMsgs
                            .filter(m => m.index >= ws.start && m.index < nextStart)
                            .reduce((sum, m) => sum + m.tokens, 0);
                        const tailTokens = sizedMsgs
                            .filter(m => m.index > ws.lastIndex)
                            .reduce((sum, m) => sum + m.tokens, 0);
                        const summaryDelta = Math.ceil((String(newSummary || '').length - String(ws.summary || '').length) / cpt);
                        const postJumpTokens = Math.max(1, ws.tokens - droppedTokens + tailTokens + summaryDelta);
                        const postJumpLastIndex = Math.max(Number(ws.lastIndex) || 0, allMsgs.length - 1);
                        nextWindowJump = {
                            messages: allMsgs.map((m, idx) => ({ index: idx, text: String(m?.mes || '') })),
                            nextIndex: nextStart,
                            lastIndex: ws.lastIndex,
                            oldSummary: ws.summary || '',
                            newSummary,
                        };
                        jumpResult = {
                            jumped: true,
                            windowPin: nextStart,
                            promptSummary: newSummary,
                            windowStats: {
                                ...ws,
                                start: nextStart,
                                tokens: postJumpTokens,
                                lastIndex: postJumpLastIndex,
                                summary: newSummary,
                            },
                        };
                    }
                }
            }

            const isCompat = isCompatBackend(relay);
            const liveModelInfo = (b.respectSkipWarm === true || isCompat || (isAdminRole(role) && b.apiType === 'openai-compat'))
                ? await resolveLiveModel(relay, b, { role, purpose: 'story', tryId, heldStory })
                : { apiType: (isAdminRole(role) && b.apiType) ? b.apiType : 'koboldcpp', capabilities: null, totalSlots: 0 };

            if (b.respectSkipWarm === true && !nextWindowJump && !b.kvDirty) {
                if (liveModelInfo.capabilities?.skipWarmPreRead && relay?.engine?.isStoryWarm?.(scope)) return res.status(204).end();
            }

            const resolvedPrefixEnd = nextWindowJump
                ? null
                : (Number.isInteger(b.stablePrefixEnd) ? b.stablePrefixEnd : cachedPrompt.stablePrefixEnd);
            const pre = buildPreReadRequest({
                lastStoryPrompt,
                stablePrefixEnd: resolvedPrefixEnd,
                lastStoryText: String(b.lastStoryText || ''),
                nextWindowJump,
                apiType: liveModelInfo.apiType,
                totalSlots: liveModelInfo.totalSlots,
                tryContext,
            });
            if (!pre?.params) return res.status(204).end();

            const engine = relay?.engine;
            if (!engine?.complete) return res.status(503).end();
            const controller = new AbortController();
            res.once('close', () => { if (!res.writableFinished) controller.abort(); });
            const upstream = await engine.complete({
                body: pre.params,
                ctx: { user, role, avatar, chat: file, tryId },
                priority: 'bg',
                telemetry: {
                    kind: 'preread',
                    stablePrefixChars: pre.stablePrefixChars,
                    slot: pre.params.id_slot,
                    cachePrompt: pre.params.cache_prompt,
                },
                signal: controller.signal,
            });
            // ALWAYS drain upstream body before returning (even on non-2xx error responses).
            await upstream.text?.().catch(() => '');
            upstream.drain?.();
            if (!upstream.ok) return res.status(upstream.status).end();
            return jumpResult ? res.json(jumpResult) : res.status(204).end();
        } catch (err) {
            return sendPromptRouteError(req, res, err, 'Pre-read failed', { tryFallback: 'Pre-read unavailable', fixedStatus: 502, ignoreAbort: true, includeCode: false });
        }
    });

    /* -------------------------------------------------------------- */
    /* Server-Authoritative Faithful Helper (/api/depart/helper)      */
    /* -------------------------------------------------------------- */
    router.post('/depart/helper', { allowTry: true }, async (req, res) => {
        try {
            const b = req.body || {};
            const relay = getRelay?.();
            const { user, role } = tenantContext(req);
            const avatar = String(b.avatar || '');
            const file = String(b.file || '');
            const resolvedTry = resolveTryContext(req, relay, user, {
                avatar,
                file,
                tryId: String(b.tryId || ''),
                requireMatchingScope: true,
            });
            if (resolvedTry.error) {
                return res.status(resolvedTry.error.status).json({ error: resolvedTry.error.message });
            }
            const { tryId, heldStory, tryContext } = resolvedTry;

            const { modelName, capabilities, apiType, route } = await resolveLiveModel(relay, b, {
                role,
                purpose: 'helper',
                tryId,
                heldStory,
            });
            const engine = route ? route.engine : relay?.engine;
            if (!engine?.complete) return res.status(503).json({ error: 'Engine unavailable' });

            const responseLength = Math.min(2048, Math.max(16, Number(b.responseLength) || 220));
            const sysText = String(b.systemPrompt || '');
            const promptText = String(b.prompt || '');
            if (engine.isRemote && (sysText.length + promptText.length) > 512 * 1024) {
                return res.status(413).json({ error: 'Helper prompt is too large for remote API.' });
            }
            const controller = new AbortController();
            res.once('close', () => { if (!res.writableFinished) controller.abort(); });

            let out;
            let grammar = null;
            if (engine.isRemote) {
                const wantJson = Boolean(b.schema || b.grammar || b.jsonMode);
                out = await runHelperCompletion({
                    engine,
                    systemPrompt: sysText,
                    prompt: promptText,
                    responseLength,
                    temperature: b.creative ? 0.8 : 0.15,
                    jsonMode: wantJson,
                    modelName,
                    ctx: { user, role, avatar, chat: file, tryId },
                    telemetryKind: 'helper',
                    signal: controller.signal,
                });
            } else {
                const raw = buildRawRequest({
                    systemPrompt: sysText,
                    prompt: promptText,
                    responseLength,
                    modelName,
                    capabilities,
                    skipThinking: b.skipThinking !== false,
                    apiType,
                    tryContext,
                    preserveStory: true,
                });
                grammar = resolveHelperGrammar(b, capabilities);
                out = await runHelperCompletion({
                    engine,
                    rawBody: raw.params,
                    grammar,
                    modelName,
                    priority: b.priority === 'fg' ? 'fg' : 'bg',
                    ctx: { user, role, avatar, chat: file, tryId },
                    telemetryKind: 'helper',
                    signal: controller.signal,
                });
            }
            if (!out.ok) {
                return res.status(out.status).json({
                    error: tryId ? 'Helper unavailable' : out.errorText,
                    ...(out.code ? { code: out.code } : {}),
                });
            }
            return res.json({
                text: out.text,
                restored: out.restored,
                ...(grammar ? { usedGrammar: out.usedGrammar, grammarFallback: out.fellBack } : {}),
            });
        } catch (err) {
            return sendPromptRouteError(req, res, err, 'Helper failed', { tryFallback: 'Helper unavailable', defaultStatus: 502, ignoreAbort: true });
        }
    });

    /* -------------------------------------------------------------- */
    /* Live Model Props (/api/backends/text-completions/props)        */
    /* -------------------------------------------------------------- */
    router.post('/backends/text-completions/props', { allowTry: true }, async (req, res) => {
        try {
            const relay = getRelay?.();
            const isTry = req.headers['x-depart-try'] === '1' || Boolean(req.body?.tryId);
            const { user, role } = tenantContext(req);
            const heldStory = (isTry && req.body?.tryId) ? (relay?.memory?.byId?.(user, String(req.body.tryId)) || null) : null;
            const storyRoute = relay?.llm
                ? relay.llm.resolve('story', { tryId: heldStory?.id || '', isTry, heldStory, isAdmin: isAdminRole(role) })
                : null;
            if (storyRoute?.ok && storyRoute.isRemote) {
                return res.json({ n_ctx: storyRoute.effectiveContext || storyRoute.maxContext || 32768 });
            }
            const engine = relay?.engine;
            if (!engine?.modelProps) {
                if (relay?.llm?.apiEnabled) {
                    const status = relay.llm.getStatus({ isAdmin: false });
                    return res.json({ n_ctx: status.effectiveContext || status.maxContext || 32768 });
                }
                return res.sendStatus(503);
            }
            const props = await engine.modelProps();
            if (!props) return engine.backend === 'openai-compat' ? res.json({}) : res.sendStatus(502);
            const safeProps = {
                ...(props.n_ctx !== undefined ? { n_ctx: props.n_ctx } : {}),
                ...(props.total_slots !== undefined ? { total_slots: props.total_slots } : {}),
                ...(props.default_generation_settings?.n_ctx !== undefined
                    ? { default_generation_settings: { n_ctx: props.default_generation_settings.n_ctx } }
                    : {}),
                ...(typeof props.chat_template === 'string' ? { chat_template: props.chat_template } : {}),
            };
            return res.json(safeProps);
        } catch {
            return res.sendStatus(502);
        }
    });
}
