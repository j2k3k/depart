/**
 * Local AI auto-detection, live loopback endpoint probing, relay busy guard,
 * and browser-safe setup status DTO serializers (macOS, Windows, Linux).
 *
 * Shared by `bin/depart.mjs` (CLI `init`/`doctor`/`setup`), `server/kcpp-launcher.mjs`,
 * `server/routes/setup-routes.mjs`, and `server/routes/update-routes.mjs`.
 *
 * Security invariants:
 *  - Strictly loopback-only (`127.0.0.1`, `localhost`, `::1`); non-loopback hosts are rejected.
 *  - Never forwards `.kcpp-password` or configured API keys to unrelated loopback ports.
 *  - Never echoes API keys, password files, or raw filesystem internals to the browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_LLM_PRESETS, recommendModelsForMemory } from '../shared/lib/recommended-models.js';
import { DEFAULT_REMOTE_MAX_CONTEXT } from '../shared/lib/remote-providers.js';
import { formatHostForUrl, isSameLoopbackEndpoint } from '../shared/lib/loopback.js';
import { findKoboldBinary, isLoopbackHost, parseLoopbackUrl, resolveUserPath } from './platform.mjs';
import { sameLoopbackTarget } from './security/boundary.mjs';
import {
    canonicalExistingPath,
    fetchJsonQuiet,
    readBoundedBody,
    readRegularSecret,
} from './util.mjs';
import { discoverModels } from './relay/models.mjs';
import { hasAnyImageModel } from './relay/image_models.mjs';
import { hasAppleVoiceModels } from './relay/voice/apple.mjs';
import { stripCtrl, validateSetupInput } from './setup-config.mjs';

const LOCAL_TTS_PRESETS = Object.freeze([
    Object.freeze({ id: 'kokoro', label: 'Kokoro-FastAPI', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', defaultVoice: 'af_heart', recommended: true }),
    Object.freeze({ id: 'openedai-speech', label: 'OpenedAI-Speech / Piper', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8002', model: 'tts-1', defaultVoice: 'alloy' }),
    Object.freeze({ id: 'speaches', label: 'Speaches / Local OpenAI TTS', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8004', model: 'tts-1', defaultVoice: 'alloy' }),
]);

const LOCAL_PAINTER_PRESETS = Object.freeze([
    Object.freeze({ id: 'sd-webui', label: 'Stable Diffusion WebUI Forge / A1111', provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860', recommended: true }),
    Object.freeze({ id: 'koboldcpp-sd', label: 'KoboldCpp Built-In SD', provider: 'sd-webui', endpoint: 'http://127.0.0.1:5011' }),
    Object.freeze({ id: 'openai-images', label: 'Local OpenAI Images API', provider: 'openai-images', endpoint: 'http://127.0.0.1:8080' }),
]);

const VOICE_PREVIEW_SAMPLE = 'The brass lantern swings gently in the evening mist as a new story begins.';
const MAX_VOICE_PREVIEW_BYTES = 2 * 1024 * 1024;

function detectPreviewAudioMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
    if (buf.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
    if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return 'audio/flac';
    // Strict ID3v2 header or valid MPEG-1/2 Layer I-III frame sync (valid version != 01, valid layer != 00)
    if (buf.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
    if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && ((buf[1] >> 3) & 0x03) !== 0x01 && ((buf[1] >> 1) & 0x03) !== 0x00) {
        return 'audio/mpeg';
    }
    return '';
}

/**
 * Generates a short live narrator voice sample from a local loopback OpenAI-compatible TTS server.
 * Strictly validates loopback endpoint, fixed sample text, audio magic bytes, and 2 MiB size cap.
 */
