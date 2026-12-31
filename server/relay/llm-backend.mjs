/**
 * Unified Local LLM Backend Adapter (`koboldcpp` | `openai-compat`):
 * - Single capability object (eliminating scattered backend conditionals)
 * - Single keep-alive HTTP client for JSON RPCs and streaming completions
 * - Automatic draining of non-2xx upstream error bodies (prevents GPU slot deadlocks)
 * - Completion payload allowlist & max_tokens clamping
 * - Shared `runHelperCompletion()` used by prompt-routes, voice/cast, and voice/design
 */
import http from 'node:http';
import { availableMemoryGB } from '../platform.mjs';
import { anySignal, splitReasoning } from '../../shared/lib/text.js';
import { completeWithGrammar } from '../../shared/lib/gbnf.js';
import { formatHelperPrompt, llamaSlotParams } from '../../shared/lib/model-capabilities.js';
import { resolveServerModelCapabilities } from './model-profiles.mjs';
import { createKcppAdmin } from './kcpp-admin.mjs';
import { extractUsageNumbers } from './kv-telemetry.mjs';

const DEFAULT_MAX_COMPLETION_TOKENS = 4096;
const MAX_ERROR_DRAIN_BYTES = 64 * 1024;
const ALLOWED_COMPLETION_KEYS = new Set([
    'prompt', 'stream', 'api_type',
    'max_tokens', 'max_new_tokens', 'max_length', 'n_predict', 'num_predict', 'min_tokens', 'min_length',
    'temperature', 'temp', 'top_p', 'top_k', 'min_p', 'typical_p', 'typical', 'tfs', 'tfs_z', 'top_a',
    'repeat_penalty', 'repetition_penalty', 'rep_pen', 'rep_pen_range', 'repetition_penalty_range', 'repeat_last_n', 'rep_pen_slope',
    'frequency_penalty', 'presence_penalty', 'smoothing_factor', 'smoothing_curve',
    'dry_multiplier', 'dry_base', 'dry_allowed_length', 'dry_penalty_last_n', 'dry_sequence_breakers',
    'xtc_threshold', 'xtc_probability', 'mirostat_mode', 'mirostat', 'mirostat_tau', 'mirostat_eta',
    'stop', 'stopping_strings', 'trim_stop', 'truncation_length', 'num_ctx',
    'add_bos_token', 'ban_eos_token', 'ignore_eos', 'skip_special_tokens', 'include_reasoning',
    'custom_token_bans', 'banned_strings', 'grammar', 'id_slot', 'cache_prompt', 'seed', 'sampler_order',
]);
const LENGTH_KEYS = ['max_tokens', 'max_new_tokens', 'max_length', 'n_predict', 'num_predict'];
const MIN_LENGTH_KEYS = ['min_tokens', 'min_length'];

export { anySignal };

/** Extracts a clean error message from an upstream text or `{"error":"..."}` JSON response body. */
export function extractUpstreamErrorText(raw) {
    const text = String(raw || '').trim();
    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            if (typeof parsed?.error === 'string' && parsed.error.trim()) return parsed.error.trim();
        } catch { /* keep raw text */ }
    }
    return text;
}

/**
 * Races `promise` against an optional `AbortSignal`, rejecting immediately with
 * `signal.reason` if already aborted and always removing its abort listener on settlement.
 */
export function raceAbort(promise, signal) {
    if (!signal) return Promise.resolve(promise);
    if (signal.aborted) {
        Promise.resolve(promise).catch(() => {});
        return Promise.reject(signal.reason);
    }
    let onAbort;
    const aborted = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener?.('abort', onAbort, { once: true });
    });
    return Promise.race([Promise.resolve(promise), aborted]).finally(() => {
        signal.removeEventListener?.('abort', onAbort);
    });
}

