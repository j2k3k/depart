/**
 * Local AI Auto-Detection & First-Run Setup helpers (macOS, Windows, Linux).
 *
 * Shared single source of truth used by both `bin/depart.mjs` (CLI `init`/`doctor`)
 * and the in-browser Setup Wizard routes (`/api/setup/*`).
 *
 * Security invariants:
 *  - Strictly loopback-only (`127.0.0.1`, `localhost`, `::1`); non-loopback hosts are rejected.
 *  - Atomic `0o600` config updates preserve unrelated sections (`gate`, `tts`, `painter`, etc.).
 *  - Never echoes API keys, password files, or raw filesystem internals to the browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_LLM_PRESETS, recommendModelsForMemory } from '../shared/lib/recommended-models.js';
import {
    DEFAULT_REMOTE_MAX_CONTEXT,
    REMOTE_PROTOCOLS,
    REMOTE_ROUTES,
    REMOTE_TRIES_MODES,
    clampRemoteMaxContext,
    getRemoteProvider,
    isKnownRemoteProvider,
} from '../shared/lib/remote-providers.js';
import { normalizePrivateHosts, parseRemoteApiBaseUrl } from './security/remote-url.mjs';
import { defaultPainterUnloadLlm, formatHostForUrl, isSameLoopbackEndpoint } from '../shared/lib/loopback.js';
import { buildStarterConfig } from './config.mjs';
import { findKoboldBinary, isLoopbackHost, parseLoopbackUrl, resolveUserPath } from './platform.mjs';
import { sameLoopbackTarget } from './security/boundary.mjs';

export { formatHostForUrl };
import {
    atomicWriteFileSync,
    canonicalExistingPath,
    fetchJsonQuiet,
    readJsonObjectSync,
    readRegularSecret,
} from './util.mjs';
import { discoverModels } from './relay/models.mjs';
import { hasAnyImageModel } from './relay/image_models.mjs';
import { hasAppleVoiceModels } from './relay/voice/apple.mjs';

export { LOCAL_LLM_PRESETS };

export const LOCAL_TTS_PRESETS = Object.freeze([
    Object.freeze({ id: 'kokoro', label: 'Kokoro-FastAPI', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', defaultVoice: 'af_heart', recommended: true }),
    Object.freeze({ id: 'openedai-speech', label: 'OpenedAI-Speech / Piper', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8002', model: 'tts-1', defaultVoice: 'alloy' }),
    Object.freeze({ id: 'speaches', label: 'Speaches / Local OpenAI TTS', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8004', model: 'tts-1', defaultVoice: 'alloy' }),
]);

export const LOCAL_PAINTER_PRESETS = Object.freeze([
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
    const cl = Number(res.headers?.get?.('content-length') || 0);
    if (cl > MAX_VOICE_PREVIEW_BYTES) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        return { ok: false, status: 502, error: 'Voice preview exceeded size limit.' };
    }
    let bytes;
    try {
        if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const chunks = [];
            let total = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
                    total += chunk.length;
                    if (total > MAX_VOICE_PREVIEW_BYTES) {
                        try { await reader.cancel(); } catch { /* ignore */ }
                        return { ok: false, status: 502, error: 'Voice preview exceeded size limit.' };
                    }
                    chunks.push(chunk);
                }
            } catch (readErr) {
                try { await reader.cancel(); } catch { /* ignore */ }
                throw readErr;
            } finally {
                try { reader.releaseLock?.(); } catch { /* ignore */ }
            }
            bytes = Buffer.concat(chunks, total);
        } else {
            bytes = Buffer.from(await res.arrayBuffer());
            if (bytes.length > MAX_VOICE_PREVIEW_BYTES) {
                return { ok: false, status: 502, error: 'Voice preview exceeded size limit.' };
            }
        }
    } catch {
        return { ok: false, status: 502, error: 'Voice preview timed out or was interrupted.' };
    }
    const contentType = detectPreviewAudioMime(bytes);
    if (!contentType) {
        return { ok: false, status: 502, error: 'Local speech server did not return valid audio.' };
    }
    return { ok: true, status: 200, contentType, bytes };
}

const KOKORO_DEFAULT_VOICE_MAP = Object.freeze({
    female: 'af_heart',
    male: 'am_adam',
    britishFemale: 'bf_emma',
    britishMale: 'bm_george',
    deepMale: 'am_onyx',
});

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

function stripCtrl(value, maxLen = 256) {
    let out = '';
    for (const ch of String(value ?? '')) {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code === 0x7f) continue;
        out += ch;
        if (out.length >= maxLen) break;
    }
    return out.trim();
}

