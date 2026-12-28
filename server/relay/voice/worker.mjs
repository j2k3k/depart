/**
 * Layer 2: Speech synthesis worker (`mlx` local Python subprocess, `openai-tts` HTTP, or `none`).
 *
 * - Fair round-robin across 3+ concurrent users via per-user `lastServedAt` map
 * - Cooperative cancellation + immediate Try unload including `draining` jobs
 * - Event-driven `onIdle` subscription replacing 150ms polling loops
 * - OpenAI-TTS / Kokoro live voice catalog probe, blend validation + 1-shot retry, speed,
 *   deterministic cast pool differentiation, and bounded streaming audio response reads
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPythonSubprocessEnv, parseLoopbackUrl, safeKill, venvPythonPath } from '../../platform.mjs';
import { anySignal } from '../llm-backend.mjs';
import { TENANT_LIMITS } from '../tenant.mjs';
import {
    MAX_UPLOAD_WAV_BYTES,
    SpeechError,
    ttsRoot,
    validateWav,
    normalizeAudioTo24kWav,
    silentRefWav,
} from './presets.mjs';

const DEFAULT_SCRIPT = fileURLToPath(new URL('./worker.py', import.meta.url));
const SAFE_VOICE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const KOKORO_VOICE_RE = /^[abefhijpz][fm]_[a-z0-9-]+$/i;
const KOKORO_TERM_RE = /^([a-zA-Z0-9._-]{1,64})(?:\((\d+(?:\.\d{1,2})?)\))?$/;
const MAX_TTS_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_VOICE_LIST_BYTES = 256 * 1024;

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

export function validateOpenAiVoiceExpr(raw, { catalog = null, supportsBlend = false } = {}) {
    const clean = String(raw || '').trim();
    if (!clean || clean.length > 128 || clean.includes('..') || clean.includes('/')) return '';
    const catalogSet = Array.isArray(catalog) && catalog.length ? new Set(catalog) : null;
    if (!clean.includes('+')) {
        if (!SAFE_VOICE_ID_RE.test(clean)) return '';
        if (catalogSet && !catalogSet.has(clean)) return '';
        return clean;
    }
    const rawParts = clean.split('+').map(p => p.trim());
    if (rawParts.some(p => !p) || rawParts.length < 2 || rawParts.length > 3) return '';
    const validated = [];
    for (const part of rawParts) {
        const m = KOKORO_TERM_RE.exec(part);
        if (!m) return '';
        const id = m[1];
        if (!SAFE_VOICE_ID_RE.test(id)) return '';
        if (catalogSet && !catalogSet.has(id)) return '';
        if (m[2] !== undefined) {
            const w = Number(m[2]);
            if (!Number.isFinite(w) || w < 0.1 || w > 10) return '';
            validated.push(`${id}(${w})`);
        } else {
            validated.push(id);
        }
    }
    if (!supportsBlend) return validated[0].replace(/\(.*\)$/, '');
    return validated.join('+');
}

function stripVoiceBlend(voice) {
    const first = String(voice || '').split('+')[0]?.trim() || '';
    return first.replace(/\(.*\)$/, '');
}

function hashPick(pool, key) {
    if (!pool.length) return '';
    const h = createHash('sha256').update(String(key || '')).digest().readUInt32BE(0);
    return pool[h % pool.length];
}

function pickFromCatalogPool(catalog, { feminine, masculine, british, deep, seedKey }) {
    if (!Array.isArray(catalog) || catalog.length < 2) return '';
    const kokoro = catalog.filter(v => KOKORO_VOICE_RE.test(v));
    if (kokoro.length < 2) return '';
    const filterBy = (prefixes) => kokoro.filter(v => prefixes.some(p => v.toLowerCase().startsWith(p)));
    let pool = [];
    if (feminine) {
        pool = british ? filterBy(['bf_']) : filterBy(['af_']);
        if (!pool.length) pool = filterBy(['af_', 'bf_', 'ef_', 'ff_', 'if_', 'jf_', 'pf_', 'zf_']);
    } else if (masculine) {
        if (deep && kokoro.includes('am_onyx') && !british) pool = ['am_onyx', 'am_adam', 'bm_lewis'].filter(v => kokoro.includes(v));
        if (!pool.length) pool = british ? filterBy(['bm_']) : filterBy(['am_']);
        if (!pool.length) pool = filterBy(['am_', 'bm_', 'em_', 'im_', 'jm_', 'pm_', 'zm_']);
    } else {
        pool = kokoro;
    }
    return hashPick(pool, seedKey);
}

export function chooseOpenAiVoice(request, defaultVoice, map = {}, { catalog = null, supportsBlend = false } = {}) {
    const safeMapped = v => validateOpenAiVoiceExpr(v, { catalog: null, supportsBlend }) || '';
    const hint = request?.voiceHint || null;
    if (hint?.ttsVoice) {
        const explicit = validateOpenAiVoiceExpr(hint.ttsVoice, { catalog, supportsBlend });
        if (explicit) return explicit;
    }
    const entries = Object.entries(map || {}).filter(([, v]) => Boolean(v));
    for (const directKey of [hint?.speaker, hint?.preset, hint?.subtype, hint?.archetype]) {
        const needle = String(directKey || '').trim().toLowerCase();
        if (!needle) continue;
        const exact = entries.find(([k]) => k.trim().toLowerCase() === needle);
        const picked = exact ? safeMapped(exact[1]) : '';
        if (picked) return picked;
    }
    const inst = String(hint?.instruct || request?.instruct || '').toLowerCase();
    for (const [k, v] of entries) {
        if (inst.includes(k.toLowerCase())) {
            const picked = safeMapped(v);
            if (picked) return picked;
        }
    }
    const brit = /\b(?:british|scottish|irish|welsh|cockney|london|(?:northern|southern|posh|oxford|cambridge)\s+english)\b/.test(inst)
        || /(?<!\b(?:american|australian|canadian|indian|zealand)\s)\benglish\s+(?:accent|reader|voice|gentleman|lady)\b/.test(inst);
    const feminine = /\bfeminine\b/.test(inst);
    const masculine = /\bmasculine\b/.test(inst);
    const deep = /\b(?:low|baritone|elderly|middle-aged)\b/.test(inst);

    if (hint?.autoVariety !== false && (hint?.speaker || hint?.seed !== undefined)) {
        const pooled = pickFromCatalogPool(catalog, {
            feminine,
            masculine,
            british: brit,
            deep,
            seedKey: `${hint.speaker || ''}:${hint.seed ?? ''}`,
        });
        if (pooled) return pooled;
    }
    const fromCatalog = (openAiId, preferred = [], prefixes = []) => {
        if (!Array.isArray(catalog) || !catalog.length || catalog.includes(openAiId)) return openAiId;
        for (const id of preferred) if (catalog.includes(id)) return id;
        for (const pfx of prefixes) {
            const hit = catalog.find(v => v.toLowerCase().startsWith(pfx));
            if (hit) return hit;
        }
        return validateOpenAiVoiceExpr(defaultVoice, { catalog, supportsBlend }) || catalog[0] || openAiId;
    };
    if (feminine) {
        const mapped = safeMapped(brit ? map.britishFemale : map.female);
        return mapped || (brit
            ? fromCatalog('shimmer', ['bf_emma'], ['bf_', 'af_'])
            : fromCatalog('nova', ['af_heart'], ['af_', 'bf_']));
    }
    if (masculine) {
        if (deep) {
            const mapped = safeMapped(map.deepMale);
            return mapped || fromCatalog(
                'onyx',
                brit ? ['bm_lewis', 'bm_george', 'am_onyx'] : ['am_onyx', 'bm_lewis', 'am_adam'],
                brit ? ['bm_', 'am_'] : ['am_', 'bm_'],
            );
        }
        const mapped = safeMapped(brit ? map.britishMale : map.male);
        return mapped || (brit
            ? fromCatalog('fable', ['bm_george', 'bm_lewis'], ['bm_', 'am_'])
            : fromCatalog('echo', ['am_adam', 'am_onyx'], ['am_', 'bm_']));
    }
    return validateOpenAiVoiceExpr(defaultVoice, { catalog, supportsBlend })
        || (Array.isArray(catalog) && catalog[0])
        || safeMapped(defaultVoice)
        || 'alloy';
}

async function readBoundedBuffer(res, maxBytes) {
    const cl = Number(res.headers?.get?.('content-length') || 0);
    if (cl > maxBytes) {
        await res.body?.cancel?.().catch(() => {});
        throw new SpeechError('worker_audio');
    }
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                total += buf.length;
                if (total > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw new SpeechError('worker_audio');
                }
                chunks.push(buf);
            }
            return Buffer.concat(chunks, total);
        } catch (err) {
            await reader.cancel().catch(() => {});
            throw err;
        } finally {
            for (const c of chunks) c.fill(0);
            try { reader.releaseLock(); } catch { /* already released */ }
        }
    }
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length > maxBytes) {
        raw.fill(0);
        throw new SpeechError('worker_audio');
    }
    return raw;
}

