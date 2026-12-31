/**
 * Minimal, zero-dependency Remote LLM API engine supporting:
 *   - OpenAI Chat Completions (`/chat/completions`)
 *   - Native Anthropic Messages (`/messages`)
 *
 * Uses the SSRF-hardened pinned Node `http`/`https` transport from `remote-url.mjs`.
 * Normalizes both protocols into standard OpenAI SSE chunks (`choices[0].delta.content` + `[DONE]`)
 * for streaming turns and standard `{ choices: [{ message: { content }, text }] }` for helpers,
 * so zero provider-specific logic leaks into `turns.mjs` or `web/js/stream.js`.
 */
import { StringDecoder } from 'node:string_decoder';
import {
    DEFAULT_REMOTE_MAX_CONTEXT,
    clampRemoteMaxContext,
    getRemoteProvider,
} from '../../shared/lib/remote-providers.js';
import {
    createPinnedRemoteTransport,
    parseRemoteApiBaseUrl,
} from '../security/remote-url.mjs';

const ANTHROPIC_VERSION = '2023-06-01';
const MAX_MODELS_BYTES = 2 * 1024 * 1024;
const MAX_MODELS_COUNT = 2000;
const MAX_HELPER_BYTES = 1 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_SSE_LINE_BYTES = 256 * 1024;
const MAX_NO_JSON_CACHE_SIZE = 256;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_REFRESH_COOLDOWN_MS = 5 * 1000;
const THINKING_HEARTBEAT_MS = 5 * 1000;
const MAX_HELPERS_PER_USER = 2;
const MAX_HELPERS_GLOBAL = 6;
const ADMIN_RESERVED_HELPER_SLOTS = 2;
const CONNECT_TIMEOUT_MS = 15 * 1000;
const STREAM_IDLE_TIMEOUT_MS = 90 * 1000;
const HELPER_IDLE_TIMEOUT_MS = 60 * 1000;
const MODELS_TIMEOUT_MS = 15 * 1000;

function isOpenAiReasoningModel(bareHost, model) {
    return (bareHost === 'api.openai.com' || String(bareHost || '').endsWith('.openai.azure.com'))
        && /^(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))/i.test(String(model || '').trim());
}

function isUnsupportedThinkingError(rawText) {
    const t = String(rawText || '').toLowerCase();
    if (!t) return false;
    if (/context[\s_-]*length|maximum context|too many tokens/i.test(t)) return false;
    const mentionsParam = /reasoning(?:_effort|\b)|thinking(?:_budget|_level|_config|\b)/i.test(t);
    const mentionsReject = /mandatory|cannot be disabled|can't be disabled|unsupported|not supported|not allowed|invalid|unknown|unrecognized|must be|does not support|doesn't support/i.test(t);
    return mentionsParam && mentionsReject;
}

function resolveSkipThinkingPatch({ bareHost, model, skipThinking, allowSkipThinking }) {
    if (!skipThinking || !allowSkipThinking) return null;
    const host = String(bareHost || '').toLowerCase();
    const id = String(model || '').trim();
    if (host === 'openrouter.ai') {
        return { reasoning: { enabled: false } };
    }
    if (isOpenAiReasoningModel(host, id)) {
        return /^gpt-5(?:[-.]|$)/i.test(id)
            ? { reasoning_effort: 'none' }
            : { reasoning_effort: 'low' };
    }
    if (host === 'generativelanguage.googleapis.com') {
        if (/gemini-2\.5-flash/i.test(id)) return { reasoning_effort: 'none' };
        if (/gemini-(?:2\.5-pro|[34](?:[-.]|$))/i.test(id)) return { reasoning_effort: 'low' };
    }
    return null;
}

function isUnsupportedJsonModeError(rawText) {
    const t = String(rawText || '').toLowerCase();
    if (!t) return false;
    // OpenAI requires the word "json" in prompt when response_format is json_object — do NOT poison cache for that or context errors.
    if (/context[\s_-]*length|maximum context|too many tokens|contain the word ['"]?json['"]?/i.test(t)) return false;
    return /response_format|json_object|json mode|structured output|unsupported.*format|not supported/i.test(t);
}

function parseOptionalFiniteNumber(val) {
    if (val === undefined || val === null || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

function normalizeOpenAiContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => (typeof part === 'string' ? part : (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')))
            .join('');
    }
    return '';
}

function scrubSecret(text, secret) {
    let out = String(text || '');
    if (secret && secret.length >= 4 && out.includes(secret)) {
        out = out.split(secret).join('[redacted]');
    }
    return out.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function extractErrorMessage(rawText, secret) {
    const raw = String(rawText || '').trim();
    if (!raw) return '';
    try {
        const parsed = JSON.parse(raw);
        const msg = parsed?.error?.message
            || (typeof parsed?.error === 'string' ? parsed.error : '')
            || parsed?.message
            || parsed?.detail
            || '';
        if (msg) return scrubSecret(msg, secret);
    } catch { /* fall through */ }
    return scrubSecret(raw, secret);
}

async function readBoundedText(stream, maxBytes, { isTry = false } = {}) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let truncated = false;
        let settled = false;

        const wipeChunks = () => {
            if (!isTry) return;
            for (const buf of chunks) {
                if (Buffer.isBuffer(buf)) buf.fill(0);
            }
            chunks.length = 0;
        };

        const finishResolve = () => {
            if (settled) return;
            settled = true;
            const joined = Buffer.concat(chunks);
            const text = joined.toString('utf8');
            if (isTry) joined.fill(0);
            wipeChunks();
            resolve({ text, truncated });
        };

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            wipeChunks();
            reject(err);
        };

        stream.once('error', (err) => {
            if (truncated) return finishResolve();
            finishReject(err);
        });
        const earlyErr = stream._departTakeError?.();
        if (earlyErr) {
            finishReject(earlyErr);
            return;
        }
        if (stream.destroyed || stream.closed || stream.readableEnded) {
            if (stream.complete === false) {
                const err = new Error('Remote API connection closed prematurely.');
                err.code = 'ECONNRESET';
                finishReject(err);
                return;
            }
            finishResolve();
            return;
        }

        stream.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (total + buf.length > maxBytes) {
                const remain = Math.max(0, maxBytes - total);
                if (remain > 0) chunks.push(Buffer.from(buf.subarray(0, remain)));
                if (isTry && Buffer.isBuffer(chunk)) chunk.fill(0);
                total = maxBytes;
                truncated = true;
                stream.destroy();
                return;
            }
            chunks.push(buf);
            total += buf.length;
        });
        stream.once('end', finishResolve);
        stream.once('close', () => {
            if (settled) return;
            if (!truncated && stream.complete === false) {
                const err = new Error('Remote API connection closed prematurely.');
                err.code = 'ECONNRESET';
                finishReject(err);
                return;
            }
            finishResolve();
        });
    });
}