export async function previewLocalTtsVoice({
    endpoint = 'http://127.0.0.1:8880',
    model = 'kokoro',
    voice = 'af_heart',
    apiKey = '',
    timeoutMs = 15_000,
    signal = null,
    fetchImpl = globalThis.fetch,
} = {}) {
    const base = parseLoopbackUrl(endpoint, 8880);
    if (!base) {
        return { ok: false, status: 400, error: 'Speech server address must be a local loopback URL (127.0.0.1 or localhost).' };
    }
    const cleanVoice = stripCtrl(voice, 64);
    if (!cleanVoice) {
        return { ok: false, status: 400, error: 'Choose a narrator voice to preview.' };
    }
    const cleanModel = stripCtrl(model || 'kokoro', 128) || 'kokoro';
    const headers = {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal
        ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSig]) : signal)
        : timeoutSig;
    let res;
    try {
        res = await fetchImpl(`${base}/v1/audio/speech`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: cleanModel,
                voice: cleanVoice,
                input: VOICE_PREVIEW_SAMPLE,
                response_format: 'wav',
            }),
            redirect: 'error',
            signal: reqSignal,
        });
    } catch {
        return {
            ok: false,
            status: 502,
            error: `Couldn't reach your local speech server at ${base}. Start Kokoro first, then click Hear sample again.`,
        };
    }
    if (!res.ok) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (res.status === 401 || res.status === 403) {
            return { ok: false, status: 502, error: 'Your local speech server requires an API key.' };
        }
        return { ok: false, status: 502, error: `Local speech server could not preview "${cleanVoice}" (HTTP ${res.status}).` };
    }
    let bytes;
    try {
        bytes = await readBoundedBody(res, MAX_VOICE_PREVIEW_BYTES);
    } catch (err) {
        if (err?.code === 'BODY_TOO_LARGE') {
            return { ok: false, status: 502, error: 'Voice preview exceeded size limit.' };
        }
        return { ok: false, status: 502, error: 'Voice preview timed out or was interrupted.' };
    }
    const contentType = detectPreviewAudioMime(bytes);
    if (!contentType) {
        return { ok: false, status: 502, error: 'Local speech server did not return valid audio.' };
    }
    return { ok: true, status: 200, contentType, bytes };
}

/**
 * Probes a loopback OpenAI-compatible local TTS server without synthesizing audio.
 * Rejects any non-loopback endpoint before making a network call.
 */
export async function probeLocalTtsEndpoint({
    endpoint = 'http://127.0.0.1:8880',
    apiKey = '',
    timeoutMs = 1200,
    fetchImpl = globalThis.fetch,
} = {}) {
    const base = parseLoopbackUrl(endpoint, 8880);
    if (!base) {
        return { ok: false, endpoint: '', voices: [], models: [], error: 'Speech server address must be a local loopback URL (127.0.0.1 or localhost).' };
    }
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const voicesRes = await fetchJsonQuiet(`${base}/v1/audio/voices`, { headers, timeoutMs, fetchImpl });
    const rawVoices = Array.isArray(voicesRes.json?.voices)
        ? voicesRes.json.voices
        : (Array.isArray(voicesRes.json) ? voicesRes.json : []);
    const voices = rawVoices
        .map(v => (typeof v === 'string' ? v.trim() : String(v?.id || v?.name || '').trim()))
        .filter(Boolean)
        .slice(0, 60);
    if (voicesRes.ok && voices.length) {
        return { ok: true, endpoint: base, voices, models: [], error: '' };
    }
    const modelsRes = await fetchJsonQuiet(`${base}/v1/models`, { headers, timeoutMs, fetchImpl });
    const models = modelsRes.ok && Array.isArray(modelsRes.json?.data)
        ? modelsRes.json.data.map(m => String(m?.id || '').trim()).filter(Boolean).slice(0, 40)
        : [];
    if (modelsRes.ok) {
        return { ok: true, endpoint: base, voices, models, error: '' };
    }
    const healthRes = await fetchJsonQuiet(`${base}/health`, { headers, timeoutMs, fetchImpl });
    if (healthRes.ok) {
        return { ok: true, endpoint: base, voices, models, error: '' };
    }
    const authNeeded = [voicesRes.status, modelsRes.status, healthRes.status].some(s => s === 401 || s === 403);
    return {
        ok: false,
        endpoint: base,
        voices: [],
        models: [],
        error: authNeeded
            ? 'Speech server requires an API key.'
            : `No local speech server answered at ${base}.`,
    };
}