function createOpenAiSpeechWorker({ endpoint, model, defaultVoice, apiKey, voiceMap, fetchImpl = globalThis.fetch }) {
    let closed = false;
    let inFlight = 0;
    let blendSupported = null; // null = infer from catalog/model; false = server rejected '+'
    let voiceCache = { at: 0, voices: [] };
    let voiceProbed = false;
    const active = new Set(); // { ctl, user, tryId, ctxKey }
    const idleNotifier = createIdleNotifier(() => !closed && inFlight === 0);
    const resolvedEndpoint = endpoint ?? (process.env.DEPART_TTS_ENDPOINT || '');
    const resolvedModel = model || process.env.DEPART_TTS_MODEL || 'tts-1';
    const resolvedDefaultVoice = defaultVoice || process.env.DEPART_TTS_VOICE || 'alloy';
    const resolvedApiKey = apiKey ?? (process.env.DEPART_TTS_API_KEY || '');
    const resolvedVoiceMap = (voiceMap && typeof voiceMap === 'object' && !Array.isArray(voiceMap)) ? { ...voiceMap } : {};
    const resolveBase = () => parseLoopbackUrl(resolvedEndpoint);
    const isAvailable = () => !closed && Boolean(resolveBase());
    const pause = () => { for (const entry of active) entry.ctl.abort(new SpeechError('voice_stopped')); };
    const cancelMatching = (filter = {}) => {
        for (const entry of [...active]) {
            if (matchesVoiceScope(entry, filter)) {
                entry.ctl.abort(new SpeechError('voice_stopped'));
            }
        }
    };

    function supportsBlendNow(voices = voiceCache.voices) {
        if (blendSupported === false) return false;
        if (Array.isArray(voices) && voices.filter(v => KOKORO_VOICE_RE.test(v)).length >= 2) return true;
        return /kokoro/i.test(resolvedModel);
    }

    async function listVoices({ refresh = false, signal } = {}) {
        const base = resolveBase();
        if (!base || closed) return [];
        if (!refresh && voiceCache.at && (Date.now() - voiceCache.at) < 60000) {
            return voiceCache.voices;
        }
        try {
            const sig = signal ? anySignal([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000);
            const res = await fetchImpl(`${base}/v1/audio/voices`, {
                method: 'GET',
                headers: resolvedApiKey ? { Authorization: `Bearer ${resolvedApiKey}` } : {},
                signal: sig,
                redirect: 'error',
            });
            if (!res.ok) {
                await res.body?.cancel?.().catch(() => {});
                return voiceCache.voices;
            }
            const raw = await readBoundedBuffer(res, MAX_VOICE_LIST_BYTES);
            const data = JSON.parse(raw.toString('utf8'));
            raw.fill(0);
            const rawList = Array.isArray(data?.voices) ? data.voices : (Array.isArray(data) ? data : []);
            const clean = [...new Set(
                rawList
                    .map(v => (typeof v === 'string' ? v.trim() : String(v?.id || v?.name || '').trim()))
                    .filter(v => SAFE_VOICE_ID_RE.test(v)),
            )].slice(0, 256);
            const changed = clean.length !== voiceCache.voices.length || clean.some((v, i) => v !== voiceCache.voices[i]);
            voiceCache = { at: Date.now(), voices: clean };
            if (refresh || changed) blendSupported = null;
            return clean;
        } catch {
            return voiceCache.voices;
        } finally {
            voiceProbed = true;
        }
    }

    async function callSpeechApi(base, { voice, text, instructions, speed }, signal) {
        const payload = {
            model: resolvedModel,
            input: text,
            voice,
            response_format: 'wav',
            ...(instructions ? { instructions } : {}),
            ...(Number.isFinite(speed) && Math.abs(speed - 1.0) >= 0.01 ? { speed: Math.round(Math.min(1.35, Math.max(0.75, speed)) * 100) / 100 } : {}),
        };
        return fetchImpl(`${base}/v1/audio/speech`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(resolvedApiKey ? { Authorization: `Bearer ${resolvedApiKey}` } : {}) },
            body: JSON.stringify(payload),
            signal: anySignal([signal, AbortSignal.timeout(120000)]),
            redirect: 'error',
        });
    }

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
        let rawBuf = null;
        try {
            if (!voiceCache.at && !voiceProbed) await listVoices({ signal: ctl.signal });
            const voice = chooseOpenAiVoice(request, resolvedDefaultVoice, resolvedVoiceMap, {
                catalog: voiceCache.voices,
                supportsBlend: supportsBlendNow(),
            });
            const instructions = String(request?.voiceHint?.instruct || request?.instruct || '').trim().slice(0, 800);
            const speed = Number(request?.voiceHint?.speed ?? request?.speed);
            let res = await callSpeechApi(base, { voice, text, instructions, speed }, ctl.signal);
            if (!res.ok && voice.includes('+') && (res.status === 400 || res.status === 422)) {
                await res.body?.cancel?.().catch(() => {});
                const ids = voice.split('+').map(p => p.trim().replace(/\(.*\)$/, ''));
                if (!voiceCache.voices.length || ids.every(id => voiceCache.voices.includes(id))) {
                    blendSupported = false;
                }
                const fallbackVoice = stripVoiceBlend(voice) || resolvedDefaultVoice;
                res = await callSpeechApi(base, { voice: fallbackVoice, text, instructions, speed }, ctl.signal);
            }
            if (!res.ok) {
                await res.body?.cancel?.().catch(() => {});
                throw new SpeechError('worker_audio');
            }
            rawBuf = await readBoundedBuffer(res, MAX_TTS_RESPONSE_BYTES);
            const wav = normalizeAudioTo24kWav(rawBuf);
            try {
                if (piece && wav.length > 44 + 4800) {
                    const head = wav.subarray(44, wav.length - 2400);
                    const even = head.subarray(0, head.length - (head.length % 2));
                    if (even.length) {
                        const copy = Buffer.from(even);
                        try { piece(copy); } finally { copy.fill(0); }
                    }
                }
                return wav;
            } catch (err) {
                wav.fill(0);
                throw err;
            }
        } catch (err) {
            if (signal?.aborted) throw signal.reason;
            if (ctl.signal.aborted) {
                const reason = ctl.signal.reason;
                throw reason instanceof SpeechError ? reason : new SpeechError('voice_stopped');
            }
            if (err?.name === 'TimeoutError') throw new SpeechError('voice_timeout');
            throw err instanceof SpeechError ? err : new SpeechError('worker_audio');
        } finally {
            rawBuf?.fill(0);
            inFlight = Math.max(0, inFlight - 1);
            active.delete(entry);
            signal?.removeEventListener('abort', onAbort);
            idleNotifier.notify();
        }
    }

    return {
        directTts: true,
        kind: 'openai-tts',
        render,
        listVoices,
        engineInfo: async ({ refresh = false, signal } = {}) => {
            const voices = await listVoices({ refresh, signal });
            return {
                kind: 'openai-tts',
                model: resolvedModel,
                defaultVoice: resolvedDefaultVoice,
                supportsBlend: supportsBlendNow(voices),
                voices,
            };
        },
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
    onNeedGpu = null,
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
            kind: 'none',
            render: async () => { throw new SpeechError('voice_missing'); },
            listVoices: async () => [],
            engineInfo: async () => ({ kind: 'none', model: '', defaultVoice: '', supportsBlend: false, voices: [] }),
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
    const lastServedAt = new Map();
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
                else {
                    const raw = Buffer.from(packet, 'base64');
                    try { audio = validateWav(raw, active.limit); }
                    catch { raw.fill(0); }
                }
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
            if (queue.some(item => !item.prepare) && onNeedGpu?.()) {
                for (const item of queue) {
                    if (!item.prepare) item.waitCapMs = Math.max(item.waitCapMs || 25000, 90000);
                }
            }
            const expired = queue.filter(item => item.prepare || (now - item.waitSince) >= (item.waitCapMs || 25000));
            if (expired.length) {
                for (const item of expired) item.finish(null, 'voice_busy', true);
                if (!queue.length) {
                    idle = setTimeout(unload, 300000);
                    idle.unref();
                    idleNotifier.notify();
                    return;
                }
            }
            let remaining = Infinity;
            for (const item of queue) {
                const cap = item.waitCapMs || 25000;
                const left = cap - (now - item.waitSince);
                if (left < remaining) remaining = left;
            }
            remaining = Math.max(1, Number.isFinite(remaining) ? remaining : 25000);
            if (typeof subscribeEngineIdle === 'function') {
                unsubWait = subscribeEngineIdle(() => { if (!busy()) pump(); });
                wait = setTimeout(pump, remaining);
                wait.unref?.();
            } else {
                wait = setTimeout(pump, Math.min(150, remaining));
            }
            return;
        }
        const pickIdx = pickNextIndex();
        active = queue.splice(pickIdx, 1)[0];
        if (active.user) lastServedAt.set(active.user, ++serveSeq);
        if (!isAvailable()) { unload(); active.finish(null, 'voice_missing'); return; }
        if (!child) start();
        child.standby = null;
        child.importOnly = false;
        active.startTimer?.();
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
                    design_audio: request.design_audio?.toString('base64'),
                }),
                limit: request.audio ? 4 * 1024 * 1024 : MAX_UPLOAD_WAV_BYTES,
                startTimer() {
                    if (timer) return;
                    timer = setTimeout(() => abort('voice_timeout'), 120000);
                },
                finish(buffer, code = 'voice_stopped', skipPump = false) {
                    clearTimeout(timer);
                    timer = null;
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
            let timer = null;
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
                item.finish(null, isIntentionalStop ? 'voice_stopped' : reasonCode);
            }
            const onSignalAbort = () => abort('voice_stopped');
            item.cancel = (code = 'voice_stopped') => abort(code);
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
        for (const item of queue.splice(0)) item.finish(null, 'voice_stopped', true);
        active?.finish(null, 'voice_stopped', true);
        idleNotifier.notify();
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
        kind: 'mlx',
        render,
        listVoices: async () => [],
        engineInfo: async () => ({
            kind: 'mlx',
            model: 'Qwen3-TTS-1.7B',
            defaultVoice: '',
            supportsBlend: false,
            voices: [],
        }),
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