function validateLoopbackTarget(host, port) {
    const cleanHost = String(host || '127.0.0.1').trim();
    if (!isLoopbackHost(cleanHost)) {
        return { ok: false, host: cleanHost, port: 0, error: 'Host must be a local loopback address (127.0.0.1, localhost, or ::1).' };
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return { ok: false, host: cleanHost, port: 0, error: 'Port must be an integer between 1 and 65535.' };
    }
    return { ok: true, host: cleanHost, port: portNum };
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
    const target = validateLoopbackTarget(host, port);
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
                error: 'KoboldCpp is password-protected — set Models folder to where .kcpp-password is stored.',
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

function checkLocalAddonFiles(cfg, existsSync = fs.existsSync) {
    const tts = cfg?.tts || {};
    const painter = cfg?.painter || {};
    const ttsMlx = {
        venvReady: Boolean(tts.python && existsSync(tts.python)),
        voiceDesignReady: Boolean(tts.root && existsSync(path.join(tts.root, 'model', 'model.safetensors'))),
        baseReady: Boolean(tts.root && existsSync(path.join(tts.root, 'base', 'model.safetensors'))),
    };
    const mfluxReady = Boolean(
        painter.python && existsSync(painter.python)
        && ((painter.model && existsSync(painter.model))
            || (existsSync === fs.existsSync && hasAnyImageModel(painter.imageModelsDir || cfg?.imageModelsDir))),
    );
    return {
        ttsMlx,
        mlxReady: ttsMlx.venvReady && ttsMlx.voiceDesignReady && ttsMlx.baseReady,
        mfluxReady,
    };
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
} = {}) {
    const tts = cfg?.tts || {};
    const painter = cfg?.painter || {};
    const { mlxReady, mfluxReady } = checkLocalAddonFiles(cfg, existsSync);
    const ttsReady = tts.backend === 'none'
        ? false
        : (tts.backend === 'openai-tts'
            ? (typeof probeHttpTtsImpl === 'function'
                ? Boolean((await probeHttpTtsImpl({ endpoint: tts.endpoint, apiKey: tts.apiKey }))?.ok)
                : Boolean(parseLoopbackUrl(tts.endpoint, 8880)))
            : mlxReady);

    let painterReady = false;
    if (painter.provider === 'sd-webui' || painter.provider === 'openai-images') {
        const unloadIncompatible = Boolean(painter.unloadLlm && cfg?.kcpp?.backend === 'openai-compat');
        painterReady = unloadIncompatible
            ? false
            : (typeof probeHttpPainterImpl === 'function'
                ? Boolean((await probeHttpPainterImpl({ provider: painter.provider, endpoint: painter.endpoint, apiKey: painter.apiKey }))?.ok)
                : Boolean(parseLoopbackUrl(painter.endpoint, painter.provider === 'sd-webui' ? 7860 : 8080)));
    } else if (painter.provider !== 'none') {
        painterReady = mfluxReady;
    }

    return {
        ttsBackend: tts.backend || 'none',
        ttsReady,
        painterProvider: painter.provider || 'none',
        painterReady,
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
 * Fail-closed add-on transition helper (mirroring `computeSetupTransition`).
 * Keeps a stored `apiKey` ONLY when the previous effective HTTP provider matches AND its
 * canonical non-empty loopback endpoint strictly equals the new canonical endpoint.
 */
export function computeAddonTransition(currentCfg = null, patch = {}) {
    if (patch.kind === 'tts') {
        const cur = currentCfg?.tts || {};
        const prevBackend = String(cur.backend || 'none').trim().toLowerCase();
        const prevEndpoint = prevBackend === 'openai-tts' ? parseLoopbackUrl(cur.endpoint, 8880) : '';
        const nextEndpoint = patch.backend === 'openai-tts' ? parseLoopbackUrl(patch.endpoint, 8880) : '';
        const sameTarget = Boolean(patch.backend === 'openai-tts' && prevBackend === 'openai-tts' && prevEndpoint && prevEndpoint === nextEndpoint);
        return { targetChanged: !sameTarget, clearSecrets: !sameTarget, prevEndpoint, nextEndpoint };
    }
    const cur = currentCfg?.painter || {};
    const prevProv = String(cur.provider || 'none').trim().toLowerCase();
    const isPrevHttp = prevProv === 'sd-webui' || prevProv === 'openai-images';
    const isNextHttp = patch.provider === 'sd-webui' || patch.provider === 'openai-images';
    const prevFallback = prevProv === 'openai-images' ? 8080 : 7860;
    const nextFallback = patch.provider === 'openai-images' ? 8080 : 7860;
    const prevEndpoint = isPrevHttp ? parseLoopbackUrl(cur.endpoint, prevFallback) : '';
    const nextEndpoint = isNextHttp ? parseLoopbackUrl(patch.endpoint, nextFallback) : '';
    const sameTarget = Boolean(isNextHttp && prevProv === patch.provider && prevEndpoint && prevEndpoint === nextEndpoint);
    return { targetChanged: !sameTarget, clearSecrets: !sameTarget, prevEndpoint, nextEndpoint };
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
    const { ttsMlx, mfluxReady } = checkLocalAddonFiles(currentCfg, existsSync);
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
        current: currentCfg ? {
            backend: currentCfg.kcpp.backend,
            host: currentCfg.kcpp.host,
            port: currentCfg.kcpp.port,
            model: currentCfg.kcpp.model || '',
            modelsDir: currentCfg.modelsDir || '',
            playerName: currentCfg.defaults?.playerName || 'Traveler',
            configExists: Boolean(currentCfg.configPath && existsSync(currentCfg.configPath)),
            canPersist: Boolean(currentCfg.configPath),
            connected: currentCfg.kcpp.backend === 'none'
                ? Boolean(currentCfg.api?.enabled && currentCfg.api?.baseUrl && currentCfg.api?.model)
                : detected.some(d => d.isCurrent && d.ok),
        } : null,
        api: currentCfg?.api ? {
            enabled: Boolean(currentCfg.api.enabled),
            provider: currentCfg.api.provider || 'openrouter',
            protocol: currentCfg.api.protocol || 'openai-chat',
            baseUrl: currentCfg.api.baseUrl || '',
            hasApiKey: Boolean(currentCfg.api.apiKey),
            model: currentCfg.api.model || '',
            helperModel: currentCfg.api.helperModel || '',
            maxContext: Number(currentCfg.api.maxContext || DEFAULT_REMOTE_MAX_CONTEXT),
            storyRoute: currentCfg.api.storyRoute || 'local',
            helperRoute: currentCfg.api.helperRoute || 'local',
            remoteTries: currentCfg.api.remoteTries || 'auto',
            privateHosts: Array.isArray(currentCfg.api.privateHosts) ? [...currentCfg.api.privateHosts] : [],
            isPrivateEndpoint: Boolean(currentCfg.api.isPrivateEndpoint),
        } : null,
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
        tts: {
            backend: curTts.backend || 'none',
            endpoint: curTts.endpoint || '',
            model: curTts.model || 'tts-1',
            defaultVoice: curTts.defaultVoice || 'alloy',
            appleModels: Boolean(curTts.appleModels),
            appleHelpers,
            ready: optional.ttsReady,
            mlx: ttsMlx,
            presets: LOCAL_TTS_PRESETS,
            detected: detectedTts,
        },
        painter: {
            provider: curPainter.provider || 'none',
            endpoint: curPainter.endpoint || '',
            remoteModel: curPainter.remoteModel || '',
            unloadLlm: Boolean(curPainter.unloadLlm),
            ready: optional.painterReady,
            mfluxReady,
            presets: LOCAL_PAINTER_PRESETS,
            detected: detectedPainters,
        },
        gate: {
            enabled: Boolean(currentCfg?.gate?.enabled),
            port: Number(currentCfg?.gate?.port || 8001),
            tailscaleServe: Boolean(currentCfg?.gate?.tailscaleServe),
        },
    };
}

/**
 * Validates and normalizes a setup update payload from the browser or CLI.
 */
export function validateSetupInput(raw = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'Invalid setup payload.' };
    }
    const backend = String(raw.backend || '').trim().toLowerCase();
    if (backend !== 'koboldcpp' && backend !== 'openai-compat' && backend !== 'none') {
        return { ok: false, error: 'Backend must be "koboldcpp", "openai-compat", or "none".' };
    }
    let host = '127.0.0.1';
    let port = 5011;
    if (backend !== 'none') {
        const target = validateLoopbackTarget(raw.host, raw.port);
        if (!target.ok) return { ok: false, error: target.error };
        host = target.host;
        port = target.port;
    }

    const value = {
        backend,
        host,
        port,
        model: raw.model !== undefined ? stripCtrl(raw.model, 256) : undefined,
        modelsDir: raw.modelsDir !== undefined ? stripCtrl(raw.modelsDir, 512) : undefined,
        playerName: raw.playerName !== undefined ? stripCtrl(raw.playerName, 64) : undefined,
    };
    return { ok: true, value };
}

