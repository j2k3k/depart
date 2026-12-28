/**
 * Unified, cross-platform configuration resolver for Depart (by Cantos AI).
 *
 * Resolution priority (highest to lowest):
 *   1. Explicit programmatic overrides
 *   2. `DEPART_*` environment variables
 *   3. Local config file (`DEPART_CONFIG`, `./config.local.json`, or `./config.json`)
 *   4. Smart OS-aware defaults
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    defaultPainterPythonPath,
    findKoboldBinary,
    formatHostForUrl,
    isLoopbackHost,
    parseLoopbackUrl,
    pathLib,
    recommendedCpuThreads,
    resolveUserPath,
    venvPythonPath,
} from './platform.mjs';
import { defaultPainterUnloadLlm } from '../shared/lib/loopback.js';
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
import { DEFAULT_PASSWORD_MIN_LENGTH, clampPasswordMinLength } from './gate/password.mjs';
import { DEFAULT_UPDATE_REPO_URL, parseGitHubRepo } from './updater.mjs';
import { readJsonObjectSync } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(HERE, '..');
export const DEFAULT_PORTS = Object.freeze({ app: 8000, gate: 8001, kcpp: 5011 });

const KNOWN_TOP_KEYS = new Set([
    'host', 'port', 'dataRoot', 'modelsDir', 'imageModelsDir', 'logFile',
    'defaults', 'kcpp', 'api', 'tts', 'painter', 'profiles', 'gate', 'relay', 'update',
]);
const KNOWN_NESTED_KEYS = {
    defaults: new Set(['playerName']),
    kcpp: new Set([
        'backend', 'host', 'port', 'binary', 'allowModelsDirBinaryScan',
        'defaultModel', 'model', 'protectTries', 'adminDir', 'passwordFile',
        'adminPasswordFile', 'apiKey', 'contextSize', 'gpuLayers', 'threads',
        'batchSize', 'defaultGenAmt', 'useMlock', 'minFreeGB', 'modelsDir',
    ]),
    api: new Set([
        'enabled', 'provider', 'protocol', 'baseUrl', 'apiKey',
        'model', 'helperModel', 'maxContext', 'storyRoute', 'helperRoute',
        'remoteTries', 'privateHosts',
    ]),
    tts: new Set([
        'backend', 'endpoint', 'model', 'defaultVoice', 'apiKey', 'voiceMap',
        'root', 'python', 'script', 'presetsDir', 'storybookDir', 'accentsDir',
        'appleModels',
    ]),
    painter: new Set([
        'provider', 'endpoint', 'apiKey', 'remoteModel', 'unloadLlm',
        'python', 'script', 'model', 'imageModelsDir', 'minFreeGB',
    ]),
    profiles: new Set(['modelProfilesPath']),
    gate: new Set([
        'enabled', 'tailscaleServe', 'separateProcess', 'port', 'hosts',
        'statePath', 'seedStatePath', 'passwordMinLength',
    ]),
    relay: new Set(['disableTidy', 'tryIdleTtlMs', 'tryReapIntervalMs', 'kvBorrow']),
    update: new Set(['repoUrl', 'autoCheck']),
};

function collectConfigWarnings(file) {
    const warnings = [];
    if (!file || typeof file !== 'object' || Array.isArray(file)) return warnings;
    for (const k of Object.keys(file)) {
        if (!KNOWN_TOP_KEYS.has(k)) {
            warnings.push(`Unknown config key "${k}"`);
        } else if (KNOWN_NESTED_KEYS[k] && file[k] && typeof file[k] === 'object' && !Array.isArray(file[k])) {
            for (const nk of Object.keys(file[k])) {
                if (!KNOWN_NESTED_KEYS[k].has(nk)) {
                    warnings.push(`Unknown config key "${k}.${nk}"`);
                }
            }
        }
    }
    return warnings;
}

function firstDefined(...values) {
    for (const v of values) {
        if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
}

function firstString(...values) {
    const v = firstDefined(...values);
    return v === undefined ? '' : String(v);
}

function resolveSecretField(overrideVal, ...fallbacks) {
    if (overrideVal === '') return '';
    const v = firstDefined(overrideVal, ...fallbacks);
    return v !== undefined ? String(v) : '';
}

function parseOptionalInt(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function parsePort(val, fallback, { allowZero = false, label = 'port', warnings = null } = {}) {
    if (val === undefined || val === null || val === '') return fallback;
    const s = typeof val === 'string' ? val.trim() : val;
    const n = typeof s === 'boolean' || s === '' ? NaN : Number(s);
    const min = allowZero ? 0 : 1;
    if (Number.isInteger(n) && n >= min && n <= 65535) return n;
    warnings?.push(`Invalid ${label} "${val}" (expected integer 1–65535); using ${fallback}`);
    return fallback;
}

function parseGpuLayers(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isInteger(n) && n >= -1 ? n : fallback;
}

function parseOptionalNum(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseOptionalBool(val, fallback) {
    if (typeof val === 'boolean') return val;
    if (val === undefined || val === null || val === '') return fallback;
    const s = String(val).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
    return fallback;
}

function parseHostList(val) {
    if (Array.isArray(val)) {
        return val.map(s => String(s || '').trim().toLowerCase()).filter(Boolean);
    }
    if (typeof val === 'string' && val.trim()) {
        return val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    }
    return [];
}

/**
 * Resolves the target config file path (expanding leading `~` and honoring
 * `config.local.json` -> `config.json` fallback).
 */
