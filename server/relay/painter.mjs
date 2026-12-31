/**
 * Depart Relay: unified image painting batch runner (`mflux` | `sd-webui` | `openai-images` | `none`).
 *
 * Receives an injected `engine` from `relay/index.mjs` for exclusive GPU scheduling when
 * unloading KoboldCpp is required. Owns provider readiness, image model resolution, item
 * validation, and paint batch job state.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildPythonSubprocessEnv, expandHome, parseLoopbackUrl, safeChmodSync, safeKill } from '../platform.mjs';
import { applyPromptRewrites, isSafeAltRefKey, stripRefTags } from '../../shared/lib/pictures.js';
import { anySignal } from './llm-backend.mjs';
import { runHttpPaintItem, listHttpImageModels } from './painter-http.mjs';
import { hasAnyImageModel, listImageModels, resolveImageModel, scanImageCategory } from './image_models.mjs';
import { TENANT_LIMITS, isAdminRole } from './tenant.mjs';

const COMPACT_ZIMAGE_GB = 7.5;

function compactZImageGB(spec) {
    if (!spec || typeof spec !== 'object') return 0;
    const text = `${spec.name || ''} ${spec.path || ''}`.toLowerCase();
    const kind = String(spec.kind || '').toLowerCase();
    const isZImage = kind === 'z-image-turbo' || kind === 'z-image'
        || (!kind && /z[-_]?image/.test(text));
    if (!isZImage) return 0;
    if (spec.quantize === 4) return COMPACT_ZIMAGE_GB;
    if (spec.quantize == null && !/(?:^|[^a-z0-9])8[-_]?bit(?=$|[^a-z0-9])/.test(text)
        && /(?:^|[^a-z0-9])4[-_]?bit(?=$|[^a-z0-9])/.test(text)) {
        return COMPACT_ZIMAGE_GB;
    }
    return 0;
}

function hasHfQwen21() {
    const cache = expandHome(process.env.HF_HUB_CACHE)
        || (process.env.HF_HOME?.trim() ? path.join(expandHome(process.env.HF_HOME), 'hub') : '')
        || (process.env.XDG_CACHE_HOME?.trim() ? path.join(expandHome(process.env.XDG_CACHE_HOME), 'huggingface', 'hub') : '')
        || path.join(os.homedir(), '.cache', 'huggingface', 'hub');
    try {
        const snaps = path.join(cache, 'models--Qwen--Qwen-Image-2.1-Turbo', 'snapshots');
        return fs.readdirSync(snaps).some(n => !n.startsWith('.') && fs.existsSync(path.join(snaps, n, 'transformer')));
    } catch {
        return false;
    }
}

function pickImageModel(spec) {
    if (!spec || typeof spec !== 'object' || (typeof spec.path !== 'string' && typeof spec.name !== 'string')) return null;
    return {
        name: String(spec.name || ''),
        ...(typeof spec.path === 'string' ? { path: spec.path } : {}),
        kind: String(spec.kind || ''),
        quantize: spec.quantize ?? null,
        steps: spec.steps ?? null,
    };
}

function redactJobError(job, err, { maxLen = 0, allowCancelled = false, fallback = '' } = {}) {
    const raw = String(err?.message || err || '');
    if (job?.tryId && (!allowCancelled || raw !== 'Cancelled')) return 'Painting failed.';
    const msg = raw || fallback;
    return maxLen > 0 ? msg.slice(0, maxLen) : msg;
}

function paintTimestampSlug(now = new Date()) {
    return now.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
}

function terminateWithEscalation(proc, graceMs = 1500) {
    if (!proc) return null;
    safeKill(proc, 'SIGTERM');
    const timer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) safeKill(proc, 'SIGKILL');
    }, graceMs);
    timer.unref?.();
    return timer;
}

/** Normalizes a single paint item's slot, refs flag, and prompt (shared by paint-routes & painter). */
export function sanitizePaintItem(item, { forceNoRefs = false } = {}) {
    const slot = item?.slot === 'mature' ? 'mature' : 'standard';
    const refs = forceNoRefs ? false : (item?.refs !== false && slot !== 'mature');
    return {
        ...item,
        slot,
        refs,
        prompt: refs ? String(item?.prompt ?? '').trim() : stripRefTags(item?.prompt),
    };
}

const VALID_EDIT_MODES = new Set(['tweak', 'derive', 'pose', 'scene_tweak']);
const FORBIDDEN_POSE_KEYS = new Set([
    '__proto__', 'prototype', 'constructor',
    ...Object.getOwnPropertyNames(Object.prototype).map(k => k.toLowerCase()),
]);