/**
 * Computes security and secret-clearing transition flags when probing or applying a setup patch.
 * Single source of truth ensuring secrets (including custom external passwordFile paths) never
 * leak across backend changes or to untrusted loopback ports.
 */
export function computeSetupTransition({
    currentCfg = null,
    startupKcpp = null,
    patch = {},
    projectRoot = process.cwd(),
} = {}) {
    const prevKcpp = currentCfg?.kcpp || null;
    const sameAsCurrentTarget = Boolean(
        prevKcpp
        && patch.backend === prevKcpp.backend
        && sameLoopbackTarget(patch.host, patch.port, prevKcpp.host, prevKcpp.port),
    );
    const sameAsCurrentKcpp = patch.backend === 'koboldcpp' && sameAsCurrentTarget;
    const sameAsStartupKcpp = Boolean(
        startupKcpp
        && patch.backend === 'koboldcpp'
        && startupKcpp.backend === 'koboldcpp'
        && sameLoopbackTarget(patch.host, patch.port, startupKcpp.host, startupKcpp.port),
    );
    const trustedKcppTarget = sameAsCurrentKcpp || sameAsStartupKcpp;
    const clearSecrets = patch.backend !== 'koboldcpp' || !trustedKcppTarget;

    const baseDir = currentCfg?.projectRoot || projectRoot;
    const candidateModelsDir = patch.modelsDir
        ? resolveUserPath(patch.modelsDir, { baseDir })
        : (currentCfg?.modelsDir || '');
    const modelsDirChanged = Boolean(
        patch.modelsDir
        && canonicalExistingPath(candidateModelsDir) !== canonicalExistingPath(currentCfg?.modelsDir || ''),
    );

    const protectedPasswordFiles = [];
    const seenProtected = new Set();
    const pushProtected = (filePath) => {
        if (!filePath) return;
        const canon = canonicalExistingPath(filePath);
        if (seenProtected.has(canon)) return;
        seenProtected.add(canon);
        protectedPasswordFiles.push(filePath);
    };
    if (!sameAsCurrentTarget) pushProtected(prevKcpp?.passwordFile);
    if (!sameAsStartupKcpp) pushProtected(startupKcpp?.passwordFile);

    const protectedAdminPaths = new Set(
        [
            ...(!sameAsCurrentTarget && prevKcpp?.adminPasswordFile ? [prevKcpp.adminPasswordFile] : []),
            ...(!sameAsStartupKcpp && startupKcpp?.adminPasswordFile ? [startupKcpp.adminPasswordFile] : []),
        ].map(canonicalExistingPath),
    );
    const candidatePwPath = candidateModelsDir
        ? canonicalExistingPath(path.join(candidateModelsDir, '.kcpp-password'))
        : '';
    const candidateAdminPwPath = candidateModelsDir
        ? canonicalExistingPath(path.join(candidateModelsDir, '.kcpp-admin-password'))
        : '';
    const matchesProtectedModelsDir = Boolean(
        candidateModelsDir
        && (
            (!sameAsCurrentTarget && currentCfg?.modelsDir && canonicalExistingPath(candidateModelsDir) === canonicalExistingPath(currentCfg.modelsDir))
            || (!sameAsStartupKcpp && startupKcpp?.modelsDir && canonicalExistingPath(candidateModelsDir) === canonicalExistingPath(startupKcpp.modelsDir))
        ),
    );
    const inheritsProtectedSecret = Boolean(
        (candidatePwPath && seenProtected.has(candidatePwPath))
        || (candidateAdminPwPath && protectedAdminPaths.has(candidateAdminPwPath))
        || matchesProtectedModelsDir,
    );
    const useFreshModelsDirSecrets = Boolean(
        patch.backend === 'koboldcpp'
        && !trustedKcppTarget
        && patch.modelsDir
        && modelsDirChanged
        && !inheritsProtectedSecret,
    );

    return {
        sameAsCurrentTarget,
        sameAsCurrentKcpp,
        sameAsStartupKcpp,
        trustedKcppTarget,
        candidateModelsDir,
        modelsDirChanged,
        clearSecrets,
        useFreshModelsDirSecrets,
        protectedPasswordFiles,
    };
}

