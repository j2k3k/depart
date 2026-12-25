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
import { createPainter } from './painter.mjs';
import { castBackend } from './voice/apple.mjs';
import { createVoiceRelay } from './voice/index.mjs';
import { createAvailableBytes } from './voice/cache.mjs';
import { createMemoryStore } from './memory.mjs';
import { createPromptCache } from './prompt-cache.mjs';
import { createEvictionRegistry, tenantContext } from './tenant.mjs';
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
    const p = options.painter || {};
    const r = options.relay || {};
    const backend = k.backend || 'koboldcpp';
    const provider = p.provider || 'mflux';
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
        painter: {
            provider,
            endpoint: p.endpoint ?? '',
            apiKey: p.apiKey ?? '',
            remoteModel: p.remoteModel ?? '',
            unloadLlm: p.unloadLlm ?? (provider === 'mflux'),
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
    let painter = null;
    let models = null;
    let voices = null;
    let turns = null;
    let tidyTimer = null;
    let tryReapTimer = null;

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
    turns = createTurnRelay({
        engine,
        userKey,
        memory,
        promptCache,
        audioAhead: (turn, chunks) => voices?.prepareAudio(turn, chunks),
        canPredict: () => !!engine?.door.listening && !engine.door.active && !engine.door.holding && !painter?.busy && !models?.busy,
    });
    for (const dirs of await listDirs()) {
        recoverCommits(dirs.root);
    }
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    const painterTargetsSameKcpp = Boolean(
        engine.capabilities.canUnload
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

    if (await engine.listen()) {
        painter.startPruneTimer();
        console.info(`[depart-relay] Engine gateway ready -> ${engine.capabilities.label} on ${cfg.kcpp.host}:${cfg.kcpp.port}`);
    } else {
        console.warn(`[depart-relay] Engine gateway could not initialize for ${engine.capabilities.label} on ${cfg.kcpp.host}:${cfg.kcpp.port}`);
    }

    router.get('/ping', (_request, response) => {
        response.json({
            ok: true,
            version: PROTOCOL_VERSION,
            backend: engine.capabilities.backend,
            voiceCast: castBackend(cfg.tts?.root),
            tryGuard: engine.capabilities.supportsTryGuard,
            voiceReplay: true,
            audioAhead: true,
            audioReadyAtTap: true,
            audioWindow: true,
            predict: true,
            idleBudget: true,
            memoryCache: engine.capabilities.canBorrowKv,
            tryCache: engine.capabilities.canBorrowKv && !!readAdminPassword(),
        });
    });

    router.get('/health', (request, response) => {
        const problems = painter?.problems() || [];
        const { isAdmin } = tenantContext(request);
        const door = engine?.door || null;
        response.json({
            ok: true,
            version: PROTOCOL_VERSION,
            backend: engine.capabilities.backend,
            voiceCast: castBackend(cfg.tts?.root),
            tryGuard: engine.capabilities.supportsTryGuard,
            frontDoor: isAdmin
                ? door
                : (door ? { backend: door.backend, listening: door.listening, holding: door.holding } : null),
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
    // Separate ttsBusy from llmBusy so openai-tts runs independently of local LLM GPU,
    // while LLM-backed voice casting & voice design still respect active story turns/painting.
    const llmBusy = () => !!(painter?.gpuExclusiveBusy || models?.busy || engine?.busy || engine?.door.active || engine?.door.holding || !engine?.door.listening);
    const ttsBusy = () => (cfg.tts?.backend === 'openai-tts' ? false : llmBusy());
    voices = createVoiceRelay({
        memory,
        userKey,
        engine,
        storyEvents,
        tts: cfg.tts,
        canPrime: async () => (await availableMemoryGB()) >= 6,
        busy: ttsBusy,
        llmBusy,
        replayFree,
    });
    router.post('/voices', voices.handle);

    models.registerRoutes(router, { userKey, requireAdmin: options.requireAdmin });
    turns.registerRoutes(router);
    registerPaintRoutes(router, { painter, engine, memory, userKey, matchesTry, staleTry });
    registerMemoryRoutes(router, {
        memory,
        voices,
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
        painter,
        models,
        voices,
        turns,
        stopWorkFor,
        evictUser: eviction.evictUser,
        onEvictUser: eviction.onEvictUser,
        backend: engine.capabilities.backend,
        reapIdleTries,
        close,
    };
}
