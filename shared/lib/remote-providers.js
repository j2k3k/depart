/**
 * Shared registry of built-in Remote LLM API providers, protocols, and curated starter models.
 *
 * Isomorphic (zero Node-specific dependencies): used by server config/setup/relay
 * and browser Guided Setup + Story Tools -> AI.
 */

export const REMOTE_PROTOCOLS = Object.freeze(['openai-chat', 'anthropic']);
export const REMOTE_ROUTES = Object.freeze(['local', 'api']);
export const REMOTE_TRIES_MODES = Object.freeze(['auto', 'allow', 'block']);
export const DEFAULT_REMOTE_MAX_CONTEXT = 32768;
const MIN_REMOTE_MAX_CONTEXT = 4096;
const MAX_REMOTE_MAX_CONTEXT = 262144;

const REMOTE_PROVIDERS = Object.freeze({
    openrouter: Object.freeze({
        id: 'openrouter',
        label: 'OpenRouter',
        protocol: 'openai-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        keyHint: 'sk-or-v1-...',
        starterModels: Object.freeze([
            'anthropic/claude-sonnet-4.6',
            'openai/gpt-4.1',
            'google/gemini-2.5-pro',
            'deepseek/deepseek-chat-v3-0324',
        ]),
    }),
    anthropic: Object.freeze({
        id: 'anthropic',
        label: 'Anthropic (Claude)',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        keyHint: 'sk-ant-...',
        starterModels: Object.freeze([
            'claude-sonnet-4-6',
            'claude-opus-4-6',
            'claude-haiku-4-5',
        ]),
    }),
    openai: Object.freeze({
        id: 'openai',
        label: 'OpenAI',
        protocol: 'openai-chat',
        baseUrl: 'https://api.openai.com/v1',
        keyHint: 'sk-...',
        starterModels: Object.freeze([
            'gpt-4.1',
            'gpt-4.1-mini',
            'gpt-5',
            'gpt-5-mini',
        ]),
    }),
    gemini: Object.freeze({
        id: 'gemini',
        label: 'Google Gemini',
        protocol: 'openai-chat',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        keyHint: 'AIza...',
        starterModels: Object.freeze([
            'gemini-2.5-pro',
            'gemini-2.5-flash',
        ]),
    }),
    deepseek: Object.freeze({
        id: 'deepseek',
        label: 'DeepSeek',
        protocol: 'openai-chat',
        baseUrl: 'https://api.deepseek.com/v1',
        keyHint: 'sk-...',
        starterModels: Object.freeze([
            'deepseek-chat',
            'deepseek-reasoner',
        ]),
    }),
    groq: Object.freeze({
        id: 'groq',
        label: 'Groq',
        protocol: 'openai-chat',
        baseUrl: 'https://api.groq.com/openai/v1',
        keyHint: 'gsk_...',
        starterModels: Object.freeze([
            'llama-3.3-70b-versatile',
            'moonshotai/kimi-k2-instruct',
        ]),
    }),
    xai: Object.freeze({
        id: 'xai',
        label: 'xAI (Grok)',
        protocol: 'openai-chat',
        baseUrl: 'https://api.x.ai/v1',
        keyHint: 'xai-...',
        starterModels: Object.freeze([
            'grok-3',
            'grok-3-mini',
        ]),
    }),
    mistral: Object.freeze({
        id: 'mistral',
        label: 'Mistral',
        protocol: 'openai-chat',
        baseUrl: 'https://api.mistral.ai/v1',
        keyHint: '...',
        starterModels: Object.freeze([
            'mistral-large-latest',
            'mistral-small-latest',
        ]),
    }),
    together: Object.freeze({
        id: 'together',
        label: 'Together AI',
        protocol: 'openai-chat',
        baseUrl: 'https://api.together.xyz/v1',
        keyHint: '...',
        starterModels: Object.freeze([
            'meta-llama/Llama-3.3-70B-Instruct-Turbo',
            'deepseek-ai/DeepSeek-V3',
        ]),
    }),
    fireworks: Object.freeze({
        id: 'fireworks',
        label: 'Fireworks AI',
        protocol: 'openai-chat',
        baseUrl: 'https://api.fireworks.ai/inference/v1',
        keyHint: 'fw_...',
        starterModels: Object.freeze([
            'accounts/fireworks/models/deepseek-v3',
            'accounts/fireworks/models/llama-v3p3-70b-instruct',
        ]),
    }),
    custom: Object.freeze({
        id: 'custom',
        label: 'Custom HTTPS / Private LAN',
        protocol: 'openai-chat',
        baseUrl: '',
        keyHint: 'Optional for allowlisted LAN servers',
        starterModels: Object.freeze([]),
    }),
});