/**
 * Builds the patched config object without touching disk (used both for transactional
 * validation in `/api/setup/apply` and for atomic disk persistence in `writeSetupConfig`).
 */
export function buildPatchedSetupConfig(configPath, patch, {
    platform = process.platform,
    fromHttp = false,
    resolvedBinary = '',
    clearSecrets = undefined,
    useFreshModelsDirSecrets = false,
    modelsDirChanged = undefined,
} = {}) {
    const base = (configPath && fs.existsSync(configPath))
        ? readJsonObjectSync(configPath, { throwOnParseError: true })
        : buildStarterConfig({ platform });

    const next = structuredClone(base);
    const prevKcpp = base.kcpp && typeof base.kcpp === 'object' && !Array.isArray(base.kcpp) ? base.kcpp : {};
    const prevBackend = String(prevKcpp.backend || 'koboldcpp').trim().toLowerCase();
    const prevHost = String(prevKcpp.host || '127.0.0.1').trim();
    const prevPort = Number(prevKcpp.port ?? 5011);
    const switchedAwayFromPrevKcpp = fromHttp && (
        patch.backend !== 'koboldcpp'
        || prevBackend !== 'koboldcpp'
        || !sameLoopbackTarget(patch.host, patch.port, prevHost, prevPort)
    );
    const shouldClearSecrets = clearSecrets !== undefined ? Boolean(clearSecrets) : switchedAwayFromPrevKcpp;

    next.kcpp = next.kcpp && typeof next.kcpp === 'object' && !Array.isArray(next.kcpp) ? next.kcpp : {};
    next.kcpp.backend = patch.backend;
    next.kcpp.host = patch.host;
    next.kcpp.port = patch.port;
    if (patch.model !== undefined) {
        next.kcpp.model = patch.backend === 'openai-compat' ? patch.model : '';
    }
    if (shouldClearSecrets) {
        if (useFreshModelsDirSecrets) {
            delete next.kcpp.apiKey;
            delete next.kcpp.passwordFile;
            delete next.kcpp.adminPasswordFile;
        } else {
            next.kcpp.apiKey = '';
            next.kcpp.passwordFile = '';
            next.kcpp.adminPasswordFile = '';
        }
    } else if (patch.backend === 'koboldcpp' && prevBackend !== 'koboldcpp') {
        if (next.kcpp.apiKey === '') delete next.kcpp.apiKey;
        if (next.kcpp.passwordFile === '') delete next.kcpp.passwordFile;
        if (next.kcpp.adminPasswordFile === '') delete next.kcpp.adminPasswordFile;
    }
    // Reconcile painter.unloadLlm when switching away from KoboldCpp so HTTP painting doesn't 503.
    if (patch.backend !== 'koboldcpp' && next.painter && typeof next.painter === 'object' && !Array.isArray(next.painter)) {
        const pProv = String(next.painter.provider || '').trim().toLowerCase();
        if (pProv === 'sd-webui' || pProv === 'openai-images') {
            next.painter.unloadLlm = false;
        }
    }
    if (patch.modelsDir !== undefined && patch.modelsDir !== '') {
        const baseDir = configPath ? path.dirname(configPath) : process.cwd();
        const prevModelsRaw = String(base.modelsDir || './models').trim();
        const didModelsDirChange = modelsDirChanged !== undefined
            ? Boolean(modelsDirChanged)
            : canonicalExistingPath(resolveUserPath(patch.modelsDir, { baseDir }))
                !== canonicalExistingPath(resolveUserPath(prevModelsRaw, { baseDir }));
        if (didModelsDirChange) {
            next.modelsDir = patch.modelsDir;
            if (fromHttp) {
                // Never let an HTTP setup change redirect KoboldCpp binary auto-discovery to an untrusted folder.
                if (!next.kcpp.binary && resolvedBinary) {
                    next.kcpp.binary = resolvedBinary;
                }
                next.kcpp.allowModelsDirBinaryScan = false;
            }
        }
    }
    if (patch.playerName !== undefined && patch.playerName !== '') {
        next.defaults = next.defaults && typeof next.defaults === 'object' && !Array.isArray(next.defaults) ? next.defaults : {};
        next.defaults.playerName = patch.playerName;
    }
    return next;
}