function buildErrorResponse({ status, code, error }) {
    const payload = JSON.stringify({ error, code });
    return {
        ok: false,
        status,
        code,
        statusText: error,
        errorText: error,
        async text() { return payload; },
        async json() { return { error, code }; },
        drain() {},
    };
}

/**
 * Maps upstream provider HTTP statuses and transport errors to canonical Depart error
 * codes and safe HTTP statuses (NEVER forwarding raw HTTP 401/403 to avoid Gate logout).
 */
export function mapRemoteUpstreamError({
    status = 502,
    rawBody = '',
    err = null,
    apiKey = '',
    providerLabel = 'Remote API',
    isPrivateEndpoint = false,
    model = '',
    isAdmin = true,
    isTry = false,
} = {}) {
    const safeLabel = (isPrivateEndpoint && !isAdmin) ? 'Private server' : providerLabel;
    if (err) {
        if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
            return { status: 499, code: 'aborted', error: 'Generation stopped.' };
        }
        if (err.code === 'remote_blocked' || err.code === 'private_host_not_allowed' || err.code === 'https_required' || err.code === 'loopback_blocked') {
            return {
                status: 502,
                code: err.code === 'private_host_not_allowed' ? 'private_host_not_allowed' : 'remote_blocked',
                ...(err.suggestedHostPort ? { suggestedHostPort: err.suggestedHostPort } : {}),
                error: isTry
                    ? 'Story model unavailable.'
                    : (isAdmin ? scrubSecret(err.message, apiKey) : 'Remote API endpoint is blocked by host policy.'),
            };
        }
        if (err.code === 'remote_timeout' || err.code === 'ETIMEDOUT') {
            return {
                status: 504,
                code: 'remote_timeout',
                error: isTry ? 'Story model timed out.' : `${safeLabel} timed out — try again.`,
            };
        }
        return {
            status: 502,
            code: 'remote_unreachable',
            error: isTry
                ? 'Story model unavailable.'
                : (isAdmin ? `Could not reach ${safeLabel}: ${scrubSecret(err.message || err.code || 'connection error', apiKey)}` : 'Remote story API is currently unreachable.'),
        };
    }

    const detail = extractErrorMessage(rawBody, apiKey);
    if (status === 401 || status === 403) {
        return {
            status: 502,
            code: 'remote_auth',
            error: isTry
                ? 'Story model unavailable.'
                : (isAdmin ? `API key was rejected by ${safeLabel}. Check your key in Setup.` : 'Story API authentication failed on the host.'),
        };
    }
    if (status === 402) {
        return {
            status: 402,
            code: 'remote_credits',
            error: isTry
                ? 'Story model unavailable.'
                : (isAdmin ? `${safeLabel} account has insufficient credits.` : 'Story API is temporarily unavailable on the host.'),
        };
    }
    if (status === 404) {
        return {
            status: 404,
            code: 'remote_model_not_found',
            error: isTry
                ? 'Story model unavailable.'
                : (isAdmin ? `Model "${model || '(unset)'}" was not found on ${safeLabel}.` : 'Configured story model is unavailable on the host.'),
        };
    }
    if (status === 429) {
        return {
            status: 429,
            code: 'remote_rate_limit',
            error: isTry
                ? 'Rate limited — try again in a moment.'
                : `Rate limited by ${safeLabel} — try again in a moment.`,
        };
    }
    if (status === 400 || status === 422) {
        return {
            status: 400,
            code: 'remote_bad_request',
            error: isTry
                ? 'Story model could not complete this request.'
                : (isAdmin ? (detail || `${safeLabel} rejected the request (${status}).`) : 'Story API rejected the request.'),
        };
    }
    return {
        status: 502,
        code: 'remote_error',
        error: isTry
            ? 'Story model unavailable.'
            : (isAdmin ? (detail || `${safeLabel} returned an error (${status}).`) : 'Remote story API returned an error.'),
    };
}

