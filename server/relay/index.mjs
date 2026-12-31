/**
 * Depart Relay: thin coordinator wiring unified engine scheduler, streamed turns,
 * scene painting, model switching, local voices, in-memory Tries, prompt cache,
 * eviction registry, and background tidy/reap timers.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sanitize from 'sanitize-filename';
import { defaultPainterPythonPath } from '../platform.mjs';
import { isSameLoopbackEndpoint } from '../security/boundary.mjs';
import { isPathUnderParent, createKcppAuth, readRegularSecret } from '../util.mjs';
import { recoverCommits } from '../commit-files.mjs';
import { createEngine, availableMemoryGB } from './engine.mjs';
import { createRemoteEngine } from './remote-api.mjs';
import { createLlmRouter } from './llm-router.mjs';
import { createPainter } from './painter.mjs';
import { castBackend } from './voice/apple.mjs';
import { createVoiceRelay } from './voice/index.mjs';
import { createAvailableBytes } from './voice/cache.mjs';
import { createMemoryStore } from './memory.mjs';
import { createPromptCache } from './prompt-cache.mjs';
import { createAdminGuard, createEvictionRegistry, tenantContext } from './tenant.mjs';
import { createTurnRelay } from './turns.mjs';
import { createModelSwitch } from './models.mjs';
import { createModelProfileStore } from './model-profiles.mjs';
import { registerPaintRoutes, picturesOnTheirWay } from './paint-routes.mjs';
import { registerMemoryRoutes } from './memory-routes.mjs';
import { PROTOCOL_VERSION } from '../../shared/lib/constants.js';
import { TIDY, tidyStories as runTidyStories } from './cleanup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_MODELS = path.join(REPO_ROOT, 'models');
const staleTry = response => response.status(409).json({ error: 'This Try is no longer open. Return to the original.' });
const userKey = request => tenantContext(request).user;
const matchesTry = (story, id) => (story?.isolated || id ? !!story && story.id === id : true);

function normalizeRelayConfig(options = {}) {
    const modelsDir = options.modelsDir || DEFAULT_MODELS;
    const k = options.kcpp || {};
    const a = options.api || {};
    const p = options.painter || {};
    const r = options.relay || {};
    const backend = k.backend || 'koboldcpp';
    const provider = p.provider || 'mflux';
    const apiEnabled = Boolean(a.enabled);
    const defaultRoute = (backend === 'none' && apiEnabled) ? 'api' : 'local';
    return {
        modelsDir,
        imageModelsDir: options.imageModelsDir || p.imageModelsDir || path.join(modelsDir, 'image_models'),
        kcpp: {
            backend,
            protectTries: k.protectTries ?? (backend === 'koboldcpp'),
            configuredModel: String(k.model ?? '').trim(),
            apiKey: k.apiKey !== undefined ? String(k.apiKey) : '',
            host: k.host || '127.0.0.1',
            port: k.port ?? 5011,
            adminDir: k.adminDir || path.join(modelsDir, 'kcpp-admin'),
            adminPasswordFile: k.adminPasswordFile !== undefined
                ? k.adminPasswordFile
                : path.join(modelsDir, '.kcpp-admin-password'),
            passwordFile: k.passwordFile,
            minFreeGB: p.minFreeGB ?? k.minFreeGB,
            launchDefaults: options.kcpp ? {
                contextSize: k.contextSize,
                gpuLayers: k.gpuLayers,
                threads: k.threads,
                batchSize: k.batchSize,
                defaultGenAmt: k.defaultGenAmt,
                useMlock: k.useMlock,
            } : null,
        },
        api: {
            enabled: apiEnabled,
            provider: String(a.provider || 'openrouter').trim().toLowerCase(),
            protocol: a.protocol === 'anthropic' ? 'anthropic' : 'openai-chat',
            baseUrl: String(a.baseUrl || '').trim(),
            apiKey: String(a.apiKey || '').trim(),
            model: String(a.model || '').trim(),
            helperModel: String(a.helperModel || '').trim(),
            maxContext: Number(a.maxContext || 32768),
            storyRoute: a.storyRoute || defaultRoute,
            helperRoute: a.helperRoute || defaultRoute,
            remoteTries: a.remoteTries || 'auto',
            privateHosts: Array.isArray(a.privateHosts) ? [...a.privateHosts] : [],
            isPrivateEndpoint: Boolean(a.isPrivateEndpoint),
        },
        painter: {
            provider,
            endpoint: p.endpoint ?? '',
            apiKey: p.apiKey ?? '',
            remoteModel: p.remoteModel ?? '',
            unloadLlm: p.unloadLlm ?? (provider === 'mflux' && backend === 'koboldcpp'),
            python: p.python || defaultPainterPythonPath(),
            script: p.script || path.join(HERE, 'painter.py'),
            model: p.model || path.join(modelsDir, 'zimage', 'mflux-4bit'),
            minFreeGB: p.minFreeGB,
        },
        tts: options.tts || {},
        modelProfilesPath: options.profiles?.modelProfilesPath || '',
        relay: {
            disableTidy: Boolean(r.disableTidy),
            tryIdleTtlMs: r.tryIdleTtlMs,
            tryReapIntervalMs: r.tryReapIntervalMs ?? (10 * 60 * 1000),
            kvBorrow: r.kvBorrow,
        },
    };
}

export async function createRelay(router, options = {}) {
    const cfg = normalizeRelayConfig(options);
    const log = options.log || ((m) => console.info(`[depart-relay] ${m}`));
    const storyEvents = options.storyEvents || null;
    const catalog = options.catalog || storyEvents?.catalog || null;
    const eventBus = options.eventBus || null;
    const publishEvent = (type, payload, opts) => (eventBus?.publish || storyEvents?.publishEvent)?.(type, payload, opts);

    const kcppAuth = createKcppAuth({
        apiKey: cfg.kcpp.apiKey || undefined,
        passwordFile: cfg.kcpp.backend === 'koboldcpp' ? cfg.kcpp.passwordFile : '',
        backend: cfg.kcpp.backend,
    });
    const modelProfiles = createModelProfileStore(cfg.modelProfilesPath);
    const memory = createMemoryStore(cfg.relay.tryIdleTtlMs ? { idleTtlMs: cfg.relay.tryIdleTtlMs } : undefined);
    const promptCache = createPromptCache({ memory });
    const eviction = createEvictionRegistry();
    const tidyStates = new Map(); // userRoot -> { handle, state }
    const listDirs = options.directoriesList || (options.userDirs ? () => [options.userDirs] : () => []);

    let engine = null;
    let remoteEngine = null;
    let llm = null;
    let painter = null;
    let models = null;
    let voices = null;
    let turns = null;
    let tidyTimer = null;
    let tryReapTimer = null;

    const hasLocalBackend = cfg.kcpp.backend !== 'none';
    const readAdminPassword = () => (cfg.kcpp.backend === 'koboldcpp' ? readRegularSecret(cfg.kcpp.adminPasswordFile) : '');

    function stopWorkFor(file, finished, avatar = undefined, user = null, tryId = undefined) {
        const replies = turns.dropFor(file, avatar, user);
        let painting = 0;
        for (const id of painter?.jobsFor(file, { user: user ?? undefined, avatar, tryId }) || []) {
            if (!painter.status(id, user)?.endedAt) {
                painting++;
                painter.cancel(id, user);
            }
            if (!finished) continue;
            const sweep = () => {
                const status = painter.status(id, user);
                if (!status) return;
                if (!status.endedAt) return void setTimeout(sweep, 2000).unref?.();
                finished(new Set(status.results.map(r => r.url)));
            };
            sweep();
        }
        if (!finished) painter?.cancelFor(file, { user: user ?? undefined, avatar, tryId });
        const cleanup = engine?.forget(file, { user: user ?? undefined, avatar, tryId });
        return { replies, painting, cleanup };
    }

    if (hasLocalBackend) {
        engine = createEngine({
            backend: cfg.kcpp.backend,
            configuredModel: cfg.kcpp.configuredModel,
            kcppHost: cfg.kcpp.host,
            kcppPort: cfg.kcpp.port,
            adminPassword: readAdminPassword,
            apiKey: () => cfg.kcpp.apiKey || kcppAuth.resolveKey(),
            protectTries: cfg.kcpp.protectTries,
            passwordFile: cfg.kcpp.adminPasswordFile,
            modelProfiles,
            modelProfilesPath: cfg.modelProfilesPath,
            minFreeGB: cfg.kcpp.minFreeGB,
            kvBorrow: cfg.relay.kvBorrow,
            tryActive: (user, avatar, chat, id) => memory.get(user, chat, avatar)?.id === id,
            tryHeld: (user, avatar, chat) => !!memory.get(user, chat, avatar),
            admitPrediction: (key) => turns.admitPrediction(key),
            cancelPrediction: () => turns.cancelPrediction(),
            onBeforeUnload: async () => {
                await turns?.cancelPrediction?.();
                voices?.pause?.();
            },
            onGeneration: () => voices?.beforeGeneration(),
            onReady: () => {
                if (!engine?.capabilities?.canSwitch) return;
                const owner = engine;
                models?.detectCurrent().then(({ id }) => {
                    if (id && owner === engine) owner.setRestoreTarget(models.ensureConfig(id));
                }).catch(() => {});
            },
            log,
        });
    }

    if (cfg.api.enabled && cfg.api.baseUrl) {
        try {
            remoteEngine = createRemoteEngine(cfg.api, {
                lookupImpl: options.remoteLookup || null,
                transportFactory: options.remoteTransportFactory || null,
                log,
            });
        } catch (err) {
            log(`Remote API disabled (invalid configuration): ${err?.message || err}`);
            remoteEngine = null;
        }
    }

    llm = createLlmRouter({
        localEngine: engine,
        remoteEngine,
        hasLocal: hasLocalBackend && Boolean(engine),
        apiConfig: cfg.api,
        onChanged: () => {
            turns?.clearTokenCache?.();
            models?.clearBreakerCache?.();
            publishEvent('model-changed', { action: 'routing' });
        },
    });

    turns = createTurnRelay({
        engine,
        llm,
        userKey,
        memory,
        promptCache,
        audioAhead: (turn, chunks) => voices?.prepareAudio(turn, chunks),
        canPredict: (ctx) => !llm.isStoryRemote && !!engine?.door.listening && !engine.door.active && !engine.door.holding && Boolean(engine.isStoryWarm(ctx)) && !painter?.busy && !models?.busy,
    });
    for (const dirs of await listDirs()) {
        recoverCommits(dirs.root);
    }
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    const painterTargetsSameKcpp = Boolean(
        engine?.capabilities?.canUnload
        && cfg.painter.endpoint
        && isSameLoopbackEndpoint(
            cfg.painter.endpoint,
            cfg.kcpp.host,
            cfg.kcpp.port,
            cfg.painter.provider === 'openai-images' ? 8080 : 7860,
        ),
    );
    painter = createPainter({
        engine,
        adminPassword: readAdminPassword,
        python: cfg.painter.python,
        script: cfg.painter.script,
        model: cfg.painter.model,
        imageModelsDir: cfg.imageModelsDir,
        provider: cfg.painter.provider,
        endpoint: cfg.painter.endpoint,
        painterApiKey: () => cfg.painter.apiKey || (painterTargetsSameKcpp ? (cfg.kcpp.apiKey || kcppAuth.resolveKey()) : ''),
        remoteModel: cfg.painter.remoteModel,
        unloadLlm: cfg.painter.unloadLlm,
        minFreeGB: cfg.painter.minFreeGB,
        log,
    });

    if (!cfg.relay.disableTidy) {
        const pass = async () => {
            try {
                const liveDirs = await listDirs();
                const liveRoots = new Set(liveDirs.map(d => d.root));
                for (const root of [...tidyStates.keys()]) {
                    if (!liveRoots.has(root)) tidyStates.delete(root);
                }
                for (const dirs of liveDirs) {
                    if (!tidyStates.has(dirs.root)) tidyStates.set(dirs.root, { handle: dirs.handle || '', state: {} });
                    const rec = tidyStates.get(dirs.root);
                    rec.handle = dirs.handle || rec.handle;
                    const r = await runTidyStories(dirs, rec.state, {
                        memory,
                        sanitize,
                        isPathUnderParent,
                        userHandle: dirs.handle || '',
                    });
                    if (r.pictures || r.backups || r.books) {
                        console.info(`[depart-relay] Tidied up for good: ${r.pictures} unused picture(s), ${r.backups} backup(s) and ${r.books} Story Cards copy(ies) of deleted stories`);
                    }
                }
            } catch (error) {
                console.warn('[depart-relay] Tidy-up failed', error.message);
            }
        };
        const loop = () => { pass().finally(() => { tidyTimer = setTimeout(loop, TIDY.everyMs); tidyTimer.unref?.(); }); };
        tidyTimer = setTimeout(loop, 60000);
        tidyTimer.unref?.();
    }

    models = createModelSwitch({
        engine,
        llm,
        backend: cfg.kcpp.backend,
        modelsDir: cfg.modelsDir,
        adminDir: cfg.kcpp.adminDir,
        launchDefaults: cfg.kcpp.launchDefaults,
        modelProfilesPath: cfg.modelProfilesPath,
        minFreeGB: cfg.kcpp.minFreeGB,
        onSwitched: () => {
            turns.clearTokenCache();
            publishEvent('model-changed', {});
        },
        log: (m) => console.info(`[depart-relay] ${m}`),
    });

    painter.startPruneTimer();
    if (engine) {
        if (await engine.listen()) {
            console.info(`[depart-relay] Engine gateway ready -> ${engine.capabilities.label} on ${cfg.kcpp.host}:${cfg.kcpp.port}`);
        } else {
            console.warn(`[depart-relay] Engine gateway could not initialize for ${engine.capabilities.label} on ${cfg.kcpp.host}:${cfg.kcpp.port}`);
        }
    } else if (remoteEngine) {
        console.info(`[depart-relay] Remote API mode ready -> ${remoteEngine.capabilities.label} (${remoteEngine.capabilities.providerHost})`);
    }

    const voiceCastMode = () => {
        if (castBackend(cfg.tts?.root, { appleModels: Boolean(cfg.tts?.appleModels) }) === 'apple') return 'apple';
        const helperRoute = llm.resolve('helper');
        return (helperRoute.ok && helperRoute.engine?.complete) ? 'llm' : 'lexical';
    };

    router.get('/ping', (request, response) => {
        const { isAdmin } = tenantContext(request);
        response.json({
            ok: true,
            version: PROTOCOL_VERSION,
            backend: engine ? engine.capabilities.backend : 'none',
            routing: llm.getStatus({ isAdmin }),
            voiceCast: voiceCastMode(),
            tryGuard: Boolean(engine?.capabilities?.supportsTryGuard),
            voiceReplay: true,
            audioAhead: true,
            audioReadyAtTap: true,
            audioWindow: true,
            predict: !llm.isStoryRemote && Boolean(engine),
            idleBudget: true,
            memoryCache: Boolean(engine?.capabilities?.canBorrowKv),
            tryCache: Boolean(engine?.capabilities?.canBorrowKv && readAdminPassword()),
        });
    });

    router.get('/health', (request, response) => {
        const problems = painter?.problems() || [];
        const { isAdmin } = tenantContext(request);
        const door = engine?.door || null;
        response.json({
            ok: true,
            version: PROTOCOL_VERSION,
            backend: engine ? engine.capabilities.backend : 'none',
            routing: llm.getStatus({ isAdmin }),
            voiceCast: voiceCastMode(),
            tryGuard: Boolean(engine?.capabilities?.supportsTryGuard),
            frontDoor: isAdmin
                ? door
                : (door ? { backend: door.backend, listening: door.listening, holding: door.holding } : null),
            remoteActive: remoteEngine?.activeCount || 0,
            turnsActive: turns?.activeCount?.() || 0,
            kvTelemetry: isAdmin ? (engine?.getKvTelemetry?.() || null) : null,
            painterAvailable: problems.length === 0,
            painterProblems: isAdmin
                ? problems
                : (problems.length ? ['Painting is currently unavailable on this host.'] : []),
            painterBusy: !!painter?.busy,
            modelSwitching: !!models?.busy,
            triesInMemory: isAdmin ? memory.all().length : memory.list(userKey(request)).length,
        });
    });

    const replayFree = createAvailableBytes(availableMemoryGB);
    replayFree.refresh();
    // Separate ttsBusy from llmBusy so openai-tts and remote-API mode never stall on missing localEngine,
    // while local-GPU LLM casting & voice design still respect active local turns/painting.
    const localGpuBusy = () => !!(
        painter?.gpuExclusiveBusy
        || painter?.daemonActive
        || models?.busy
        || (engine && (engine.busy || engine.door.active || engine.door.holding || !engine.door.listening))
    );
    const llmBusy = () => (engine ? localGpuBusy() : false);
    const ttsBusy = () => (cfg.tts?.backend === 'openai-tts' ? false : localGpuBusy());
    const onGpuIdle = (fn) => {
        const unsubs = [];
        if (engine?.onIdle) unsubs.push(engine.onIdle(fn));
        if (painter?.onWarmReleased) unsubs.push(painter.onWarmReleased(fn));
        return () => { for (const u of unsubs) { try { u(); } catch { /* ignore */ } } };
    };
    const releaseWarmPainter = () => {
        const cancelledReread = Boolean(engine?.cancelReread?.());
        const releasedPainter = Boolean(painter?.releaseWarm?.({ skipReread: true }));
        const releasedEngine = Boolean(engine?.releaseWarmExclusive?.({ skipReread: true }));
        return releasedPainter || releasedEngine || cancelledReread;
    };
    voices = createVoiceRelay({
        memory,
        userKey,
        engine,
        llm,
        storyEvents,
        tts: cfg.tts,
        canPrime: async () => (await availableMemoryGB()) >= 6,
        busy: ttsBusy,
        llmBusy,
        onIdle: onGpuIdle,
        onNeedGpu: releaseWarmPainter,
        replayFree,
    });
    router.post('/voices', voices.handle);
    router.post('/voices/upload', voices.handleUpload);

    const adminGuard = createAdminGuard(options.requireAdmin);

    router.get('/remote-models', adminGuard, async (request, response) => {
        if (!remoteEngine) {
            return response.status(400).json({ error: 'Remote API is not enabled on this host.' });
        }
        const refresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
        const abortCtl = new AbortController();
        const onClose = () => { if (!response.writableFinished) abortCtl.abort(); };
        response.once('close', onClose);
        try {
            const res = await remoteEngine.listModels({ refresh, signal: abortCtl.signal });
            if (response.writableEnded) return;
            return response.status(res.ok ? 200 : (res.status || 502)).json({
                ok: res.ok,
                models: res.models || [],
                cached: Boolean(res.cached),
                provider: remoteEngine.capabilities.provider,
                providerLabel: remoteEngine.capabilities.providerHost,
                ...(res.error ? { error: res.error, code: res.code || 'remote_error' } : {}),
            });
        } finally {
            response.off('close', onClose);
        }
    });

    router.post('/routing', adminGuard, async (request, response) => {
        if (request.headers['x-depart-try'] === '1') {
            return response.status(409).json({ error: 'Finish or discard your active Try before changing AI routing.' });
        }
        const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body : {};
        const reqTries = String(body.remoteTries || '').trim().toLowerCase();
        const enablesRemoteTries = reqTries === 'allow' || (reqTries === 'auto' && !llm.localAvailable);
        if (enablesRemoteTries && request.gateSigned && !request.gateFresh) {
            return response.status(403).json({
                error: 'Confirm your passkey or password before allowing Tries on a remote API.',
                needFresh: true,
                code: 'reauth-required',
            });
        }
        try {
            if (typeof options.persistApiRouting === 'function') {
                const result = await options.persistApiRouting(body, {
                    isTry: false,
                    gateSigned: Boolean(request.gateSigned),
                    gateFresh: Boolean(request.gateFresh),
                });
                return response.json(result);
            }
            const { status } = llm.updateRouting(body);
            return response.json({ ok: true, persisted: false, routing: status });
        } catch (err) {
            return response.status(err?.status || 400).json({
                error: String(err?.message || 'Could not update AI routing.'),
                ...(err?.code ? { code: err.code } : {}),
                ...(err?.needFresh ? { needFresh: true } : {}),
            });
        }
    });

    models.registerRoutes(router, { userKey, requireAdmin: options.requireAdmin });
    turns.registerRoutes(router);
    registerPaintRoutes(router, { painter, engine, memory, userKey, matchesTry, staleTry });
    registerMemoryRoutes(router, {
        memory,
        voices,
        llm,
        userKey,
        matchesTry,
        staleTry,
        stopWorkFor,
        picturesOnTheirWay: (file, storyText, avatar, user) => picturesOnTheirWay(painter, file, storyText, avatar, user),
        storyEvents,
        catalog,
        eventBus,
        version: PROTOCOL_VERSION,
    });

    // Register every per-user subsystem on the unified eviction registry (closes all 5 eviction holes).
    eviction.onEvictUser((user) => memory.evictUser(user));
    eviction.onEvictUser((user) => turns?.evictUser?.(user));
    eviction.onEvictUser((user) => promptCache.evictUser(user));
    eviction.onEvictUser((user) => painter?.cancelAllForUser?.(user));
    eviction.onEvictUser((user) => voices?.evictUser?.(user));
    eviction.onEvictUser((user) => models?.clearBreakerCacheForUser?.(user));
    eviction.onEvictUser((user) => engine?.evictUser?.(user));
    eviction.onEvictUser((user) => remoteEngine?.evictUser?.(user));
    eviction.onEvictUser((user, userRoot) => {
        if (userRoot) tidyStates.delete(userRoot);
        for (const [root, rec] of [...tidyStates]) {
            if (rec?.handle === user) tidyStates.delete(root);
        }
    });

    function reapIdleTries(now = Date.now(), ttlMs = undefined) {
        const reaped = memory.reapExpired({
            now,
            ttlMs,
            isBusy: (user, story) => (
                painter?.jobsFor(story.file, { user, avatar: story.avatar, tryId: story.id })?.some(id => !painter.status(id, user)?.endedAt)
                || turns?.hasRunningFor?.(story.file, story.avatar, user)
                || false
            ),
        });
        for (const item of reaped) {
            const { cleanup } = stopWorkFor(item.file, null, item.avatar, item.user, item.id);
            if (cleanup) {
                void Promise.resolve(cleanup)
                    .then((ok) => {
                        if (ok === false) console.warn('[depart-relay] Idle Try private cleanup did not complete immediately; retry scheduled');
                    })
                    .catch((err) => console.warn('[depart-relay] Idle Try cleanup error:', err?.message || err));
            }
        }
        return reaped;
    }

    tryReapTimer = setInterval(() => {
        try { reapIdleTries(); } catch { /* non-fatal */ }
    }, cfg.relay.tryReapIntervalMs);
    tryReapTimer.unref?.();

    async function close() {
        voices?.close();
        clearTimeout(tidyTimer);
        tidyTimer = null;
        clearInterval(tryReapTimer);
        tryReapTimer = null;
        promptCache.clear();
        eviction.clear();
        await turns.shutdown();
        if (remoteEngine) {
            await remoteEngine.close();
            remoteEngine = null;
        }
        if (engine) {
            await engine.close({ beforeRelease: () => painter?.killActiveChildren() });
        } else if (painter) {
            await painter.close();
        }
        painter = null;
        engine = null;
    }

    return {
        memory,
        promptCache,
        engine,
        remoteEngine,
        llm,
        painter,
        models,
        voices,
        turns,
        stopWorkFor,
        evictUser: eviction.evictUser,
        onEvictUser: eviction.onEvictUser,
        backend: engine ? engine.capabilities.backend : 'none',
        reapIdleTries,
        close,
    };
}