/**
 * Probes a loopback local image painting server (`sd-webui` or `openai-images`).
 * When `requireModels` is true (used for auto-scanning port 5011), an empty model list
 * is treated as text-only KoboldCpp rather than a configured SD painter.
 */
export async function probeLocalPainterEndpoint({
    provider = 'sd-webui',
    endpoint = '',
    apiKey = '',
    requireModels = false,
    timeoutMs = 1200,
    fetchImpl = globalThis.fetch,
} = {}) {
    const cleanProvider = provider === 'openai-images' ? 'openai-images' : 'sd-webui';
    const base = parseLoopbackUrl(endpoint, cleanProvider === 'openai-images' ? 8080 : 7860);
    if (!base) {
        return { ok: false, provider: cleanProvider, endpoint: '', models: [], error: 'Image server address must be a local loopback URL (127.0.0.1 or localhost).' };
    }
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const pathname = cleanProvider === 'openai-images' ? '/v1/models' : '/sdapi/v1/sd-models';
    const res = await fetchJsonQuiet(`${base}${pathname}`, { headers, timeoutMs, fetchImpl });
    if (!res.ok) {
        return {
            ok: false,
            provider: cleanProvider,
            endpoint: base,
            models: [],
            error: res.status === 401 || res.status === 403
                ? 'Image server requires an API key.'
                : `No local image server answered at ${base}.`,
        };
    }
    const rawList = cleanProvider === 'openai-images'
        ? (Array.isArray(res.json?.data) ? res.json.data.map(m => String(m?.id || '').trim()).filter(Boolean) : [])
        : (Array.isArray(res.json) ? res.json.map(m => String(m?.title || m?.model_name || m?.name || '').trim()).filter(Boolean) : []);
    const models = [...new Set(rawList)].slice(0, 60);
    if (requireModels && !models.length) {
        return {
            ok: false,
            provider: cleanProvider,
            endpoint: base,
            models: [],
            error: `Server at ${base} has no image model loaded.`,
        };
    }
    return { ok: true, provider: cleanProvider, endpoint: base, models, error: '' };
}

/**
 * Probes a single loopback local AI backend (`koboldcpp` or `openai-compat`).
 * Rejects any non-loopback host or out-of-range port before making a request.
 */
