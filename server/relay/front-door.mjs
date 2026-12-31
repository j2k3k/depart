/**
 * In-Process LLM Front Door Orchestrator:
 * Thin Try privacy guard + KV-slot borrowing + cross-tenant KV isolation + post-paint reread.
 * Scheduling lives in `engine.mjs`, protocol/HTTP in `llm-backend.mjs`, telemetry in `kv-telemetry.mjs`.
 */
import { randomBytes } from 'node:crypto';
import { startGuard, waitForGuard } from './try-guard.mjs';
import { anySignal, makeSimpleResponse } from './llm-backend.mjs';
import { ALLOWED_GRAMMAR, ALLOWED_TELEMETRY_KINDS, createKvTelemetry, extractUsageNumbers, intOrNull } from './kv-telemetry.mjs';
import { describeRecoveryStatus } from '../../shared/lib/engine-status.js';

export const ENGINE_LANES = Object.freeze({
    IDLE: 'IDLE',
    STREAMING: 'STREAMING',
    MEMORY_FLIGHT: 'MEMORY_FLIGHT',
    EXCLUSIVE_HOLD: 'EXCLUSIVE_HOLD',
    PURGING: 'PURGING',
    RECOVERY: 'RECOVERY',
});

const STORY_WARM_TTL_MS = 3_600_000;

const sameContext = (a, b) => a && b && a.user === b.user && a.avatar === b.avatar
    && a.chat === b.chat && (a.tryId || '') === (b.tryId || '');