function sanitizeCompletionBody(rawBody, maxTokensCap = DEFAULT_MAX_COMPLETION_TOKENS) {
    const out = {};
    for (const [k, v] of Object.entries(rawBody)) {
        if (!ALLOWED_COMPLETION_KEYS.has(k) || v === undefined) continue;
        out[k] = v;
    }
    let hasLengthKey = false;
    for (const k of LENGTH_KEYS) {
        if (k in out) {
            hasLengthKey = true;
            const n = Math.floor(Number(out[k]));
            out[k] = Number.isFinite(n) ? Math.max(1, Math.min(maxTokensCap, n)) : maxTokensCap;
        }
    }
    if (!hasLengthKey) out.max_tokens = maxTokensCap;
    for (const k of MIN_LENGTH_KEYS) {
        if (k in out) {
            const n = Math.floor(Number(out[k]));
            out[k] = Number.isFinite(n) ? Math.max(0, Math.min(maxTokensCap, n)) : 0;
        }
    }
    return out;
}

export function makeSimpleResponse(status, payload = '', { statusText = '', headers = {} } = {}) {
    const isString = typeof payload === 'string';
    const textBody = isString ? payload : JSON.stringify(payload);
    const hdrs = new Headers({
        ...(isString ? {} : { 'content-type': 'application/json' }),
        'cache-control': 'no-store',
        ...headers,
    });
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: hdrs,
        body: null,
        text: async () => textBody,
        json: async () => (isString ? JSON.parse(textBody) : payload),
        drain: () => {},
        done: Promise.resolve(),
    };
}

function toWebHeaders(raw = {}) {
    const hdrs = new Headers();
    for (const [k, v] of Object.entries(raw || {})) {
        if (v !== undefined) hdrs.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }
    return hdrs;
}