export async function probeLocalEndpoint({
    backend = 'koboldcpp',
    host = '127.0.0.1',
    port = 5011,
    apiKey = '',
    requireAuthChallenge = false,
    timeoutMs = 1200,
    fetchImpl = globalThis.fetch,
} = {}) {
    const cleanBackend = backend === 'openai-compat' ? 'openai-compat' : 'koboldcpp';
    const checked = validateSetupInput({ backend: cleanBackend, host, port });
    const target = checked.ok
        ? { ok: true, host: checked.value.host, port: checked.value.port }
        : { ok: false, host: String(host || '127.0.0.1').trim(), port: 0, error: checked.error };
    const reply = (fields = {}) => ({
        ok: false,
        backend: cleanBackend,
        host: target.host,
        port: target.port,
        models: [],
        activeModel: '',
        ...fields,
    });
    if (!target.ok) return reply({ error: target.error });

    const okModels = (items, pick) => {
        const models = items.map(pick).filter(Boolean).slice(0, 60);
        return reply({ ok: true, models, activeModel: models[0] || '' });
    };

    const base = `http://${formatHostForUrl(target.host)}:${target.port}`;
    const authHeaders = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    if (cleanBackend === 'koboldcpp') {
        let r;
        if (requireAuthChallenge && apiKey) {
            // Unauthenticated fingerprint first so foreign/unprotected loopback services never receive credentials.
            const initial = await fetchJsonQuiet(`${base}/api/v1/model`, { headers: {}, timeoutMs, fetchImpl });
            const initialResult = String(initial.json?.result || '').trim();
            const needsAuth = initial.status === 401 || initial.status === 403 || /^koboldcpp\/protected-model$/i.test(initialResult);
            r = needsAuth
                ? await fetchJsonQuiet(`${base}/api/v1/model`, { headers: authHeaders, timeoutMs, fetchImpl })
                : initial;
        } else {
            r = await fetchJsonQuiet(`${base}/api/v1/model`, { headers: authHeaders, timeoutMs, fetchImpl });
        }
        if (!r.ok) {
            return reply({
                error: r.status === 401 || r.status === 403
                    ? 'Authentication required by local server.'
                    : 'Not reachable on this port.',
            });
        }
        const rawResult = String(r.json?.result || '').trim();
        if (/^koboldcpp\/protected-model$/i.test(rawResult)) {
            return reply({
                reachable: true,
                authRequired: true,
                error: 'KoboldCpp is password-protected \u2014 set Models folder to where .kcpp-password is stored.',
            });
        }
        const loaded = rawResult && rawResult !== 'ReadOnly' ? rawResult : '';
        return reply({
            ok: true,
            reachable: true,
            models: loaded ? [loaded] : [],
            activeModel: loaded,
        });
    }

    const r = await fetchJsonQuiet(`${base}/v1/models`, { headers: authHeaders, timeoutMs, fetchImpl });
    if (r.ok && Array.isArray(r.json?.data)) {
        return okModels(r.json.data, m => String(m?.id || '').trim());
    }

    // Fallback for Ollama instances when /v1/models is unavailable or disabled
    if (target.port === 11434) {
        const tags = await fetchJsonQuiet(`${base}/api/tags`, { headers: authHeaders, timeoutMs, fetchImpl });
        if (tags.ok && Array.isArray(tags.json?.models)) {
            return okModels(tags.json.models, m => String(m?.name || m?.model || '').trim());
        }
    }

    return reply({
        error: r.status === 401 || r.status === 403
            ? 'Authentication required by local server.'
            : 'Not reachable on this port.',
    });
}

function checkMlxTtsFiles(cfg, existsSync = fs.existsSync) {
    const tts = cfg?.tts || {};
    const ttsMlx = {
        venvReady: Boolean(tts.python && existsSync(tts.python)),
        voiceDesignReady: Boolean(tts.root && existsSync(path.join(tts.root, 'model', 'model.safetensors'))),
        baseReady: Boolean(tts.root && existsSync(path.join(tts.root, 'base', 'model.safetensors'))),
    };
    return { ttsMlx, mlxReady: ttsMlx.venvReady && ttsMlx.voiceDesignReady && ttsMlx.baseReady };
}

function checkMfluxPainterFiles(cfg, existsSync = fs.existsSync) {
    const painter = cfg?.painter || {};
    return Boolean(
        painter.python && existsSync(painter.python)
        && ((painter.model && existsSync(painter.model))
            || (existsSync === fs.existsSync && hasAnyImageModel(painter.imageModelsDir || cfg?.imageModelsDir))),
    );
}

/**
 * Checks whether optional local TTS and Scene Painter modules are ready.
 * When `probeHttpPainterImpl` / `probeHttpTtsImpl` are supplied, actively probes HTTP endpoints;
 * otherwise validates their loopback URL configuration.
 */
export async function checkOptionalModulesReady(cfg, {
    probeHttpPainterImpl = null,
    probeHttpTtsImpl = null,
    existsSync = fs.existsSync,
    localFiles = null,
} = {}) {
    const tts = cfg?.tts || {};
    const painter = cfg?.painter || {};
    const ttsReady = tts.backend === 'none'
        ? false
        : (tts.backend === 'openai-tts'
            ? (typeof probeHttpTtsImpl === 'function'
                ? Boolean((await probeHttpTtsImpl({ endpoint: tts.endpoint, apiKey: tts.apiKey }))?.ok)
                : Boolean(parseLoopbackUrl(tts.endpoint, 8880)))
            : (localFiles ? Boolean(localFiles.mlxReady) : checkMlxTtsFiles(cfg, existsSync).mlxReady));

    let painterReady = false;
    if (painter.provider === 'sd-webui' || painter.provider === 'openai-images') {
        const unloadIncompatible = Boolean(painter.unloadLlm && cfg?.kcpp?.backend === 'openai-compat');
        painterReady = unloadIncompatible
            ? false
            : (typeof probeHttpPainterImpl === 'function'
                ? Boolean((await probeHttpPainterImpl({ provider: painter.provider, endpoint: painter.endpoint, apiKey: painter.apiKey }))?.ok)
                : Boolean(parseLoopbackUrl(painter.endpoint, painter.provider === 'sd-webui' ? 7860 : 8080)));
    } else if (painter.provider !== 'none') {
        painterReady = localFiles ? Boolean(localFiles.mfluxReady) : checkMfluxPainterFiles(cfg, existsSync);
    }

    return {
        ttsBackend: tts.backend || 'none',
        ttsReady,
        painterProvider: painter.provider || 'none',
        painterReady,
    };
}