export const REMOTE_PROVIDER_LIST = Object.freeze(Object.values(REMOTE_PROVIDERS));

export function getRemoteProvider(id) {
    const key = String(id || '').trim().toLowerCase();
    return Object.hasOwn(REMOTE_PROVIDERS, key) ? REMOTE_PROVIDERS[key] : REMOTE_PROVIDERS.custom;
}

export function isKnownRemoteProvider(id) {
    const key = String(id || '').trim().toLowerCase();
    return Object.hasOwn(REMOTE_PROVIDERS, key);
}

export function clampRemoteMaxContext(val, fallback = DEFAULT_REMOTE_MAX_CONTEXT) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(MAX_REMOTE_MAX_CONTEXT, Math.max(MIN_REMOTE_MAX_CONTEXT, Math.round(n)));
}

/**
 * Filters a remote provider's model catalog by whitespace-delimited case-insensitive tokens
 * against each model's `id` and `name`, returning `{ items, totalMatched, totalAll }`.
 */
export function filterRemoteModels(models, query = '', limit = 40) {
    const list = Array.isArray(models) ? models : [];
    const rawLimit = (limit && typeof limit === 'object')
        ? (limit.cap ?? limit.limit ?? 40)
        : limit;
    const cap = Number.isFinite(Number(rawLimit)) && Number(rawLimit) >= 0 ? Math.floor(Number(rawLimit)) : 40;
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matched = tokens.length
        ? list.filter((m) => {
            const hay = `${m?.id || ''} ${m?.name || ''}`.toLowerCase();
            return tokens.every(tok => hay.includes(tok));
        })
        : list;
    return {
        items: matched.slice(0, cap),
        totalMatched: matched.length,
        totalAll: list.length,
    };
}

/**
 * Resolves whether the effective LLM route for `purpose` ('story' | 'helper')
 * targets a remote API, matching server `createLlmRouter.resolveTargetMode`.
 * Accepts either a router status object (`store.state.models.routing`) or a
 * pre-resolved route descriptor (`{ effective }` / `{ mode }` / `{ isRemote }`).
 */
export function isEffectiveRouteRemote(route, {
    purpose = 'story',
    isTry = false,
    tryLocalOnly = false,
} = {}) {
    if (!route || typeof route !== 'object') return false;
    const lockedLocal = Boolean(isTry && (tryLocalOnly || route.tryLocalOnly || route.localOnly));

    if (route.apiEnabled === undefined) {
        if (lockedLocal) return false;
        if (typeof route.isRemote === 'boolean') return route.isRemote;
        const resolved = String(route.effective || route.mode || '').trim().toLowerCase();
        if (resolved === 'api' || resolved === 'remote') return true;
        if (resolved === 'local') return false;
        return false;
    }

    if (!route.apiEnabled) return false;
    if (lockedLocal) return false;

    const p = purpose === 'helper' ? 'helper' : 'story';
    const explicitRoute = String((p === 'helper' ? route.helperRoute : route.storyRoute) || '').trim().toLowerCase();

    if (isTry && route.localAvailable === undefined) {
        const effTry = String(route.effectiveTryMode || '').trim().toLowerCase();
        if (effTry === 'local' || effTry === 'api-blocked' || effTry === 'unavailable') return false;
    }

    const localAvailable = route.localAvailable === undefined
        ? (explicitRoute === 'local')
        : Boolean(route.localAvailable);

    if (isTry) {
        let triesPolicy;
        if (route.remoteTries === false) {
            triesPolicy = 'block';
        } else if (route.remoteTries === true) {
            triesPolicy = 'allow';
        } else {
            const raw = String(route.remoteTries || '').trim().toLowerCase();
            triesPolicy = REMOTE_TRIES_MODES.includes(raw) ? raw : 'auto';
        }

        if (triesPolicy === 'block') return false;
        if (triesPolicy === 'auto') return !localAvailable;
        if (explicitRoute === 'api') return true;
        return !localAvailable;
    }

    if (explicitRoute === 'api') return true;
    return !localAvailable;
}