export function createLlmBackend({
    host = '127.0.0.1',
    port,
    backend = 'koboldcpp',
    configuredModel = '',
    protectTries = false,
    adminPassword = () => '',
    apiKey = null,
    memory = availableMemoryGB,
    maxGenTokens = DEFAULT_MAX_COMPLETION_TOKENS,
    isClosing = () => false,
    log = () => {},
    timing: T = {},
} = {}) {
    const isOpenAiCompat = backend === 'openai-compat';
    const normalizedBackend = isOpenAiCompat ? 'openai-compat' : 'koboldcpp';
    const effectiveProtectTries = !isOpenAiCompat && Boolean(protectTries);
    const maxTokensCap = Math.max(256, Math.min(8192, Number(maxGenTokens) || DEFAULT_MAX_COMPLETION_TOKENS));
    const configured = String(configuredModel || '').trim();
    const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });

    const capabilities = Object.freeze({
        backend: normalizedBackend,
        label: isOpenAiCompat ? 'local OpenAI-compatible server' : 'KoboldCpp',
        canUnload: !isOpenAiCompat,
        canSwitch: !isOpenAiCompat,
        canBorrowKv: !isOpenAiCompat,
        supportsGenkeyAbort: !isOpenAiCompat,
        supportsNameBreakers: !isOpenAiCompat,
        supportsTryGuard: !isOpenAiCompat && effectiveProtectTries,
    });

    const isLoaded = (name) => !!name && !/inactive/i.test(name);
    let propsCache = null;
    let cachedCompatModel = configured;
    let cachedCompatModelAt = configured ? Number.MAX_SAFE_INTEGER : 0;

    function resolveBearer(auth = false) {
        if (auth) return isOpenAiCompat ? '' : String(adminPassword?.() || '');
        const key = typeof apiKey === 'function' ? apiKey() : (apiKey || '');
        return String(key || (isOpenAiCompat ? '' : (adminPassword?.() || '')));
    }

    /**
     * Single keep-alive HTTP client for JSON RPCs (always drains response body).
     */
    function requestJson(pathname, { method = 'GET', body, auth = false, timeout = 15000, signal = null } = {}) {
        const pw = resolveBearer(auth);
        if (auth && !pw) return Promise.reject(new Error('No KoboldCpp admin password'));
        const payload = body === undefined
            ? null
            : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
        const headers = {
            'Content-Type': 'application/json',
            Host: `${host}:${port}`,
            ...(payload ? { 'Content-Length': String(payload.length) } : {}),
            ...(pw ? { Authorization: `Bearer ${pw}` } : {}),
        };
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason || new DOMException('Aborted', 'AbortError'));
            let settled = false;
            let timer = null;
            const finish = (cb, arg, destroy = false) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                if (destroy) req.destroy();
                cb(arg);
            };
            const onAbort = () => finish(reject, signal?.reason || new DOMException('Aborted', 'AbortError'), true);
            const req = http.request({ host, port, method, path: pathname, headers, agent }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                res.on('end', () => {
                    if (settled) return;
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = JSON.parse(text); } catch { /* not JSON */ }
                    finish(resolve, {
                        ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
                        status: res.statusCode || 0,
                        statusText: res.statusMessage || '',
                        text,
                        json,
                    });
                });
                res.on('error', (err) => finish(reject, err));
            });
            timer = setTimeout(
                () => finish(reject, new DOMException('Timeout', 'TimeoutError'), true),
                Math.max(10, Number(timeout) || 15000),
            );
            timer.unref?.();
            signal?.addEventListener('abort', onAbort, { once: true });
            req.on('error', (err) => finish(reject, err));
            if (payload) req.end(payload);
            else req.end();
        });
    }

    /**
     * Streaming POST over the shared keep-alive agent.
     * Automatically buffers/drains non-2xx error bodies so callers that return early
     * on `!res.ok` can NEVER leave `answer` paused and wedge the GPU slot forever.
     */
    function streamPost(pathname, bodyBuffer, {
        signal = null,
        onComplete = null,
        onUsage = null,
        isTry = false,
        stream = null,
    } = {}) {
        const bearer = resolveBearer(false);
        const headers = {
            'Content-Type': 'application/json',
            'Content-Length': String(bodyBuffer.length),
            Host: `${host}:${port}`,
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };
        const startedAt = Date.now();
        let ttftMs = null;
        let finishedOnce = false;
        let resolveDone;
        const done = new Promise(resolve => { resolveDone = resolve; });
        const finish = (statusCode = 0, usageNums = null) => {
            if (finishedOnce) return;
            finishedOnce = true;
            try {
                onComplete?.({ statusCode, ttftMs, durationMs: Math.max(0, Date.now() - startedAt), usageNums });
            } catch { /* ignore */ }
            resolveDone();
        };
        const wipeTryBody = () => {
            if (isTry && Buffer.isBuffer(bodyBuffer)) bodyBuffer.fill(0);
        };

        return new Promise((resolve) => {
            if (signal?.aborted) {
                wipeTryBody();
                finish(499);
                return resolve(makeSimpleResponse(499, 'Aborted', { statusText: 'Aborted' }));
            }
            const upstream = http.request({
                host,
                port,
                method: 'POST',
                path: pathname,
                headers,
                agent,
            }, (answer) => {
                const status = answer.statusCode || 502;
                const statusText = answer.statusMessage || '';
                const ok = status >= 200 && status < 300;
                const isSse = ok && (stream === true || /\btext\/event-stream\b/i.test(String(answer.headers['content-type'] || '')));
                if (!isSse) ttftMs = Math.max(0, Date.now() - startedAt);
                const hdrs = toWebHeaders(answer.headers);
                let sseCarry = '';
                const noteFirstSseData = (chunk) => {
                    if (ttftMs !== null || !chunk) return;
                    sseCarry += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
                    const lines = sseCarry.split('\n');
                    sseCarry = lines.pop() ?? '';
                    for (const rawLine of lines) {
                        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
                        if (!line.startsWith('data:')) continue;
                        const payload = line.slice(5).trim();
                        if (!payload || payload === '[DONE]') continue;
                        ttftMs = Math.max(0, Date.now() - startedAt);
                        sseCarry = '';
                        return;
                    }
                    if (sseCarry.length > 4096) {
                        const trimmed = sseCarry.trimStart();
                        if (trimmed.startsWith('data:')) {
                            const payload = trimmed.slice(5).trim();
                            if (payload && payload !== '[DONE]') {
                                ttftMs = Math.max(0, Date.now() - startedAt);
                                sseCarry = '';
                                return;
                            }
                        }
                        sseCarry = sseCarry.slice(-1024);
                    }
                };
                if (isSse && !isTry) {
                    const origPush = answer.push;
                    answer.push = function push(chunk, encoding) {
                        if (ttftMs === null && chunk) noteFirstSseData(chunk);
                        return origPush.call(this, chunk, encoding);
                    };
                }
                let consumed = null;
                let usageNums = null;
                const readAll = (maxBytes = Infinity) => {
                    if (consumed) return consumed;
                    consumed = new Promise((resAll, rejAll) => {
                        if (answer.destroyed || answer.readableEnded) {
                            if (signal?.aborted) {
                                return rejAll(signal.reason || new DOMException('Aborted', 'AbortError'));
                            }
                            if (!answer.complete) {
                                return rejAll(new Error('Upstream connection closed prematurely'));
                            }
                            return resAll('');
                        }
                        let settled = false;
                        const chunks = [];
                        let total = 0;
                        let truncated = false;
                        const doneResolve = (text) => {
                            if (settled) return;
                            settled = true;
                            resAll(text);
                        };
                        const doneReject = (err) => {
                            if (settled) return;
                            settled = true;
                            rejAll(err);
                        };
                        answer.on('data', (c) => {
                            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
                            if (total < maxBytes) {
                                const take = total + buf.length <= maxBytes ? buf : buf.subarray(0, maxBytes - total);
                                chunks.push(take);
                                total += take.length;
                            } else if (!truncated) {
                                truncated = true;
                            }
                        });
                        answer.once('end', () => {
                            const text = Buffer.concat(chunks).toString('utf8');
                            if (ok && !isTry) {
                                try {
                                    usageNums = extractUsageNumbers(JSON.parse(text));
                                    onUsage?.(usageNums);
                                } catch { /* non-JSON */ }
                            }
                            doneResolve(text);
                        });
                        answer.once('error', doneReject);
                        answer.once('close', () => {
                            if (settled) return;
                            if (signal?.aborted) {
                                doneReject(signal.reason || new DOMException('Aborted', 'AbortError'));
                            } else if (answer.complete) {
                                doneResolve(Buffer.concat(chunks).toString('utf8'));
                            } else {
                                doneReject(new Error('Upstream connection closed prematurely'));
                            }
                        });
                    });
                    return consumed;
                };
                const drain = () => {
                    if (answer.destroyed || answer.readableEnded) return;
                    if (!consumed) answer.resume();
                };
                const onAbort = () => {
                    answer.destroy();
                    upstream.destroy();
                    finish(499, usageNums);
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                const cleanupListeners = (code) => {
                    sseCarry = '';
                    signal?.removeEventListener('abort', onAbort);
                    finish(code, usageNums);
                };
                answer.once('end', () => {
                    if (isSse && !isTry && ttftMs === null && sseCarry) noteFirstSseData('\n');
                    cleanupListeners(status);
                });
                answer.once('close', () => cleanupListeners(answer.complete ? status : 499));
                answer.once('error', () => cleanupListeners(502));
                // Non-2xx responses auto-drain immediately (bounded) so keep-alive sockets & active slots never wedge.
                if (!ok) {
                    readAll(MAX_ERROR_DRAIN_BYTES).catch(() => {});
                }
                resolve({
                    ok,
                    status,
                    statusText,
                    headers: hdrs,
                    body: answer,
                    text: () => readAll(),
                    json: async () => JSON.parse(await readAll()),
                    drain,
                    done,
                });
            });
            const onPreAbort = () => {
                upstream.destroy();
                finish(499);
                resolve(makeSimpleResponse(499, 'Aborted', { statusText: 'Aborted' }));
            };
            signal?.addEventListener('abort', onPreAbort, { once: true });
            upstream.once('response', () => signal?.removeEventListener('abort', onPreAbort));
            upstream.on('error', () => {
                signal?.removeEventListener('abort', onPreAbort);
                finish(502);
                const errMsg = isOpenAiCompat
                    ? 'Local story model server is not answering'
                    : 'KoboldCpp is not answering';
                resolve(makeSimpleResponse(502, { error: errMsg }, { statusText: 'Bad Gateway' }));
            });
            upstream.once('finish', wipeTryBody);
            upstream.once('close', wipeTryBody);
            upstream.end(bodyBuffer);
        });
    }

    async function listServerModels() {
        try {
            const r = await requestJson('/v1/models', { timeout: 3000 });
            if (!r.ok || !Array.isArray(r.json?.data)) return [];
            return r.json.data
                .map((entry) => {
                    const id = String(entry?.id || '').trim();
                    if (!id) return null;
                    const nCtx = Number(
                        entry?.max_model_len
                        || entry?.context_length
                        || entry?.meta?.n_ctx_train
                        || entry?.n_ctx
                        || 0,
                    );
                    return { id, name: id, ...(nCtx > 0 ? { nCtx } : {}) };
                })
                .filter(Boolean);
        } catch {
            return [];
        }
    }

    async function modelName() {
        if (isOpenAiCompat) {
            const serverModels = await listServerModels();
            if (!serverModels.length) return null;
            if (configured) {
                const hit = serverModels.find(m => m.id === configured);
                return hit ? hit.id : configured;
            }
            return serverModels[0].id || null;
        }
        try {
            const r = await requestJson('/api/v1/model', { timeout: 3000 });
            return r.json?.result || null;
        } catch {
            return null;
        }
    }

    async function modelProps(knownName = null) {
        const name = knownName ?? await modelName();
        if (!isLoaded(name)) {
            propsCache = null;
            return null;
        }
        if (propsCache && propsCache.model === name && (!propsCache.expiresAt || Date.now() < propsCache.expiresAt)) {
            return propsCache.data;
        }
        let permanentNoProps = false;
        try {
            const r = await requestJson('/props', { timeout: 3000 });
            if (r.ok && r.json && typeof r.json === 'object') {
                propsCache = { model: name, data: r.json };
                return r.json;
            }
            if (r.status === 404 || r.status === 405 || r.status === 501) permanentNoProps = true;
        } catch { /* backend may not expose /props */ }
        if (isOpenAiCompat) {
            const serverModels = await listServerModels();
            const hit = serverModels.find(m => m.id === name) || serverModels[0];
            if (hit?.nCtx) {
                const synthesized = { n_ctx: hit.nCtx, default_generation_settings: { n_ctx: hit.nCtx } };
                propsCache = { model: name, data: synthesized };
                return synthesized;
            }
            if (permanentNoProps && serverModels.length > 0) {
                propsCache = { model: name, data: null, expiresAt: Date.now() + 60_000 };
            }
        }
        return null;
    }

    async function resolveCompatModel() {
        if (!isOpenAiCompat) return '';
        if (configured) return configured;
        if (cachedCompatModel && Date.now() - cachedCompatModelAt < 30000) return cachedCompatModel;
        const found = await modelName().catch(() => null);
        if (found) {
            cachedCompatModel = found;
            cachedCompatModelAt = Date.now();
        }
        return cachedCompatModel || '';
    }

    const kcppAdmin = createKcppAdmin({
        requestJson,
        modelName,
        isLoaded,
        adminPassword,
        memory,
        isClosing,
        log,
        timing: T,
    });

    async function prepareOutboundBody(sanitized, { reqGenkey = '', defaultGenkey = '', idleKey = '', tryId = '', crossTenant = false } = {}) {
        const body = { ...sanitized };
        if (isOpenAiCompat) {
            // ALWAYS enforce server-configured/active model so members cannot trigger JIT model swaps.
            const activeModel = await resolveCompatModel();
            if (activeModel) body.model = activeModel;
            else delete body.model;
            if (crossTenant) body.cache_prompt = false;
            return body;
        }
        if (!idleKey && !tryId && reqGenkey) {
            body.genkey = reqGenkey;
        } else if (defaultGenkey) {
            body.genkey = defaultGenkey;
        }
        return body;
    }

    async function abortGeneration({ genkey = '' } = {}) {
        if (!capabilities.supportsGenkeyAbort) return { ok: true, status: 200, json: { success: true } };
        return requestJson('/api/extra/abort', { method: 'POST', body: { genkey }, timeout: 5000 });
    }

    async function scrubContext({ defaultGenkey = '', timeout = 120000 } = {}) {
        if (isOpenAiCompat) {
            // Best-effort llama-server slot erase (silently skipped on Ollama / LM Studio without /slots)
            try {
                const slotsRes = await requestJson('/slots', { method: 'GET', timeout: 3000 });
                if (slotsRes.ok && Array.isArray(slotsRes.json)) {
                    for (const slot of slotsRes.json) {
                        if (Number.isInteger(slot?.id)) {
                            await requestJson(`/slots/${slot.id}?action=erase`, { method: 'POST', timeout: 3000 }).catch(() => {});
                        }
                    }
                }
            } catch { /* non-fatal */ }
            const compatModel = await resolveCompatModel();
            return requestJson('/v1/completions', {
                method: 'POST',
                body: { prompt: '\n', max_tokens: 1, stream: false, ...(compatModel ? { model: compatModel } : {}) },
                timeout,
            });
        }
        return requestJson('/v1/completions', {
            method: 'POST',
            body: { prompt: '\n', max_tokens: 1, max_length: 1, stream: false, genkey: defaultGenkey },
            timeout,
        });
    }

    return {
        host,
        port,
        backend: normalizedBackend,
        capabilities,
        maxTokensCap,
        memory,
        kcpp: requestJson,
        requestJson,
        streamPost,
        sanitizeBody: (raw) => sanitizeCompletionBody(raw, maxTokensCap),
        prepareOutboundBody,
        abortGeneration,
        scrubContext,
        listServerModels,
        modelName,
        modelProps,
        isLoaded,
        resolveCompatModel,
        clearPropsCache: () => { propsCache = null; },
        waitModel: kcppAdmin.waitModel,
        reload: (target) => {
            if (!capabilities.canUnload) return Promise.reject(new Error('Model unload/reload requires KoboldCpp admin mode'));
            return kcppAdmin.reload(target);
        },
        setRestoreTarget: kcppAdmin.setRestoreTarget,
        getRestoreTarget: kcppAdmin.getRestoreTarget,
        restoreModel: (opts) => (capabilities.canUnload ? kcppAdmin.restoreModel(opts) : Promise.resolve(true)),
        waitForFreeMemory: kcppAdmin.waitForFreeMemory,
        recover: (isClosing) => (capabilities.canUnload ? kcppAdmin.recover(isClosing) : Promise.resolve()),
        destroy() { agent.destroy(); },
    };
}