/**
 * Atomically patches `config.local.json` (creating from OS starter defaults if absent)
 * while preserving every unrelated user setting (`gate`, `tts`, `painter`, `profiles`, etc.).
 */
export function writeSetupConfig(configPath, patch, {
    platform = process.platform,
    fromHttp = false,
    resolvedBinary = '',
    clearSecrets = undefined,
    useFreshModelsDirSecrets = false,
} = {}) {
    if (!configPath) throw new Error('No writable config path configured.');
    const next = buildPatchedSetupConfig(configPath, patch, {
        platform,
        fromHttp,
        resolvedBinary,
        clearSecrets,
        useFreshModelsDirSecrets,
    });
    atomicWriteFileSync(configPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    return next;
}

/**
 * Validates and normalizes an optional add-on (`tts` or `painter`) setup payload.
 * Strictly enforces loopback-only endpoints for HTTP speech and image providers.
 */
export function validateAddonSetupInput(raw = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'Invalid add-on payload.' };
    }
    const kind = String(raw.kind || '').trim().toLowerCase();
    if (kind === 'tts') {
        const backend = String(raw.backend || 'none').trim().toLowerCase();
        if (!['none', 'mlx', 'openai-tts'].includes(backend)) {
            return { ok: false, error: 'Speech backend must be "openai-tts", "mlx", or "none".' };
        }
        let endpoint = '';
        if (backend === 'openai-tts') {
            endpoint = parseLoopbackUrl(stripCtrl(raw.endpoint || '', 256), 8880);
            if (!endpoint) {
                return { ok: false, error: 'Speech server URL must be a local loopback address (e.g. http://127.0.0.1:8880).' };
            }
        }
        const model = stripCtrl(raw.model ?? '', 128);
        const defaultVoice = stripCtrl(raw.defaultVoice ?? '', 64);
        const appleModels = raw.appleModels !== undefined ? Boolean(raw.appleModels) : undefined;
        return {
            ok: true,
            value: {
                kind: 'tts',
                backend,
                endpoint,
                model,
                defaultVoice,
                ...(appleModels !== undefined ? { appleModels } : {}),
            },
        };
    }
    if (kind === 'painter') {
        const provider = String(raw.provider || 'none').trim().toLowerCase();
        if (!['none', 'mflux', 'sd-webui', 'openai-images'].includes(provider)) {
            return { ok: false, error: 'Image provider must be "sd-webui", "openai-images", "mflux", or "none".' };
        }
        let endpoint = '';
        if (provider === 'sd-webui' || provider === 'openai-images') {
            endpoint = parseLoopbackUrl(stripCtrl(raw.endpoint || '', 256), provider === 'openai-images' ? 8080 : 7860);
            if (!endpoint) {
                return { ok: false, error: 'Image server URL must be a local loopback address (e.g. http://127.0.0.1:7860).' };
            }
        }
        const remoteModel = stripCtrl(raw.remoteModel ?? '', 128);
        const unloadLlm = raw.unloadLlm !== undefined ? Boolean(raw.unloadLlm) : undefined;
        return { ok: true, value: { kind: 'painter', provider, endpoint, remoteModel, unloadLlm } };
    }
    return { ok: false, error: 'Add-on kind must be "tts" or "painter".' };
}

