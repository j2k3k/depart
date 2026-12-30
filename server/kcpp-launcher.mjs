/**
 * Shared KoboldCpp model selection, startup-log stage parsing, and process launcher.
 * Used by both CLI (`depart start`) and the Guided Setup `POST /api/setup/start-engine` route
 * so launch flags, password files, and Windows console-hiding behavior stay identical.
 */
import fs from 'node:fs';
import path from 'node:path';
import { safeMkdirSync, spawnWithLogFile } from './platform.mjs';
import { readOrCreateSecretFile } from './util.mjs';
import { probeLocalEndpoint } from './setup-probe.mjs';
import { discoverModels } from './relay/models.mjs';
import { loadModelProfiles } from './relay/model-profiles.mjs';

const KOBOLD_READY_MODEL_RE = /koboldcpp\//i;

/** Picks the best configured or discovered `.gguf` story model inside `cfg.modelsDir`. */
export function chooseDefaultModel(cfg) {
    if (cfg.kcpp.defaultModel && fs.existsSync(cfg.kcpp.defaultModel)) return cfg.kcpp.defaultModel;
    const catalog = discoverModels(cfg.modelsDir).filter(m => m.available);
    const profiles = loadModelProfiles(cfg.profiles?.modelProfilesPath);
    const pref = String(cfg.kcpp.defaultModel || profiles?.defaultModel || '').trim();
    if (pref) {
        const exact = path.isAbsolute(pref) ? pref : path.join(cfg.modelsDir, pref);
        if (fs.existsSync(exact)) return exact;
        const lower = pref.toLowerCase();
        const hit = catalog.find(m => m.id === lower || path.basename(m.model).toLowerCase() === lower || m.name.toLowerCase().includes(lower));
        if (hit) return hit.model;
    }
    return catalog[0]?.model || '';
}

/** Maps newly appended KoboldCpp log lines to a user-facing startup stage and percentage. */
export function detectKcppStartupStage(logText) {
    const text = String(logText || '');
    if (/Starting Kobold API|Please connect to custom endpoint|Load Text Model OK:\s*True/i.test(text)) {
        return { pct: 92, label: 'Starting local AI API...' };
    }
    if (/sched_reserve|Flash Attention|compute buffer size|kv_cache|llama_kv_cache/i.test(text)) {
        return { pct: 74, label: 'Allocating context & GPU buffers...' };
    }
    if (/llm_load_tensors|load_tensors|offloaded|CUDA0|Vulkan|Metal|ggml_cuda|Loading model/i.test(text)) {
        return { pct: 46, label: 'Loading model weights into GPU/RAM...' };
    }
    if (/Welcome to KoboldCpp|Attempting to use|Initializing|koboldcpp/i.test(text)) {
        return { pct: 22, label: 'Initializing KoboldCpp engine...' };
    }
    return { pct: 10, label: 'Unpacking KoboldCpp runtime...' };
}