export function createFrontDoor({
    options: o,
    backend: llm,
    scheduler,
    kvCache,
    telemetry: injectedTelemetry = null,
    modelProfiles,
    log,
    timing: T,
    isClosing,
    recover,
}) {
    if (!scheduler) throw new Error('createFrontDoor requires a scheduler');
    if (!llm) throw new Error('createFrontDoor requires a backend');
    const kcppRpc = (pathname, opts) => llm.requestJson(pathname, opts);
    const { door } = scheduler;
    const startup = new AbortController();
    const genkey = `DEP${randomBytes(12).toString('hex')}`;
    const rereadGenkey = `DEPR${randomBytes(11).toString('hex')}`;

    let supportsGrammar = true;
    let recovery = null;
    let lastStoryPrompt = null;
    let lastWork = null;
    let memoryFlight = null;
    let privateContext = null;
    let purging = null;
    let rereadCtrl = null;

    function getLane() {
        if (recovery) return ENGINE_LANES.RECOVERY;
        if (purging) return ENGINE_LANES.PURGING;
        if (door.holding) return ENGINE_LANES.EXCLUSIVE_HOLD;
        if (memoryFlight) return ENGINE_LANES.MEMORY_FLIGHT;
        if (door.active > 0) return ENGINE_LANES.STREAMING;
        return ENGINE_LANES.IDLE;
    }

    const telemetry = injectedTelemetry || createKvTelemetry({
        backend: llm.backend,
        validLanes: ENGINE_LANES,
        getLane,
        isPrivateActive: () => !!privateContext,
    });

    function reportRecovery(reason) {
        recovery = { reason, since: recovery?.since ?? Date.now() };
    }

    async function runTrackedMemoryFlight(fn) {
        let releaseFlight;
        const flightDone = new Promise(r => { releaseFlight = r; });
        const tracked = flightDone.finally(() => {
            if (memoryFlight === tracked) memoryFlight = null;
            scheduler.kick();
        });
        memoryFlight = tracked;
        try {
            return await fn();
        } finally {
            releaseFlight();
        }
    }

    function forwardUpstream(pathname, bodyBuffer, {
        signal = null,
        onFinish = null,
        trackAsFlight = false,
        telemetryMeta = null,
        isTry = false,
        stream = null,
    } = {}) {
        let recordedEntry = null;
        let latestUsage = null;
        const resultPromise = llm.streamPost(pathname, bodyBuffer, {
            signal,
            isTry,
            stream,
            onUsage(usageNums) {
                latestUsage = usageNums;
                if (recordedEntry) telemetry.augmentUsage(recordedEntry, usageNums);
            },
            onComplete({ statusCode, ttftMs, durationMs, usageNums }) {
                if (telemetryMeta && !isTry) {
                    recordedEntry = telemetry.record({
                        ...telemetryMeta,
                        ...(usageNums || latestUsage || {}),
                        ttftMs,
                        durationMs,
                        status: statusCode,
                    }, { isTry });
                }
                try { onFinish?.(statusCode); } catch { /* ignore */ }
            },
        });
        if (!trackAsFlight) return resultPromise;
        return resultPromise.then((res) => {
            const tracked = res.done.finally(() => {
                if (memoryFlight === tracked) memoryFlight = null;
                scheduler.kick();
            });
            memoryFlight = tracked;
            return res;
        });
    }

    function retirePrivate() {
        if (!privateContext || purging) return purging ?? Promise.resolve(true);
        const context = privateContext;
        context.revoked = true;
        const pending = memoryFlight;
        scheduler.acquireActive();
        purging = (async () => {
            if (context.guardPromise) await context.guardPromise.catch(() => null);
            const stopping = pending && o.cancelPrediction?.();
            if (stopping) await stopping;
            else if (context.guard) await context.guard.abort();
            await pending?.catch(() => {});
            if (context.guard && !await context.guard.end()) {
                reportRecovery('cleanup');
                return false;
            }
            recovery = null;
            if (sameContext(lastWork, context)) lastWork = null;
            privateContext = null;
            return true;
        })().catch(() => false).finally(() => {
            purging = null;
            scheduler.releaseActive();
            scheduler.kick();
            if (privateContext === context && !isClosing()) {
                setTimeout(() => {
                    if (privateContext === context && !isClosing()) void retirePrivate();
                }, 3000).unref?.();
            }
        });
        return purging;
    }

    async function writeMemory(bodyBuffer, work, { signal = null, guard = null, valid = () => true, telemetryMeta = null, reqGenkey = '' } = {}) {
        const isTry = !!(guard || work?.privateTry);
        const startedAt = Date.now();
        const canGenerate = () => !isClosing() && !work.forgotten && lastWork === work && !signal?.aborted && valid();
        const canRestore = () => !isClosing() && !work.forgotten && lastWork === work && valid()
            && !scheduler.hasOtherTenantWaiter(work.user);
        let skipReason = null;
        const borrowOpts = {
            resolveCapabilities: modelProfiles ? (args) => modelProfiles.resolveCapabilities(args) : undefined,
            profilePath: o.modelProfilesPath || '',
            ...(o.kvBorrow !== undefined ? { kvBorrow: o.kvBorrow } : {}),
            canRestore,
            onSkip: (reason) => { skipReason = reason; },
        };
        const finish = await kvCache.borrow(kcppRpc, llm.memory, canGenerate, guard, borrowOpts);
        if (!finish) {
            if (guard?.reserved && !await guard.release()) {
                void retirePrivate();
                return makeSimpleResponse(503, '');
            }
            if (canGenerate()) {
                const res = await forwardUpstream('/v1/completions', bodyBuffer, {
                    signal,
                    isTry,
                    stream: false,
                    telemetryMeta: telemetryMeta ? { ...telemetryMeta, kvBorrow: 'skip', kvBorrowReason: skipReason } : null,
                });
                const text = await res.text().catch(() => '');
                await res.done;
                return makeSimpleResponse(res.status, text, {
                    statusText: res.statusText,
                    headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
                });
            }
            return makeSimpleResponse(409, '');
        }
        let reply = null;
        let data = null;
        let restored = false;
        let ttftMs = null;
        let dispatched = false;
        const abortKey = guard?.key || reqGenkey || genkey;
        const onSignalAbort = () => {
            void llm.abortGeneration({ genkey: abortKey }).catch(() => {});
        };
        signal?.addEventListener('abort', onSignalAbort, { once: true });
        try {
            if (!canGenerate()) return makeSimpleResponse(409, '');
            dispatched = true;
            reply = await llm.requestJson('/v1/completions', {
                method: 'POST',
                body: bodyBuffer,
                timeout: 120000,
                signal,
            }).catch(() => null);
            ttftMs = Math.max(0, Date.now() - startedAt);
            data = reply?.json || null;
        } finally {
            signal?.removeEventListener('abort', onSignalAbort);
            restored = await finish(reply?.ok && Array.isArray(data?.choices));
            if (restored && canRestore()) {
                work.warm = true;
                work.storyWarm = true;
            }
            if (dispatched && telemetryMeta && !isTry) {
                telemetry.record({
                    ...telemetryMeta,
                    ...extractUsageNumbers(data),
                    kvBorrow: restored ? 'hit' : 'miss',
                    ttftMs,
                    durationMs: Math.max(0, Date.now() - startedAt),
                    status: signal?.aborted ? 499 : (reply?.status || 502),
                }, { isTry });
            }
        }
        if (signal?.aborted) {
            return makeSimpleResponse(499, 'Aborted');
        }
        if (guard && (!canGenerate() || !await guard.release() || !canGenerate())) {
            void retirePrivate();
            return makeSimpleResponse(409, '');
        }
        const payload = data && typeof data === 'object'
            ? { ...data, depart_restored: restored }
            : { error: 'Upstream error', depart_restored: restored };
        return makeSimpleResponse(reply?.status || 502, payload);
    }

    async function privateGeneration(work, active, eligible, { signal = null, onFinish = null } = {}) {
        const { user, avatar, chat, tryId } = work;
        const acquireGuard = o.startGuard || startGuard;
        const context = privateContext ??= { user, avatar, chat, tryId, guard: null, guardPromise: null };
        if (!context.guard) {
            if (!context.guardPromise) {
                context.guardPromise = acquireGuard({
                    host: llm.host,
                    port: llm.port,
                    password: o.adminPassword?.(),
                    passwordFile: o.passwordFile,
                    target: llm.getRestoreTarget(),
                }, () => {
                    if (privateContext === context) void retirePrivate();
                }).then((guard) => {
                    context.guard = guard;
                    return guard;
                }).finally(() => {
                    context.guardPromise = null;
                });
            }
            try {
                await context.guardPromise;
            } catch {
                if (privateContext === context && !context.guard && !context.revoked) privateContext = null;
                return makeSimpleResponse(503, { error: 'Could not verify Try privacy. Check the local model and restart Depart.' });
            }
        }
        const guard = context.guard;
        if (!guard) return makeSimpleResponse(409, '');
        const tryStillOpen = () => !isClosing() && o.tryActive?.(user, avatar, chat, tryId);
        const tryValid = () => !context.revoked && guard.alive && tryStillOpen();
        if (!tryValid() || signal?.aborted) {
            if (!context.revoked && privateContext === context && !tryStillOpen()) void retirePrivate();
            return makeSimpleResponse(409, '');
        }
        const bodyBuffer = Buffer.from(JSON.stringify({ ...work.body, genkey: guard.key }));
        if (!eligible) {
            return forwardUpstream('/v1/completions', bodyBuffer, { signal, onFinish, trackAsFlight: true, isTry: true, stream: Boolean(work.body.stream) });
        }
        return runTrackedMemoryFlight(async () => {
            try {
                return await writeMemory(bodyBuffer, active, { signal, guard, valid: tryValid });
            } finally {
                bodyBuffer.fill(0);
                if (guard.reserved && !await guard.release()) void retirePrivate();
            }
        });
    }

    function cancelReread() {
        if (!rereadCtrl) return false;
        try { rereadCtrl.abort(); } catch { /* ignore */ }
        rereadCtrl = null;
        if (llm.capabilities.supportsGenkeyAbort) {
            void llm.abortGeneration({ genkey: rereadGenkey }).catch(() => {});
        }
        return true;
    }

    async function reread() {
        const snap = lastStoryPrompt;
        if (!snap) return;
        if (rereadCtrl) cancelReread();
        const ctrl = new AbortController();
        rereadCtrl = ctrl;
        const body = { ...snap.body, stream: false, max_tokens: 1, max_length: 1, ...(llm.capabilities.supportsGenkeyAbort ? { genkey: rereadGenkey } : {}) };
        const s = Date.now();
        let status = 0;
        let ttftMs = null;
        let usageNums = { promptTokens: null, cachedTokens: null, genTokens: null };
        scheduler.acquireActive();
        try {
            const resp = await llm.requestJson('/v1/completions', {
                method: 'POST',
                body,
                timeout: 300000,
                signal: anySignal([ctrl.signal, AbortSignal.timeout(300000)]),
            });
            status = resp.status;
            ttftMs = Math.max(0, Date.now() - s);
            usageNums = extractUsageNumbers(resp.json);
            if (!ctrl.signal.aborted && resp.ok) {
                if (sameContext(lastWork, snap) && !lastWork.forgotten) {
                    lastWork.warm = true;
                    lastWork.storyWarm = true;
                    lastWork.at = Date.now();
                }
                log(`Story read back in after painting (${((Date.now() - s) / 1000).toFixed(0)} s)`);
            } else if (!ctrl.signal.aborted && !resp.ok) log(`Post-paint KV warm-up skipped (HTTP ${resp.status})`);
        } catch {
            status = ctrl.signal.aborted ? 499 : 502;
        } finally {
            if (rereadCtrl === ctrl) rereadCtrl = null;
            telemetry.record({
                kind: 'reread',
                lane: ENGINE_LANES.STREAMING,
                slot: Number.isInteger(body.id_slot) ? body.id_slot : null,
                cachePrompt: typeof body.cache_prompt === 'boolean' ? body.cache_prompt : null,
                promptChars: typeof body.prompt === 'string' ? body.prompt.length : 0,
                ...usageNums,
                kvBorrow: 'none',
                grammar: 'none',
                ttftMs,
                durationMs: Math.max(0, Date.now() - s),
                status,
            });
            scheduler.releaseActive();
        }
    }

    async function scrub(seen) {
        if (lastWork !== seen) return;
        await o.cancelPrediction?.();
        if (memoryFlight) await memoryFlight.catch(() => {});
        while (door.holding) {
            if (!(await scheduler.waitUntilNotHolding()) || lastWork !== seen || isClosing()) return;
        }
        if (lastWork !== seen || isClosing() || door.holding) return;
        lastWork = { chat: '', at: Date.now() };
        const startedAt = Date.now();
        // Hold active ref across discard scrub so waitForIdle() can never unload KoboldCpp mid-scrub.
        scheduler.acquireActive();
        try {
            const r = await llm.scrubContext({ defaultGenkey: genkey, timeout: 120000 });
            if (!seen.privateTry) {
                telemetry.record({ kind: 'scrub', lane: getLane(), promptChars: 1, durationMs: Math.max(0, Date.now() - startedAt), status: r.status || 0 });
                log(r.ok ? `Cleared a discarded story from ${llm.capabilities.label}'s memory` : `Could not clear a discarded story from ${llm.capabilities.label}'s memory (${r.status})`);
            }
        } catch { /* non-fatal */ }
        finally {
            scheduler.releaseActive();
        }
    }

    async function ensureCrossTenantClean({ work, user }) {
        const nextUser = String(user || work?.user || '');
        if (!lastWork || !lastWork.user || !nextUser || lastWork.user === nextUser || lastWork.forgotten) {
            return false;
        }
        if (lastStoryPrompt && lastStoryPrompt.user && lastStoryPrompt.user !== nextUser) {
            lastStoryPrompt = null;
        }
        lastWork.forgotten = true;
        if (typeof llm.scrubContext === 'function') {
            await llm.scrubContext({ defaultGenkey: genkey, timeout: 15000 }).catch(() => {});
        }
        return true;
    }

    async function dispatchAdmitted(work, { j, user, avatar, chat, idleKey, reqGenkey, signal, pathname, telemetry: tel, crossTenant = false }) {
        const inferredKind = ALLOWED_TELEMETRY_KINDS.has(tel?.kind)
            ? tel.kind
            : (idleKey ? 'predict' : (work.memoryWork ? 'helper' : (!j.stream && (j.max_tokens === 1 || j.max_new_tokens === 1) ? 'preread' : 'story')));
        // Voice helper completions (speaker casting, VoiceDesign inference) are part of voice playback
        // itself — firing onGeneration() for them would abort the active cast/warmup in a self-abort loop.
        if (inferredKind !== 'voice') {
            o.onGeneration?.({ kind: inferredKind });
        }
        const held = o.tryHeld?.(user, avatar, chat);
        const previous = lastWork;
        const active = lastWork = { user, avatar, chat, tryId: work.tryId || undefined, at: Date.now(), privateTry: !!work.tryId };
        const guarded = !!work.tryId && llm.capabilities.supportsTryGuard;
        if (work.tryId) lastStoryPrompt = null;

        const isSoleActive = door.active <= 1;
        let onFinish = null;
        const storyWarmPrompt = !work.memoryWork && typeof j.prompt === 'string' && j.prompt.length > 2000
            && (j.stream || j.max_tokens === 1 || j.max_new_tokens === 1);
        const isStoryTurn = !work.memoryWork && typeof j.prompt === 'string' && j.prompt.length > 0
            && (j.stream || j.max_tokens === 1 || j.max_new_tokens === 1);
        if (storyWarmPrompt && j.stream && !work.tryId) {
            lastStoryPrompt = { body: j, ...active };
        }
        if (isStoryTurn && isSoleActive && (guarded || (!work.tryId && !held))) {
            onFinish = (statusCode) => {
                if (statusCode !== 200) return;
                active.storyWarm = true;
                if (storyWarmPrompt) active.warm = true;
            };
        }
        const preserveMultiSlotWarm = !llm.capabilities.canBorrowKv
            && work.memoryWork
            && Number.isInteger(j.id_slot) && j.id_slot > 0
            && previous?.storyWarm && !previous.forgotten
            && sameContext(previous, active)
            && Date.now() - previous.at < STORY_WARM_TTL_MS;
        if (preserveMultiSlotWarm) {
            active.warm = previous.warm;
            active.storyWarm = true;
            active.at = previous.at;
        }
        const eligible = llm.capabilities.canBorrowKv && work.memoryWork && !idleKey && isSoleActive && !door.holding && !isClosing()
            && pathname === '/v1/completions' && !j.stream && j.max_tokens > 1 && j.max_tokens <= 2048
            && typeof j.prompt === 'string' && j.prompt.length > 0
            && user && avatar && chat && (guarded || (!work.tryId && !held))
            && previous?.warm && !previous.forgotten && sameContext(previous, active)
            && Date.now() - previous.at < STORY_WARM_TTL_MS;

        if (guarded) {
            return privateGeneration(work, active, eligible, { signal, onFinish });
        }

        const isTryRequest = !!work.tryId || !!held;
        const telemetryMeta = isTryRequest ? null : {
            kind: inferredKind,
            lane: eligible ? ENGINE_LANES.MEMORY_FLIGHT : ENGINE_LANES.STREAMING,
            slot: Number.isInteger(j.id_slot) ? j.id_slot : (Number.isInteger(tel?.slot) ? tel.slot : null),
            cachePrompt: typeof j.cache_prompt === 'boolean' ? j.cache_prompt : (typeof tel?.cachePrompt === 'boolean' ? tel.cachePrompt : null),
            promptChars: typeof j.prompt === 'string' ? j.prompt.length : 0,
            stablePrefixChars: intOrNull(tel?.stablePrefixChars),
            kvBorrow: 'none',
            grammar: ALLOWED_GRAMMAR.has(tel?.grammar) ? tel.grammar : (typeof j.grammar === 'string' && j.grammar.trim() ? 'ok' : 'none'),
        };

        const outbound = await llm.prepareOutboundBody(j, { reqGenkey, defaultGenkey: genkey, idleKey, tryId: work.tryId, crossTenant });
        const bodyBuffer = Buffer.from(JSON.stringify(outbound));

        if (eligible) {
            return runTrackedMemoryFlight(() => writeMemory(bodyBuffer, active, {
                signal,
                telemetryMeta,
                reqGenkey: outbound.genkey || reqGenkey || genkey,
            }));
        }
        return forwardUpstream(pathname, bodyBuffer, { signal, onFinish, telemetryMeta, isTry: isTryRequest, stream: Boolean(j.stream) });
    }

    async function complete({
        body: rawBody,
        ctx = {},
        idleKey = '',
        memoryWork: explicitMemory = false,
        priority = '',
        genkey: reqGenkey = '',
        signal = null,
        pathname = '/v1/completions',
        telemetry: tel = null,
        onQueued = null,
        onAdmitted = null,
    } = {}) {
        if (!door.listening || isClosing() || recovery) {
            const isAdminReq = ctx.role === 'admin';
            const isTryReq = !!(ctx.tryId || rawBody?.depart_try_id);
            const recoveryInfo = recovery
                ? { reason: recovery.reason, seconds: Math.max(0, Math.floor((Date.now() - recovery.since) / 1000)) }
                : null;
            const errorMsg = (isAdminReq && !isTryReq && recovery)
                ? describeRecoveryStatus(recovery.reason).message
                : 'Engine unavailable';
            return makeSimpleResponse(503, {
                error: errorMsg,
                ...(isAdminReq && !isTryReq && recoveryInfo ? { recovery: recoveryInfo } : {}),
            }, { headers: { 'retry-after': '2' } });
        }
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
            return makeSimpleResponse(400, { error: 'Invalid completion payload' });
        }

        const chat = String(ctx.chat ?? (typeof rawBody.depart_chat === 'string' ? rawBody.depart_chat : ''));
        const avatar = String(ctx.avatar ?? (typeof rawBody.depart_avatar === 'string' ? rawBody.depart_avatar : ''));
        const user = String(ctx.user ?? (typeof rawBody.depart_user === 'string' ? rawBody.depart_user : ''));
        const isAdmin = ctx.role === 'admin';
        const tryId = ctx.tryId ?? rawBody.depart_try_id ?? '';
        const memoryWork = explicitMemory || rawBody.depart_memory === true;
        const j = llm.sanitizeBody(rawBody);
        const work = { user, avatar, chat, tryId: tryId || '', body: j, memoryWork };
        const stale = () => (work.tryId
            ? !o.tryActive?.(user, avatar, chat, work.tryId)
            : (llm.capabilities.supportsTryGuard && o.tryHeld?.(user, avatar, chat)));

        const checkReady = () => {
            if (isClosing()) return makeSimpleResponse(503, '');
            if (signal?.aborted) return makeSimpleResponse(499, 'Aborted');
            if (stale()) return makeSimpleResponse(409, 'This Try is no longer open');
            return null;
        };

        const runAdmitted = async (releaseFn, activeIdleKey, prepare = null) => {
            let handedOff = false;
            try {
                if (prepare) {
                    const early = await prepare();
                    if (early) return early;
                }
                const crossTenant = await ensureCrossTenantClean({ work, user });
                const blocked = checkReady();
                if (blocked) return blocked;
                try { onAdmitted?.(); } catch { /* ignore */ }
                const res = await dispatchAdmitted(work, {
                    j, user, avatar, chat, idleKey: activeIdleKey, reqGenkey, signal, pathname, telemetry: tel, crossTenant,
                });
                if (res?.done && typeof res.done.finally === 'function') {
                    handedOff = true;
                    res.done.finally(releaseFn);
                }
                return res;
            } finally {
                if (!handedOff) releaseFn();
            }
        };

        if (idleKey) {
            if (scheduler.hasSlotHolder() || door.active > 0 || door.holding || memoryFlight || purging
                || (privateContext && (privateContext.revoked || !sameContext(privateContext, work)))) {
                return makeSimpleResponse(409, '');
            }
            if (rereadCtrl) cancelReread();
            const blocked = checkReady();
            if (blocked) return blocked;
            if (!o.admitPrediction?.(idleKey)) return makeSimpleResponse(409, '');
            scheduler.acquireActive();
            return runAdmitted(scheduler.releaseActive, idleKey);
        }

        const isBg = priority !== 'fg' && (priority === 'bg' || memoryWork || tel?.kind === 'preread' || tel?.kind === 'helper' || tel?.kind === 'voice');
        const tier = isBg ? 'bg' : (isAdmin ? 'admin-fg' : 'member-fg');
        const slot = await scheduler.acquireSlot({ user, tier, signal, onQueued });
        if (slot.status === 'aborted') return makeSimpleResponse(499, 'Aborted');
        if (slot.status === 'full') {
            return makeSimpleResponse(429, { error: 'Too many requests queued for your account; wait for one to finish.' }, { headers: { 'retry-after': '2' } });
        }
        if (slot.status === 'timeout') {
            return makeSimpleResponse(503, { error: 'The local story model is busy; try again shortly' }, { headers: { 'retry-after': '15' } });
        }

        // From this point on, `slot.release()` holds `door.active++` across scrub, startGuard, and upstream.
        return runAdmitted(slot.release, '', async () => {
            if (rereadCtrl) cancelReread();
            const early = checkReady();
            if (early) return early;

            await o.cancelPrediction?.();
            while (!isClosing()) {
                if (purging) {
                    if (!await purging) return makeSimpleResponse(503, '');
                } else if (memoryFlight) {
                    await memoryFlight.catch(() => {});
                } else if (privateContext && (privateContext.revoked || !sameContext(privateContext, work))) {
                    if (!await retirePrivate()) return makeSimpleResponse(503, '');
                } else break;
            }
            return checkReady();
        });
    }

    async function abort({ genkey: reqGenkey = '' } = {}) {
        if (!llm.capabilities.supportsGenkeyAbort) return { ok: true, status: 200, json: { success: true } };
        if (!door.listening || isClosing() || recovery) return { ok: false, status: 503, json: null };
        return llm.abortGeneration({ genkey: reqGenkey || privateContext?.guard?.key || genkey });
    }

    async function kcppPost(pathname, body, { timeout = 10000, signal = null } = {}) {
        if (!door.listening || isClosing() || recovery) return { ok: false, status: 503, json: null };
        const deadline = Date.now() + Math.max(10, Number(T.holdMax) || 600000);
        while (door.holding) {
            const remaining = deadline - Date.now();
            if (remaining <= 0 || !(await scheduler.waitUntilNotHolding({ signal, timeoutMs: remaining }))) {
                return { ok: false, status: 503, json: null };
            }
            if (!door.listening || isClosing() || recovery) return { ok: false, status: 503, json: null };
        }
        if (door.holding) return { ok: false, status: 503, json: null };
        scheduler.acquireActive();
        try {
            return await kcppRpc(pathname, { method: 'POST', body, timeout, signal });
        } finally {
            scheduler.releaseActive();
        }
    }

    async function perf({ timeout = 2500 } = {}) {
        if (door.holding && door.cache.has('/api/extra/perf')) return door.cache.get('/api/extra/perf');
        if (!door.listening || isClosing() || recovery) return { ok: false, status: 503, json: null };
        const res = await kcppRpc('/api/extra/perf', { method: 'GET', timeout });
        if (res.ok && res.json) door.cache.set('/api/extra/perf', res);
        return res;
    }

    async function listen() {
        const ready = () => {
            if (isClosing()) return;
            recovery = null;
            door.listening = true;
            o.onReady?.();
        };
        if (llm.capabilities.supportsTryGuard) {
            reportRecovery('checking');
            const boot = waitForGuard(llm.port, o.adminPassword, reportRecovery, startup.signal, recover, { host: llm.host });
            boot.then(ok => { if (ok) ready(); }, () => reportRecovery('backend'));
            await Promise.race([boot.catch(() => {}), new Promise(r => setTimeout(r, 500))]);
            return true;
        }
        ready();
        return true;
    }

    function forget(chat, { user, avatar = '', tryId } = {}) {
        const name = String(chat || '');
        const same = (item) => item && item.chat === name && item.avatar === String(avatar || '')
            && (user === undefined || item.user === String(user)) && (!tryId || item.tryId === tryId);
        const cleanup = same(privateContext) ? retirePrivate() : null;
        if (same(lastStoryPrompt)) lastStoryPrompt = null;
        if (name && same(lastWork)) {
            const seen = lastWork;
            seen.forgotten = true;
            if (seen.privateTry) {
                if (!cleanup) return scrub(seen).then(() => true, () => true);
            } else setTimeout(() => { if (lastWork === seen) scrub(seen).catch(() => {}); }, T.scrubAfter).unref?.();
        }
        return cleanup;
    }

    function evictUser(user) {
        const handle = String(user || '');
        if (!handle) return null;
        if (lastStoryPrompt?.user === handle) {
            lastStoryPrompt = null;
            if (rereadCtrl) cancelReread();
        }
        let cleanup = privateContext?.user === handle ? retirePrivate() : null;
        if (lastWork?.user === handle) {
            const seen = lastWork;
            seen.forgotten = true;
            if (!cleanup) cleanup = scrub(seen).then(() => true, () => true);
        }
        return cleanup;
    }

    async function close({ beforeRelease } = {}) {
        startup.abort();
        if (privateContext) await retirePrivate();
        if (memoryFlight) await memoryFlight.catch(() => {});
        beforeRelease?.();
        scheduler.close();
        telemetry.reset();
    }

    const isStoryWarm = (ctx = null) => !!(
        lastWork?.storyWarm
        && !lastWork.forgotten
        && Date.now() - lastWork.at < STORY_WARM_TTL_MS
        && (!ctx || sameContext(lastWork, ctx))
    );

    const markCold = () => {
        if (!lastWork) return;
        lastWork.warm = false;
        lastWork.storyWarm = false;
    };

    return {
        door,
        listen,
        complete,
        abort,
        kcppPost,
        perf,
        getLane,
        isStoryWarm,
        markCold,
        getSupportsGrammar: () => supportsGrammar,
        setSupportsGrammar: (val) => { supportsGrammar = !!val; },
        retirePrivate,
        cancelReread,
        reread,
        forget,
        evictUser,
        close,
        shutdownServer: async () => { llm.destroy(); },
        isBlocked: () => !!(purging || memoryFlight),
        hasPrivateContext: () => !!privateContext,
        hasRecovery: () => !!recovery,
        getStatus: () => ({
            backend: llm.backend,
            protectTries: llm.capabilities.supportsTryGuard,
            lane: getLane(),
            holding: door.holding,
            active: door.active,
            listening: door.listening && !recovery,
            storyWarm: isStoryWarm(),
            waiting: scheduler.waitingCount(),
            ...(recovery && { recovery: { reason: recovery.reason, seconds: Math.max(0, Math.floor((Date.now() - recovery.since) / 1000)) } }),
        }),
        canRereadStory: (forUser = '') => !!(
            lastStoryPrompt
            && Date.now() - lastStoryPrompt.at < 6 * 3600000
            && (!forUser || lastStoryPrompt.user === String(forUser))
        ),
        clearAfterSwap: () => {
            door.cache.clear();
            lastStoryPrompt = null;
            lastWork = { chat: '', at: Date.now() };
            supportsGrammar = true;
        },
    };
}
