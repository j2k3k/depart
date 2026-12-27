/**
 * Thin Dual-Engine LLM Router coordinating an optional Local engine (`engine.mjs`)
 * and an optional Remote API engine (`remote-api.mjs`).
 *
 * Single server-side authority for:
 *   - Story vs. Background Helper route selection
 *   - Try-mode privacy policy (`auto` | `allow` | `block`) + `heldStory.localOnly` lock
 *   - Role-scoped UI status (redacting private LAN host/port from non-admin members)
 *   - Live mid-game route/model toggling (`routeEpoch` invalidation, zero relay rebuild)
 */
import {
    DEFAULT_REMOTE_MAX_CONTEXT,
    REMOTE_ROUTES,
    REMOTE_TRIES_MODES,
    clampRemoteMaxContext,
} from '../../shared/lib/remote-providers.js';

export function createLlmRouter({
    localEngine = null,
    remoteEngine = null,
    hasLocal = false,
    apiConfig = {},
    onChanged = null,
} = {}) {
    const localAvailable = Boolean(hasLocal && localEngine);
    const apiEnabled = Boolean(apiConfig.enabled && remoteEngine);

    let storyRoute = !apiEnabled
        ? 'local'
        : (!localAvailable ? 'api' : (REMOTE_ROUTES.includes(apiConfig.storyRoute) ? apiConfig.storyRoute : 'local'));
    let helperRoute = !apiEnabled
        ? 'local'
        : (!localAvailable ? 'api' : (REMOTE_ROUTES.includes(apiConfig.helperRoute) ? apiConfig.helperRoute : 'local'));
    let model = String(apiConfig.model || remoteEngine?.model || '').trim();
    let helperModel = String(apiConfig.helperModel || remoteEngine?.helperModel || '').trim();
    let maxContext = clampRemoteMaxContext(apiConfig.maxContext, DEFAULT_REMOTE_MAX_CONTEXT);
    let remoteTries = REMOTE_TRIES_MODES.includes(apiConfig.remoteTries) ? apiConfig.remoteTries : 'auto';
    let routeEpoch = 1;

    const provider = String(apiConfig.provider || remoteEngine?.capabilities?.provider || 'custom');
    const protocol = String(apiConfig.protocol || remoteEngine?.capabilities?.protocol || 'openai-chat');
    const isPrivateEndpoint = Boolean(remoteEngine?.capabilities?.isPrivateEndpoint || apiConfig.isPrivateEndpoint);
    const adminProviderLabel = String(remoteEngine?.capabilities?.providerHost || '');

    function providerLabelFor(isAdmin) {
        if (!apiEnabled) return '';
        if (isPrivateEndpoint && !isAdmin) return 'Private server';
        return adminProviderLabel || provider;
    }

    function resolveTargetMode(purpose, { isTry = false, heldStory = null } = {}) {
        const p = purpose === 'helper' ? 'helper' : 'story';
        if (isTry) {
            if (heldStory?.localOnly) {
                return localAvailable
                    ? { ok: true, mode: 'local', externalWarning: false }
                    : { ok: false, status: 503, code: 'local_unavailable', error: 'This Try is locked to the host\'s local AI model, which is unavailable.' };
            }
            if (remoteTries === 'block') {
                if (localAvailable) return { ok: true, mode: 'local', externalWarning: false };
                return {
                    ok: false,
                    status: 409,
                    code: 'remote-tries-blocked',
                    error: 'Tries are disabled while using a remote API. Allow remote Tries in Story Tools -> AI or configure a local model.',
                };
            }
            if (remoteTries === 'auto') {
                if (localAvailable) return { ok: true, mode: 'local', externalWarning: false };
                if (apiEnabled) return { ok: true, mode: 'api', externalWarning: true };
                return { ok: false, status: 503, code: 'no_engine', error: 'No AI engine is configured on this host.' };
            }
            // remoteTries === 'allow'
            const active = p === 'helper' ? helperRoute : storyRoute;
            if (active === 'api' && apiEnabled) {
                return { ok: true, mode: 'api', externalWarning: true };
            }
            if (localAvailable) return { ok: true, mode: 'local', externalWarning: false };
            if (apiEnabled) return { ok: true, mode: 'api', externalWarning: true };
            return { ok: false, status: 503, code: 'no_engine', error: 'No AI engine is configured on this host.' };
        }

        const active = p === 'helper' ? helperRoute : storyRoute;
        if (active === 'api' && apiEnabled) {
            return { ok: true, mode: 'api', externalWarning: true };
        }
        if (localAvailable) {
            return { ok: true, mode: 'local', externalWarning: false };
        }
        if (apiEnabled) {
            return { ok: true, mode: 'api', externalWarning: true };
        }
        return { ok: false, status: 503, code: 'no_engine', error: 'No AI engine is configured on this host.' };
    }

    /**
     * Resolves the effective engine, model, context cap, and Try warning state for a call.
     */
    function resolve(purpose = 'story', { tryId = '', isTry = false, heldStory = null, isAdmin = true } = {}) {
        const tryFlag = Boolean(tryId || isTry || heldStory?.isolated);
        const decision = resolveTargetMode(purpose, { isTry: tryFlag, heldStory });
        if (!decision.ok) return decision;

        if (decision.mode === 'api') {
            const targetModel = purpose === 'helper' ? (helperModel || model) : model;
            const effectiveContext = remoteEngine.effectiveContextFor(targetModel);
            return {
                ok: true,
                mode: 'api',
                isRemote: true,
                engine: remoteEngine,
                model: targetModel,
                maxContext,
                effectiveContext,
                externalWarning: true,
                isPrivateEndpoint,
                provider,
                protocol,
                providerLabel: providerLabelFor(isAdmin),
                routeEpoch,
            };
        }

        return {
            ok: true,
            mode: 'local',
            isRemote: false,
            engine: localEngine,
            model: '',
            maxContext: 0,
            effectiveContext: 0,
            externalWarning: false,
            isPrivateEndpoint: false,
            provider: localEngine?.capabilities?.backend || 'koboldcpp',
            protocol: 'local',
            providerLabel: '',
            routeEpoch,
        };
    }

    /**
     * Evaluates effective Try behavior across BOTH story and helper paths.
     * Precedence: 'api-blocked' > 'api-warn' > 'local'.
     */
    function effectiveTryMode(heldStory = null) {
        const s = resolveTargetMode('story', { isTry: true, heldStory });
        const h = resolveTargetMode('helper', { isTry: true, heldStory });
        if (s.code === 'no_engine' && h.code === 'no_engine') return 'unavailable';
        if (s.code === 'remote-tries-blocked' || h.code === 'remote-tries-blocked') return 'api-blocked';
        if ((s.ok && s.mode === 'api') || (h.ok && h.mode === 'api')) return 'api-warn';
        return 'local';
    }

    function getStatus({ isAdmin = false } = {}) {
        const activeStory = resolve('story', { isAdmin });
        const effectiveStoryCtx = activeStory.ok && activeStory.isRemote ? activeStory.effectiveContext : 0;
        return {
            localAvailable,
            apiEnabled,
            provider: apiEnabled ? provider : '',
            protocol: apiEnabled ? protocol : '',
            providerLabel: providerLabelFor(isAdmin),
            isPrivateEndpoint: apiEnabled ? isPrivateEndpoint : false,
            model: apiEnabled ? model : '',
            helperModel: apiEnabled ? helperModel : '',
            maxContext: apiEnabled ? maxContext : 0,
            effectiveContext: effectiveStoryCtx,
            storyRoute,
            helperRoute,
            remoteTries,
            effectiveTryMode: effectiveTryMode(),
            routeEpoch,
        };
    }

    function updateRouting(patch = {}) {
        if (!apiEnabled) {
            throw Object.assign(new Error('Remote API is not enabled on this host.'), { status: 400 });
        }
        let changed = false;

        if (patch.storyRoute !== undefined) {
            const next = String(patch.storyRoute).trim().toLowerCase();
            if (!REMOTE_ROUTES.includes(next)) throw Object.assign(new Error('Invalid storyRoute.'), { status: 400 });
            if (next === 'local' && !localAvailable) throw Object.assign(new Error('No local AI engine is configured.'), { status: 400 });
            if (next !== storyRoute) { storyRoute = next; changed = true; }
        }
        if (patch.helperRoute !== undefined) {
            const next = String(patch.helperRoute).trim().toLowerCase();
            if (!REMOTE_ROUTES.includes(next)) throw Object.assign(new Error('Invalid helperRoute.'), { status: 400 });
            if (next === 'local' && !localAvailable) throw Object.assign(new Error('No local AI engine is configured.'), { status: 400 });
            if (next !== helperRoute) { helperRoute = next; changed = true; }
        }
        if (patch.model !== undefined) {
            const next = String(patch.model || '').trim().slice(0, 200);
            if (!next) throw Object.assign(new Error('Model ID cannot be empty.'), { status: 400 });
            if (next !== model) { model = next; changed = true; }
        }
        if (patch.helperModel !== undefined) {
            const next = String(patch.helperModel || '').trim().slice(0, 200);
            if (next !== helperModel) { helperModel = next; changed = true; }
        }
        if (patch.remoteTries !== undefined) {
            const next = String(patch.remoteTries).trim().toLowerCase();
            if (!REMOTE_TRIES_MODES.includes(next)) throw Object.assign(new Error('Invalid remoteTries mode.'), { status: 400 });
            if (next !== remoteTries) { remoteTries = next; changed = true; }
        }

        if (changed) {
            remoteEngine?.updateConfig({ model, helperModel, maxContext });
            routeEpoch++;
            onChanged?.({ storyRoute, helperRoute, model, helperModel, remoteTries, routeEpoch });
        }
        return { changed, status: getStatus({ isAdmin: true }) };
    }

    return {
        localEngine,
        remoteEngine,
        localAvailable,
        apiEnabled,
        resolve,
        effectiveTryMode,
        getStatus,
        updateRouting,
        get storyRoute() { return storyRoute; },
        get helperRoute() { return helperRoute; },
        get remoteTries() { return remoteTries; },
        get routeEpoch() { return routeEpoch; },
        get isStoryRemote() { return storyRoute === 'api' && apiEnabled; },
        get isHelperRemote() { return helperRoute === 'api' && apiEnabled; },
    };
}
