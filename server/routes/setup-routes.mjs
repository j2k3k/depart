/**
 * Guided First-Run & Local AI Setup API (/api/setup/*):
 *   - GET  /api/setup/status
 *   - POST /api/setup/probe
 *   - POST /api/setup/apply (transactional Relay hot-swap + decoupled config overrides)
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { DEFAULT_PORTS, resolveConfig } from '../config.mjs';
import { atomicWriteFileSync } from '../util.mjs';
import {
    buildPatchedAddonConfig,
    buildPatchedSetupConfig,
    checkOptionalModulesReady,
    computeAddonTransition,
    computeSetupTransition,
    detectLocalBackends,
    isRelayBusy,
    previewLocalTtsVoice,
    probeLocalEndpoint,
    probeLocalPainterEndpoint,
    probeLocalTtsEndpoint,
    resolvePainterProbeOptions,
    resolveProbeApiKey,
    validateAddonSetupInput,
    validateSetupInput,
} from '../setup.mjs';
import { findKoboldBinary, parseLoopbackUrl, safeKill } from '../platform.mjs';
import {
    chooseDefaultModel,
    detectKcppStartupStage,
    readFileSliceUtf8,
    spawnManagedKoboldCpp,
} from '../kcpp-launcher.mjs';

const MAX_CONCURRENT_VOICE_PREVIEWS = 2;

function asyncRoute(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
        if (res.headersSent) return;
        res.status(500).json({ error: 'Setup request failed.' });
        next?.(err);
    });
}
import { recommendModelsForMemory } from '../../shared/lib/recommended-models.js';
import { downloadKoboldCpp, downloadRecommendedModel } from '../cli/download-ai.mjs';

const OVERRIDE_SECTION_KEYS = ['kcpp', 'painter', 'defaults', 'gate', 'tts', 'relay', 'update', 'profiles'];

function cloneOverrides(src) {
    if (!src || typeof src !== 'object') return {};
    const out = { ...src };
    for (const key of OVERRIDE_SECTION_KEYS) {
        if (src[key] && typeof src[key] === 'object') out[key] = { ...src[key] };
    }
    return out;
}

function relayConfigFingerprint(c) {
    return c ? JSON.stringify([c.kcpp, c.modelsDir, c.imageModelsDir, c.tts, c.painter, c.profiles, c.relay]) : '';
}

export function registerSetupRoutes(app, {
    requireAdmin,
    getConfig,
    setConfig,
    getRelay,
    setRelay,
    buildRelayInstance,
    initialOverrides = {},
    disableRelay = false,
    projectRoot,
    setupProbeTargets = null,
    setupFetch = null,
    launchKoboldImpl = null,
    adminOpLock = null,
    onConfigChanged = null,
    eventBus = null,
    log = () => {},
}) {
    // Snapshot the startup-trusted KoboldCpp target & secret locations so HTTP setup routes
    // can never exfiltrate startup secrets to foreign loopback ports or redirect binary discovery.
    const startupCfg = getConfig();
    const initialKcpp = {
        backend: startupCfg.kcpp.backend,
        host: startupCfg.kcpp.host,
        port: Number(startupCfg.kcpp.port),
        modelsDir: startupCfg.modelsDir || '',
        passwordFile: startupCfg.kcpp.passwordFile || '',
        adminPasswordFile: startupCfg.kcpp.adminPasswordFile || '',
        binary: startupCfg.kcpp.binary || '',
    };

    let baseOverrides = cloneOverrides(initialOverrides);
    let modelsDirLockedByHttp = false;
    let reconfiguringSetup = false;
    let activeVoicePreviews = 0;
    let activeDownload = {
        state: 'idle',
        target: '',
        modelId: '',
        label: '',
        received: 0,
        total: 0,
        pct: 0,
        filename: '',
        error: '',
    };
    let engineLaunch = {
        state: 'idle',
        model: '',
        pct: 0,
        stage: '',
        error: '',
    };
    let managedKcppProc = null;
    let enginePollTimer = null;
    let closed = false;

    const clearEnginePoll = () => {
        if (enginePollTimer) {
            clearInterval(enginePollTimer);
            enginePollTimer = null;
        }
    };

    const router = express.Router();
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    router.get('/status', requireAdmin, asyncRoute(async (_req, res) => {
        try {
            const status = await detectLocalBackends({
                currentCfg: getConfig(),
                ...(setupProbeTargets ? { targets: setupProbeTargets } : {}),
                ...(setupFetch ? { fetchImpl: setupFetch } : {}),
            });
            return res.json({ ok: true, ...status, engineLaunch });
        } catch {
            return res.status(500).json({ error: 'Could not scan local AI backends.' });
        }
    }));

    router.post('/probe', requireAdmin, asyncRoute(async (req, res) => {
        const parsed = validateSetupInput(req.body);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        const resolved = getConfig();
        const { backend, host: probeHost, port: probePort, modelsDir } = parsed.value;
        const transition = computeSetupTransition({
            currentCfg: resolved,
            startupKcpp: initialKcpp,
            patch: parsed.value,
            projectRoot,
        });
        const apiKey = resolveProbeApiKey({
            currentCfg: resolved,
            backend,
            host: probeHost,
            port: probePort,
            // Never auto-send the configured .kcpp-password to an unrelated loopback port.
            modelsDir: modelsDir || (transition.sameAsCurrentTarget && backend === 'koboldcpp' ? resolved.modelsDir : ''),
            protectedPasswordFiles: transition.protectedPasswordFiles,
        });
        const result = await probeLocalEndpoint({
            backend,
            host: probeHost,
            port: probePort,
            apiKey,
            requireAuthChallenge: backend === 'koboldcpp' && !transition.sameAsCurrentTarget,
            ...(setupFetch ? { fetchImpl: setupFetch } : {}),
        });
        return res.json(result);
    }));

    async function commitSetupChange(req, res, { validate, tryError, busyError, logLabel, failError, prepare, respond }) {
        if (req.headers['x-depart-try'] === '1') return res.status(409).json({ error: tryError });
        if (req.gateSigned && !req.gateFresh) {
            return res.status(403).json({ error: 'Confirm your passkey or password before changing host setup.', needFresh: true, code: 'reauth-required' });
        }
        if (reconfiguringSetup || adminOpLock?.isBusy?.()) {
            return res.status(409).json({ error: 'Setup or server update is already in progress.' });
        }
        const parsed = validate(req.body);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        if (isRelayBusy(getRelay())) return res.status(409).json({ error: busyError });
        if (reconfiguringSetup || (adminOpLock && !adminOpLock.acquire('setup'))) {
            return res.status(409).json({ error: 'Setup or server update is already in progress.' });
        }

        reconfiguringSetup = true;
        let rebuilt = null;
        try {
            const resolved = getConfig();
            const hasConfigFile = Boolean(resolved.configPath);
            const plan = prepare(resolved, parsed.value, hasConfigFile);
            const nextResolved = resolveConfig({
                projectRoot: resolved.projectRoot || projectRoot,
                platform: resolved.platform,
                defaultPort: DEFAULT_PORTS.app,
                defaultGatePort: DEFAULT_PORTS.gate,
                configPath: resolved.configPath || '',
                ignoreConfigFile: !hasConfigFile,
                ...(hasConfigFile ? {
                    existsSync: (p) => (p === resolved.configPath ? true : fs.existsSync(p)),
                    readFileSync: (p) => (p === resolved.configPath ? plan.previewConfigJson : fs.readFileSync(p, 'utf8')),
                } : {}),
                overrides: plan.applyOverrides,
            });

            const needsRelay = !disableRelay && (!getRelay() || relayConfigFingerprint(resolved) !== relayConfigFingerprint(nextResolved));
            if (needsRelay) rebuilt = await buildRelayInstance(nextResolved);

            let persisted = false;
            if (hasConfigFile) {
                atomicWriteFileSync(resolved.configPath, plan.previewConfigJson, { mode: 0o600 });
                persisted = true;
            }

            const prevHandle = rebuilt ? getRelay() : null;
            if (rebuilt) {
                setRelay(rebuilt);
                rebuilt = null;
            }
            setConfig(nextResolved);
            baseOverrides = plan.nextBaseOverrides;
            if (plan.nextModelsDirLocked !== undefined) modelsDirLockedByHttp = plan.nextModelsDirLocked;
            onConfigChanged?.();

            if (prevHandle) {
                try { await prevHandle.close(); } catch { /* ignore */ }
            }
            eventBus?.publish('model-changed', { action: 'setup' });
            return res.json(await respond(getConfig(), persisted, plan));
        } catch (err) {
            if (rebuilt?.handle) {
                try { await rebuilt.handle.close(); } catch { /* ignore */ }
            }
            if (err?.status === 409) {
                return res.status(409).json({ error: err.message });
            }
            log(`${logLabel}: ${err?.message || 'Error'}`);
            return res.status(500).json({ error: failError });
        } finally {
            reconfiguringSetup = false;
            adminOpLock?.release('setup');
        }
    }

    router.post('/apply', requireAdmin, asyncRoute((req, res) => commitSetupChange(req, res, {
        validate: validateSetupInput,
        tryError: 'Finish or discard your active Try before changing local AI setup.',
        busyError: 'Cannot change backend while a Try, generation, paint job, or model switch is active.',
        logLabel: 'Setup apply error',
        failError: 'Could not apply local AI setup.',
        prepare(resolved, patch, hasConfigFile) {
            const transition = computeSetupTransition({ currentCfg: resolved, startupKcpp: initialKcpp, patch, projectRoot });
            if (transition.modelsDirChanged && activeDownload.state === 'running') {
                throw Object.assign(new Error('Wait for the active download to finish before changing the models folder.'), { status: 409 });
            }
            const clearPasswordFiles = transition.clearSecrets && !transition.useFreshModelsDirSecrets;
            const nextBaseOverrides = cloneOverrides(baseOverrides);
            delete nextBaseOverrides._resolved;
            delete nextBaseOverrides.kcppPort;
            delete nextBaseOverrides.backend;
            if (resolved.update && typeof resolved.update === 'object') {
                if (hasConfigFile) delete nextBaseOverrides.update;
                else nextBaseOverrides.update = { ...(nextBaseOverrides.update || {}), ...resolved.update };
            }
            if (nextBaseOverrides.kcpp) {
                delete nextBaseOverrides.kcpp.backend;
                delete nextBaseOverrides.kcpp.host;
                delete nextBaseOverrides.kcpp.port;
                delete nextBaseOverrides.kcpp.model;
            }
            if (transition.clearSecrets) {
                delete nextBaseOverrides.kcppPasswordFile;
                delete nextBaseOverrides.adminPasswordFile;
                if (nextBaseOverrides.kcpp) {
                    delete nextBaseOverrides.kcpp.apiKey;
                    delete nextBaseOverrides.kcpp.passwordFile;
                    delete nextBaseOverrides.kcpp.adminPasswordFile;
                }
            }
            if (transition.modelsDirChanged && patch.modelsDir) {
                delete nextBaseOverrides.imageModelsDir;
                if (nextBaseOverrides.kcpp) {
                    delete nextBaseOverrides.kcpp.modelsDir;
                    delete nextBaseOverrides.kcpp.passwordFile;
                    delete nextBaseOverrides.kcpp.adminDir;
                    delete nextBaseOverrides.kcpp.adminPasswordFile;
                }
                if (nextBaseOverrides.painter) delete nextBaseOverrides.painter.imageModelsDir;
                if (hasConfigFile) delete nextBaseOverrides.modelsDir;
                else nextBaseOverrides.modelsDir = patch.modelsDir;
            }
            if (patch.backend !== 'koboldcpp' && (resolved.painter?.provider === 'sd-webui' || resolved.painter?.provider === 'openai-images')) {
                delete nextBaseOverrides.painterUnloadLlm;
                if (!hasConfigFile) nextBaseOverrides.painter = { ...(nextBaseOverrides.painter || {}), unloadLlm: false };
                else if (nextBaseOverrides.painter) delete nextBaseOverrides.painter.unloadLlm;
            }
            if (patch.playerName) {
                if (hasConfigFile) {
                    if (nextBaseOverrides.defaults) delete nextBaseOverrides.defaults.playerName;
                } else {
                    nextBaseOverrides.defaults = { ...(nextBaseOverrides.defaults || {}), playerName: patch.playerName };
                }
            }
            const kcppPatch = {
                backend: patch.backend,
                host: patch.host,
                port: patch.port,
                model: patch.backend === 'openai-compat' ? (patch.model ?? '') : '',
                ...(clearPasswordFiles
                    ? { apiKey: '', passwordFile: '', adminPasswordFile: '' }
                    : (transition.useFreshModelsDirSecrets ? { apiKey: '' } : {})),
            };
            if (!hasConfigFile) nextBaseOverrides.kcpp = { ...(nextBaseOverrides.kcpp || {}), ...kcppPatch };

            const nextModelsDirLocked = modelsDirLockedByHttp || transition.modelsDirChanged;
            if (nextModelsDirLocked) {
                nextBaseOverrides.kcpp = { ...(nextBaseOverrides.kcpp || {}) };
                if (!nextBaseOverrides.kcpp.binary && initialKcpp.binary) nextBaseOverrides.kcpp.binary = initialKcpp.binary;
                nextBaseOverrides.kcpp.allowModelsDirBinaryScan = false;
            }

            const applyOverrides = cloneOverrides(nextBaseOverrides);
            applyOverrides.kcpp = {
                ...(applyOverrides.kcpp || {}),
                ...kcppPatch,
                protectTries: patch.backend === 'koboldcpp' && !clearPasswordFiles
                    ? (baseOverrides.protectTries ?? resolved.kcpp.protectTries ?? true)
                    : false,
                ...(!clearPasswordFiles && transition.useFreshModelsDirSecrets
                    ? {
                        passwordFile: path.join(transition.candidateModelsDir, '.kcpp-password'),
                        adminPasswordFile: path.join(transition.candidateModelsDir, '.kcpp-admin-password'),
                    }
                    : {}),
            };
            if (transition.modelsDirChanged && patch.modelsDir) applyOverrides.modelsDir = patch.modelsDir;
            if (patch.playerName) applyOverrides.defaults = { ...(applyOverrides.defaults || {}), playerName: patch.playerName };
            if (patch.backend !== 'koboldcpp' && (resolved.painter?.provider === 'sd-webui' || resolved.painter?.provider === 'openai-images')) {
                applyOverrides.painter = { ...(applyOverrides.painter || {}), unloadLlm: false };
            }

            const previewConfigJson = hasConfigFile
                ? JSON.stringify(buildPatchedSetupConfig(resolved.configPath, patch, {
                    platform: resolved.platform,
                    fromHttp: true,
                    resolvedBinary: initialKcpp.binary,
                    clearSecrets: transition.clearSecrets,
                    useFreshModelsDirSecrets: transition.useFreshModelsDirSecrets,
                    modelsDirChanged: transition.modelsDirChanged,
                }), null, 2) + '\n'
                : '';

            return { transition, clearPasswordFiles, nextBaseOverrides, applyOverrides, previewConfigJson, nextModelsDirLocked };
        },
        async respond(activeCfg, persisted, { transition, clearPasswordFiles }) {
            const probe = await probeLocalEndpoint({
                backend: activeCfg.kcpp.backend,
                host: activeCfg.kcpp.host,
                port: activeCfg.kcpp.port,
                apiKey: clearPasswordFiles
                    ? ''
                    : resolveProbeApiKey({
                        currentCfg: activeCfg,
                        backend: activeCfg.kcpp.backend,
                        host: activeCfg.kcpp.host,
                        port: activeCfg.kcpp.port,
                        modelsDir: activeCfg.kcpp.backend === 'koboldcpp' ? activeCfg.modelsDir : '',
                        protectedPasswordFiles: transition.protectedPasswordFiles,
                    }),
                requireAuthChallenge: activeCfg.kcpp.backend === 'koboldcpp' && !transition.trustedKcppTarget,
                ...(setupFetch ? { fetchImpl: setupFetch } : {}),
            });
            return {
                ok: true,
                persisted,
                current: {
                    backend: activeCfg.kcpp.backend,
                    host: activeCfg.kcpp.host,
                    port: activeCfg.kcpp.port,
                    model: activeCfg.kcpp.model || '',
                    modelsDir: activeCfg.modelsDir,
                    playerName: activeCfg.defaults.playerName,
                },
                probe,
            };
        },
    })));

    router.post('/probe-addon', requireAdmin, asyncRoute(async (req, res) => {
        const parsed = validateAddonSetupInput(req.body);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        const val = parsed.value;
        const cfg = getConfig();
        if (val.kind === 'tts') {
            if (val.backend !== 'openai-tts') {
                if (val.backend === 'none') return res.json({ ok: true, ready: false, kind: 'tts', backend: 'none', voices: [], models: [] });
                const { ttsReady } = await checkOptionalModulesReady({ ...cfg, tts: { ...cfg?.tts, backend: val.backend } });
                const error = ttsReady ? '' : 'Qwen3-TTS (mlx-audio) files were not found in your local TTS folder.';
                return res.json({ ok: ttsReady, ready: ttsReady, kind: 'tts', backend: val.backend, voices: [], models: [], error });
            }
            const cfgTtsBase = parseLoopbackUrl(cfg?.tts?.endpoint || '', 8880);
            const apiKey = (cfgTtsBase && cfgTtsBase === val.endpoint) ? (cfg?.tts?.apiKey || '') : '';
            const out = await probeLocalTtsEndpoint({ endpoint: val.endpoint, apiKey, ...(setupFetch ? { fetchImpl: setupFetch } : {}) });
            return res.json({ kind: 'tts', backend: val.backend, ready: Boolean(out.ok), ...out });
        }
        if (val.provider !== 'sd-webui' && val.provider !== 'openai-images') {
            if (val.provider === 'none') return res.json({ ok: true, ready: false, kind: 'painter', provider: 'none', models: [] });
            const { painterReady } = await checkOptionalModulesReady({ ...cfg, painter: { ...cfg?.painter, provider: val.provider } });
            const error = painterReady ? '' : 'Local mflux tool or image model folder was not found.';
            return res.json({ ok: painterReady, ready: painterReady, kind: 'painter', provider: val.provider, models: [], error });
        }
        const probeOpts = resolvePainterProbeOptions(cfg, val.provider, val.endpoint);
        const out = await probeLocalPainterEndpoint({
            provider: val.provider,
            endpoint: val.endpoint,
            apiKey: probeOpts.apiKey,
            requireModels: probeOpts.requireModels,
            ...(setupFetch ? { fetchImpl: setupFetch } : {}),
        });
        return res.json({ kind: 'painter', ready: Boolean(out.ok), ...out });
    }));

    router.post('/preview-voice', requireAdmin, asyncRoute(async (req, res) => {
        if (activeVoicePreviews >= MAX_CONCURRENT_VOICE_PREVIEWS) {
            return res.status(429).json({ error: 'A voice preview is already loading. Please wait a moment.' });
        }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const cfg = getConfig();
        const reqEndpoint = parseLoopbackUrl(body.endpoint || cfg?.tts?.endpoint || 'http://127.0.0.1:8880', 8880);
        if (!reqEndpoint) {
            return res.status(400).json({ error: 'Speech server URL must be a local loopback address (e.g. http://127.0.0.1:8880).' });
        }
        const cfgEndpoint = parseLoopbackUrl(cfg?.tts?.endpoint || '', 8880);
        const apiKey = (cfgEndpoint && cfgEndpoint === reqEndpoint) ? (cfg?.tts?.apiKey || '') : '';
        const abortCtl = new AbortController();
        const onClose = () => { if (!res.writableEnded) abortCtl.abort(); };
        res.once('close', onClose);
        activeVoicePreviews++;
        try {
            const out = await previewLocalTtsVoice({
                endpoint: reqEndpoint,
                model: body.model || cfg?.tts?.model || 'kokoro',
                voice: body.voice || cfg?.tts?.defaultVoice || 'af_heart',
                apiKey,
                signal: abortCtl.signal,
                ...(setupFetch ? { fetchImpl: setupFetch } : {}),
            });
            if (res.writableEnded || abortCtl.signal.aborted) return;
            if (!out.ok) return res.status(out.status || 502).json({ error: out.error });
            res.set('Content-Type', out.contentType);
            res.set('X-Content-Type-Options', 'nosniff');
            return res.status(200).send(out.bytes);
        } finally {
            res.off('close', onClose);
            activeVoicePreviews = Math.max(0, activeVoicePreviews - 1);
        }
    }));

    router.post('/apply-addon', requireAdmin, asyncRoute((req, res) => commitSetupChange(req, res, {
        validate: validateAddonSetupInput,
        tryError: 'Finish or discard your active Try before changing optional add-on setup.',
        busyError: 'Cannot change add-on setup while a Try, generation, paint job, or model switch is active.',
        logLabel: 'Add-on setup apply error',
        failError: 'Could not save add-on setup.',
        prepare(resolved, patch, hasConfigFile) {
            const nextBaseOverrides = cloneOverrides(baseOverrides);
            delete nextBaseOverrides._resolved;
            const applyOverrides = cloneOverrides(nextBaseOverrides);
            const transition = computeAddonTransition(resolved, patch);
            if (patch.kind === 'tts') {
                const ttsPatch = {
                    backend: patch.backend,
                    ...(transition.clearSecrets ? { apiKey: '' } : {}),
                    ...(patch.backend === 'openai-tts'
                        ? {
                            endpoint: patch.endpoint,
                            ...(patch.model ? { model: patch.model } : {}),
                            ...(patch.defaultVoice ? { defaultVoice: patch.defaultVoice } : {}),
                        }
                        : { endpoint: '' }),
                };
                if (hasConfigFile) delete nextBaseOverrides.tts;
                else nextBaseOverrides.tts = { ...(nextBaseOverrides.tts || {}), ...ttsPatch };
                applyOverrides.tts = { ...(applyOverrides.tts || {}), ...ttsPatch };
            } else {
                const painterPatch = {
                    provider: patch.provider,
                    ...(transition.clearSecrets ? { apiKey: '' } : {}),
                    ...(patch.provider === 'sd-webui' || patch.provider === 'openai-images'
                        ? {
                            endpoint: patch.endpoint,
                            ...(patch.remoteModel !== undefined ? { remoteModel: patch.remoteModel } : {}),
                            ...(patch.unloadLlm !== undefined ? { unloadLlm: patch.unloadLlm } : {}),
                        }
                        : { endpoint: '' }),
                };
                for (const obj of [nextBaseOverrides, applyOverrides]) {
                    delete obj.painterProvider;
                    delete obj.painterEndpoint;
                    delete obj.painterRemoteModel;
                    delete obj.painterUnloadLlm;
                }
                if (hasConfigFile) delete nextBaseOverrides.painter;
                else nextBaseOverrides.painter = { ...(nextBaseOverrides.painter || {}), ...painterPatch };
                applyOverrides.painter = { ...(applyOverrides.painter || {}), ...painterPatch };
            }
            const previewConfigJson = hasConfigFile
                ? JSON.stringify(buildPatchedAddonConfig(resolved.configPath, patch, { platform: resolved.platform }), null, 2) + '\n'
                : '';
            return { patch, nextBaseOverrides, applyOverrides, previewConfigJson };
        },
        async respond(activeCfg, persisted, { patch }) {
            let probe = null;
            if (patch.kind === 'tts' && activeCfg.tts.backend === 'openai-tts') {
                probe = await probeLocalTtsEndpoint({
                    endpoint: activeCfg.tts.endpoint,
                    apiKey: activeCfg.tts.apiKey,
                    ...(setupFetch ? { fetchImpl: setupFetch } : {}),
                });
            } else if (patch.kind === 'painter' && (activeCfg.painter.provider === 'sd-webui' || activeCfg.painter.provider === 'openai-images')) {
                const probeOpts = resolvePainterProbeOptions(activeCfg, activeCfg.painter.provider, activeCfg.painter.endpoint);
                probe = await probeLocalPainterEndpoint({
                    provider: activeCfg.painter.provider,
                    endpoint: activeCfg.painter.endpoint,
                    apiKey: probeOpts.apiKey,
                    requireModels: probeOpts.requireModels,
                    ...(setupFetch ? { fetchImpl: setupFetch } : {}),
                });
            }
            const localOpt = await checkOptionalModulesReady(activeCfg, {
                probeHttpTtsImpl: patch.kind === 'tts' && probe ? async () => probe : null,
                probeHttpPainterImpl: patch.kind === 'painter' && probe ? async () => probe : null,
            });
            const ready = patch.kind === 'tts' ? localOpt.ttsReady : localOpt.painterReady;
            return {
                ok: true,
                persisted,
                kind: patch.kind,
                ready,
                optional: localOpt,
                tts: {
                    backend: activeCfg.tts.backend,
                    endpoint: activeCfg.tts.endpoint,
                    model: activeCfg.tts.model,
                    defaultVoice: activeCfg.tts.defaultVoice,
                    ready: localOpt.ttsReady,
                },
                painter: {
                    provider: activeCfg.painter.provider,
                    endpoint: activeCfg.painter.endpoint,
                    remoteModel: activeCfg.painter.remoteModel,
                    unloadLlm: activeCfg.painter.unloadLlm,
                    ready: localOpt.painterReady,
                },
                probe,
            };
        },
    })));

    router.get('/download', requireAdmin, (_req, res) => {
        return res.json({ ok: true, download: activeDownload });
    });

    router.post('/download', requireAdmin, asyncRoute(async (req, res) => {
        if (req.headers['x-depart-try'] === '1' || isRelayBusy(getRelay())) {
            return res.status(409).json({ error: 'Finish or discard your active Try or generation before downloading models.' });
        }
        if (reconfiguringSetup || adminOpLock?.isBusy?.()) {
            return res.status(409).json({ error: 'Setup or server update is already in progress.' });
        }
        if (req.gateSigned && !req.gateFresh) {
            return res.status(403).json({ error: 'Confirm your passkey or password before downloading.', needFresh: true, code: 'reauth-required' });
        }
        if (activeDownload.state === 'running') {
            return res.status(409).json({ error: `Already downloading ${activeDownload.label || 'a file'}.`, download: activeDownload });
        }
        const target = String(req.body?.target || '').trim().toLowerCase();
        const modelId = String(req.body?.modelId || '').trim().toLowerCase();
        const cfg = getConfig();
        const modelsDir = cfg?.modelsDir;
        if (!modelsDir) return res.status(400).json({ error: 'No models folder configured.' });

        let chosenModel = null;
        if (target === 'model') {
            const catalog = recommendModelsForMemory(null).models;
            chosenModel = catalog.find(m => m.id.toLowerCase() === modelId && m.hfRepo && m.hfFile) || null;
            if (!chosenModel) return res.status(400).json({ error: 'Choose one of the verified starter story models.' });
        } else if (target !== 'koboldcpp') {
            return res.status(400).json({ error: 'Download target must be "koboldcpp" or "model".' });
        }

        const label = target === 'koboldcpp' ? 'KoboldCpp' : chosenModel.label;
        activeDownload = {
            state: 'running',
            target,
            modelId: chosenModel?.id || '',
            label,
            received: 0,
            total: 0,
            pct: 0,
            filename: '',
            error: '',
        };
        const onProgress = ({ received = 0, total = 0 }) => {
            activeDownload.received = received;
            activeDownload.total = total;
            activeDownload.pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
        };

        void (async () => {
            try {
                const out = target === 'koboldcpp'
                    ? await downloadKoboldCpp({
                        modelsDir,
                        ...(setupFetch ? { fetchImpl: setupFetch } : {}),
                        onProgress,
                    })
                    : await downloadRecommendedModel({
                        model: chosenModel,
                        modelsDir,
                        ...(setupFetch ? { fetchImpl: setupFetch } : {}),
                        onProgress,
                    });
                if (target === 'koboldcpp' && !out.ok) {
                    activeDownload = { ...activeDownload, state: 'error', error: out.reason || 'Download unavailable for this OS.' };
                    return;
                }
                if (target === 'koboldcpp' && out.path) {
                    if (!initialKcpp.binary) initialKcpp.binary = out.path;
                    const latestCfg = getConfig();
                    if (!reconfiguringSetup && !adminOpLock?.isBusy?.()
                        && latestCfg?.modelsDir === modelsDir
                        && latestCfg?.kcpp && !latestCfg.kcpp.binary) {
                        setConfig({ ...latestCfg, kcpp: { ...latestCfg.kcpp, binary: out.path } });
                    }
                }
                activeDownload = {
                    ...activeDownload,
                    state: 'done',
                    pct: 100,
                    filename: out.filename || out.assetName || '',
                    error: '',
                };
            } catch (err) {
                const rawErr = String(err?.message || 'Download failed');
                const safeErr = (modelsDir ? rawErr.split(modelsDir).join('<models>') : rawErr).slice(0, 240);
                activeDownload = {
                    ...activeDownload,
                    state: 'error',
                    error: safeErr,
                };
            }
        })();

        return res.status(202).json({ ok: true, download: activeDownload });
    }));

    router.post('/start-engine', requireAdmin, asyncRoute(async (req, res) => {
        if (req.headers['x-depart-try'] === '1' || isRelayBusy(getRelay())) {
            return res.status(409).json({ error: 'Finish or discard your active Try or turn before starting KoboldCpp.' });
        }
        if (reconfiguringSetup || adminOpLock?.isBusy?.() || activeDownload.state === 'running') {
            return res.status(409).json({ error: 'Wait for setup or downloads to finish before starting KoboldCpp.' });
        }
        if (req.gateSigned && !req.gateFresh) {
            return res.status(403).json({ error: 'Confirm your passkey or password before starting the local AI engine.', needFresh: true, code: 'reauth-required' });
        }
        const cfg = getConfig();
        if (cfg?.kcpp?.backend !== 'koboldcpp') {
            return res.status(400).json({ error: 'Story AI is configured for an external server (Ollama / LM Studio). Start that app on this computer instead.' });
        }
        if (engineLaunch.state === 'starting') {
            return res.status(202).json({ ok: true, engineLaunch });
        }

        const existingProbe = await probeLocalEndpoint({
            backend: 'koboldcpp',
            host: cfg.kcpp.host,
            port: cfg.kcpp.port,
            apiKey: resolveProbeApiKey({
                currentCfg: cfg,
                backend: 'koboldcpp',
                host: cfg.kcpp.host,
                port: cfg.kcpp.port,
                modelsDir: cfg.modelsDir || '',
            }),
            ...(setupFetch ? { fetchImpl: setupFetch } : {}),
        });
        if (existingProbe.ok) {
            engineLaunch = { state: 'ready', model: existingProbe.activeModel || '', pct: 100, stage: 'Ready', error: '' };
            return res.json({ ok: true, alreadyRunning: true, engineLaunch });
        }
        if (existingProbe.authRequired) {
            return res.status(409).json({ error: 'KoboldCpp is already running on this port with a different password. Restart Depart to reconnect.' });
        }

        const allowScan = !modelsDirLockedByHttp && cfg.kcpp.allowModelsDirBinaryScan !== false;
        const trustedBinary = cfg.kcpp.binary || (allowScan ? findKoboldBinary({ modelsDir: cfg.modelsDir, platform: cfg.platform }) : '');
        const gguf = chooseDefaultModel(cfg);
        if (!trustedBinary || !gguf) {
            return res.status(400).json({
                error: !trustedBinary
                    ? 'KoboldCpp engine is not installed yet. Download KoboldCpp in Step 1 first.'
                    : 'No .gguf story model found in your models folder yet. Download a model in Step 1 first.',
            });
        }

        const launchCfg = trustedBinary === cfg.kcpp.binary
            ? cfg
            : { ...cfg, kcpp: { ...cfg.kcpp, binary: trustedBinary } };
        if (trustedBinary !== cfg.kcpp.binary) {
            if (!initialKcpp.binary) initialKcpp.binary = trustedBinary;
            setConfig(launchCfg);
        }

        const spawnFn = launchKoboldImpl || spawnManagedKoboldCpp;
        let launched;
        try {
            launched = spawnFn(launchCfg, {
                gguf,
                detach: process.platform !== 'win32',
            });
        } catch (err) {
            const safeMsg = String(err?.message || 'Could not launch KoboldCpp.').slice(0, 200);
            engineLaunch = { state: 'error', model: path.basename(gguf), pct: 0, stage: '', error: safeMsg };
            return res.status(500).json({ error: safeMsg, engineLaunch });
        }

        const startedAt = Date.now();
        engineLaunch = {
            state: 'starting',
            model: launched.modelBase || path.basename(gguf),
            pct: 12,
            stage: 'Unpacking KoboldCpp runtime…',
            error: '',
        };
        if (launched.proc && !launched.detached) managedKcppProc = launched.proc;

        let exitedEarly = null;
        launched.proc?.once?.('error', (err) => {
            if (engineLaunch.state === 'starting') {
                exitedEarly = err?.message || 'Failed to start KoboldCpp.';
            }
        });
        launched.proc?.once?.('exit', (code, sig) => {
            if (managedKcppProc === launched.proc) managedKcppProc = null;
            if (engineLaunch.state === 'starting') {
                exitedEarly = `KoboldCpp exited before becoming ready (${sig ? `signal ${sig}` : `code ${code ?? 'unknown'}`}). Check depart.log for details.`;
            }
        });

        clearEnginePoll();
        const deadline = startedAt + 180_000;
        let polling = false;
        const pollOnce = async () => {
            if (polling || closed || engineLaunch.state !== 'starting') return;
            polling = true;
            try {
                if (exitedEarly) {
                    clearEnginePoll();
                    engineLaunch = { ...engineLaunch, state: 'error', error: exitedEarly };
                    return;
                }
                const freshLog = launchCfg.logFile ? readFileSliceUtf8(launchCfg.logFile, launched.logStartOffset || 0) : '';
                const stage = detectKcppStartupStage(freshLog);
                const elapsedSec = (Date.now() - startedAt) / 1000;
                const nudge = Math.min(12, Math.floor(elapsedSec / 3));
                engineLaunch = {
                    ...engineLaunch,
                    pct: Math.min(96, stage.pct + nudge),
                    stage: stage.label,
                };
                const probe = await probeLocalEndpoint({
                    backend: 'koboldcpp',
                    host: launchCfg.kcpp.host,
                    port: launchCfg.kcpp.port,
                    apiKey: launched.apiPassword || '',
                    timeoutMs: 1800,
                    ...(setupFetch ? { fetchImpl: setupFetch } : {}),
                });
                if (probe.ok) {
                    clearEnginePoll();
                    engineLaunch = {
                        state: 'ready',
                        model: probe.activeModel || engineLaunch.model,
                        pct: 100,
                        stage: 'Connected and ready',
                        error: '',
                    };
                    eventBus?.publish('model-changed', { action: 'engine-started' });
                    return;
                }
                if (Date.now() >= deadline) {
                    clearEnginePoll();
                    engineLaunch = {
                        ...engineLaunch,
                        state: 'error',
                        error: 'KoboldCpp is taking longer than expected to load. Check depart.log or restart Depart.',
                    };
                }
            } finally {
                polling = false;
            }
        };
        enginePollTimer = setInterval(() => { void pollOnce(); }, 1200);
        enginePollTimer.unref?.();
        void pollOnce();

        return res.status(202).json({ ok: true, engineLaunch });
    }));

    app.use('/api/setup', router);

    return {
        close() {
            closed = true;
            clearEnginePoll();
            if (managedKcppProc) {
                safeKill(managedKcppProc, 'SIGTERM');
                managedKcppProc = null;
            }
        },
    };
}