function cleanNameToken(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function isSafePoseOverrideKey(key) {
    return Boolean(key) && !FORBIDDEN_POSE_KEYS.has(key.toLowerCase()) && !Object.hasOwn(Object.prototype, key);
}

function isSafePoseOverrideValue(val) {
    if (!val) return false;
    if (val.toLowerCase() === 'neutral') return true;
    return isSafeAltRefKey(val);
}

/** Checks a batch request; returns the cleaned items or throws with a reason. */
function cleanItems(items, { forceNoRefs = false, isAdmin = false } = {}) {
    const maxItems = isAdmin ? TENANT_LIMITS.paintMaxItems : TENANT_LIMITS.paintMemberMaxItems;
    const maxSteps = isAdmin ? TENANT_LIMITS.paintMaxSteps : TENANT_LIMITS.paintMemberMaxSteps;
    if (!Array.isArray(items) || !items.length) throw new Error('Nothing to paint');
    if (items.length > maxItems) throw new Error(`At most ${maxItems} pictures at a time`);
    const seenIds = new Set();
    return items.map((rawItem, i) => {
        const item = sanitizePaintItem(rawItem, { forceNoRefs });
        if (!item.prompt) throw new Error('A picture has no prompt');
        if (item.prompt.length > TENANT_LIMITS.paintMaxPrompt) throw new Error('A prompt is too long');
        const side = (v, d) => {
            const n = Math.round((Number(v) || d) / 16) * 16;
            return Math.min(TENANT_LIMITS.paintMaxSide, Math.max(TENANT_LIMITS.paintMinSide, n));
        };
        const seed = Number.isInteger(item?.seed) && item.seed >= 0 ? item.seed : Math.floor(Math.random() * 2 ** 31);
        const parsedSteps = Number.parseInt(item?.steps, 10);
        const steps = Number.isInteger(parsedSteps) && parsedSteps > 0
            ? Math.min(maxSteps, Math.max(1, parsedSteps))
            : undefined;
        const refs = item.refs
            ? Object.entries(item?.ref_images && typeof item.ref_images === 'object' ? item.ref_images : {})
                .filter(([url, b64]) => typeof b64 === 'string' && b64.length <= TENANT_LIMITS.paintMaxRefBytes * 4 / 3 && item.prompt.includes(url))
                .slice(0, TENANT_LIMITS.paintMaxRefs)
            : [];
        const editMode = item.refs && typeof item?.edit_mode === 'string' && VALID_EDIT_MODES.has(item.edit_mode.trim())
            ? item.edit_mode.trim()
            : '';
        const excludeNames = item.refs && Array.isArray(item?.exclude_names)
            ? [...new Set(
                item.exclude_names
                    .slice(0, 64)
                    .map(cleanNameToken)
                    .filter(Boolean),
            )].slice(0, 16)
            : [];
        let poseOverrides = null;
        if (item.refs && item?.pose_overrides && typeof item.pose_overrides === 'object' && !Array.isArray(item.pose_overrides)) {
            const entries = [];
            for (const [k, v] of Object.entries(item.pose_overrides).slice(0, 64)) {
                if (entries.length >= 8) break;
                if (typeof k !== 'string' || typeof v !== 'string' || /[\x00-\x1f\x7f]/.test(v)) continue;
                const cleanKey = cleanNameToken(k).toLowerCase();
                const cleanVal = v.trim();
                if (!isSafePoseOverrideKey(cleanKey) || !isSafePoseOverrideValue(cleanVal)) continue;
                entries.push([cleanKey, cleanVal.toLowerCase() === 'neutral' ? 'neutral' : cleanVal]);
            }
            if (entries.length) poseOverrides = Object.fromEntries(entries);
        }
        const baseId = String(item?.id || '').trim().slice(0, 64) || `p${i + 1}`;
        let id = baseId;
        if (seenIds.has(id)) {
            let suffix = 2;
            while (seenIds.has(`${baseId.slice(0, 56)}-${suffix}`)) suffix++;
            id = `${baseId.slice(0, 56)}-${suffix}`;
        }
        seenIds.add(id);
        const imageModel = pickImageModel(item?.image_model);
        return {
            id,
            prompt: item.prompt,
            seed,
            width: side(item?.width, 896),
            height: side(item?.height, 1152),
            slot: item.slot,
            refs: item.refs,
            ...(steps !== undefined ? { steps } : {}),
            ...(refs.length ? { ref_images: Object.fromEntries(refs) } : {}),
            ...(imageModel ? { image_model: imageModel } : {}),
            ...(editMode ? { edit_mode: editMode } : {}),
            ...(excludeNames.length ? { exclude_names: excludeNames } : {}),
            ...(poseOverrides && Object.keys(poseOverrides).length ? { pose_overrides: poseOverrides } : {}),
        };
    });
}

export function createPainter(o) {
    const log = o.log || ((m) => console.info(`[depart-painter] ${m}`));
    const T = { perItem: 120000, base: 90000, ...(o.timing || {}) };
    const engine = o.engine;
    const provider = o.provider || 'mflux';
    const useHttpProvider = provider === 'sd-webui' || provider === 'openai-images';
    const unloadLlmForHttp = o.unloadLlm !== undefined ? Boolean(o.unloadLlm) : !useHttpProvider;
    const keepWarmEnabled = o.keepWarm !== false;
    const useDaemon = !useHttpProvider && keepWarmEnabled && (String(o.script || '').endsWith('.py') || o.daemonScript === true);
    const canUnloadLlm = () => (engine?.capabilities ? engine.capabilities.canUnload : engine?.backend === 'koboldcpp');
    const resolvePainterKey = () => (typeof o.painterApiKey === 'function' ? o.painterApiKey() : (o.painterApiKey || ''));
    let httpQueue = Promise.resolve();
    let httpBusy = false;
    let warmDaemon = null; // { child, scratch, readyPromise, closedPromise, stopPromise, stopping, activeHandler, errTail, lastUser }
    const jobs = new Map();
    const memberGpuUsage = new Map(); // user -> [{ at, ms }]
    const evictHooks = new Set();
    const closeHooks = new Set();
    const warmReleasedHooks = new Set();

    function notifyWarmReleased() {
        for (const fn of [...warmReleasedHooks]) {
            try { fn(); } catch { /* non-fatal */ }
        }
    }

    function hasActiveExclusivePaint() {
        for (const job of jobs.values()) {
            if (!job.endedAt && job.usesExclusive) return true;
        }
        return false;
    }

    function recordMemberGpuTime(user, ms) {
        if (!user || !(ms > 0)) return;
        const now = Date.now();
        const cutoff = now - TENANT_LIMITS.paintMemberGpuWindowMs;
        const list = (memberGpuUsage.get(user) || []).filter(e => e.at >= cutoff);
        list.push({ at: now, ms });
        memberGpuUsage.set(user, list);
    }

    function memberGpuUsedMs(user) {
        if (!user) return 0;
        const cutoff = Date.now() - TENANT_LIMITS.paintMemberGpuWindowMs;
        const list = (memberGpuUsage.get(user) || []).filter(e => e.at >= cutoff);
        if (list.length) memberGpuUsage.set(user, list);
        else memberGpuUsage.delete(user);
        return list.reduce((sum, e) => sum + e.ms, 0);
    }

    async function runHttpPainterBatch(job, { allowYield = false } = {}) {
        setPhase(job, 'painting');
        const stamp = paintTimestampSlug();
        const abortCtl = new AbortController();
        job.httpAbort = abortCtl;
        const batchStarted = Date.now();
        try {
            const pendingItems = job.items.slice();
            let yielded = false;
            for (let i = 0; i < pendingItems.length; i++) {
                if (job.cancelled) throw new Error('Cancelled');
                const it = pendingItems[i];
                try {
                    const out = await runHttpPaintItem({
                        provider,
                        endpoint: o.endpoint,
                        apiKey: resolvePainterKey(),
                        model: o.remoteModel || '',
                        item: it,
                        painterRules: job.painterRules,
                        signal: anySignal([abortCtl.signal, AbortSignal.timeout(T.perItem)]),
                        fetchImpl: o.fetchImpl,
                    });
                    if (job.cancelled) throw new Error('Cancelled');
                    const filename = `depart-${stamp}-${++job._fileSeq}-${it.seed}.${out.ext}`;
                    const url = job.save(filename, out.bytes);
                    job.results.push({ id: it.id, url, seed: it.seed, seconds: out.seconds, engine: out.engine });
                } catch (err) {
                    if (job.cancelled) throw new Error('Cancelled');
                    job.failed.push({ id: it.id, message: redactJobError(job, err, { maxLen: 200 }) });
                }
                if (allowYield && i + 1 < pendingItems.length && engine?.hasForegroundWaiters?.()) {
                    job.items = pendingItems.slice(i + 1);
                    job._yielded = true;
                    yielded = true;
                    break;
                }
            }
            if (!yielded) {
                job.items = [];
                if (!job.results.length && job.failed.length) {
                    throw new Error(redactJobError(job, job.failed[0].message, { fallback: 'Painting failed' }));
                }
            }
        } finally {
            job.httpAbort = null;
            if (!job.isAdmin) recordMemberGpuTime(job.user, Date.now() - batchStarted);
        }
    }

    let pruneTimer = null;
    const pruneJobs = () => {
        const now = Date.now();
        for (const [id, job] of jobs) if (job.endedAt && now - job.endedAt > 3600000) jobs.delete(id);
    };

    function estimate(job) {
        const left = job.total - job.results.length - job.failed.length;
        const p = job.phase;
        const elapsed = job.phaseAt ? (Date.now() - job.phaseAt) / 1000 : 0;
        if (p === 'painting') {
            const per = job.results.length ? job.results.reduce((a, r) => a + (Number(r.seconds) || 12), 0) / job.results.length : 12;
            return Math.max(0, left * per + 6 - elapsed);
        }
        let s = left * 12 + 6;
        const alreadyWarm = Boolean(warmDaemon && !warmDaemon.stopping && warmDaemon.child?.exitCode === null);
        if (!alreadyWarm && (p === 'queued' || p === 'waiting-for-turn' || p === 'freeing-memory')) s += 15;
        if (!alreadyWarm && p === 'loading-painter') s += 10;
        return Math.max(0, s - elapsed);
    }

    function publicJob(job) {
        return {
            id: job.id,
            chat: job.chat,
            avatar: job.avatar,
            tryId: job.tryId,
            phase: job.phase,
            error: job.error || '',
            total: job.total,
            done: job.results.length,
            results: job.results.map(r => ({ id: r.id, url: r.url, seed: r.seed, seconds: r.seconds, ...(r.engine ? { engine: r.engine } : {}) })),
            modelLabel: job.modelLabel || '',
            failed: job.failed,
            createdAt: job.createdAt,
            endedAt: job.endedAt || 0,
            etaSeconds: job.phase === 'done' || job.phase === 'failed' || job.phase === 'stopping' ? 0 : Math.round(estimate(job)),
        };
    }

    function setPhase(job, phase) {
        job.phase = phase;
        job.phaseAt = Date.now();
    }

    function estimateCoResideNeedGB(job) {
        if (job.tryId || useHttpProvider || o.unloadLlm === false || !job.items?.length) return 0;
        let sharedKey = '';
        let needGB = 0;
        let qwenChecked = null;
        for (const it of job.items) {
            let spec = it.image_model?.path ? it.image_model : null;
            if (!spec) {
                if (it.refs !== false) {
                    if ((it.ref_images && Object.keys(it.ref_images).length)
                        || job.painterRules?.lorasFile
                        || job.painterRules?.poseStates?.length) {
                        return 0;
                    }
                    if (qwenChecked === null) qwenChecked = hasHfQwen21();
                    if (qwenChecked) return 0;
                }
                if (o.model && fs.existsSync(o.model)) {
                    spec = { name: path.basename(o.model), path: o.model, kind: '', quantize: null };
                } else if (o.imageModelsDir) {
                    const std = scanImageCategory(o.imageModelsDir, 'standard');
                    spec = std.find(m => m.kind === 'z-image-turbo') || std[0] || null;
                }
            }
            const itemGB = compactZImageGB(spec);
            if (!(itemGB > 0)) return 0;
            const key = `${spec.kind || ''}|${spec.path || ''}|${spec.quantize ?? ''}`;
            if (sharedKey && sharedKey !== key) return 0;
            sharedKey = key;
            needGB = itemGB;
        }
        return needGB;
    }

    function buildDispatchPayload(job) {
        const hasDefaultModel = Boolean(o.model && fs.existsSync(o.model));
        const stdModels = hasDefaultModel ? [] : scanImageCategory(o.imageModelsDir, 'standard');
        const zimageStd = stdModels.find(m => m.kind === 'z-image-turbo') || null;
        const fallbackStd = zimageStd || stdModels[0] || null;
        const effectiveModel = hasDefaultModel ? o.model : (zimageStd?.path || o.model);
        const fallbackModel = !hasDefaultModel && fallbackStd ? pickImageModel(fallbackStd) : null;
        const dispatchedItems = job.items.map((it) => ({
            ...it,
            prompt: applyPromptRewrites(it.prompt, job.painterRules),
        }));
        return {
            model: effectiveModel,
            ...(fallbackModel ? { fallback_model: fallbackModel } : {}),
            quality: 90,
            items: dispatchedItems,
            painterRules: job.painterRules || {},
        };
    }

    function buildPainterEnv(scratch) {
        const extraEnv = {};
        if (String(o.script).endsWith('fake_painter.mjs') || o.daemonScript === true) {
            for (const [key, value] of Object.entries(process.env)) {
                if (key.startsWith('FAKE_PAINTER_') && value !== undefined) extraEnv[key] = value;
            }
        }
        return buildPythonSubprocessEnv({ scratchDir: scratch, extra: extraEnv });
    }

    function cleanupScratch(dir) {
        if (!dir) return;
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
    }

    function stopWarmDaemon({ force = false } = {}) {
        const d = warmDaemon;
        if (!d) return Promise.resolve();
        if (d.stopPromise) {
            if (force && d.child && d.child.exitCode === null) terminateWithEscalation(d.child, 1500);
            return d.stopPromise;
        }
        d.stopping = true;
        let killTimer = null;
        let safetyTimer = null;
        if (force) {
            killTimer = terminateWithEscalation(d.child, 1500);
        } else {
            try {
                d.child.stdin.write('{"cmd":"shutdown"}\n');
                d.child.stdin.end();
            } catch {
                killTimer = terminateWithEscalation(d.child, 1500);
            }
            if (!killTimer) {
                killTimer = setTimeout(() => {
                    if (d.child && d.child.exitCode === null && d.child.signalCode === null) {
                        terminateWithEscalation(d.child, 1500);
                    }
                }, 2000);
                killTimer.unref?.();
            }
        }
        d.stopPromise = Promise.race([
            d.closedPromise,
            new Promise((resolve) => {
                safetyTimer = setTimeout(() => {
                    if (d.child && d.child.exitCode === null && d.child.signalCode === null) safeKill(d.child, 'SIGKILL');
                    resolve();
                }, 5000);
                safetyTimer.unref?.();
            }),
        ]).finally(() => {
            clearTimeout(killTimer);
            clearTimeout(safetyTimer);
            if (warmDaemon === d) warmDaemon = null;
            cleanupScratch(d.scratch);
            d.scratch = '';
        });
        return d.stopPromise;
    }

    async function ensureWarmDaemon() {
        if (warmDaemon && !warmDaemon.stopping && warmDaemon.child.exitCode === null && warmDaemon.child.signalCode === null) {
            await warmDaemon.readyPromise;
            if (warmDaemon && !warmDaemon.stopping && warmDaemon.child.exitCode === null && warmDaemon.child.signalCode === null) {
                return warmDaemon;
            }
        }
        if (warmDaemon) await stopWarmDaemon({ force: true });

        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-paint-daemon-'));
        safeChmodSync(scratch, 0o700);
        const paintEnv = buildPainterEnv(scratch);
        const paintArgs = String(o.script).endsWith('.py') ? ['-B', o.script, '--daemon'] : [o.script, '--daemon'];
        const child = spawn(o.python, paintArgs, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: paintEnv,
        });

        let resolveReady, rejectReady, resolveClosed;
        let isReady = false;
        const readyPromise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
        readyPromise.catch(() => {});
        const closedPromise = new Promise((res) => { resolveClosed = res; });
        const readyTimer = setTimeout(() => {
            if (!isReady) {
                rejectReady(new Error('Image painter daemon timed out starting'));
                safeKill(child, 'SIGKILL');
            }
        }, 30000);
        readyTimer.unref?.();

        const daemon = {
            child,
            scratch,
            readyPromise,
            closedPromise,
            stopPromise: null,
            stopping: false,
            activeHandler: null,
            errTail: '',
            lastUser: '',
        };
        warmDaemon = daemon;

        child.stdin.on('error', () => { /* early exit may close stdin */ });
        attachNdjsonStdout(child.stdout, {
            onOverflow: (err) => {
                if (!isReady) { isReady = true; clearTimeout(readyTimer); rejectReady(err); }
                daemon.activeHandler?.onFatal?.(err);
                safeKill(child, 'SIGKILL');
            },
            onEvent: (ev) => {
                if (ev.event === 'ready') {
                    if (!isReady) {
                        isReady = true;
                        clearTimeout(readyTimer);
                        resolveReady();
                    }
                    return;
                }
                if (ev.event === 'bye') return;
                daemon.activeHandler?.onEvent?.(ev);
            },
        });
        child.stderr?.on('data', (d) => {
            daemon.errTail = (daemon.errTail + d.toString('utf8')).slice(-600);
        });
        const finishDaemon = (code, err) => {
            clearTimeout(readyTimer);
            if (!isReady) {
                isReady = true;
                if (err) rejectReady(err);
                else {
                    const detail = lastDetailLine(daemon.errTail) || 'no details';
                    rejectReady(new Error(`The painter stopped (${code}): ${detail}`.slice(0, 300)));
                }
            }
            if (warmDaemon === daemon) warmDaemon = null;
            daemon.activeHandler?.onClose?.(code, err);
            cleanupScratch(daemon.scratch);
            daemon.scratch = '';
            resolveClosed();
            notifyWarmReleased();
        };
        child.on('error', (err) => finishDaemon(null, err));
        child.on('close', (code) => finishDaemon(code, null));

        await readyPromise;
        return daemon;
    }

    function lastDetailLine(text) {
        return String(text || '').split('\n').filter(Boolean).slice(-1)[0] || '';
    }

    function attachNdjsonStdout(stdout, { shouldIgnore = null, onOverflow, onEvent }) {
        let buf = '';
        stdout.on('data', (d) => {
            if (shouldIgnore?.()) return;
            buf += d.toString('utf8');
            if (buf.length > 32 * 1024 * 1024) {
                onOverflow(new Error('Painter output too large'));
                return;
            }
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line) continue;
                let ev;
                try { ev = JSON.parse(line); } catch { continue; }
                if (onEvent(ev)) return;
            }
        });
    }

    function createPaintEventHandler(job, { isStopped, onYield, onFinished = null }) {
        const stamp = paintTimestampSlug();
        const names = new Map(job.items.map((it) => [it.id, `depart-${stamp}-${++job._fileSeq}-${it.seed}.jpg`]));
        const completedIds = new Set();
        let preempted = false;
        let fatalMsg = '';

        const maybeYield = () => {
            if (completedIds.size >= job.items.length || !engine?.hasForegroundWaiters?.()) return false;
            if (preempted || isStopped()) return false;
            const remaining = job.items.filter(x => !completedIds.has(x.id));
            if (!remaining.length) return false;
            preempted = true;
            job.items = remaining;
            job._yielded = true;
            onYield();
            return true;
        };

        const handleEvent = (ev) => {
            if (isStopped() || job.cancelled || preempted) return false;
            if (ev.event === 'loaded') {
                setPhase(job, 'painting');
            } else if (ev.event === 'done') {
                const it = job.items.find(x => x.id === ev.id);
                if (it) completedIds.add(it.id);
                try {
                    if (!it || typeof ev.jpeg !== 'string') throw new Error('The painter sent no picture');
                    const url = job.save(names.get(it.id), Buffer.from(ev.jpeg, 'base64'));
                    job.results.push({ id: ev.id, url, seed: it.seed, seconds: ev.seconds, ...(ev.engine ? { engine: String(ev.engine) } : {}) });
                } catch (error) {
                    job.failed.push({ id: ev.id, message: redactJobError(job, error, { maxLen: 200 }) });
                }
                return maybeYield();
            } else if (ev.event === 'error') {
                if (ev.id) completedIds.add(ev.id);
                job.failed.push({ id: ev.id, message: redactJobError(job, ev.message || '', { maxLen: 200 }) });
                return maybeYield();
            } else if (ev.event === 'fatal') {
                fatalMsg = String(ev.message || '');
            } else if (ev.event === 'finished' && onFinished) {
                onFinished(fatalMsg);
            }
            return false;
        };

        return {
            handleEvent,
            isPreempted: () => preempted,
            formatExitError(code, errTail) {
                const detail = job.tryId ? 'no details' : (fatalMsg || lastDetailLine(errTail) || 'no details');
                return new Error(`The painter stopped (${code}): ${detail}`.slice(0, 300));
            },
        };
    }

    async function runDaemonPaintJob(job) {
        const batchStarted = Date.now();
        const deadline = batchStarted + T.base + T.perItem * job.items.length;
        let daemon = null;
        try {
            if (warmDaemon && warmDaemon.lastUser && warmDaemon.lastUser !== job.user) {
                await stopWarmDaemon({ force: false });
            }
            if (job.cancelled) throw new Error('Cancelled');
            const alreadyWarm = Boolean(warmDaemon && !warmDaemon.stopping && warmDaemon.child?.exitCode === null);
            setPhase(job, alreadyWarm ? 'painting' : 'loading-painter');
            daemon = await ensureWarmDaemon();
            if (job.cancelled) throw new Error('Cancelled');
            daemon.errTail = '';
            daemon.lastUser = job.user;
            job.child = daemon.child;

            await new Promise((resolve, reject) => {
                let settled = false;
                const finish = (err = null) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (daemon.activeHandler === handler) daemon.activeHandler = null;
                    job.child = null;
                    if (err) reject(err);
                    else resolve();
                };
                const events = createPaintEventHandler(job, {
                    isStopped: () => settled,
                    onYield: () => { void stopWarmDaemon({ force: true }).finally(() => finish()); },
                    onFinished: (fatal) => {
                        if (fatal && !job.results.length) {
                            return finish(new Error(redactJobError(job, fatal, { fallback: 'Painting failed' })));
                        }
                        job.items = [];
                        finish();
                    },
                });
                const timer = setTimeout(() => {
                    void stopWarmDaemon({ force: true });
                    finish(new Error('Painting took too long'));
                }, Math.max(1000, deadline - Date.now()));
                timer.unref?.();

                const handler = {
                    onFatal(err) {
                        finish(err);
                    },
                    onClose(code, err) {
                        if (events.isPreempted()) return finish();
                        if (job.cancelled) return finish(new Error('Cancelled'));
                        if (err) return finish(err);
                        if (!job.results.length) return finish(events.formatExitError(code, daemon.errTail));
                        job.items = [];
                        finish();
                    },
                    onEvent(ev) {
                        events.handleEvent(ev);
                    },
                };
                daemon.activeHandler = handler;
                try {
                    daemon.child.stdin.write(`${JSON.stringify(buildDispatchPayload(job))}\n`);
                } catch (writeErr) {
                    void stopWarmDaemon({ force: true });
                    finish(writeErr);
                }
            });
        } finally {
            job.child = null;
            if (!job.isAdmin) recordMemberGpuTime(job.user, Date.now() - batchStarted);
        }
    }

    async function runPainterProcess(job) {
        if (useDaemon && !job.tryId) return runDaemonPaintJob(job);
        if (job.tryId && warmDaemon) await stopWarmDaemon({ force: false });
        if (job.cancelled) throw new Error('Cancelled');
        const batchStarted = Date.now();
        const deadline = batchStarted + T.base + T.perItem * job.items.length;
        let child = null;
        let scratch = '';
        try {
            setPhase(job, 'loading-painter');
            scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-paint-'));
            safeChmodSync(scratch, 0o700);
            const paintEnv = buildPainterEnv(scratch);
            const paintArgs = String(o.script).endsWith('.py') ? ['-B', o.script] : [o.script];
            await new Promise((resolve, reject) => {
                child = spawn(o.python, paintArgs, {
                    stdio: ['pipe', 'pipe', job.tryId ? 'ignore' : 'pipe'],
                    env: paintEnv,
                });
                job.child = child;
                child.stdin.on('error', () => { /* early exit may close stdin before write finishes */ });
                let errTail = '';
                let abortErr = null;
                let killFallback = null;
                const failAndWaitClose = (error) => {
                    if (abortErr) return;
                    abortErr = error;
                    safeKill(child, 'SIGKILL');
                    clearTimeout(killFallback);
                    killFallback = setTimeout(() => reject(abortErr), 5000);
                    killFallback.unref?.();
                };
                let oneShotFatal = '';
                const events = createPaintEventHandler(job, {
                    isStopped: () => Boolean(abortErr),
                    onYield: () => {
                        clearTimeout(killFallback);
                        killFallback = terminateWithEscalation(child, 1500);
                    },
                    onFinished: (fatal) => {
                        if (fatal) oneShotFatal = fatal;
                    },
                });
                const timer = setTimeout(() => failAndWaitClose(new Error('Painting took too long')), Math.max(1000, deadline - Date.now()));
                attachNdjsonStdout(child.stdout, {
                    shouldIgnore: () => Boolean(abortErr || events.isPreempted()),
                    onOverflow: failAndWaitClose,
                    onEvent: events.handleEvent,
                });
                child.stderr?.on('data', (d) => { errTail = (errTail + d.toString('utf8')).slice(-600); });
                child.on('error', (e) => { clearTimeout(timer); clearTimeout(killFallback); reject(abortErr || e); });
                child.on('close', (code) => {
                    clearTimeout(timer);
                    clearTimeout(killFallback);
                    job.child = null;
                    if (events.isPreempted()) return resolve();
                    if (abortErr) return reject(abortErr);
                    if (job.cancelled) return reject(new Error('Cancelled'));
                    if (code !== 0 && !job.results.length) return reject(events.formatExitError(code, errTail));
                    if (oneShotFatal && !job.results.length) {
                        return reject(new Error(redactJobError(job, oneShotFatal, { fallback: 'Painting failed' })));
                    }
                    job.items = [];
                    resolve();
                });
                child.stdin.end(JSON.stringify(buildDispatchPayload(job)));
            });
        } catch (error) {
            if (child && child.exitCode === null) safeKill(child, 'SIGKILL');
            throw error;
        } finally {
            if (!job.isAdmin) recordMemberGpuTime(job.user, Date.now() - batchStarted);
            cleanupScratch(scratch);
        }
    }

    function startPruneTimer() {
        clearInterval(pruneTimer);
        pruneTimer = setInterval(pruneJobs, 10 * 60000);
        pruneTimer.unref?.();
    }

    function problems() {
        const list = [];
        if (engine) {
            if (engine.door?.recovery) list.push('Story generation is locked during private cleanup. Check Debug.');
            else if (!engine.door?.listening) list.push('the local story engine gateway is not ready yet');
        }
        if (provider === 'none') {
            list.push('no image painter is configured (set painter.provider to sd-webui or openai-images with a loopback endpoint)');
            return list;
        }
        if (useHttpProvider && !parseLoopbackUrl(o.endpoint)) {
            list.push('painter endpoint must be a local loopback URL (127.0.0.1)');
        }
        const needsUnload = Boolean(engine) && (useHttpProvider ? unloadLlmForHttp : o.unloadLlm !== false);
        if (needsUnload) {
            const adminPw = typeof o.adminPassword === 'function' ? o.adminPassword() : '';
            if (!canUnloadLlm()) {
                list.push(`scene painting unload/reload requires KoboldCpp admin mode${useHttpProvider ? ' (or set painter.unloadLlm to false)' : ''}`);
            } else if (!adminPw) {
                list.push('no KoboldCpp admin password file');
            }
        }
        if (!useHttpProvider) {
            if (!fs.existsSync(o.python)) list.push('local image painter runtime is not installed');
            if (!(o.model && fs.existsSync(o.model)) && !hasAnyImageModel(o.imageModelsDir)) {
                list.push('no local image model found (set painter.model or place models in image_models/)');
            }
        }
        return list;
    }

    async function listModels() {
        if (provider === 'none') return { standard: [], nsfw: [], models: [] };
        if (useHttpProvider) {
            return listHttpImageModels({ provider, endpoint: o.endpoint, apiKey: resolvePainterKey(), fetchImpl: o.fetchImpl });
        }
        return listImageModels(o.imageModelsDir);
    }

    function resolveModel(slot, id) {
        const cleanId = String(id || '').trim();
        if (provider === 'none') return null;
        if (useHttpProvider) {
            return cleanId && cleanId !== 'auto' ? { name: cleanId } : null;
        }
        return pickImageModel(resolveImageModel(slot === 'mature' ? 'nsfw' : 'standard', cleanId, o.imageModelsDir));
    }

    function cancel(id, user) {
        const job = jobs.get(id);
        if (!job || job.endedAt || (user !== undefined && job.user !== String(user))) return false;
        job.cancelled = true;
        if ((job.task && engine?.cancelQueued?.(job.task)) || job.httpQueued) {
            job.httpQueued = false;
            job.error = 'Cancelled';
            job.finish?.();
        } else if (job.phase !== 'loading-narrator') {
            setPhase(job, 'stopping');
        }
        if (job.httpAbort) {
            try { job.httpAbort.abort(); } catch { /* ignore */ }
        }
        if (job.child) terminateWithEscalation(job.child, 1500);
        return true;
    }

    function matchesJob(job, { chat, user, avatar = '', tryId } = {}) {
        return !!job
            && job.chat === String(chat || '')
            && job.avatar === String(avatar || '')
            && (user === undefined || job.user === String(user))
            && (tryId === undefined || job.tryId === tryId);
    }

    function evictMatchingJobs(predicate) {
        let count = 0;
        for (const [id, job] of [...jobs]) {
            if (!predicate(job)) continue;
            job.evicted = true;
            cancel(id, job.user);
            // Keep still-running jobs in `jobs` until child exits so killActiveChildren() finds them.
            if (job.endedAt) jobs.delete(id);
            count++;
        }
        return count;
    }

    return {
        provider,
        model: o.model || '',
        onEvictUser(fn) {
            if (typeof fn !== 'function') return () => {};
            evictHooks.add(fn);
            return () => { evictHooks.delete(fn); };
        },
        onClose(fn) {
            if (typeof fn !== 'function') return () => {};
            closeHooks.add(fn);
            return () => { closeHooks.delete(fn); };
        },
        startPruneTimer,
        problems,
        listModels,
        resolveModel,
        /** Starts a batch; returns its id. Fail-closed: defaults to 'member' role unless explicitly 'admin'. */
        start({ user = '', role = 'member', avatar = '', chat, items, save, tryId, painterRules = {}, forceNoRefs = false }) {
            if (typeof save !== 'function') throw new Error('Nowhere to keep the pictures');
            const owner = String(user || '');
            const isAdmin = isAdminRole(role);
            const maxActive = isAdmin ? TENANT_LIMITS.paintMaxActivePerUser : TENANT_LIMITS.paintMemberMaxActivePerUser;
            let activeForUser = 0;
            for (const j of jobs.values()) {
                if (!j.endedAt && j.user === owner) activeForUser++;
            }
            if (activeForUser >= maxActive) {
                throw Object.assign(new Error(`At most ${maxActive} paint batch${maxActive === 1 ? '' : 'es'} can be active at once.`), { status: 429 });
            }
            if (!isAdmin && memberGpuUsedMs(owner) >= TENANT_LIMITS.paintMemberGpuBudgetMs) {
                throw Object.assign(new Error('Painting GPU budget reached for this account; try again in a few minutes.'), { status: 429 });
            }
            const clean = cleanItems(items, { forceNoRefs: forceNoRefs || !!tryId, isAdmin });
            const id = `paint-${crypto.randomBytes(12).toString('hex')}`;
            const modelLabel = [...new Set(clean.map(it => it.image_model?.name).filter(Boolean))].join(', ');
            const usesExclusive = Boolean(engine) && (useHttpProvider ? unloadLlmForHttp : (o.unloadLlm !== false && canUnloadLlm()));
            const job = {
                id,
                user: owner,
                isAdmin,
                avatar: String(avatar || ''),
                chat: String(chat || ''),
                save,
                items: clean,
                painterRules: painterRules && typeof painterRules === 'object' ? painterRules : {},
                total: clean.length,
                modelLabel,
                results: [],
                failed: [],
                phase: 'queued',
                createdAt: Date.now(),
                cancelled: false,
                evicted: false,
                usesExclusive,
                child: null,
                tryId,
                task: null,
                _fileSeq: 0,
                _yielded: false,
            };
            const finishJob = () => {
                if (job.endedAt) return;
                setPhase(job, job.error && !job.results.length ? 'failed' : 'done');
                job.endedAt = Date.now();
                job.items = [];
                job.painterRules = {};
                const engines = [...new Set(job.results.map(r => r.engine).filter(Boolean))];
                if (!job.tryId) log(`Batch ${job.id}: ${job.results.length} painted, ${job.failed.length} failed${engines.length ? ` [${engines.join(', ')}]` : ''}${job.error ? ` (${job.error})` : ''}`);
                if (job.evicted) jobs.delete(job.id);
            };
            job.finish = finishJob;
            const enqueueExclusiveChunk = () => {
                job._yielded = false;
                job.task = engine.enqueueExclusive({
                    user: job.user,
                    keepWarm: keepWarmEnabled && !job.tryId,
                    forceUnload: Boolean(job.tryId),
                    coResideNeedGB: estimateCoResideNeedGB(job),
                    onReleaseWarm: useDaemon ? () => stopWarmDaemon({ force: false }) : null,
                    isCancelled: () => job.cancelled,
                    onPhase: (phase) => setPhase(job, phase),
                    work: () => (useHttpProvider ? runHttpPainterBatch(job, { allowYield: true }) : runPainterProcess(job)),
                    onError: (error) => {
                        job.error = redactJobError(job, error, { allowCancelled: true });
                    },
                    onRestoreFailed: () => {
                        job.error = `${job.error ? `${job.error}. ` : ''}The story model didn't come back: restart KoboldCpp`;
                    },
                    onFinished: () => {
                        if (job._yielded && !job.cancelled && job.items.length > 0 && !job.error) {
                            setPhase(job, 'queued');
                            enqueueExclusiveChunk();
                            return;
                        }
                        finishJob();
                    },
                });
            };
            if (!usesExclusive) {
                job.httpQueued = true;
                httpQueue = httpQueue.catch(() => {}).then(async () => {
                    job.httpQueued = false;
                    if (job.cancelled) {
                        job.error ||= 'Cancelled';
                        finishJob();
                        return;
                    }
                    httpBusy = true;
                    try {
                        await (useHttpProvider ? runHttpPainterBatch(job, { allowYield: false }) : runPainterProcess(job));
                    } catch (error) {
                        job.error = redactJobError(job, error, { allowCancelled: true });
                    } finally {
                        httpBusy = false;
                        finishJob();
                    }
                });
            } else {
                enqueueExclusiveChunk();
            }
            jobs.set(id, job);
            pruneJobs();
            return id;
        },
        status(id, user) {
            const job = jobs.get(id);
            if (!job || job.evicted || (user !== undefined && job.user !== String(user))) return null;
            return publicJob(job);
        },
        cancel,
        // Report active local-GPU paint jobs (exclusive KoboldCpp lane OR serial local mflux process).
        get gpuExclusiveBusy() { return hasActiveExclusivePaint() || (!useHttpProvider && httpBusy); },
        get busy() { return hasActiveExclusivePaint() || httpBusy; },
        get daemonActive() { return Boolean(warmDaemon && warmDaemon.child?.exitCode === null); },
        get isWarmStandby() {
            if (hasActiveExclusivePaint() || httpBusy) return false;
            return Boolean(engine?.isWarmExclusive || (warmDaemon && !warmDaemon.stopping && warmDaemon.child?.exitCode === null));
        },
        onWarmReleased(fn) {
            if (typeof fn !== 'function') return () => {};
            warmReleasedHooks.add(fn);
            return () => { warmReleasedHooks.delete(fn); };
        },
        releaseWarm({ force = false, skipReread = false } = {}) {
            if (hasActiveExclusivePaint() || httpBusy) return false;
            const wokeEngine = Boolean(engine?.releaseWarmExclusive?.({ skipReread }));
            const hadDaemon = Boolean(warmDaemon && !warmDaemon.stopping && warmDaemon.child?.exitCode === null);
            if (!wokeEngine && hadDaemon) {
                void stopWarmDaemon({ force });
            }
            return wokeEngine || hadDaemon;
        },
        jobsFor(chat, { user, avatar = '', tryId } = {}) {
            return [...jobs.values()]
                .filter(job => !job.evicted && matchesJob(job, { chat, user, avatar, tryId }))
                .map(job => job.id);
        },
        cancelAllForUser(user) {
            const owner = String(user || '');
            memberGpuUsage.delete(owner);
            for (const fn of [...evictHooks]) {
                try { fn(owner); } catch { /* non-fatal */ }
            }
            const count = evictMatchingJobs(job => job.user === owner);
            if (warmDaemon && warmDaemon.lastUser === owner && !hasActiveExclusivePaint() && !httpBusy) {
                if (!engine?.releaseWarmExclusive?.()) void stopWarmDaemon({ force: true });
            }
            return count;
        },
        cancelFor(chat, { user, avatar = '', tryId } = {}) {
            evictMatchingJobs(job => matchesJob(job, { chat, user, avatar, tryId }));
        },
        killActiveChildren() {
            clearInterval(pruneTimer);
            pruneTimer = null;
            for (const job of jobs.values()) if (job.child) safeKill(job.child, 'SIGKILL');
            if (warmDaemon) {
                const d = warmDaemon;
                warmDaemon = null;
                safeKill(d.child, 'SIGKILL');
                cleanupScratch(d.scratch);
                d.scratch = '';
            }
            for (const fn of [...closeHooks]) {
                try { fn(); } catch { /* non-fatal */ }
            }
        },
        async close() {
            if (warmDaemon) await stopWarmDaemon({ force: true }).catch(() => {});
            this.killActiveChildren();
            if (engine?.close) await engine.close();
        },
    };
}