/**
 * Builds a patched config object for an optional add-on (`tts` or `painter`)
 * without touching `kcpp`, `gate`, `defaults`, or any secrets in other sections.
 */
export function buildPatchedAddonConfig(configPath, patch, { platform = process.platform } = {}) {
    const base = (configPath && fs.existsSync(configPath))
        ? readJsonObjectSync(configPath, { throwOnParseError: true })
        : buildStarterConfig({ platform });
    const next = structuredClone(base);
    const transition = computeAddonTransition(base, patch);
    if (patch.kind === 'tts') {
        const cur = next.tts && typeof next.tts === 'object' && !Array.isArray(next.tts) ? next.tts : {};
        next.tts = { ...cur, backend: patch.backend };
        if (transition.clearSecrets) delete next.tts.apiKey;
        if (patch.appleModels !== undefined) {
            if (patch.appleModels) next.tts.appleModels = true;
            else delete next.tts.appleModels;
        }
        if (patch.backend === 'openai-tts') {
            const isKokoro = /kokoro/i.test(patch.model || '') || /:8880\b/.test(patch.endpoint || '');
            next.tts.endpoint = patch.endpoint;
            next.tts.model = patch.model || (isKokoro ? 'kokoro' : 'tts-1');
            next.tts.defaultVoice = patch.defaultVoice || (isKokoro ? 'af_heart' : 'alloy');
            if (isKokoro && (!next.tts.voiceMap || !Object.keys(next.tts.voiceMap).length)) {
                next.tts.voiceMap = { ...KOKORO_DEFAULT_VOICE_MAP };
            }
        } else {
            delete next.tts.endpoint;
        }
    } else if (patch.kind === 'painter') {
        const cur = next.painter && typeof next.painter === 'object' && !Array.isArray(next.painter) ? next.painter : {};
        next.painter = { ...cur, provider: patch.provider };
        if (transition.clearSecrets) delete next.painter.apiKey;
        if (patch.provider === 'sd-webui' || patch.provider === 'openai-images') {
            next.painter.endpoint = patch.endpoint;
            if (patch.remoteModel !== undefined) next.painter.remoteModel = patch.remoteModel;
            if (patch.unloadLlm !== undefined) {
                next.painter.unloadLlm = patch.unloadLlm;
            } else if (next.painter.unloadLlm === undefined || transition.targetChanged) {
                next.painter.unloadLlm = defaultPainterUnloadLlm({
                    provider: patch.provider,
                    endpoint: patch.endpoint,
                    llmBackend: String(next.kcpp?.backend || 'koboldcpp').trim().toLowerCase(),
                    kcppHost: String(next.kcpp?.host || '127.0.0.1').trim(),
                    kcppPort: Number(next.kcpp?.port || 5011),
                });
            }
        } else {
            delete next.painter.endpoint;
            if (patch.provider === 'mflux') {
                next.painter.unloadLlm = String(next.kcpp?.backend || 'koboldcpp').trim().toLowerCase() === 'koboldcpp';
            }
        }
    }
    return next;
}

/**
 * Validates a Remote LLM API setup/probe payload.
 * Never accepts `privateHosts` over HTTP (config/env-only allowlist).
 */