function helperFail(status, errorText, extra = {}) {
    return {
        ok: false,
        status,
        data: null,
        rawText: '',
        text: '',
        restored: false,
        usedGrammar: false,
        fellBack: false,
        ...extra,
        errorText,
    };
}

async function extractHelperSuccess(response, { usedGrammar = false, fellBack = false, allowRestored = false, forceRestored = false } = {}) {
    const data = await response.json().catch(() => null);
    const rawText = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.results?.[0]?.text ?? '';
    return {
        ok: true,
        status: response.status,
        data,
        rawText,
        text: splitReasoning(rawText).text.trim(),
        restored: allowRestored && (forceRestored || data?.depart_restored === true),
        usedGrammar,
        fellBack,
        errorText: '',
    };
}

/**
 * Shared background helper completion used by prompt-routes (/api/depart/helper),
 * voice/cast.mjs (LLM speaker casting), and voice/design.mjs (VoiceDesign traits).
 * Always drains non-2xx / aborted upstream responses so GPU slots can never deadlock.
 */
export async function runHelperCompletion({
    engine,
    rawBody = null,
    systemPrompt = '',
    prompt = '',
    responseLength = 220,
    temperature = 0.15,
    grammar = null,
    ctx = {},
    priority = 'bg',
    telemetryKind = 'helper',
    signal = null,
    timeoutMs = 0,
    modelName: knownModelName = '',
    capabilities: knownCaps = null,
    apiType: knownApiType = '',
    totalSlots: knownTotalSlots = 0,
    jsonMode = false,
} = {}) {
    if (!engine?.complete) return helperFail(503, 'Engine unavailable');
    const combinedSignal = timeoutMs > 0
        ? anySignal([signal, AbortSignal.timeout(timeoutMs)])
        : signal;
    if (combinedSignal?.aborted) return helperFail(499, 'Aborted');

    const normalizedCtx = {
        user: String(ctx.user || ''),
        role: ctx.role === 'admin' ? 'admin' : 'member',
        avatar: String(ctx.avatar || ''),
        chat: String(ctx.chat || ctx.file || ''),
        tryId: String(ctx.tryId || ''),
    };

    // Unified remote-API helper path (covers /api/depart/helper, voice/cast.mjs, and voice/design.mjs).
    if (engine.isRemote) {
        const userText = String(prompt || '').trim();
        const sysText = String(systemPrompt || '').trim();
        const effectiveRemoteModel = String(knownModelName || engine.helperModel || engine.model || '').trim();
        const alwaysReasoningModel = /(?:^|\/)(?:o[134](?:[-.]|$)|deepseek-reasoner|deepseek-r1|qwq|gemini-2\.5-pro)/i.test(effectiveRemoteModel);
        const remoteMaxTokens = alwaysReasoningModel
            ? Math.min(2048, Math.max(responseLength, responseLength + 1024))
            : responseLength;
        const remoteRes = await engine.complete({
            body: {
                system: sysText,
                systemStable: Boolean(sysText),
                messages: [{ role: 'user', content: userText || 'Respond briefly.' }],
                max_tokens: remoteMaxTokens,
                temperature,
                stream: false,
                skip_thinking: true,
                jsonMode: Boolean(jsonMode || grammar),
                ...(knownModelName ? { model: knownModelName } : {}),
            },
            ctx: normalizedCtx,
            priority: 'bg',
            signal: combinedSignal,
        });
        if (!remoteRes?.ok || combinedSignal?.aborted) {
            const errJson = await remoteRes?.json?.().catch(() => null);
            const errText = errJson?.error || remoteRes?.errorText || remoteRes?.statusText || 'Helper failed';
            remoteRes?.drain?.();
            return helperFail(
                combinedSignal?.aborted ? 499 : (remoteRes?.status || 502),
                errText,
                { code: errJson?.code || remoteRes?.code || '' },
            );
        }
        return extractHelperSuccess(remoteRes);
    }

    let modelName = knownModelName;
    let body = rawBody;
    if (!body) {
        if (!modelName) {
            modelName = (await engine.modelName?.().catch(() => null)) || '';
            if (!modelName || combinedSignal?.aborted) {
                return helperFail(combinedSignal?.aborted ? 499 : 503, 'Model unavailable');
            }
        }
        let caps = knownCaps;
        let totalSlots = Number(knownTotalSlots || caps?.totalSlots || 0);
        if (!caps) {
            const props = await engine.modelProps?.(modelName).catch(() => null);
            if (combinedSignal?.aborted) return helperFail(499, 'Aborted');
            totalSlots = Number(props?.total_slots || totalSlots || 0);
            const capArgs = {
                modelName,
                chatTemplate: typeof props?.chat_template === 'string' ? props.chat_template : '',
                nCtx: Number(props?.default_generation_settings?.n_ctx || props?.n_ctx || 0),
                totalSlots,
            };
            caps = engine.resolveCapabilities
                ? { ...engine.resolveCapabilities(capArgs), ...(totalSlots > 0 ? { totalSlots } : {}) }
                : resolveServerModelCapabilities(capArgs);
        }
        const formatted = formatHelperPrompt(caps, { systemPrompt, prompt });
        const apiType = knownApiType || engine.capabilities?.backend || (engine.backend === 'openai-compat' ? 'openai-compat' : 'koboldcpp');
        const slotParams = llamaSlotParams({ apiType, totalSlots: caps.totalSlots || totalSlots, faithful: true });
        body = {
            prompt: formatted.prompt,
            stream: false,
            max_tokens: responseLength,
            temperature,
            stop: formatted.stop,
            ...slotParams,
        };
    }

    const { response, usedGrammar, fellBack } = await completeWithGrammar(engine, {
        body,
        ctx: normalizedCtx,
        memoryWork: true,
        priority: priority === 'fg' ? 'fg' : 'bg',
        telemetry: {
            kind: telemetryKind,
            slot: body.id_slot,
            cachePrompt: body.cache_prompt,
        },
        signal: combinedSignal,
    }, grammar, { modelKey: modelName });

    if (!response?.ok || combinedSignal?.aborted) {
        // Defense-in-depth: ALWAYS drain non-2xx / aborted upstream response bodies.
        const errText = extractUpstreamErrorText(await response?.text?.().catch(() => '') || '');
        response?.drain?.();
        return helperFail(
            combinedSignal?.aborted ? 499 : (response?.status || 502),
            errText || response?.statusText || 'Helper failed',
            { usedGrammar, fellBack },
        );
    }

    const usedDedicatedSlot = Number.isInteger(body?.id_slot) && body.id_slot > 0;
    return extractHelperSuccess(response, { usedGrammar, fellBack, allowRestored: true, forceRestored: usedDedicatedSlot });
}