export function serializeCurrentSetup(cfg, extra = null) {
    return {
        backend: cfg.kcpp.backend,
        host: cfg.kcpp.host,
        port: cfg.kcpp.port,
        model: cfg.kcpp.model || '',
        modelsDir: cfg.modelsDir || '',
        playerName: cfg.defaults?.playerName || 'Traveler',
        ...(extra || {}),
    };
}

export function serializeApiStatus(api) {
    return {
        enabled: Boolean(api?.enabled),
        provider: api?.provider || 'openrouter',
        protocol: api?.protocol || 'openai-chat',
        baseUrl: api?.baseUrl || '',
        hasApiKey: Boolean(api?.apiKey),
        model: api?.model || '',
        helperModel: api?.helperModel || '',
        maxContext: Number(api?.maxContext || DEFAULT_REMOTE_MAX_CONTEXT),
        storyRoute: api?.storyRoute || 'local',
        helperRoute: api?.helperRoute || 'local',
        remoteTries: api?.remoteTries || 'auto',
        privateHosts: Array.isArray(api?.privateHosts) ? [...api.privateHosts] : [],
        isPrivateEndpoint: Boolean(api?.isPrivateEndpoint),
    };
}

export function serializeTtsStatus(tts, ready, extra = null) {
    return {
        backend: tts?.backend || 'none',
        endpoint: tts?.endpoint || '',
        model: tts?.model || 'tts-1',
        defaultVoice: tts?.defaultVoice || 'alloy',
        appleModels: Boolean(tts?.appleModels),
        ready: Boolean(ready),
        ...(extra || {}),
    };
}

export function serializePainterStatus(painter, ready, extra = null) {
    return {
        provider: painter?.provider || 'none',
        endpoint: painter?.endpoint || '',
        remoteModel: painter?.remoteModel || '',
        unloadLlm: Boolean(painter?.unloadLlm),
        ready: Boolean(ready),
        ...(extra || {}),
    };
}

/** True when the relay holds an active Try, generation, paint job, model switch, or exclusive/purge work. */
export function isRelayBusy(relay) {
    const door = relay?.engine?.door;
    return (relay?.memory?.all?.().length || 0) > 0
        || (door?.active || 0) > 0
        || (door?.waiting || 0) > 0
        || Boolean(door?.holding)
        || door?.recovery?.reason === 'cleanup'
        || door?.lane === 'PURGING'
        || door?.lane === 'MEMORY_FLIGHT'
        || Boolean(relay?.engine?.busy)
        || (relay?.remoteEngine?.activeCount || 0) > 0
        || (relay?.turns?.activeCount?.() || 0) > 0
        || Boolean(relay?.painter?.busy)
        || Boolean(relay?.models?.busy);
}

/**
 * Resolves the KoboldCpp API password for a probe target from either an explicitly supplied
 * `modelsDir` (`.kcpp-password`) or the currently active server config.
 *
 * Security invariant: never forward a protected/configured `.kcpp-password` file to an
 * unrelated loopback port, even if the caller echoes `current.modelsDir` from `/api/setup/status`.
 */