export function validateRemoteApiInput(raw = {}, { currentCfg = null, privateHosts = null, forProbe = false } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'Invalid Remote API payload.' };
    }
    const enabled = forProbe ? true : Boolean(raw.enabled);
    const rawProvider = stripCtrl(raw.provider ?? currentCfg?.api?.provider ?? 'openrouter', 48).toLowerCase();
    const provider = isKnownRemoteProvider(rawProvider) ? rawProvider : 'custom';
    const preset = getRemoteProvider(provider);
    const rawProtocol = stripCtrl(raw.protocol ?? preset.protocol ?? 'openai-chat', 32).toLowerCase();
    if (!REMOTE_PROTOCOLS.includes(rawProtocol)) {
        return { ok: false, error: 'Protocol must be "openai-chat" or "anthropic".' };
    }
    const effectivePrivateHosts = Array.isArray(privateHosts)
        ? privateHosts
        : (Array.isArray(currentCfg?.api?.privateHosts) ? currentCfg.api.privateHosts : []);

    const rawKeyInput = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
    if (rawKeyInput && !/^[\x21-\x7e]+$/.test(rawKeyInput)) {
        return { ok: false, code: 'invalid_api_key', error: 'API key contains invalid characters, spaces, or non-ASCII quotes.' };
    }
    const rawKey = rawKeyInput.slice(0, 512);
    const apiKeyProvided = rawKey.length > 0;
    const clearApiKey = !apiKeyProvided && raw.clearApiKey === true;
    const model = stripCtrl(raw.model ?? '', 200);
    const helperModel = stripCtrl(raw.helperModel ?? '', 200);
    const maxContext = clampRemoteMaxContext(
        raw.maxContext ?? currentCfg?.api?.maxContext ?? DEFAULT_REMOTE_MAX_CONTEXT,
        DEFAULT_REMOTE_MAX_CONTEXT,
    );
    const disableLocal = raw.disableLocal === true;
    const playerName = raw.playerName !== undefined ? stripCtrl(raw.playerName, 64) : undefined;
    const rawStoryRoute = stripCtrl(raw.storyRoute ?? (disableLocal ? 'api' : (currentCfg?.api?.storyRoute || 'api')), 16).toLowerCase();
    const rawHelperRoute = stripCtrl(raw.helperRoute ?? (disableLocal ? 'api' : (currentCfg?.api?.helperRoute || 'local')), 16).toLowerCase();
    const rawRemoteTries = stripCtrl(raw.remoteTries ?? (currentCfg?.api?.remoteTries || 'auto'), 16).toLowerCase();

    if (!REMOTE_ROUTES.includes(rawStoryRoute) || !REMOTE_ROUTES.includes(rawHelperRoute)) {
        return { ok: false, error: 'Routes must be "local" or "api".' };
    }
    if (!REMOTE_TRIES_MODES.includes(rawRemoteTries)) {
        return { ok: false, error: 'remoteTries must be "auto", "allow", or "block".' };
    }

    if (!enabled) {
        return {
            ok: true,
            value: {
                enabled: false,
                provider,
                protocol: rawProtocol,
                baseUrl: '',
                isPrivateEndpoint: false,
                apiKey: '',
                apiKeyProvided: false,
                clearApiKey,
                model,
                helperModel,
                maxContext,
                storyRoute: 'local',
                helperRoute: 'local',
                remoteTries: rawRemoteTries,
                disableLocal: false,
                playerName,
            },
        };
    }

    const rawBaseUrl = stripCtrl(raw.baseUrl ?? preset.baseUrl ?? '', 512);
    const parsedUrl = parseRemoteApiBaseUrl(rawBaseUrl, { privateHosts: effectivePrivateHosts });
    if (!parsedUrl.ok) {
        return {
            ok: false,
            error: parsedUrl.error,
            code: parsedUrl.code,
            ...(parsedUrl.suggestedHostPort ? { suggestedHostPort: parsedUrl.suggestedHostPort } : {}),
        };
    }

    const prevEnabled = Boolean(currentCfg?.api?.enabled);
    const prevBase = currentCfg?.api?.baseUrl || '';
    const prevProto = currentCfg?.api?.protocol || 'openai-chat';
    const sameTarget = Boolean(prevEnabled && prevBase && prevBase === parsedUrl.baseUrl && prevProto === rawProtocol);
    const hasUsableKey = apiKeyProvided || (sameTarget && !clearApiKey && Boolean(currentCfg?.api?.apiKey));

    if (!parsedUrl.isPrivateEndpoint && !hasUsableKey) {
        return {
            ok: false,
            code: 'api_key_required',
            error: 'An API key is required for external HTTPS API providers.',
        };
    }

    return {
        ok: true,
        value: {
            enabled: true,
            provider,
            protocol: rawProtocol,
            baseUrl: parsedUrl.baseUrl,
            isPrivateEndpoint: parsedUrl.isPrivateEndpoint,
            apiKey: rawKey,
            apiKeyProvided,
            clearApiKey,
            model,
            helperModel,
            maxContext,
            storyRoute: disableLocal ? 'api' : rawStoryRoute,
            helperRoute: disableLocal ? 'api' : rawHelperRoute,
            remoteTries: rawRemoteTries,
            disableLocal,
            playerName,
        },
    };
}