export function resolveConfigPath({
    envConfigPath = '',
    projectRoot = DEFAULT_PROJECT_ROOT,
    platform = process.platform,
    homeDir = os.homedir(),
    existsSync = fs.existsSync,
} = {}) {
    if (envConfigPath) {
        return resolveUserPath(envConfigPath, { baseDir: projectRoot, homeDir, platform });
    }
    const p = pathLib(platform);
    const localCfg = p.join(projectRoot, 'config.local.json');
    const plainCfg = p.join(projectRoot, 'config.json');
    return existsSync(localCfg) ? localCfg : (existsSync(plainCfg) ? plainCfg : localCfg);
}

/**
 * Pure, testable configuration resolver.
 * Never mutates `process.env` or global singletons.
 */
export function resolveConfig({
    env = process.env,
    configPath = '',
    projectRoot = DEFAULT_PROJECT_ROOT,
    platform = process.platform,
    arch = process.arch,
    homeDir = os.homedir(),
    cpuCount = os.cpus()?.length || 4,
    defaultPort = DEFAULT_PORTS.app,
    defaultGatePort = DEFAULT_PORTS.gate,
    existsSync = fs.existsSync,
    readFileSync = (p) => fs.readFileSync(p, 'utf8'),
    ignoreConfigFile = false,
    overrides = {},
} = {}) {
    const p = pathLib(platform);
    const resolvePath = (raw) => resolveUserPath(raw, { baseDir: projectRoot, homeDir, platform });

    const envConfigPath = firstDefined(overrides.configPath, configPath, env.DEPART_CONFIG);
    const resolvedConfigPath = ignoreConfigFile
        ? ''
        : resolveConfigPath({ envConfigPath, projectRoot, platform, homeDir, existsSync });
    const file = ignoreConfigFile
        ? {}
        : readJsonObjectSync(resolvedConfigPath, { existsSync, readFileSync, throwOnParseError: true });
    const configWarnings = collectConfigWarnings(file);

    // Strict loopback binding: reject any non-loopback host to uphold local-only security.
    const rawHost = String(firstDefined(overrides.host, env.DEPART_HOST, file.host, '127.0.0.1')).trim();
    const host = isLoopbackHost(rawHost) ? rawHost : '127.0.0.1';

    const port = parsePort(firstDefined(overrides.port, env.DEPART_PORT, file.port), defaultPort, { allowZero: overrides.port === 0, label: 'port', warnings: configWarnings });

    // Data root: use data.noindex on macOS to prevent Spotlight indexing, data/ elsewhere.
    const macDataDir = p.join(projectRoot, 'data.noindex');
    const genericDataDir = p.join(projectRoot, 'data');
    const fallbackDataRoot = (platform === 'darwin' || existsSync(macDataDir)) ? macDataDir : genericDataDir;
    const dataRoot = resolvePath(firstDefined(overrides.dataRoot, env.DEPART_DATA_ROOT, file.dataRoot)) || fallbackDataRoot;

    // Models dir: always default cleanly to <projectRoot>/models unless configured.
    const modelsDir = resolvePath(firstDefined(
        overrides.modelsDir,
        overrides.kcpp?.modelsDir,
        env.DEPART_MODELS_DIR,
        file.modelsDir,
        file.kcpp?.modelsDir,
    )) || p.join(projectRoot, 'models');

    const imageModelsDir = resolvePath(firstDefined(
        overrides.imageModelsDir,
        overrides.painter?.imageModelsDir,
        env.DEPART_IMAGE_MODELS_DIR,
        file.imageModelsDir,
        file.painter?.imageModelsDir,
    )) || p.join(modelsDir, 'image_models');

    // Local LLM backend: strictly 'koboldcpp', loopback 'openai-compat', or 'none' (pure Remote API)
    const rawBackend = String(firstDefined(
        overrides.kcpp?.backend,
        overrides.backend,
        env.DEPART_LLM_BACKEND,
        file.kcpp?.backend,
        'koboldcpp',
    )).trim().toLowerCase();
    const llmBackend = rawBackend === 'openai-compat'
        ? 'openai-compat'
        : (rawBackend === 'none' ? 'none' : 'koboldcpp');
    if (rawBackend && rawBackend !== 'koboldcpp' && rawBackend !== 'openai-compat' && rawBackend !== 'none') {
        configWarnings.push(`Unsupported kcpp.backend "${rawBackend}" (expected "koboldcpp", "openai-compat", or "none"); using "koboldcpp"`);
    }

    const rawKcppHost = String(firstDefined(
        overrides.kcpp?.host,
        env.DEPART_KCPP_HOST,
        file.kcpp?.host,
        '127.0.0.1',
    )).trim();
    const kcppHost = isLoopbackHost(rawKcppHost) ? rawKcppHost : '127.0.0.1';
    const kcppPort = parsePort(
        firstDefined(overrides.kcppPort, overrides.kcpp?.port, env.DEPART_KCPP_PORT, file.kcpp?.port),
        DEFAULT_PORTS.kcpp,
        { allowZero: overrides.kcppPort === 0 || overrides.kcpp?.port === 0, label: 'kcpp.port', warnings: configWarnings },
    );
    const adminDir = resolvePath(firstDefined(
        overrides.adminDir,
        overrides.kcpp?.adminDir,
        env.DEPART_KCPP_ADMIN_DIR,
        file.kcpp?.adminDir,
    )) || p.join(modelsDir, 'kcpp-admin');
    const resolveOptionalSecretPath = (overrideVal, envVal, fileVal, defaultFileName) => {
        const cleared = overrideVal === '' || (overrideVal === undefined && !envVal && fileVal === '');
        if (cleared) return '';
        return resolvePath(resolveSecretField(overrideVal, envVal, fileVal)) || p.join(modelsDir, defaultFileName);
    };
    const passwordFile = resolveOptionalSecretPath(
        overrides.kcppPasswordFile !== undefined ? overrides.kcppPasswordFile : overrides.kcpp?.passwordFile,
        env.DEPART_KCPP_PASSWORD_FILE,
        file.kcpp?.passwordFile,
        '.kcpp-password',
    );
    const adminPasswordFile = resolveOptionalSecretPath(
        overrides.adminPasswordFile !== undefined ? overrides.adminPasswordFile : overrides.kcpp?.adminPasswordFile,
        env.DEPART_KCPP_ADMIN_PASSWORD_FILE,
        file.kcpp?.adminPasswordFile,
        '.kcpp-admin-password',
    );
    const configuredKcppBin = resolvePath(firstDefined(
        overrides.kcpp?.binary,
        env.DEPART_KCPP_BIN,
        file.kcpp?.binary,
    ));
    const allowModelsDirBinaryScan = parseOptionalBool(firstDefined(
        overrides.kcpp?.allowModelsDirBinaryScan,
        file.kcpp?.allowModelsDirBinaryScan,
    ), true);
    const kcppBinary = findKoboldBinary({
        modelsDir,
        configuredBinary: configuredKcppBin,
        allowModelsDirScan: allowModelsDirBinaryScan,
        platform,
        arch,
        env,
        existsSync,
    });
    const kcppDefaultModel = firstString(
        overrides.kcpp?.defaultModel,
        env.DEPART_DEFAULT_MODEL,
        file.kcpp?.defaultModel,
    );
    const llmModel = firstString(
        overrides.kcpp?.model,
        env.DEPART_LLM_MODEL,
        file.kcpp?.model,
    ).trim();
    const kcppApiKey = llmBackend === 'koboldcpp'
        ? resolveSecretField(
            overrides.kcpp?.apiKey,
            env.DEPART_KCPP_API_KEY,
            env.KCPP_PASSWORD,
            file.kcpp?.apiKey,
        )
        : resolveSecretField(
            overrides.kcpp?.apiKey,
            env.DEPART_KCPP_API_KEY,
            file.kcpp?.apiKey,
        );
    const protectTries = parseOptionalBool(firstDefined(
        overrides.protectTries,
        overrides.kcpp?.protectTries,
        env.DEPART_PROTECT_TRIES,
        file.kcpp?.protectTries,
    ), llmBackend === 'koboldcpp');
    const minFreeGB = parseOptionalNum(
        firstDefined(overrides.minFreeGB, overrides.kcpp?.minFreeGB, env.DEPART_MIN_FREE_GB, file.kcpp?.minFreeGB),
        10,
    );

    const kcpp = {
        backend: llmBackend,
        host: kcppHost,
        port: kcppPort,
        binary: kcppBinary,
        allowModelsDirBinaryScan,
        defaultModel: kcppDefaultModel,
        model: llmModel,
        protectTries,
        adminDir,
        passwordFile,
        adminPasswordFile,
        apiKey: kcppApiKey,
        contextSize: parseOptionalInt(firstDefined(overrides.kcpp?.contextSize, env.DEPART_CONTEXT_SIZE, file.kcpp?.contextSize), 32768),
        gpuLayers: parseGpuLayers(firstDefined(overrides.kcpp?.gpuLayers, env.DEPART_GPU_LAYERS, file.kcpp?.gpuLayers), platform === 'darwin' ? 99 : -1),
        threads: parseOptionalInt(firstDefined(overrides.kcpp?.threads, env.DEPART_KCPP_THREADS, file.kcpp?.threads), recommendedCpuThreads(cpuCount)),
        batchSize: parseOptionalInt(firstDefined(overrides.kcpp?.batchSize, env.DEPART_BATCH_SIZE, file.kcpp?.batchSize), 512),
        defaultGenAmt: parseOptionalInt(firstDefined(overrides.kcpp?.defaultGenAmt, env.DEPART_DEFAULT_GEN_AMT, file.kcpp?.defaultGenAmt), 2048),
        useMlock: parseOptionalBool(firstDefined(overrides.kcpp?.useMlock, env.DEPART_USE_MLOCK, file.kcpp?.useMlock), platform === 'darwin'),
        minFreeGB,
    };

    // Optional Remote LLM API (OpenAI Chat Completions or native Anthropic Messages)
    const apiEnabled = parseOptionalBool(firstDefined(
        overrides.api?.enabled,
        env.DEPART_API_ENABLED,
        file.api?.enabled,
    ), false);
    const rawApiProvider = firstString(
        overrides.api?.provider,
        env.DEPART_API_PROVIDER,
        file.api?.provider,
        'openrouter',
    ).trim().toLowerCase();
    const apiProvider = isKnownRemoteProvider(rawApiProvider) ? rawApiProvider : 'custom';
    if (rawApiProvider && !isKnownRemoteProvider(rawApiProvider)) {
        configWarnings.push(`Unsupported api.provider "${rawApiProvider}"; using "custom"`);
    }
    const apiPreset = getRemoteProvider(apiProvider);
    const rawApiProtocol = firstString(
        overrides.api?.protocol,
        env.DEPART_API_PROTOCOL,
        file.api?.protocol,
        apiPreset.protocol,
        'openai-chat',
    ).trim().toLowerCase();
    const apiProtocol = REMOTE_PROTOCOLS.includes(rawApiProtocol) ? rawApiProtocol : apiPreset.protocol;
    if (rawApiProtocol && !REMOTE_PROTOCOLS.includes(rawApiProtocol)) {
        configWarnings.push(`Unsupported api.protocol "${rawApiProtocol}" (expected "openai-chat" or "anthropic"); using "${apiProtocol}"`);
    }
    const apiPrivateHosts = normalizePrivateHosts(firstDefined(
        overrides.api?.privateHosts,
        env.DEPART_API_PRIVATE_HOSTS,
        file.api?.privateHosts,
    ));
    const redactUrlForLog = (raw) => String(raw || '')
        .replace(/\/\/[^/\s]+@/g, '//[redacted]@')
        .replace(/\?[^#\s]*/g, '?[redacted]')
        .replace(/#\S*/g, '#[redacted]');

    const rawApiBaseUrl = firstString(
        overrides.api?.baseUrl,
        env.DEPART_API_BASE_URL,
        file.api?.baseUrl,
        apiEnabled ? apiPreset.baseUrl : '',
    ).trim();
    let apiBaseUrl = rawApiBaseUrl;
    let apiIsPrivateEndpoint = false;
    if (rawApiBaseUrl) {
        const parsedApiUrl = parseRemoteApiBaseUrl(rawApiBaseUrl, { privateHosts: apiPrivateHosts });
        if (parsedApiUrl.ok) {
            apiBaseUrl = parsedApiUrl.baseUrl;
            apiIsPrivateEndpoint = parsedApiUrl.isPrivateEndpoint;
        } else {
            if (apiEnabled) {
                configWarnings.push(`Invalid api.baseUrl "${redactUrlForLog(rawApiBaseUrl)}": ${parsedApiUrl.error}`);
            }
            apiBaseUrl = '';
        }
    }
    const rawResolvedApiKey = resolveSecretField(
        overrides.api?.apiKey,
        env.DEPART_API_KEY,
        file.api?.apiKey,
    ).trim();
    let apiKey = rawResolvedApiKey;
    if (apiKey && !/^[\x21-\x7e]+$/.test(apiKey)) {
        configWarnings.push('api.apiKey contains invalid characters or whitespace and was ignored.');
        apiKey = '';
    }
    const apiModel = firstString(
        overrides.api?.model,
        env.DEPART_API_MODEL,
        file.api?.model,
    ).trim();
    const apiHelperModel = firstString(
        overrides.api?.helperModel,
        env.DEPART_API_HELPER_MODEL,
        file.api?.helperModel,
    ).trim();
    const apiMaxContext = clampRemoteMaxContext(
        firstDefined(overrides.api?.maxContext, env.DEPART_API_MAX_CONTEXT, file.api?.maxContext),
        DEFAULT_REMOTE_MAX_CONTEXT,
    );
    const defaultRoute = (llmBackend === 'none' && apiEnabled) ? 'api' : 'local';
    const rawStoryRoute = firstString(
        overrides.api?.storyRoute,
        env.DEPART_API_STORY_ROUTE,
        file.api?.storyRoute,
        defaultRoute,
    ).trim().toLowerCase();
    const rawHelperRoute = firstString(
        overrides.api?.helperRoute,
        env.DEPART_API_HELPER_ROUTE,
        file.api?.helperRoute,
        defaultRoute,
    ).trim().toLowerCase();
    if (rawStoryRoute && !REMOTE_ROUTES.includes(rawStoryRoute)) {
        configWarnings.push(`Unsupported api.storyRoute "${rawStoryRoute}" (expected "local" or "api"); using "${defaultRoute}"`);
    }
    if (rawHelperRoute && !REMOTE_ROUTES.includes(rawHelperRoute)) {
        configWarnings.push(`Unsupported api.helperRoute "${rawHelperRoute}" (expected "local" or "api"); using "${defaultRoute}"`);
    }
    const storyRoute = !apiEnabled
        ? 'local'
        : (llmBackend === 'none' ? 'api' : (REMOTE_ROUTES.includes(rawStoryRoute) ? rawStoryRoute : defaultRoute));
    const helperRoute = !apiEnabled
        ? 'local'
        : (llmBackend === 'none' ? 'api' : (REMOTE_ROUTES.includes(rawHelperRoute) ? rawHelperRoute : defaultRoute));
    const rawRemoteTries = firstString(
        overrides.api?.remoteTries,
        env.DEPART_API_REMOTE_TRIES,
        file.api?.remoteTries,
        'auto',
    ).trim().toLowerCase();
    const remoteTries = REMOTE_TRIES_MODES.includes(rawRemoteTries) ? rawRemoteTries : 'auto';
    if (rawRemoteTries && !REMOTE_TRIES_MODES.includes(rawRemoteTries)) {
        configWarnings.push(`Unsupported api.remoteTries "${rawRemoteTries}" (expected "auto", "allow", or "block"); using "auto"`);
    }

    const api = {
        enabled: apiEnabled,
        provider: apiProvider,
        protocol: apiProtocol,
        baseUrl: apiBaseUrl,
        apiKey,
        model: apiModel,
        helperModel: apiHelperModel,
        maxContext: apiMaxContext,
        storyRoute,
        helperRoute,
        remoteTries,
        privateHosts: apiPrivateHosts,
        isPrivateEndpoint: apiIsPrivateEndpoint,
    };

    // Optional Local TTS: strictly 'auto' | 'mlx' | 'openai-tts' | 'none'
    const rawTtsBackend = firstString(overrides.tts?.backend, env.DEPART_TTS_BACKEND, file.tts?.backend, 'auto').trim().toLowerCase();
    const rawTtsEndpoint = firstString(overrides.tts?.endpoint, env.DEPART_TTS_ENDPOINT, file.tts?.endpoint).trim();
    if (rawTtsBackend && !['auto', 'mlx', 'openai-tts', 'none'].includes(rawTtsBackend)) {
        configWarnings.push(`Unsupported tts.backend "${rawTtsBackend}" (expected "auto", "mlx", "openai-tts", or "none")`);
    }
    const ttsBackend = rawTtsBackend === 'none'
        ? 'none'
        : ((rawTtsBackend === 'openai-tts' || (rawTtsBackend === 'auto' && Boolean(rawTtsEndpoint)))
            ? 'openai-tts'
            : (rawTtsBackend === 'mlx' || platform === 'darwin' ? 'mlx' : 'none'));
    const ttsEndpoint = ttsBackend === 'openai-tts'
        ? (parseLoopbackUrl(rawTtsEndpoint, 8880) || rawTtsEndpoint)
        : '';
    const macTtsDir = p.join(projectRoot, '.depart-tts.noindex');
    const fallbackTtsRoot = (platform === 'darwin' && existsSync(macTtsDir)) ? macTtsDir : p.join(projectRoot, 'tts');
    const ttsRoot = resolvePath(firstDefined(overrides.tts?.root, env.DEPART_TTS_ROOT, file.tts?.root)) || fallbackTtsRoot;
    const rawVoiceMap = overrides.tts?.voiceMap ?? file.tts?.voiceMap;
    const tts = {
        backend: ttsBackend,
        endpoint: ttsEndpoint,
        model: firstString(overrides.tts?.model, env.DEPART_TTS_MODEL, file.tts?.model, 'tts-1').trim(),
        defaultVoice: firstString(overrides.tts?.defaultVoice, env.DEPART_TTS_VOICE, file.tts?.defaultVoice, 'alloy').trim(),
        apiKey: resolveSecretField(overrides.tts?.apiKey, env.DEPART_TTS_API_KEY, file.tts?.apiKey).trim(),
        voiceMap: (rawVoiceMap && typeof rawVoiceMap === 'object' && !Array.isArray(rawVoiceMap)) ? { ...rawVoiceMap } : {},
        root: ttsRoot,
        python: resolvePath(firstDefined(overrides.tts?.python, env.DEPART_TTS_PYTHON, file.tts?.python)) || venvPythonPath(p.join(ttsRoot, 'venv'), { platform }),
        script: resolvePath(firstDefined(overrides.tts?.script, env.DEPART_TTS_SCRIPT, file.tts?.script)) || p.join(projectRoot, 'server', 'relay', 'voice', 'worker.py'),
        presetsDir: resolvePath(firstDefined(overrides.tts?.presetsDir, env.DEPART_VOICE_PRESETS_DIR, file.tts?.presetsDir)) || p.join(dataRoot, 'voice-presets'),
        storybookDir: resolvePath(firstDefined(overrides.tts?.storybookDir, env.DEPART_STORYBOOK_DIR, file.tts?.storybookDir)) || p.join(dataRoot, 'voice-storybook'),
        accentsDir: resolvePath(firstDefined(overrides.tts?.accentsDir, env.DEPART_ACCENTS_DIR, file.tts?.accentsDir)) || p.join(dataRoot, 'voice-accents'),
        appleModels: parseOptionalBool(firstDefined(overrides.tts?.appleModels, env.DEPART_TTS_APPLE_MODELS, file.tts?.appleModels), false),
    };

    // Optional Local Scene Painter: strictly 'auto' | 'mflux' | 'sd-webui' | 'openai-images' | 'none'
    const rawPainterProvider = firstString(overrides.painterProvider, overrides.painter?.provider, env.DEPART_PAINTER_PROVIDER, file.painter?.provider, 'auto').trim().toLowerCase();
    const rawPainterEndpoint = firstString(overrides.painterEndpoint, overrides.painter?.endpoint, env.DEPART_PAINTER_ENDPOINT, file.painter?.endpoint).trim();
    if (rawPainterProvider && !['auto', 'mflux', 'sd-webui', 'openai-images', 'none'].includes(rawPainterProvider)) {
        configWarnings.push(`Unsupported painter.provider "${rawPainterProvider}" (expected "auto", "mflux", "sd-webui", "openai-images", or "none")`);
    }
    const painterProvider = rawPainterProvider === 'none'
        ? 'none'
        : (rawPainterProvider === 'openai-images'
            ? 'openai-images'
            : ((rawPainterProvider === 'sd-webui' || (rawPainterProvider === 'auto' && Boolean(rawPainterEndpoint)))
                ? 'sd-webui'
                : (rawPainterProvider === 'mflux' || platform === 'darwin' ? 'mflux' : 'none')));
    const painterFallbackPort = painterProvider === 'openai-images' ? 8080 : 7860;
    const rawEffectivePainterEndpoint = (painterProvider === 'mflux' || painterProvider === 'none')
        ? ''
        : (rawPainterEndpoint || (painterProvider === 'sd-webui' ? `http://${formatHostForUrl(kcppHost)}:${kcppPort}` : 'http://127.0.0.1:8080'));
    const painterEndpoint = rawEffectivePainterEndpoint
        ? (parseLoopbackUrl(rawEffectivePainterEndpoint, painterFallbackPort) || rawEffectivePainterEndpoint)
        : '';
    const defaultUnloadLlm = defaultPainterUnloadLlm({
        provider: painterProvider,
        endpoint: painterEndpoint,
        llmBackend,
        kcppHost,
        kcppPort,
    });
    const painterApiKeyOverride = overrides.painterApiKey !== undefined ? overrides.painterApiKey : overrides.painter?.apiKey;
    const painter = {
        provider: painterProvider,
        endpoint: painterEndpoint,
        apiKey: resolveSecretField(painterApiKeyOverride, env.DEPART_PAINTER_API_KEY, file.painter?.apiKey).trim(),
        remoteModel: firstString(overrides.painterRemoteModel, overrides.painter?.remoteModel, env.DEPART_PAINTER_REMOTE_MODEL, file.painter?.remoteModel).trim(),
        unloadLlm: parseOptionalBool(firstDefined(overrides.painterUnloadLlm, overrides.painter?.unloadLlm, env.DEPART_PAINTER_UNLOAD_LLM, file.painter?.unloadLlm), defaultUnloadLlm),
        python: resolvePath(firstDefined(overrides.python, overrides.painter?.python, env.DEPART_PAINTER_PYTHON, file.painter?.python)) || defaultPainterPythonPath({ platform, homeDir, env }),
        script: resolvePath(firstDefined(overrides.script, overrides.painter?.script, env.DEPART_PAINTER_SCRIPT, file.painter?.script)) || p.join(projectRoot, 'server', 'relay', 'painter.py'),
        model: resolvePath(firstDefined(overrides.model, overrides.painter?.model, env.DEPART_PAINTER_MODEL, file.painter?.model)) || p.join(modelsDir, 'zimage', 'mflux-4bit'),
        imageModelsDir,
        minFreeGB: parseOptionalNum(firstDefined(overrides.minFreeGB, overrides.painter?.minFreeGB, env.DEPART_PAINTER_MIN_FREE_GB, env.DEPART_MIN_FREE_GB, file.painter?.minFreeGB), minFreeGB),
    };

    const profiles = {
        modelProfilesPath: resolvePath(firstDefined(
            overrides.profiles?.modelProfilesPath,
            env.DEPART_MODEL_PROFILES,
            file.profiles?.modelProfilesPath,
        )),
    };

    // Optional Passkey / Face ID Gate (for Tailscale HTTPS)
    const gateHostsSource = firstDefined(
        overrides.gate?.hosts,
        env.DEPART_GATE_HOSTS,
        file.gate?.hosts,
    );
    const gateHosts = typeof gateHostsSource === 'function' ? gateHostsSource : parseHostList(gateHostsSource);
    const gateEnabled = parseOptionalBool(
        firstDefined(overrides.gate?.enabled, env.DEPART_GATE_ENABLED, file.gate?.enabled),
        false,
    );
    const gateTailscaleServe = parseOptionalBool(
        firstDefined(overrides.gate?.tailscaleServe, env.DEPART_GATE_TAILSCALE_SERVE, file.gate?.tailscaleServe),
        false,
    );
    const gateInProcess = parseOptionalBool(firstDefined(env.DEPART_GATE_IN_PROCESS), undefined);
    const gateSeparateProcess = overrides.gate?.separateProcess !== undefined
        ? !!overrides.gate.separateProcess
        : (gateInProcess !== undefined ? !gateInProcess : (file.gate?.separateProcess !== false));
    const gatePort = parsePort(
        firstDefined(overrides.gate?.port, env.DEPART_GATE_PORT, file.gate?.port),
        defaultGatePort,
        { allowZero: overrides.gate?.port === 0, label: 'gate.port', warnings: configWarnings },
    );
    const gateStatePath = resolvePath(firstDefined(
        overrides.gate?.statePath,
        env.DEPART_GATE_STATE_PATH,
        file.gate?.statePath,
    )) || p.join(dataRoot, '_depart-gate', 'state.json');
    const gateSeedStatePath = resolvePath(firstDefined(
        overrides.gate?.seedStatePath,
        env.DEPART_GATE_SEED_STATE_PATH,
        file.gate?.seedStatePath,
    )) || '';
    const gatePasswordMinLength = clampPasswordMinLength(
        firstDefined(overrides.gate?.passwordMinLength, env.DEPART_GATE_PASSWORD_MIN_LENGTH, file.gate?.passwordMinLength),
        DEFAULT_PASSWORD_MIN_LENGTH,
    );

    const gate = {
        enabled: gateEnabled,
        tailscaleServe: gateTailscaleServe,
        separateProcess: gateSeparateProcess,
        port: gatePort,
        hosts: gateHosts,
        statePath: gateStatePath,
        seedStatePath: gateSeedStatePath,
        passwordMinLength: gatePasswordMinLength,
        ...(typeof overrides.gate?.log === 'function' ? { log: overrides.gate.log } : {}),
    };

    const relay = {
        disableTidy: parseOptionalBool(firstDefined(overrides.disableTidy, overrides.relay?.disableTidy, env.DEPART_TIDY_OFF, file.relay?.disableTidy), false),
        tryIdleTtlMs: parseOptionalInt(firstDefined(overrides.tryIdleTtlMs, overrides.relay?.tryIdleTtlMs, env.DEPART_TRY_IDLE_TTL_MS, file.relay?.tryIdleTtlMs), 24 * 60 * 60 * 1000),
        tryReapIntervalMs: parseOptionalInt(firstDefined(overrides.tryReapIntervalMs, overrides.relay?.tryReapIntervalMs, env.DEPART_TRY_REAP_INTERVAL_MS, file.relay?.tryReapIntervalMs), 10 * 60 * 1000),
        kvBorrow: parseOptionalBool(firstDefined(overrides.relay?.kvBorrow, env.DEPART_KV_BORROW, file.relay?.kvBorrow), true),
    };

    const defaultPlayerName = String(firstDefined(
        overrides.defaults?.playerName,
        env.DEPART_PLAYER_NAME,
        file.defaults?.playerName,
        'Traveler',
    )).trim().slice(0, 64) || 'Traveler';

    const rawUpdateRepo = String(firstDefined(
        overrides.update?.repoUrl,
        env.DEPART_UPDATE_REPO,
        file.update?.repoUrl,
        DEFAULT_UPDATE_REPO_URL,
    )).trim();
    let updateRepoUrl = DEFAULT_UPDATE_REPO_URL;
    if (rawUpdateRepo) {
        try {
            updateRepoUrl = parseGitHubRepo(rawUpdateRepo).canonicalUrl;
            if (updateRepoUrl !== DEFAULT_UPDATE_REPO_URL) {
                configWarnings.push(`Custom update.repoUrl configured (${updateRepoUrl})`);
            }
        } catch {
            configWarnings.push(`Invalid update.repoUrl "${redactUrlForLog(rawUpdateRepo)}"; using default ${DEFAULT_UPDATE_REPO_URL}`);
        }
    }
    const update = {
        repoUrl: updateRepoUrl,
        autoCheck: parseOptionalBool(firstDefined(
            overrides.update?.autoCheck,
            env.DEPART_UPDATE_AUTO_CHECK,
            file.update?.autoCheck,
        ), false),
    };

    const logFile = resolvePath(firstDefined(
        overrides.logFile,
        env.DEPART_LOG_FILE,
        file.logFile,
    )) || p.join(dataRoot, 'depart.log');

    return {
        _resolved: true,
        configPath: resolvedConfigPath,
        configWarnings,
        projectRoot,
        platform,
        host,
        port,
        dataRoot,
        modelsDir,
        imageModelsDir,
        kcppPort,
        logFile,
        kcpp,
        api,
        tts,
        painter,
        profiles,
        gate,
        relay,
        update,
        defaults: {
            playerName: defaultPlayerName,
        },
    };
}

/**
 * Generates a clean starter config object matching config.example.json and OS defaults.
 * Used by `depart init` so starter configs never drift from `resolveConfig()`.
 */
export function buildStarterConfig({ platform = process.platform, cpuCount = os.cpus()?.length || 4 } = {}) {
    const isMac = platform === 'darwin';
    const dataRoot = isMac ? './data.noindex' : './data';
    return {
        port: DEFAULT_PORTS.app,
        dataRoot,
        modelsDir: './models',
        defaults: {
            playerName: 'Traveler',
        },
        kcpp: {
            backend: 'koboldcpp',
            host: '127.0.0.1',
            port: DEFAULT_PORTS.kcpp,
            binary: '',
            defaultModel: '',
            model: '',
            contextSize: 32768,
            gpuLayers: isMac ? 99 : -1,
            threads: recommendedCpuThreads(cpuCount),
            batchSize: 512,
            defaultGenAmt: 2048,
            useMlock: isMac,
            minFreeGB: 10,
        },
        tts: {
            backend: 'auto',
            endpoint: '',
            model: 'tts-1',
            defaultVoice: 'alloy',
            root: isMac ? './.depart-tts.noindex' : './tts',
            presetsDir: '',
        },
        painter: {
            provider: 'auto',
            endpoint: '',
            remoteModel: '',
            python: '',
            model: '',
            imageModelsDir: '',
            minFreeGB: 10,
        },
        profiles: {
            modelProfilesPath: '',
        },
        gate: {
            enabled: false,
            tailscaleServe: false,
            separateProcess: true,
            port: DEFAULT_PORTS.gate,
            hosts: [],
            statePath: '',
            passwordMinLength: DEFAULT_PASSWORD_MIN_LENGTH,
        },
        update: { autoCheck: false },
    };
}