/** Safely reads a trailing UTF-8 slice of a log file starting from `startByte`. */
export function readFileSliceUtf8(filePath, startByte = 0, maxBytes = 65536) {
    try {
        const st = fs.statSync(filePath);
        if (st.size <= startByte) return '';
        const avail = st.size - startByte;
        const readLen = Math.min(avail, maxBytes);
        const offset = avail > maxBytes ? st.size - readLen : startByte;
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(filePath, 'r');
        try {
            const n = fs.readSync(fd, buf, 0, readLen, offset);
            return buf.subarray(0, n).toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return '';
    }
}

/**
 * Spawns the trusted configured KoboldCpp binary in quiet admin mode with scoped secrets.
 * Never accepts untrusted binary/model paths — derives everything from resolved `cfg`.
 */
export function spawnManagedKoboldCpp(cfg, {
    gguf = '',
    apiPassword = '',
    adminPassword = '',
    detach = process.platform !== 'win32',
} = {}) {
    const modelPath = gguf || chooseDefaultModel(cfg);
    if (!cfg?.kcpp?.binary || !modelPath) {
        throw new Error('KoboldCpp binary or story model (.gguf) is missing.');
    }
    safeMkdirSync(cfg.dataRoot, { mode: 0o700 });
    safeMkdirSync(cfg.kcpp.adminDir, { mode: 0o700 });
    const kcppTmp = path.join(cfg.modelsDir, 'kcpp-tmp');
    safeMkdirSync(kcppTmp, { mode: 0o700 });

    const effectiveAdminPw = adminPassword || readOrCreateSecretFile(cfg.kcpp.adminPasswordFile, { trailingNewline: true });
    const effectiveApiPw = apiPassword || cfg.kcpp.apiKey || readOrCreateSecretFile(cfg.kcpp.passwordFile, { trailingNewline: true });

    const kcppArgs = [
        '--model', modelPath,
        '--contextsize', String(cfg.kcpp.contextSize),
        '--gpulayers', String(cfg.kcpp.gpuLayers),
        '--threads', String(cfg.kcpp.threads),
        '--port', String(cfg.kcpp.port),
        '--host', cfg.kcpp.host,
        '--batchsize', String(cfg.kcpp.batchSize),
        '--defaultgenamt', String(cfg.kcpp.defaultGenAmt),
        ...(cfg.kcpp.useMlock ? ['--usemlock'] : []),
        '--skiplauncher',
        '--quiet',
        '--admin',
        '--admindir', cfg.kcpp.adminDir,
    ];

    let logStartOffset = 0;
    try { logStartOffset = fs.statSync(cfg.logFile).size; } catch { logStartOffset = 0; }

    const proc = spawnWithLogFile(cfg.kcpp.binary, kcppArgs, {
        logFile: cfg.logFile,
        cwd: cfg.modelsDir,
        detached: detach,
        windowsHide: true,
        env: {
            ...process.env,
            KCPP_ADMINPASSWORD: effectiveAdminPw,
            KCPP_PASSWORD: effectiveApiPw,
            TMPDIR: kcppTmp,
            TEMP: kcppTmp,
            TMP: kcppTmp,
        },
    });
    if (detach) proc.unref();

    return {
        proc,
        modelPath,
        modelBase: path.basename(modelPath),
        logStartOffset,
        detached: detach,
        apiPassword: effectiveApiPw,
        adminPassword: effectiveAdminPw,
    };
}

/**
 * Unified readiness poller for a managed KoboldCpp child process.
 * Enforces /koboldcpp\//i model identity, detects spawn errors and early process
 * exits immediately, tracks log startup stages, and honors abort/timeout controls.
 */
export async function waitForManagedKoboldReady(cfg, {
    proc = null,
    logFile = cfg?.logFile || '',
    logStartOffset = 0,
    apiPassword = '',
    timeoutMs = 180_000,
    pollIntervalMs = 750,
    probeEveryTicks = 1,
    probeTimeoutMs = 2000,
    probeImmediate = false,
    unrefTimer = false,
    signal = null,
    onProgress = null,
    probeImpl = null,
    fetchImpl = null,
    now = () => Date.now(),
} = {}) {
    let spawnError = null;
    let exitInfo = null;
    if (proc && ((proc.exitCode !== null && proc.exitCode !== undefined) || proc.signalCode)) {
        exitInfo = { code: proc.exitCode ?? null, signal: proc.signalCode ?? null };
    }

    let notifyWake = null;
    const wakeSignal = new Promise((resolve) => { notifyWake = resolve; });
    const triggerWake = () => {
        if (notifyWake) {
            const fn = notifyWake;
            notifyWake = null;
            fn();
        }
    };

    const onProcError = (err) => {
        spawnError = err instanceof Error ? err : new Error(String(err || 'Failed to start KoboldCpp.'));
        triggerWake();
    };
    const onProcExit = (code, sig) => {
        exitInfo = { code: code ?? null, signal: sig ?? null };
        triggerWake();
    };
    const onAbort = () => {
        triggerWake();
    };

    if (!exitInfo && proc && typeof proc.once === 'function') {
        proc.once('error', onProcError);
        proc.once('exit', onProcExit);
    }
    if (signal && !signal.aborted && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
    }

    const startedAt = now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    let tick = 0;

    const checkDone = () => {
        const elapsedMs = Math.max(0, now() - startedAt);
        if (signal?.aborted) return { ready: false, state: 'aborted', model: '', elapsedMs };
        if (spawnError) return { ready: false, state: 'spawn-error', error: spawnError, model: '', elapsedMs };
        if (exitInfo) return { ready: false, state: 'exited', code: exitInfo.code, signal: exitInfo.signal, model: '', elapsedMs };
        return null;
    };

    const sleepWithWake = (ms) => new Promise((resolve) => {
        if (ms <= 0 || signal?.aborted || spawnError || exitInfo) {
            resolve();
            return;
        }
        let finished = false;
        const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        if (unrefTimer) timer.unref?.();
        wakeSignal.then(finish);
    });

    const reportStage = () => {
        const freshLog = logFile ? readFileSliceUtf8(logFile, logStartOffset || 0) : '';
        const stage = detectKcppStartupStage(freshLog);
        const elapsedMs = Math.max(0, now() - startedAt);
        const nudge = Math.min(12, Math.floor((elapsedMs / 1000) / 3));
        const pct = Math.min(96, stage.pct + nudge);
        onProgress?.({ pct, label: stage.label, stage, tick, elapsedMs });
        return { stage, pct, elapsedMs };
    };

    const runProbe = async () => {
        if (typeof probeImpl === 'function') {
            const res = await probeImpl();
            return {
                ok: Boolean(res?.ok ?? res?.running),
                activeModel: String(res?.activeModel ?? res?.loadedModel ?? '').trim(),
            };
        }
        const res = await probeLocalEndpoint({
            backend: 'koboldcpp',
            host: cfg?.kcpp?.host || '127.0.0.1',
            port: cfg?.kcpp?.port || 5011,
            apiKey: apiPassword || '',
            timeoutMs: probeTimeoutMs,
            ...(fetchImpl ? { fetchImpl } : {}),
        });
        return {
            ok: Boolean(res?.ok),
            activeModel: String(res?.activeModel || '').trim(),
        };
    };

    try {
        let early = checkDone();
        if (early) return early;

        for (;;) {
            let shouldProbe = false;
            if (tick === 0 && probeImmediate) {
                reportStage();
                shouldProbe = true;
            } else {
                const remaining = deadline - now();
                if (remaining <= 0) {
                    return { ready: false, state: 'timeout', model: '', elapsedMs: Math.max(0, now() - startedAt) };
                }
                await sleepWithWake(Math.min(pollIntervalMs, remaining));
                tick++;
                early = checkDone();
                if (early) return early;
                const { stage } = reportStage();
                shouldProbe = (tick % Math.max(1, probeEveryTicks) === 0) || stage.pct >= 90 || now() >= deadline;
            }

            if (shouldProbe) {
                const probe = await runProbe().catch(() => ({ ok: false, activeModel: '' }));
                early = checkDone();
                if (early) return early;
                if (probe.ok && KOBOLD_READY_MODEL_RE.test(probe.activeModel)) {
                    return {
                        ready: true,
                        state: 'ready',
                        model: probe.activeModel,
                        elapsedMs: Math.max(0, now() - startedAt),
                    };
                }
            }

            if (tick === 0 && probeImmediate) {
                tick++;
            }
            if (now() >= deadline) {
                return { ready: false, state: 'timeout', model: '', elapsedMs: Math.max(0, now() - startedAt) };
            }
        }
    } finally {
        if (proc) {
            (proc.off || proc.removeListener)?.call(proc, 'error', onProcError);
            (proc.off || proc.removeListener)?.call(proc, 'exit', onProcExit);
        }
        if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort);
        }
    }
}