export function resolveProbeApiKey({
    currentCfg = null,
    backend = 'koboldcpp',
    host = '127.0.0.1',
    port = 5011,
    modelsDir = '',
    protectedPasswordFiles = [],
    existsSync = fs.existsSync,
} = {}) {
    const curKcpp = currentCfg?.kcpp;
    const sameTarget = Boolean(
        curKcpp
        && backend === curKcpp.backend
        && sameLoopbackTarget(host, port, curKcpp.host, curKcpp.port),
    );
    const blockedPaths = new Set(
        [
            ...(Array.isArray(protectedPasswordFiles) ? protectedPasswordFiles : []),
            ...(curKcpp?.passwordFile && !sameTarget ? [curKcpp.passwordFile] : []),
        ]
            .filter(Boolean)
            .map(canonicalExistingPath),
    );
    if (backend === 'koboldcpp' && modelsDir) {
        try {
            const resolvedDir = resolveUserPath(modelsDir, { baseDir: currentCfg?.projectRoot || process.cwd() });
            const candidate = path.join(resolvedDir, '.kcpp-password');
            if (!sameTarget && blockedPaths.has(canonicalExistingPath(candidate))) {
                return '';
            }
            const pw = readRegularSecret(candidate, { existsSync });
            if (pw) return pw;
        } catch { /* ignore */ }
    }
    if (sameTarget) {
        if (curKcpp.apiKey) return curKcpp.apiKey;
        if (backend === 'koboldcpp') {
            const pw = readRegularSecret(curKcpp.passwordFile, { existsSync });
            if (pw) return pw;
        }
    }
    return '';
}

/**
 * Single source of truth for painter HTTP probe options (`requireModels` + scoped `apiKey`).
 * Ensures text-only KoboldCpp (returning `200 []` on `/sdapi/v1/sd-models`) is never reported
 * as a ready image server, and credentials are never sent to unrelated loopback ports.
 */
export function resolvePainterProbeOptions(cfg, provider, endpoint, { existsSync = fs.existsSync } = {}) {
    const cleanProvider = provider === 'openai-images' ? 'openai-images' : 'sd-webui';
    const fallbackPort = cleanProvider === 'openai-images' ? 8080 : 7860;
    const targetBase = parseLoopbackUrl(endpoint, fallbackPort);
    const kcppHost = cfg?.kcpp?.host || '127.0.0.1';
    const kcppPort = Number(cfg?.kcpp?.port || 5011);
    const targetsCurrentKcpp = Boolean(
        cleanProvider === 'sd-webui'
        && targetBase
        && isSameLoopbackEndpoint(targetBase, kcppHost, kcppPort, fallbackPort),
    );
    const targetsDefaultKcpp = Boolean(
        cleanProvider === 'sd-webui'
        && targetBase
        && isSameLoopbackEndpoint(targetBase, '127.0.0.1', 5011, fallbackPort),
    );
    const curPainterBase = cfg?.painter?.endpoint
        ? parseLoopbackUrl(cfg.painter.endpoint, cfg.painter.provider === 'openai-images' ? 8080 : 7860)
        : '';
    let apiKey = '';
    if (curPainterBase && cfg?.painter?.provider === cleanProvider && curPainterBase === targetBase && cfg?.painter?.apiKey) {
        apiKey = cfg.painter.apiKey;
    } else if (targetsCurrentKcpp && cfg?.kcpp?.backend === 'koboldcpp') {
        apiKey = resolveProbeApiKey({
            currentCfg: cfg,
            backend: 'koboldcpp',
            host: kcppHost,
            port: kcppPort,
            modelsDir: cfg.modelsDir || '',
            existsSync,
        });
    }
    return {
        requireModels: targetsCurrentKcpp || targetsDefaultKcpp,
        apiKey,
    };
}

/**
 * Scans standard loopback ports (KoboldCpp, Ollama, LM Studio, llama-server) plus the
 * currently configured endpoint in parallel.
 */
