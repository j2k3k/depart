/**
 * Setup configuration validation, transition rules, and atomic `0o600` JSON patchers.
 *
 * Pure config/validation module (zero network probing) shared by both `bin/depart.mjs`
 * (CLI `setup`) and the in-browser Setup Wizard routes (`/api/setup/*`).
 *
 * Security invariants:
 *  - Strictly loopback-only (`127.0.0.1`, `localhost`, `::1`); non-loopback hosts are rejected.
 *  - Atomic `0o600` config updates preserve unrelated sections (`gate`, `tts`, `painter`, etc.).
 *  - Fail-closed credential clearing when backend, target host/port, endpoint, or protocol changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
    DEFAULT_REMOTE_MAX_CONTEXT,
    REMOTE_PROTOCOLS,
    REMOTE_ROUTES,
    REMOTE_TRIES_MODES,
    clampRemoteMaxContext,
    getRemoteProvider,
    isKnownRemoteProvider,
} from '../shared/lib/remote-providers.js';
import { defaultPainterUnloadLlm } from '../shared/lib/loopback.js';
import { buildStarterConfig } from './config.mjs';
import { isLoopbackHost, parseLoopbackUrl, resolveUserPath } from './platform.mjs';
import { sameLoopbackTarget } from './security/boundary.mjs';
import { normalizePrivateHosts, parseRemoteApiBaseUrl } from './security/remote-url.mjs';
import {
    atomicWriteFileSync,
    canonicalExistingPath,
    readJsonObjectSync,
} from './util.mjs';

const KOKORO_DEFAULT_VOICE_MAP = Object.freeze({
    female: 'af_heart',
    male: 'am_adam',
    britishFemale: 'bf_emma',
    britishMale: 'bm_george',
    deepMale: 'am_onyx',
});

export function stripCtrl(value, maxLen = 256) {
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

function isPlainSection(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function plainSection(value) {
    return isPlainSection(value) ? value : {};
}

function loadEditableConfig(configPath, platform) {
    const base = (configPath && fs.existsSync(configPath))
        ? readJsonObjectSync(configPath, { throwOnParseError: true })
        : buildStarterConfig({ platform });
    return { base, next: structuredClone(base) };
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
    const { base, next } = loadEditableConfig(configPath, platform);
    const prevKcpp = plainSection(base.kcpp);
    const prevBackend = String(prevKcpp.backend || 'koboldcpp').trim().toLowerCase();
    const prevHost = String(prevKcpp.host || '127.0.0.1').trim();
    const prevPort = Number(prevKcpp.port ?? 5011);
    const switchedAwayFromPrevKcpp = fromHttp && (
        patch.backend !== 'koboldcpp'
        || prevBackend !== 'koboldcpp'
        || !sameLoopbackTarget(patch.host, patch.port, prevHost, prevPort)
    );
    const shouldClearSecrets = clearSecrets !== undefined ? Boolean(clearSecrets) : switchedAwayFromPrevKcpp;

    next.kcpp = plainSection(next.kcpp);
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
    if (patch.backend !== 'koboldcpp' && isPlainSection(next.painter)) {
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
        next.defaults = plainSection(next.defaults);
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
 * Builds a patched config object for an optional add-on (`tts` or `painter`)
 * without touching `kcpp`, `gate`, `defaults`, or any secrets in other sections.
 */
export function buildPatchedAddonConfig(configPath, patch, { platform = process.platform } = {}) {
    const { base, next } = loadEditableConfig(configPath, platform);
    const transition = computeAddonTransition(base, patch);
    if (patch.kind === 'tts') {
        next.tts = { ...plainSection(next.tts), backend: patch.backend };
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
        next.painter = { ...plainSection(next.painter), provider: patch.provider };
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

function sameApiTarget(a, b, { requireEnabled = true } = {}) {
    if (requireEnabled && !a?.enabled) return false;
    const aBase = String(a?.baseUrl || '').trim();
    const bBase = String(b?.baseUrl || '').trim();
    if (!aBase || aBase !== bBase) return false;
    const aProto = String(a?.protocol || 'openai-chat').trim().toLowerCase();
    const bProto = String(b?.protocol || 'openai-chat').trim().toLowerCase();
    return aProto === bProto;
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

    const sameTarget = sameApiTarget(currentCfg?.api, { baseUrl: parsedUrl.baseUrl, protocol: rawProtocol });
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
    const sameTarget = Boolean(patch.enabled) && sameApiTarget(currentCfg?.api, patch);
    const sameAsStartup = Boolean(patch.enabled) && sameApiTarget(startupApi, patch, { requireEnabled: false });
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
    const { next } = loadEditableConfig(configPath, platform);
    const curApi = plainSection(next.api);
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
        next.kcpp = plainSection(next.kcpp);
        next.kcpp.backend = 'none';
        if (isPlainSection(next.painter)) {
            next.painter.unloadLlm = false;
        }
    }
    if (patch.playerName !== undefined && patch.playerName !== '') {
        next.defaults = plainSection(next.defaults);
        next.defaults.playerName = patch.playerName;
    }
    return next;
}
