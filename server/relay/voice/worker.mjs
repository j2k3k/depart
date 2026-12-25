/**
 * Layer 2: Speech synthesis worker (`mlx` local Python subprocess, `openai-tts` HTTP, or `none`).
 *
 * - Fair round-robin across 3+ concurrent users via per-user `lastServedAt` map
 * - Cooperative cancellation + immediate Try unload including `draining` jobs
 * - Event-driven `onIdle` subscription replacing 150ms polling loops
 * - WAV codecs, dramatic cues, and preset catalogs live in `voice/presets.mjs`
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPythonSubprocessEnv, parseLoopbackUrl, safeKill, venvPythonPath } from '../../platform.mjs';
import { anySignal } from '../llm-backend.mjs';
import { TENANT_LIMITS } from '../tenant.mjs';
import {
    SpeechError,
    ttsRoot,
    validateWav,
    normalizeAudioTo24kWav,
    silentRefWav,
} from './presets.mjs';

const DEFAULT_SCRIPT = fileURLToPath(new URL('./worker.py', import.meta.url));

const installedAt = (workerRoot, workerPython) => [workerPython, 'model/model.safetensors', 'base/model.safetensors']
    .every(file => fs.existsSync(path.resolve(workerRoot, file)));

function createIdleNotifier(isIdle) {
    const subs = new Set();
    return {
        notify() {
            if (!isIdle()) return;
            for (const fn of [...subs]) {
                try { fn(); } catch { /* ignore */ }
            }
        },
        onIdle(fn) {
            if (typeof fn !== 'function') return () => {};
            subs.add(fn);
            return () => { subs.delete(fn); };
        },
        clear() { subs.clear(); },
    };
}

function extractVoiceScope(request) {
    return {
        user: String(request?._user || ''),
        tryId: String(request?._tryId || ''),
        ctxKey: request?._ctxKey || '',
    };
}

function matchesVoiceScope(item, { user = '', tryId = '', ctxKey = '' } = {}) {
    if (!item || (!user && !tryId && !ctxKey)) return false;
    return (!user || item.user === user)
        && (!tryId || item.tryId === tryId)
        && (!ctxKey || item.ctxKey === ctxKey);
}

function chooseOpenAiVoice(request, defaultVoice, map = {}) {
    const entries = Object.entries(map || {}).filter(([, v]) => Boolean(v));
    const hint = request?.voiceHint || null;
    for (const directKey of [hint?.speaker, hint?.preset, hint?.subtype, hint?.archetype]) {
        const needle = String(directKey || '').trim().toLowerCase();
        if (!needle) continue;
        const exact = entries.find(([k]) => k.trim().toLowerCase() === needle);
        if (exact) return String(exact[1]);
    }
    const inst = String(hint?.instruct || request?.instruct || '').toLowerCase();
    for (const [k, v] of entries) if (inst.includes(k.toLowerCase())) return String(v);
    const brit = /\b(?:british|english|scottish|irish|welsh)\b/.test(inst);
    if (/\bfeminine\b/.test(inst)) return brit ? (map.britishFemale || 'shimmer') : (map.female || 'nova');
    if (/\bmasculine\b/.test(inst)) {
        if (/\b(?:low|baritone|elderly|middle-aged)\b/.test(inst)) return map.deepMale || 'onyx';
        return brit ? (map.britishMale || 'fable') : (map.male || 'echo');
    }
    return defaultVoice || 'alloy';
}