export async function detectLocalBackends({
    currentCfg = null,
    targets = LOCAL_LLM_PRESETS,
    probeAddons = undefined,
    timeoutMs = 900,
    fetchImpl = globalThis.fetch,
    existsSync = fs.existsSync,
    platform = process.platform,
    arch = process.arch,
    totalmemImpl = os.totalmem,
} = {}) {
    const queue = targets.map(t => ({ ...t }));
    const curKcpp = currentCfg?.kcpp;

    if (curKcpp?.backend !== 'none' && curKcpp?.port && isLoopbackHost(curKcpp.host || '127.0.0.1')) {
        const already = queue.some(t => t.backend === curKcpp.backend && sameLoopbackTarget(t.host, t.port, curKcpp.host || '127.0.0.1', curKcpp.port));
        if (!already) {
            queue.unshift({
                id: 'configured',
                label: curKcpp.backend === 'koboldcpp' ? 'Configured KoboldCpp' : 'Configured OpenAI-Compat',
                backend: curKcpp.backend,
                host: curKcpp.host || '127.0.0.1',
                port: curKcpp.port,
            });
        }
    }

    const probed = await Promise.all(queue.map(async (target) => {
        const isCurrent = !!(curKcpp && target.backend === curKcpp.backend && sameLoopbackTarget(target.host, target.port, curKcpp.host || '127.0.0.1', curKcpp.port));
        const apiKey = resolveProbeApiKey({
            currentCfg,
            backend: target.backend,
            host: target.host,
            port: target.port,
            modelsDir: isCurrent && target.backend === 'koboldcpp' ? (currentCfg?.modelsDir || '') : '',
            existsSync,
        });
        const res = await probeLocalEndpoint({
            backend: target.backend,
            host: target.host,
            port: target.port,
            apiKey,
            timeoutMs,
            fetchImpl,
        });
        return {
            id: target.id,
            label: target.label,
            recommended: !!target.recommended,
            isCurrent,
            ...res,
        };
    }));

    const detected = probed.filter(p => p.ok || p.reachable);

    let ggufFiles = [];
    if (currentCfg?.modelsDir) {
        try {
            ggufFiles = discoverModels(currentCfg.modelsDir)
                .filter(m => m.available)
                .map(m => m.name || m.id)
                .slice(0, 20);
        } catch { /* non-fatal */ }
    }

    const shouldProbeAddons = probeAddons !== undefined
        ? Boolean(probeAddons)
        : (targets === LOCAL_LLM_PRESETS || fetchImpl !== globalThis.fetch);
    const curTts = currentCfg?.tts || {};
    const curPainter = currentCfg?.painter || {};
    const { ttsMlx, mlxReady } = checkMlxTtsFiles(currentCfg, existsSync);
    const mfluxReady = checkMfluxPainterFiles(currentCfg, existsSync);
    const appleHelpers = hasAppleVoiceModels(curTts.root, { platform, exists: existsSync });
    const curTtsBase = parseLoopbackUrl(curTts.endpoint, 8880);
    const curPaintBase = parseLoopbackUrl(curPainter.endpoint, curPainter.provider === 'openai-images' ? 8080 : 7860);

    let detectedTts = [];
    let detectedPainters = [];
    if (shouldProbeAddons) {
        const ttsQueue = LOCAL_TTS_PRESETS.map(p => ({ ...p }));
        if (curTtsBase && !ttsQueue.some(p => parseLoopbackUrl(p.endpoint, 8880) === curTtsBase)) {
            ttsQueue.unshift({
                id: 'configured-tts',
                label: 'Configured Speech Server',
                backend: 'openai-tts',
                endpoint: curTtsBase,
                model: curTts.model || 'tts-1',
                defaultVoice: curTts.defaultVoice || 'alloy',
            });
        }
        const painterQueue = LOCAL_PAINTER_PRESETS.map(p => ({ ...p }));
        if (curPaintBase && (curPainter.provider === 'sd-webui' || curPainter.provider === 'openai-images')
            && !painterQueue.some(p => p.provider === curPainter.provider && parseLoopbackUrl(p.endpoint, p.provider === 'openai-images' ? 8080 : 7860) === curPaintBase)) {
            painterQueue.unshift({
                id: 'configured-painter',
                label: 'Configured Image Server',
                provider: curPainter.provider,
                endpoint: curPaintBase,
            });
        }
        const [ttsHits, paintHits] = await Promise.all([
            Promise.all(ttsQueue.map(async (preset) => {
                const isCur = Boolean(curTtsBase && parseLoopbackUrl(preset.endpoint, 8880) === curTtsBase);
                const probe = await probeLocalTtsEndpoint({ endpoint: preset.endpoint, apiKey: isCur ? curTts.apiKey : '', timeoutMs, fetchImpl });
                return probe.ok ? { ...preset, ...probe } : null;
            })),
            Promise.all(painterQueue.map(async (preset) => {
                const probeOpts = resolvePainterProbeOptions(currentCfg, preset.provider, preset.endpoint, { existsSync });
                const probe = await probeLocalPainterEndpoint({
                    provider: preset.provider,
                    endpoint: preset.endpoint,
                    apiKey: probeOpts.apiKey,
                    requireModels: probeOpts.requireModels || preset.id === 'koboldcpp-sd',
                    timeoutMs,
                    fetchImpl,
                });
                return probe.ok ? { ...preset, ...probe } : null;
            })),
        ]);
        detectedTts = ttsHits.filter(Boolean);
        detectedPainters = paintHits.filter(Boolean);
    }

    const optional = await checkOptionalModulesReady(currentCfg, {
        existsSync,
        localFiles: { mlxReady, mfluxReady },
        ...(shouldProbeAddons ? {
            probeHttpTtsImpl: async () => ({ ok: Boolean(curTtsBase && detectedTts.some(h => h.endpoint === curTtsBase)) }),
            probeHttpPainterImpl: async () => ({ ok: Boolean(curPaintBase && detectedPainters.some(h => h.provider === curPainter.provider && h.endpoint === curPaintBase)) }),
        } : {}),
    });

    // Coarse hardware summary for model recommendations only (no hostnames, users, or paths).
    const totalBytes = Number(totalmemImpl());
    const totalMemoryGB = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.round(totalBytes / 1024 ** 3) : null;
    const hardware = { platform: String(platform || ''), arch: String(arch || ''), totalMemoryGB };

    return {
        detected,
        presets: LOCAL_LLM_PRESETS,
        hardware,
        recommendations: recommendModelsForMemory(totalMemoryGB, {
            backend: curKcpp?.backend || 'koboldcpp',
            platform: hardware.platform,
            arch: hardware.arch,
        }),
        current: currentCfg ? serializeCurrentSetup(currentCfg, {
            configExists: Boolean(currentCfg.configPath && existsSync(currentCfg.configPath)),
            canPersist: Boolean(currentCfg.configPath),
            connected: currentCfg.kcpp.backend === 'none'
                ? Boolean(currentCfg.api?.enabled && currentCfg.api?.baseUrl && currentCfg.api?.model)
                : detected.some(d => d.isCurrent && d.ok),
        }) : null,
        api: currentCfg?.api ? serializeApiStatus(currentCfg.api) : null,
        localFiles: {
            kcppBinaryFound: Boolean(
                currentCfg?.kcpp?.binary
                || (currentCfg?.modelsDir
                    && currentCfg?.kcpp?.allowModelsDirBinaryScan !== false
                    && findKoboldBinary({ modelsDir: currentCfg.modelsDir, platform, existsSync })),
            ),
            ggufCount: ggufFiles.length,
            ggufNames: ggufFiles,
        },
        optional,
        tts: serializeTtsStatus(curTts, optional.ttsReady, {
            appleHelpers,
            mlx: ttsMlx,
            presets: LOCAL_TTS_PRESETS,
            detected: detectedTts,
        }),
        painter: serializePainterStatus(curPainter, optional.painterReady, {
            mfluxReady,
            presets: LOCAL_PAINTER_PRESETS,
            detected: detectedPainters,
        }),
        gate: {
            enabled: Boolean(currentCfg?.gate?.enabled),
            port: Number(currentCfg?.gate?.port || 8001),
            tailscaleServe: Boolean(currentCfg?.gate?.tailscaleServe),
        },
    };
}