function buildOpenAiPayload(body, { model, bareHost, allowJsonMode = true, allowSkipThinking = true }) {
    const msgs = [];
    const sys = String(body.system || '').trim();
    if (sys) msgs.push({ role: 'system', content: sys });
    for (const m of (Array.isArray(body.messages) ? body.messages : [])) {
        if (!m || typeof m.content !== 'string') continue;
        const role = m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user');
        msgs.push({ role, content: m.content });
    }
    if (!msgs.length) {
        msgs.push({ role: 'user', content: String(body.prompt || 'Continue.').trim() || 'Continue.' });
    }

    const maxTokens = Math.max(16, Math.min(16384, Number(body.max_tokens || body.max_new_tokens || 2048) || 2048));
    const reasoningModel = isOpenAiReasoningModel(bareHost, model);
    const skipThinking = body.skip_thinking !== false && body.skipThinking !== false;
    const thinkingPatch = resolveSkipThinkingPatch({ bareHost, model, skipThinking, allowSkipThinking });
    const payload = {
        model,
        messages: msgs,
        stream: Boolean(body.stream),
        ...(reasoningModel ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
        ...(thinkingPatch || {}),
    };

    if (!reasoningModel) {
        const temp = parseOptionalFiniteNumber(body.temperature);
        if (temp !== null) payload.temperature = Math.max(0, Math.min(2, temp));
        const topP = parseOptionalFiniteNumber(body.top_p);
        if (topP !== null && topP > 0 && topP <= 1) payload.top_p = topP;
        const stops = Array.isArray(body.stop)
            ? body.stop.map(s => String(s || '')).filter(Boolean).slice(0, 4)
            : [];
        if (stops.length) payload.stop = stops;
    }

    if (body.jsonMode && allowJsonMode && !payload.stream) {
        payload.response_format = { type: 'json_object' };
    }
    return payload;
}

function buildAnthropicPayload(body, { model }) {
    const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
    const stableMsgCount = Number.isInteger(body.stablePrefixMsgCount) ? body.stablePrefixMsgCount : 0;
    const hoistedSysParts = [];
    const sysHead = String(body.system || '').trim();
    if (sysHead) hoistedSysParts.push(sysHead);

    // Filter, hoist any embedded system messages, merge adjacent same-role entries,
    // and track the last pure-stable message index accurately through all transforms.
    const merged = [];
    let cacheMsgIdx = -1;
    let sawUnstable = false;
    for (let i = 0; i < rawMsgs.length; i++) {
        const m = rawMsgs[i];
        if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
        const isStable = i < stableMsgCount && !sawUnstable;
        if (m.role === 'system') {
            if (!merged.length) {
                hoistedSysParts.push(m.content.trim());
                continue;
            }
            // Mid-conversation system note folds into user role (Anthropic only allows top-level system).
        }
        const role = m.role === 'assistant' ? 'assistant' : 'user';
        const prev = merged[merged.length - 1];
        if (prev && prev.role === role) {
            prev.content += `\n\n${m.content}`;
            if (!isStable) {
                sawUnstable = true;
                if (cacheMsgIdx === merged.length - 1) cacheMsgIdx = merged.length - 2;
            }
        } else {
            merged.push({ role, content: m.content });
            if (isStable) cacheMsgIdx = merged.length - 1;
            else sawUnstable = true;
        }
    }

    if (!merged.length) {
        merged.push({ role: 'user', content: String(body.prompt || 'Continue.').trim() || 'Continue.' });
        cacheMsgIdx = -1;
    }
    if (merged[0].role === 'assistant') {
        merged.unshift({ role: 'user', content: '[Begin the story.]' });
        if (cacheMsgIdx >= 0) cacheMsgIdx += 1;
    }

    const sys = hoistedSysParts.join('\n\n').trim();
    let stablePrefixChars = sys.length;
    for (let i = 0; i <= cacheMsgIdx && i < merged.length; i++) {
        stablePrefixChars += merged[i].content.length;
    }

    // Attach up to 2 prompt-caching breakpoints: leading system + last pure-stable message.
    const formattedMessages = merged.map((m, idx) => {
        if (idx === cacheMsgIdx && stablePrefixChars >= 2048) {
            return {
                role: m.role,
                content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }],
            };
        }
        return m;
    });

    const maxTokens = Math.max(16, Math.min(16384, Number(body.max_tokens || body.max_new_tokens || 2048) || 2048));
    const payload = {
        model,
        max_tokens: maxTokens,
        messages: formattedMessages,
        stream: Boolean(body.stream),
    };

    if (sys) {
        payload.system = [
            {
                type: 'text',
                text: sys,
                ...(body.systemStable !== false && sys.length >= 256 ? { cache_control: { type: 'ephemeral' } } : {}),
            },
        ];
    }

    // Anthropic Claude 4+ rejects sending both temperature and top_p; send temperature only (clamped [0, 1]).
    const temp = parseOptionalFiniteNumber(body.temperature);
    if (temp !== null) {
        payload.temperature = Math.max(0, Math.min(1, temp));
    }

    const stops = Array.isArray(body.stop)
        ? body.stop.map(s => String(s || '')).filter(Boolean).slice(0, 4)
        : [];
    if (stops.length) payload.stop_sequences = stops;

    return payload;
}

function encodeSseDelta(content) {
    return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
}