function createOpenAiSpeechWorker({ endpoint, model, defaultVoice, apiKey, voiceMap, fetchImpl = globalThis.fetch }) {
    let closed = false;
    let inFlight = 0;
    const active = new Set(); // { ctl, user, tryId, ctxKey }
    const idleNotifier = createIdleNotifier(() => !closed && inFlight === 0);
    const resolvedEndpoint = endpoint ?? (process.env.DEPART_TTS_ENDPOINT || '');
    const resolvedModel = model || process.env.DEPART_TTS_MODEL || 'tts-1';
    const resolvedDefaultVoice = defaultVoice || process.env.DEPART_TTS_VOICE || 'alloy';
    const resolvedApiKey = apiKey ?? (process.env.DEPART_TTS_API_KEY || '');
    const resolvedVoiceMap = (voiceMap && typeof voiceMap === 'object' && !Array.isArray(voiceMap)) ? { ...voiceMap } : {};
    const resolveBase = () => parseLoopbackUrl(resolvedEndpoint);
    const isAvailable = () => !closed && Boolean(resolveBase());
    const pause = () => { for (const entry of active) entry.ctl.abort(); active.clear(); };
    const cancelMatching = (filter = {}) => {
        for (const entry of [...active]) {
            if (matchesVoiceScope(entry, filter)) {
                entry.ctl.abort();
                active.delete(entry);
            }
        }
    };

    async function render(request, signal, piece) {
        signal?.throwIfAborted();
        if (closed) throw new SpeechError('voice_stopped');
        if (request?.prepare) return true;
        if (request?.forReference) return silentRefWav();
        const base = resolveBase();
        if (!base) throw new SpeechError('voice_missing');
        const scope = extractVoiceScope(request);
        const ownerUser = scope.user;
        let userInFlight = 0;
        if (ownerUser) {
            for (const item of active) {
                if (item.user === ownerUser) userInFlight++;
            }
        }
        if (inFlight >= TENANT_LIMITS.voiceOpenAiGlobal || (ownerUser && userInFlight >= TENANT_LIMITS.voicePerUser)) {
            throw new SpeechError('voice_busy');
        }
        const text = String(request?.text || '').trim();
        if (!text) throw new SpeechError('worker_audio');
        const ctl = new AbortController();
        const entry = { ctl, ...scope };
        active.add(entry);
        const onAbort = () => ctl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        inFlight++;
        try {
            const voice = chooseOpenAiVoice(request, resolvedDefaultVoice, resolvedVoiceMap);
            const instructions = String(request?.voiceHint?.instruct || request?.instruct || '').trim().slice(0, 800);
            const res = await fetchImpl(`${base}/v1/audio/speech`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(resolvedApiKey ? { Authorization: `Bearer ${resolvedApiKey}` } : {}) },
                body: JSON.stringify({
                    model: resolvedModel,
                    input: text,
                    voice,
                    response_format: 'wav',
                    ...(instructions ? { instructions } : {}),
                }),
                signal: anySignal([ctl.signal, AbortSignal.timeout(120000)]),
                redirect: 'error',
            });
            if (!res.ok) {
                await res.text?.().catch(() => '');
                throw new SpeechError('worker_audio');
            }
            const wav = normalizeAudioTo24kWav(Buffer.from(await res.arrayBuffer()));
            if (piece && wav.length > 44 + 4800) {
                const head = wav.subarray(44, wav.length - 2400);
                const even = head.subarray(0, head.length - (head.length % 2));
                if (even.length) piece(Buffer.from(even));
            }
            return wav;
        } catch (err) {
            if (signal?.aborted) throw signal.reason;
            throw err instanceof SpeechError ? err : new SpeechError('worker_audio');
        } finally {
            inFlight = Math.max(0, inFlight - 1);
            active.delete(entry);
            signal?.removeEventListener('abort', onAbort);
            idleNotifier.notify();
        }
    }

    return {
        directTts: true,
        render,
        prepareBase: () => undefined,
        warmRuntime: () => {},
        interruptWarmup: () => {},
        idleForPreview: () => !closed && inFlight === 0,
        onIdle: idleNotifier.onIdle,
        available: isAvailable,
        pause,
        cancelMatching,
        close() { closed = true; pause(); idleNotifier.clear(); },
    };
}