/**
 * Fail-closed credential transition helper for Remote API setup.
 * Saved keys are ONLY reused when canonical `baseUrl` AND `protocol` strictly match.
 */
export function computeApiTransition({ currentCfg = null, startupApi = null, patch = {} } = {}) {
    const prevEnabled = Boolean(currentCfg?.api?.enabled);
    const prevBase = String(currentCfg?.api?.baseUrl || '').trim();
    const prevProto = String(currentCfg?.api?.protocol || 'openai-chat').trim().toLowerCase();
    const nextBase = String(patch.baseUrl || '').trim();
    const nextProto = String(patch.protocol || 'openai-chat').trim().toLowerCase();
    const sameTarget = Boolean(patch.enabled && prevEnabled && prevBase && prevBase === nextBase && prevProto === nextProto);
    const startupBase = String(startupApi?.baseUrl || '').trim();
    const startupProto = String(startupApi?.protocol || 'openai-chat').trim().toLowerCase();
    const sameAsStartup = Boolean(patch.enabled && startupBase && startupBase === nextBase && startupProto === nextProto);
    const keyProvided = Boolean(patch.apiKeyProvided && patch.apiKey);
    const clearRequested = !keyProvided && Boolean(patch.clearApiKey);
    const canReuseSavedKey = Boolean(sameTarget && !clearRequested && !keyProvided && currentCfg?.api?.apiKey);
    const clearApiKey = Boolean(
        clearRequested
        || !patch.enabled
        || (!sameTarget && !keyProvided),
    );
    const resolvedApiKey = keyProvided
        ? patch.apiKey
        : (canReuseSavedKey ? String(currentCfg.api.apiKey) : '');
    return {
        sameTarget,
        sameAsStartup,
        canReuseSavedKey,
        clearApiKey,
        resolvedApiKey,
    };
}

/**
 * Builds a patched config object for Remote LLM API changes while preserving on-disk
 * `api.privateHosts` (config/env-only allowlist) and all unrelated config sections.
 */
export function buildPatchedApiConfig(configPath, patch, {
    platform = process.platform,
    clearApiKey = false,
    resolvedApiKey = '',
    apiKeyProvided = false,
} = {}) {
    const base = (configPath && fs.existsSync(configPath))
        ? readJsonObjectSync(configPath, { throwOnParseError: true })
        : buildStarterConfig({ platform });
    const next = structuredClone(base);
    const curApi = next.api && typeof next.api === 'object' && !Array.isArray(next.api) ? next.api : {};
    const existingPrivateHosts = normalizePrivateHosts(curApi.privateHosts);

    next.api = {
        ...curApi,
        enabled: Boolean(patch.enabled),
        provider: patch.provider || curApi.provider || 'openrouter',
        protocol: patch.protocol || curApi.protocol || 'openai-chat',
        baseUrl: patch.enabled ? (patch.baseUrl || '') : (curApi.baseUrl || ''),
        model: patch.model !== undefined ? patch.model : (curApi.model || ''),
        helperModel: patch.helperModel !== undefined ? patch.helperModel : (curApi.helperModel || ''),
        maxContext: Number(patch.maxContext || curApi.maxContext || DEFAULT_REMOTE_MAX_CONTEXT),
        storyRoute: patch.storyRoute || curApi.storyRoute || 'local',
        helperRoute: patch.helperRoute || curApi.helperRoute || 'local',
        remoteTries: patch.remoteTries || curApi.remoteTries || 'auto',
        privateHosts: existingPrivateHosts,
    };
    if (clearApiKey) {
        next.api.apiKey = '';
    } else if (apiKeyProvided && resolvedApiKey) {
        next.api.apiKey = resolvedApiKey;
    }

    if (patch.disableLocal) {
        next.kcpp = next.kcpp && typeof next.kcpp === 'object' && !Array.isArray(next.kcpp) ? next.kcpp : {};
        next.kcpp.backend = 'none';
        if (next.painter && typeof next.painter === 'object' && !Array.isArray(next.painter)) {
            next.painter.unloadLlm = false;
        }
    }
    if (patch.playerName !== undefined && patch.playerName !== '') {
        next.defaults = next.defaults && typeof next.defaults === 'object' && !Array.isArray(next.defaults) ? next.defaults : {};
        next.defaults.playerName = patch.playerName;
    }
    return next;
}