function encodeSseDone(finishReason = 'stop') {
    return `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason || 'stop' }] })}\n\ndata: [DONE]\n\n`;
}

function encodeSseError(message, code = 'remote_error') {
    return `data: ${JSON.stringify({ error: { message, code } })}\n\n`;
}

/**
 * Transforms a Node `http.IncomingMessage` SSE stream (OpenAI Chat Completions or
 * Anthropic Messages) into a normalized Web `ReadableStream` emitting standard OpenAI
 * `choices[0].delta.content` SSE frames compatible with `turns.mjs` and `web/js/stream.js`.
 */
function createNormalizedSseStream(res, {
    protocol = 'openai-chat',
    skipThinking = true,
    apiKey = '',
    providerLabel = 'Remote API',
    isPrivateEndpoint = false,
    isAdmin = true,
    isTry = false,
    onDone = () => {},
    onStreamError = () => {},
} = {}) {
    const encoder = new TextEncoder();
    const decoder = new StringDecoder('utf8');
    let pausedForBackpressure = false;
    let finished = false;
    let onDataRef = null;
    let drainTimer = null;

    const clearDrainTimer = () => {
        if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = null;
        }
    };

    return new ReadableStream({
        start(controller) {
            let buffer = '';
            let eventName = '';
            let eventDataLines = [];
            let finishReason = 'stop';
            let inThink = false;
            let sawError = false;
            let lastThinkingHeartbeat = 0;

            const pushStr = (s) => {
                if (finished) return;
                try {
                    controller.enqueue(encoder.encode(s));
                    if (controller.desiredSize !== null && controller.desiredSize <= 0 && !pausedForBackpressure) {
                        pausedForBackpressure = true;
                        res.pause?.();
                    }
                } catch { /* stream closed */ }
            };

            const closeClean = () => {
                if (finished) return;
                if (inThink && !skipThinking) {
                    pushStr(encodeSseDelta('</think>\n\n'));
                    inThink = false;
                }
                if (!sawError) pushStr(encodeSseDone(finishReason));
                finished = true;
                buffer = '';
                eventDataLines = [];
                if (onDataRef) res.off?.('data', onDataRef);
                try { controller.close(); } catch { /* already closed */ }
                // Allow a brief graceful EOF drain so keep-alive sockets aren't pinned past [DONE].
                if (!res.destroyed && !res.readableEnded) {
                    try { res.resume?.(); } catch { /* ignore */ }
                    drainTimer = setTimeout(() => {
                        drainTimer = null;
                        if (!res.destroyed && !res.readableEnded) {
                            try { res.destroy(); } catch { /* ignore */ }
                        }
                    }, 250);
                    drainTimer.unref?.();
                }
                onDone();
            };

            const emitText = (text) => {
                if (!text) return;
                if (inThink && !skipThinking) {
                    pushStr(encodeSseDelta('</think>\n\n'));
                    inThink = false;
                }
                pushStr(encodeSseDelta(text));
            };

            const emitThinking = (text) => {
                if (!text) return;
                if (skipThinking) {
                    const now = Date.now();
                    if (now - lastThinkingHeartbeat >= THINKING_HEARTBEAT_MS) {
                        lastThinkingHeartbeat = now;
                        pushStr(': thinking\n\n');
                    }
                    return;
                }
                if (!inThink) {
                    pushStr(encodeSseDelta('<think>'));
                    inThink = true;
                }
                pushStr(encodeSseDelta(text));
            };

            const emitStreamErr = (msg, code = 'remote_error') => {
                if (finished) return;
                sawError = true;
                const safeMsg = isTry
                    ? 'Story model stream interrupted.'
                    : (isAdmin ? scrubSecret(msg || 'Stream error', apiKey) : 'Remote story stream failed.');
                try { onStreamError({ error: safeMsg, code }); } catch { /* ignore */ }
                pushStr(encodeSseError(safeMsg, code));
                finished = true;
                buffer = '';
                eventDataLines = [];
                clearDrainTimer();
                if (onDataRef) res.off?.('data', onDataRef);
                try { controller.close(); } catch { /* ignore */ }
                try { res.destroy(); } catch { /* ignore */ }
                onDone();
            };

            const handleDataPayload = (dataStr) => {
                if (!dataStr) return;
                if (dataStr === '[DONE]') {
                    closeClean();
                    return;
                }
                let obj;
                try { obj = JSON.parse(dataStr); } catch { return; }

                if (obj?.error) {
                    const msg = typeof obj.error === 'string' ? obj.error : (obj.error?.message || 'Upstream stream error');
                    emitStreamErr(msg, 'remote_error');
                    return;
                }

                if (protocol === 'anthropic') {
                    const type = obj.type || eventName;
                    if (type === 'error') {
                        emitStreamErr(obj.error?.message || 'Anthropic stream error', 'remote_error');
                        return;
                    }
                    if (type === 'message_delta' && obj.delta?.stop_reason) {
                        finishReason = obj.delta.stop_reason === 'max_tokens' ? 'length' : 'stop';
                        return;
                    }
                    if (type === 'content_block_delta') {
                        const d = obj.delta || {};
                        if (d.type === 'text_delta' && typeof d.text === 'string') {
                            emitText(d.text);
                        } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
                            emitThinking(d.thinking);
                        }
                    } else if (type === 'message_stop') {
                        closeClean();
                    }
                    return;
                }

                // OpenAI Chat Completions (including OpenRouter / DeepSeek reasoning_content)
                const choice = obj?.choices?.[0];
                const delta = choice?.delta || {};
                const reasoning = typeof delta.reasoning_content === 'string'
                    ? delta.reasoning_content
                    : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
                if (reasoning) emitThinking(reasoning);
                if (typeof delta.content === 'string' && delta.content) {
                    emitText(delta.content);
                } else if (typeof choice?.text === 'string' && choice.text) {
                    emitText(choice.text);
                }
                if (choice?.finish_reason && choice.finish_reason !== null) {
                    finishReason = String(choice.finish_reason);
                }
            };

            const flushEvent = () => {
                if (!eventDataLines.length) {
                    eventName = '';
                    return;
                }
                const joined = eventDataLines.join('\n');
                eventDataLines = [];
                handleDataPayload(joined);
                eventName = '';
            };

            const processLine = (rawLine) => {
                const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
                if (line === '') {
                    flushEvent();
                    return;
                }
                if (line.startsWith(':')) return;
                if (line.startsWith('event:')) {
                    eventName = line.slice(6).trim();
                    return;
                }
                if (line.startsWith('data:')) {
                    const val = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
                    eventDataLines.push(val.trim());
                }
            };

            const handleError = (err) => {
                if (finished) return;
                clearDrainTimer();
                if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
                    finished = true;
                    buffer = '';
                    eventDataLines = [];
                    if (onDataRef) res.off?.('data', onDataRef);
                    try { controller.close(); } catch { /* ignore */ }
                    onDone();
                    return;
                }
                const mapped = mapRemoteUpstreamError({
                    err,
                    apiKey,
                    providerLabel,
                    isPrivateEndpoint,
                    isAdmin,
                    isTry,
                });
                emitStreamErr(mapped.error, mapped.code);
            };

            res.once('error', handleError);
            const earlyErr = res._departTakeError?.();
            if (earlyErr) {
                handleError(earlyErr);
                return;
            }
            if (res.destroyed || res.closed || res.readableEnded) {
                closeClean();
                return;
            }

            onDataRef = (chunk) => {
                if (finished) return;
                const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
                if (isTry && Buffer.isBuffer(chunk)) chunk.fill(0);
                buffer += decoded;
                let idx;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + 1);
                    if (line.length > MAX_SSE_LINE_BYTES) {
                        emitStreamErr('Remote API stream frame exceeded size limit.', 'remote_error');
                        return;
                    }
                    processLine(line);
                    if (finished) return;
                }
                if (buffer.length > MAX_SSE_LINE_BYTES) {
                    emitStreamErr('Remote API stream line exceeded size limit.', 'remote_error');
                }
            };
            res.on('data', onDataRef);
            res.once('end', () => {
                clearDrainTimer();
                const tail = decoder.end();
                if (tail) buffer += tail;
                if (buffer.trim()) processLine(buffer);
                flushEvent();
                closeClean();
            });
            res.once('close', () => {
                clearDrainTimer();
                if (!finished) {
                    flushEvent();
                    closeClean();
                }
            });
        },
        pull() {
            if (pausedForBackpressure && !finished) {
                pausedForBackpressure = false;
                try { res.resume?.(); } catch { /* ignore */ }
            }
        },
        cancel() {
            finished = true;
            clearDrainTimer();
            if (onDataRef) res.off?.('data', onDataRef);
            try { res.destroy(); } catch { /* ignore */ }
            onDone();
        },
    });
}