export function createSpeechWorker(busy = () => false, {
    canPrime = () => false,
    onIdle: subscribeEngineIdle = null,
    launch = spawn,
    available,
    root,
    python,
    script,
    backend,
    endpoint,
    model,
    defaultVoice,
    apiKey,
    voiceMap,
    fetchImpl,
    cancelTimeoutMs = 4000,
} = {}) {
    const resolvedBackend = backend || process.env.DEPART_TTS_BACKEND || (endpoint || process.env.DEPART_TTS_ENDPOINT ? 'openai-tts' : 'mlx');
    if (resolvedBackend === 'none') {
        return {
            render: async () => { throw new SpeechError('voice_missing'); },
            prepareBase: () => undefined,
            warmRuntime: () => {},
            interruptWarmup: () => {},
            idleForPreview: () => false,
            onIdle: () => () => {},
            available: () => false,
            pause: () => {},
            cancelMatching: () => {},
            close: () => {},
        };
    }
    if (resolvedBackend === 'openai-tts') {
        return createOpenAiSpeechWorker({ endpoint, model, defaultVoice, apiKey, voiceMap, fetchImpl });
    }
    const workerRoot = root || ttsRoot;
    const workerPython = python || process.env.DEPART_TTS_PYTHON || venvPythonPath(path.join(workerRoot, 'venv'));
    const workerScript = script || process.env.DEPART_TTS_SCRIPT || DEFAULT_SCRIPT;
    const isAvailable = available || (() => installedAt(workerRoot, workerPython));

    let child;
    let idle;
    let active;
    let draining;
    let wait;
    let unsubWait = null;
    let nextJobId = 1;
    let closed = false;
    let serveSeq = 0;
    const lastServedAt = new Map(); // user -> monotonic serveSeq (fair RR across 3+ users)
    const queue = [];
    const idleNotifier = createIdleNotifier(() => !closed && !active && !draining && !queue.length && !busy());

    function clearBusyWait() {
        clearTimeout(wait);
        wait = null;
        if (unsubWait) {
            try { unsubWait(); } catch { /* ignore */ }
            unsubWait = null;
        }
    }

    function clearDraining() {
        if (!draining) return;
        clearTimeout(draining.timer);
        draining = null;
    }

    function unload() {
        clearTimeout(idle);
        clearDraining();
        const old = child;
        child = null;
        safeKill(old, 'SIGKILL');
    }

    function fail(proc) {
        if (proc !== child) return;
        unload();
        if (active) active.finish(null, 'worker_exit');
        else pump();
    }

    function start() {
        const proc = child = launch(workerPython, ['-B', '-u', workerScript, '--notify-ready'], {
            cwd: workerRoot,
            stdio: ['pipe', 'pipe', 'ignore'],
            env: buildPythonSubprocessEnv({ root: workerRoot, minimal: true }),
        });
        proc.on('error', () => fail(proc));
        proc.on('exit', () => fail(proc));
        proc.stdin.on('error', () => fail(proc));
        proc.stdout.setEncoding('ascii');
        let line = '';
        proc.stdout.on('data', part => {
            if (child !== proc) return;
            line += part;
            if (!proc.imported && line.startsWith('imported\n')) {
                proc.imported = true;
                line = line.slice('imported\n'.length);
                if (proc.standby) void prime(proc);
            }
            if (line.length > 6000000) return fail(proc);
            let end;
            while (child === proc && (active || draining) && (end = line.indexOf('\n')) >= 0) {
                const packet = line.slice(0, end);
                line = line.slice(end + 1);
                if (draining) {
                    if (packet.startsWith('pcm ')) continue;
                    clearDraining();
                    pump();
                    continue;
                }
                if (packet.startsWith('pcm ')) {
                    const pcm = Buffer.from(packet.slice(4), 'base64');
                    try {
                        active.sent += pcm.length;
                        if (!pcm.length || pcm.length % 2 || active.sent > active.limit) {
                            fail(proc);
                            return;
                        }
                        if (active.piece) {
                            try { active.piece(pcm); }
                            catch { active.piece = null; }
                        }
                    } finally { pcm.fill(0); }
                    continue;
                }
                if (packet === 'cancelled' || packet.startsWith('cancelled ')) {
                    active.finish(null, 'voice_stopped');
                    continue;
                }
                let audio;
                if (active.prepare && packet === 'ready') audio = true;
                else try { audio = validateWav(Buffer.from(packet, 'base64'), active.limit); } catch { /* invalid */ }
                active.finish(audio, 'worker_audio');
            }
        });
    }

    function pickNextIndex() {
        let bestIdx = 0;
        let bestServed = Infinity;
        for (let i = 0; i < queue.length; i++) {
            const u = queue[i].user;
            const served = u ? (lastServedAt.get(u) ?? 0) : Infinity;
            if (served < bestServed) {
                bestServed = served;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    function pump() {
        if (active || draining || closed) return;
        clearBusyWait();
        clearTimeout(idle);
        if (!queue.length) {
            idle = setTimeout(unload, 300000);
            idle.unref();
            idleNotifier.notify();
            return;
        }
        if (busy()) {
            const now = Date.now();
            const expired = queue.filter(item => item.prepare || (now - item.waitSince) >= 25000);
            if (expired.length) {
                for (const item of expired) item.finish(null, 'voice_busy', true);
                if (!queue.length) {
                    idle = setTimeout(unload, 300000);
                    idle.unref();
                    idleNotifier.notify();
                    return;
                }
            }
            let remaining = 25000;
            for (const item of queue) {
                const left = 25000 - (now - item.waitSince);
                if (left < remaining) remaining = left;
            }
            remaining = Math.max(1, remaining);
            if (typeof subscribeEngineIdle === 'function') {
                // Event-driven wake from engine.onIdle + single deadline timeout (zero 150ms polling).
                unsubWait = subscribeEngineIdle(() => { if (!busy()) pump(); });
                wait = setTimeout(pump, remaining);
                wait.unref?.();
            } else {
                wait = setTimeout(pump, Math.min(150, remaining));
            }
            return;
        }
        // Fair round-robin selection across 3+ concurrent users via per-user lastServedAt map.
        const pickIdx = pickNextIndex();
        active = queue.splice(pickIdx, 1)[0];
        if (active.user) lastServedAt.set(active.user, ++serveSeq);
        if (!isAvailable()) { unload(); active.finish(null, 'voice_missing'); return; }
        if (!child) start();
        child.standby = null;
        child.importOnly = false;
        child.stdin.write(active.body + '\n');
        active.body = '';
    }

    function render(request, signal, piece) {
        return new Promise((resolve, reject) => {
            signal?.throwIfAborted();
            const scope = extractVoiceScope(request);
            const ownerUser = scope.user;
            const userQueued = ownerUser
                ? queue.filter(q => q.user === ownerUser).length + (active?.user === ownerUser ? 1 : 0)
                : 0;
            if (closed || queue.length >= TENANT_LIMITS.voiceQueueGlobal || (ownerUser && userQueued >= TENANT_LIMITS.voicePerUser)) {
                throw new SpeechError('voice_busy');
            }
            const {
                forReference: _forReference,
                voiceHint: _voiceHint,
                _user: _u,
                _tryId: _t,
                _ctxKey: _ck,
                ...wireRequest
            } = request;
            const jobId = nextJobId++;
            const item = {
                jobId,
                ...scope,
                prepare: request.prepare === 'base',
                waitSince: Date.now(),
                piece,
                sent: 0,
                body: JSON.stringify({
                    ...wireRequest,
                    job_id: jobId,
                    progressive: piece && request.audio ? true : undefined,
                    audio: request.audio?.toString('base64'),
                    identity: request.identity?.toString('base64'),
                    design_anchor: request.design_anchor?.toString('base64'),
                }),
                limit: request.audio ? 4 * 1024 * 1024 : undefined,
                finish(buffer, code = 'voice_stopped', skipPump = false) {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onSignalAbort);
                    if (active === item) active = null;
                    else if (queue.includes(item)) queue.splice(queue.indexOf(item), 1);
                    item.body = '';
                    item.piece = null;
                    if (buffer) resolve(buffer);
                    else reject(signal?.aborted ? signal.reason : new SpeechError(code));
                    if (!skipPump) pump();
                },
            };
            function abort(reasonCode = 'voice_timeout') {
                const isIntentionalStop = signal?.aborted || reasonCode === 'voice_stopped';
                if (active === item) {
                    const proc = child;
                    if (isIntentionalStop && !item.prepare && !item.tryId && proc && !closed && proc.stdin?.writable) {
                        active = null;
                        item.piece = null;
                        const drainTimer = setTimeout(() => {
                            if (draining?.proc === proc) {
                                unload();
                                pump();
                            }
                        }, cancelTimeoutMs);
                        drainTimer.unref?.();
                        draining = {
                            proc,
                            jobId: item.jobId,
                            user: item.user,
                            tryId: item.tryId,
                            ctxKey: item.ctxKey,
                            timer: drainTimer,
                        };
                        try {
                            proc.stdin.write(JSON.stringify({ cmd: 'cancel', job_id: item.jobId }) + '\n');
                        } catch {
                            unload();
                        }
                    } else {
                        unload();
                    }
                }
                // Intentional cancel without signal abort uses 'voice_stopped', never 'voice_timeout'.
                item.finish(null, isIntentionalStop ? 'voice_stopped' : reasonCode);
            }
            const onSignalAbort = () => abort('voice_stopped');
            item.cancel = (code = 'voice_stopped') => abort(code);
            const timer = setTimeout(() => abort('voice_timeout'), 120000);
            signal?.addEventListener('abort', onSignalAbort, { once: true });
            queue.push(item);
            pump();
        });
    }

    function cancelMatching(filter = {}) {
        const { user = '', tryId = '', ctxKey = '', forceUnload = false } = filter;
        if (!user && !tryId && !ctxKey) return;
        const matches = (item) => matchesVoiceScope(item, filter);
        const isUserEviction = Boolean(user && !tryId && !ctxKey);
        const immediate = Boolean(forceUnload || tryId || isUserEviction);
        if (isUserEviction) lastServedAt.delete(user);
        let changed = false;
        for (const item of [...queue]) {
            if (matches(item)) {
                item.finish(null, 'voice_stopped', true);
                changed = true;
            }
        }
        // Immediately unload worker for Try privacy (tryId / draining.tryId), explicit forceUnload,
        // or full-user eviction ({ user } without ctxKey). Normal per-story context releases
        // ({ user, ctxKey } without tryId) let cooperative draining finish without cold-killing MLX.
        if (draining && matches(draining)) {
            if (immediate || draining.tryId) {
                unload();
                changed = true;
            }
        }
        if (active && matches(active)) {
            if (immediate || active.tryId) {
                const cur = active;
                unload();
                cur.finish(null, 'voice_stopped', true);
                changed = true;
            } else {
                active.cancel?.('voice_stopped');
            }
        }
        if (changed) pump();
    }

    function pause() {
        clearBusyWait();
        unload();
        for (const item of queue.splice(0)) item.finish(null, 'voice_stopped');
        active?.finish(null, 'voice_stopped');
    }

    let priming;
    async function prime(proc) {
        const standby = proc.standby;
        const eligible = () => child === proc && proc.standby === standby && standby && !standby.aborted
            && proc.importOnly && !closed && !active && !draining && !queue.length && !busy();
        if (!eligible()) return;
        try { if (!await canPrime() || !eligible()) return; } catch { return; }
        const ctl = priming = new AbortController();
        try {
            await render({ prepare: 'base', silence: true }, anySignal([ctl.signal, standby]));
        } catch { /* optional, real playback can start cold */ }
        finally { if (priming === ctl) priming = null; }
    }

    function interruptWarmup() {
        if (child) child.standby = null;
        priming?.abort();
    }

    function warmRuntime(standby) {
        if (!standby) interruptWarmup();
        if (closed || active || draining || queue.length || !isAvailable() || standby?.aborted) return;
        if (!child) {
            start();
            child.importOnly = true;
        }
        if (standby && child.importOnly) {
            child.standby = standby;
            if (child.imported) void prime(child);
        }
        pump();
    }

    const idleForPreview = () => !closed && !active && !draining && !queue.length && !busy();
    const prepareBase = signal => (!child || child.importOnly) && !active && !draining && !queue.length && !busy()
        ? render({ prepare: 'base' }, signal)
        : undefined;

    return {
        render,
        prepareBase,
        warmRuntime,
        interruptWarmup,
        idleForPreview,
        onIdle: idleNotifier.onIdle,
        available: isAvailable,
        pause,
        cancelMatching,
        close() {
            closed = true;
            pause();
            idleNotifier.clear();
        },
    };
}