function extractAnthropicText(json, { suppressThinking = false } = {}) {
    const blocks = Array.isArray(json?.content) ? json.content : [];
    const parts = [];
    for (const b of blocks) {
        if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
            if (!suppressThinking) parts.push(`<think>${b.thinking}</think>\n\n`);
        } else if (b?.type === 'text' && typeof b.text === 'string') {
            parts.push(b.text);
        }
    }
    return parts.join('');
}

function parseModelListPayload(json) {
    const items = Array.isArray(json?.data)
        ? json.data
        : (Array.isArray(json?.models) ? json.models : []);
    const out = [];
    const seen = new Set();
    for (const item of items) {
        if (out.length >= MAX_MODELS_COUNT) break;
        const id = String(item?.id || item?.name || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const ctx = Number(
            item?.context_length
            || item?.max_context_length
            || item?.input_token_limit
            || item?.top_provider?.context_length
            || 0,
        );
        out.push({
            id,
            name: String(item?.display_name || item?.name || id).trim(),
            contextLength: Number.isFinite(ctx) && ctx > 0 ? Math.round(ctx) : 0,
        });
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
}

export function createRemoteEngine(rawCfg = {}, {
    lookupImpl = null,
    transportFactory = null,
    log = () => {},
} = {}) {
    let provider = String(rawCfg.provider || 'custom').trim().toLowerCase() || 'custom';
    let protocol = rawCfg.protocol === 'anthropic' ? 'anthropic' : 'openai-chat';
    let apiKey = String(rawCfg.apiKey || '').trim();
    let model = String(rawCfg.model || '').trim();
    let helperModel = String(rawCfg.helperModel || '').trim();
    let maxContext = clampRemoteMaxContext(rawCfg.maxContext, DEFAULT_REMOTE_MAX_CONTEXT);
    const privateHosts = Array.isArray(rawCfg.privateHosts) ? [...rawCfg.privateHosts] : [];
    const parsedUrl = parseRemoteApiBaseUrl(rawCfg.baseUrl || '', { privateHosts });
    if (!parsedUrl.ok) {
        throw Object.assign(new Error(parsedUrl.error), {
            code: parsedUrl.code,
            suggestedHostPort: parsedUrl.suggestedHostPort || '',
        });
    }

    const transport = typeof transportFactory === 'function'
        ? transportFactory({ parsed: parsedUrl, lookupImpl })
        : createPinnedRemoteTransport({ parsed: parsedUrl, lookupImpl });

    const preset = getRemoteProvider(provider);
    const providerDisplayName = parsedUrl.isPrivateEndpoint ? 'Private LAN API' : preset.label;
    const providerHost = parsedUrl.isPrivateEndpoint ? parsedUrl.hostPort : parsedUrl.hostname;

    let activeTurns = 0;
    let activeHelpersGlobal = 0;
    const activeHelpersByUser = new Map();
    const activeControllers = new Set();
    const noJsonModeCache = new Set();
    const noSkipThinkingCache = new Set();
    const modelCtxMap = new Map();
    let modelsCache = { key: '', fetchedAt: 0, lastAttemptAt: 0, models: [] };

    const capabilities = Object.freeze({
        backend: 'remote-api',
        label: providerDisplayName,
        isRemote: true,
        chatCompletions: true,
        supportsPreRead: false,
        supportsPredict: false,
        supportsTryGuard: false,
        supportsGrammar: false,
        supportsNameBreakers: false,
        canBorrowKv: false,
        canUnload: false,
        canSwitch: false,
        provider,
        providerHost,
        protocol,
        isPrivateEndpoint: parsedUrl.isPrivateEndpoint,
    });

    function buildHeaders({ stream = false } = {}) {
        const headers = {
            'Content-Type': 'application/json',
            Accept: stream ? 'text/event-stream' : 'application/json',
        };
        if (protocol === 'anthropic') {
            headers['anthropic-version'] = ANTHROPIC_VERSION;
            if (apiKey) headers['x-api-key'] = apiKey;
        } else {
            if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
            if (provider === 'openrouter') {
                headers['X-Title'] = 'Depart';
            }
        }
        return headers;
    }

    function getModelContextLength(modelId = '') {
        const key = String(modelId || model || '').trim();
        return modelCtxMap.get(key) || 0;
    }

    function effectiveContextFor(modelId = '') {
        const mCtx = getModelContextLength(modelId);
        if (mCtx > 0) return Math.max(4096, Math.min(maxContext, Math.floor(mCtx * 0.92)));
        return maxContext;
    }

    function updateConfig(patch = {}) {
        if (patch.model !== undefined) model = String(patch.model || '').trim();
        if (patch.helperModel !== undefined) helperModel = String(patch.helperModel || '').trim();
        if (patch.maxContext !== undefined) maxContext = clampRemoteMaxContext(patch.maxContext, maxContext);
    }

    function trackAbortController(user, signal) {
        const reqCtl = new AbortController();
        const ctlEntry = { ctl: reqCtl, user };
        activeControllers.add(ctlEntry);
        const onOuterAbort = () => reqCtl.abort();
        if (signal?.aborted) reqCtl.abort();
        else signal?.addEventListener?.('abort', onOuterAbort, { once: true });
        return {
            reqCtl,
            cleanup() {
                activeControllers.delete(ctlEntry);
                signal?.removeEventListener?.('abort', onOuterAbort);
            },
        };
    }

    function mapError(opts) {
        return mapRemoteUpstreamError({
            apiKey,
            providerLabel: providerHost,
            isPrivateEndpoint: parsedUrl.isPrivateEndpoint,
            model,
            isAdmin: true,
            isTry: false,
            ...opts,
        });
    }

    async function complete({
        body = {},
        ctx = {},
        priority = 'fg',
        signal = null,
    } = {}) {
        const isHelper = priority === 'bg';
        const user = String(ctx.user || 'default');
        const isAdmin = ctx.role === 'admin';
        const isTry = Boolean(ctx.tryId);
        const targetModel = String(body.model || (isHelper ? (helperModel || model) : model) || '').trim();

        if (!targetModel) {
            return buildErrorResponse({
                status: 400,
                code: 'remote_model_not_found',
                error: isAdmin
                    ? 'No Remote API model is selected. Pick a model in Story Tools -> AI.'
                    : 'No story model is configured on the host.',
            });
        }

        if (isHelper) {
            const userCount = activeHelpersByUser.get(user) || 0;
            const globalCap = isAdmin ? MAX_HELPERS_GLOBAL : Math.max(1, MAX_HELPERS_GLOBAL - ADMIN_RESERVED_HELPER_SLOTS);
            if (userCount >= MAX_HELPERS_PER_USER || activeHelpersGlobal >= globalCap) {
                return buildErrorResponse({
                    status: 429,
                    code: 'remote_busy',
                    error: 'Too many background API requests in flight — try again in a moment.',
                });
            }
            activeHelpersGlobal++;
            activeHelpersByUser.set(user, userCount + 1);
        } else {
            activeTurns++;
        }

        let released = false;
        const releaseSlot = () => {
            if (released) return;
            released = true;
            if (isHelper) {
                activeHelpersGlobal = Math.max(0, activeHelpersGlobal - 1);
                const cur = (activeHelpersByUser.get(user) || 1) - 1;
                if (cur <= 0) activeHelpersByUser.delete(user);
                else activeHelpersByUser.set(user, cur);
            } else {
                activeTurns = Math.max(0, activeTurns - 1);
            }
        };

        const { reqCtl, cleanup: cleanupController } = trackAbortController(user, signal);

        const subPath = protocol === 'anthropic' ? '/messages' : '/chat/completions';
        const modelCacheKey = `${parsedUrl.baseUrl}|${targetModel}`;
        const skipThinking = body.skip_thinking !== false && body.skipThinking !== false;

        const sendOnce = async (allowJsonMode, allowSkipThinking) => {
            const payload = protocol === 'anthropic'
                ? buildAnthropicPayload(body, { model: targetModel })
                : buildOpenAiPayload(body, {
                    model: targetModel,
                    bareHost: parsedUrl.bareHost,
                    allowJsonMode,
                    allowSkipThinking,
                });
            const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
            const headers = {
                ...buildHeaders({ stream: Boolean(payload.stream) }),
                'Content-Length': String(jsonBuf.length),
            };
            try {
                return await transport.openRequest({
                    subPath,
                    method: 'POST',
                    headers,
                    body: jsonBuf,
                    signal: reqCtl.signal,
                    connectTimeoutMs: CONNECT_TIMEOUT_MS,
                    idleTimeoutMs: payload.stream ? STREAM_IDLE_TIMEOUT_MS : HELPER_IDLE_TIMEOUT_MS,
                });
            } finally {
                if (isTry) jsonBuf.fill(0);
            }
        };

        try {
            let allowJson = Boolean(body.jsonMode) && !body.stream && protocol === 'openai-chat' && !noJsonModeCache.has(modelCacheKey);
            let allowSkipThinking = protocol === 'openai-chat'
                && !noSkipThinkingCache.has(modelCacheKey)
                && Boolean(resolveSkipThinkingPatch({
                    bareHost: parsedUrl.bareHost,
                    model: targetModel,
                    skipThinking,
                    allowSkipThinking: true,
                }));
            let opened = await sendOnce(allowJson, allowSkipThinking);
            let probedErr = null;

            // Cached 1x fallback if an OpenAI-compat provider rejects reasoning-disable or json_object for this model.
            for (let attempt = 0; attempt < 2 && (allowJson || allowSkipThinking) && (opened.status === 400 || opened.status === 422); attempt++) {
                const { text: probeErr } = await readBoundedText(opened.res, MAX_ERROR_BYTES, { isTry }).catch(() => ({ text: '' }));
                if (allowSkipThinking && isUnsupportedThinkingError(probeErr)) {
                    if (noSkipThinkingCache.size >= MAX_NO_JSON_CACHE_SIZE) noSkipThinkingCache.clear();
                    noSkipThinkingCache.add(modelCacheKey);
                    allowSkipThinking = false;
                    opened = await sendOnce(allowJson, allowSkipThinking);
                    continue;
                }
                if (allowJson && isUnsupportedJsonModeError(probeErr)) {
                    if (noJsonModeCache.size >= MAX_NO_JSON_CACHE_SIZE) noJsonModeCache.clear();
                    noJsonModeCache.add(modelCacheKey);
                    allowJson = false;
                    opened = await sendOnce(allowJson, allowSkipThinking);
                    continue;
                }
                probedErr = probeErr;
                break;
            }

            if (reqCtl.signal.aborted) {
                try { opened.res.destroy(); } catch { /* ignore */ }
                cleanupController();
                releaseSlot();
                return buildErrorResponse({ status: 499, code: 'aborted', error: 'Generation stopped.' });
            }

            if (opened.status < 200 || opened.status >= 300) {
                const errRaw = probedErr !== null
                    ? probedErr
                    : (await readBoundedText(opened.res, MAX_ERROR_BYTES, { isTry }).catch(() => ({ text: '' }))).text;
                cleanupController();
                releaseSlot();
                return buildErrorResponse(mapError({ status: opened.status, rawBody: errRaw, model: targetModel, isAdmin, isTry }));
            }

            if (body.stream) {
                let streamErrorInfo = null;
                const webStream = createNormalizedSseStream(opened.res, {
                    protocol,
                    skipThinking,
                    apiKey,
                    providerLabel: providerHost,
                    isPrivateEndpoint: parsedUrl.isPrivateEndpoint,
                    isAdmin,
                    isTry,
                    onStreamError: (info) => { streamErrorInfo = info; },
                    onDone: () => {
                        cleanupController();
                        releaseSlot();
                    },
                });
                return {
                    ok: true,
                    status: 200,
                    body: webStream,
                    get streamError() { return streamErrorInfo; },
                    drain() {
                        try { opened.res.destroy(); } catch { /* ignore */ }
                        cleanupController();
                        releaseSlot();
                    },
                };
            }

            const { text: rawResp, truncated } = await readBoundedText(opened.res, MAX_HELPER_BYTES, { isTry });
            cleanupController();
            releaseSlot();
            if (truncated) {
                return buildErrorResponse({
                    status: 502,
                    code: 'remote_error',
                    error: 'Remote helper response exceeded size limit.',
                });
            }

            let parsedJson = null;
            try { parsedJson = JSON.parse(rawResp); } catch {
                return buildErrorResponse({
                    status: 502,
                    code: 'remote_error',
                    error: 'Remote API returned invalid JSON.',
                });
            }

            const suppressThinking = Boolean(body.jsonMode) || (body.skip_thinking !== false && body.skipThinking !== false);
            const assistantText = protocol === 'anthropic'
                ? extractAnthropicText(parsedJson, { suppressThinking })
                : normalizeOpenAiContent(parsedJson?.choices?.[0]?.message?.content ?? parsedJson?.choices?.[0]?.text ?? '');

            const normalizedJson = {
                choices: [{ index: 0, message: { role: 'assistant', content: assistantText }, text: assistantText }],
            };
            return {
                ok: true,
                status: 200,
                async json() { return normalizedJson; },
                async text() { return JSON.stringify(normalizedJson); },
                drain() {},
            };
        } catch (err) {
            cleanupController();
            releaseSlot();
            const mapped = mapError({ err, model: targetModel, isAdmin, isTry });
            if (mapped.code !== 'aborted' && !isTry) {
                log(`Remote API error (${mapped.code}): ${mapped.error}`);
            }
            return buildErrorResponse(mapped);
        }
    }

    async function listModels({ refresh = false, signal = null } = {}) {
        const cacheKey = `${parsedUrl.baseUrl}|${protocol}`;
        const now = Date.now();
        if (modelsCache.key === cacheKey) {
            if (modelsCache.fetchedAt > 0) {
                const age = now - modelsCache.fetchedAt;
                if (!refresh && age < MODELS_CACHE_TTL_MS) {
                    return { ok: true, models: modelsCache.models, cached: true };
                }
                if (refresh && (now - modelsCache.lastAttemptAt) < MODELS_REFRESH_COOLDOWN_MS) {
                    return { ok: true, models: modelsCache.models, cached: true };
                }
            } else if (!refresh && modelsCache.lastAttemptAt > 0 && (now - modelsCache.lastAttemptAt) < MODELS_REFRESH_COOLDOWN_MS) {
                return { ok: false, models: [], cached: false, code: 'remote_busy', error: 'Wait a few seconds before retrying model discovery.', status: 429 };
            }
        }
        modelsCache.key = cacheKey;
        modelsCache.lastAttemptAt = now;

        const { reqCtl, cleanup } = trackAbortController('__models__', signal);
        const listErr = (code, error, status, extra = null) => ({
            ok: false,
            models: modelsCache.models || [],
            cached: false,
            code,
            error,
            status,
            ...(extra || {}),
        });

        const headers = buildHeaders({ stream: false });
        delete headers['Content-Type'];
        try {
            const opened = await transport.openRequest({
                subPath: '/models',
                method: 'GET',
                headers,
                signal: reqCtl.signal,
                connectTimeoutMs: MODELS_TIMEOUT_MS,
                idleTimeoutMs: MODELS_TIMEOUT_MS,
            });
            if (opened.status < 200 || opened.status >= 300) {
                const { text: errRaw } = await readBoundedText(opened.res, MAX_ERROR_BYTES).catch(() => ({ text: '' }));
                const mapped = mapError({ status: opened.status, rawBody: errRaw });
                return listErr(mapped.code, mapped.error, mapped.status);
            }
            const { text, truncated } = await readBoundedText(opened.res, MAX_MODELS_BYTES);
            if (truncated) {
                return listErr('remote_error', 'Remote model list exceeded size limit.', 502);
            }
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch {
                return listErr('remote_error', 'Remote API returned invalid JSON for /models.', 502);
            }
            const models = parseModelListPayload(parsed);
            modelCtxMap.clear();
            for (const m of models) {
                if (m.contextLength > 0) modelCtxMap.set(m.id, m.contextLength);
            }
            modelsCache = { key: cacheKey, fetchedAt: Date.now(), lastAttemptAt: Date.now(), models };
            return { ok: true, models, cached: false };
        } catch (err) {
            const mapped = mapError({ err });
            return listErr(
                mapped.code,
                mapped.error,
                mapped.status,
                mapped.suggestedHostPort ? { suggestedHostPort: mapped.suggestedHostPort } : null,
            );
        } finally {
            cleanup();
        }
    }

    function evictUser(userHandle) {
        const target = String(userHandle || '');
        if (!target) return 0;
        let count = 0;
        for (const entry of [...activeControllers]) {
            if (entry.user === target) {
                try { entry.ctl.abort(); } catch { /* ignore */ }
                activeControllers.delete(entry);
                count++;
            }
        }
        return count;
    }

    function abortAll() {
        for (const entry of [...activeControllers]) {
            try { entry.ctl.abort(); } catch { /* ignore */ }
        }
        activeControllers.clear();
    }

    async function close() {
        abortAll();
        transport.destroy();
    }

    return {
        isRemote: true,
        capabilities,
        parsedUrl,
        complete,
        listModels,
        updateConfig,
        getModelContextLength,
        effectiveContextFor,
        evictUser,
        abortAll,
        close,
        get model() { return model; },
        get helperModel() { return helperModel; },
        get maxContext() { return maxContext; },
        get activeTurns() { return activeTurns; },
        get activeHelpers() { return activeHelpersGlobal; },
        get activeCount() { return activeTurns + activeHelpersGlobal; },
        get busy() { return (activeTurns + activeHelpersGlobal) > 0; },
    };
}
