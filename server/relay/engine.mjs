/**
 * Depart Relay Engine & Unified GPU Scheduler:
 * - Single priority + fair round-robin scheduler across all LLM & exclusive GPU work:
 *   priority tiers: `admin-fg` (0) > `member-fg` (1) > `bg` (2) > `exclusive` (3)
 * - Per-user `lastServedAt` fair round-robin within tiers (prevents multi-user starvation)
 * - Honors AbortSignal while queued so aborted turns leave `hasForegroundWaiters()` immediately
 * - Guarantees at least one waiting foreground turn runs after paint yield before re-entering
 *   `EXCLUSIVE_HOLD`, with `acquireActive()` held across scrub / startGuard / generation
 * - Event-driven `onIdle(fn)` subscription eliminating voice polling loops
 */
import { availableMemoryGB } from '../platform.mjs';
import { createKvBorrowCache } from './memory-cache.mjs';
import { createModelProfileStore } from './model-profiles.mjs';
import { createLlmBackend } from './llm-backend.mjs';
import { createKvTelemetry } from './kv-telemetry.mjs';
import { createFrontDoor, ENGINE_LANES } from './front-door.mjs';
import { TENANT_LIMITS } from './tenant.mjs';

export { availableMemoryGB };

const TIER_RANK = Object.freeze({
    'admin-fg': 0,
    'member-fg': 1,
    bg: 2,
});

const WAITER_AGE_TURNS_PER_TIER = 4;
const WAITER_AGE_MS_PER_TIER = 15000;

function isForegroundTier(tier) {
    return tier === 'admin-fg' || tier === 'member-fg';
}

/**
 * Creates the single unified GPU scheduler shared by `front-door.mjs` and `engine.mjs`.
 */
function createGpuScheduler({ timing: T, isClosing, isBlocked = () => false, isExclusiveBusy = () => false, onWaiterQueued = null }) {
    const door = { holding: false, warmStandby: false, active: 0, cache: new Map(), listening: false };
    const llmWaiters = [];          // { user, tier, rank, enqueuedSeq, settled, admit, cancel }
    const lastServedAt = new Map(); // user -> monotonic serveSeq (fair RR for N>=3 users)
    const holdReleaseWaiters = new Set(); // abortable lightweight waiters for kcppPost / discard scrub
    const activeIdleWaiters = new Set();  // one-shot waiters for door.active === 0 (waitForIdle)
    const idleSubscribers = new Set();    // persistent onIdle(fn) subscribers (voice/)
    const yieldDoneWaiters = new Set();   // wakes exclusive pump after guaranteed post-yield FG turn

    let llmSlotHolder = null;
    let mustServeFgBeforeExclusive = false;
    let exclusivePumpWaitingForYield = false;
    let enqueuedSeq = 0;
    let serveSeq = 0;

    function pruneSettled() {
        for (let i = llmWaiters.length - 1; i >= 0; i--) {
            if (llmWaiters[i].settled) llmWaiters.splice(i, 1);
        }
    }

    function hasForegroundWaiters() {
        for (const w of llmWaiters) {
            if (!w.settled && isForegroundTier(w.tier)) return true;
        }
        return false;
    }

    function hasAnyWaiters() {
        for (const w of llmWaiters) {
            if (!w.settled) return true;
        }
        return holdReleaseWaiters.size > 0;
    }

    function hasOtherTenantWaiter(user) {
        const clean = String(user || '');
        for (const w of llmWaiters) {
            if (!w.settled && w.user && w.user !== clean) return true;
        }
        return false;
    }

    function notifyActiveIdle() {
        if (door.active > 0) return;
        for (const fn of [...activeIdleWaiters]) {
            activeIdleWaiters.delete(fn);
            try { fn(); } catch { /* ignore */ }
        }
    }

    function isFullyIdle() {
        return !door.holding && door.active === 0 && !llmSlotHolder && !isBlocked() && !isExclusiveBusy();
    }

    function maybeNotifySubscribers() {
        if (!isFullyIdle()) return;
        for (const fn of [...idleSubscribers]) {
            try { fn(); } catch { /* ignore */ }
        }
    }

    function acquireActive() {
        door.active++;
    }

    function releaseActive() {
        if (door.active > 0) door.active--;
        if (door.active === 0) {
            notifyActiveIdle();
            if (!door.holding && !llmSlotHolder && !isBlocked() && !isClosing()) {
                admitNextWaiter();
            }
            maybeNotifySubscribers();
        }
    }

    function pickNextWaiterIndex({ fgOnly = false } = {}) {
        pruneSettled();
        if (!llmWaiters.length) return -1;
        const now = Date.now();
        let bestIdx = -1;
        let bestRank = Infinity;
        let bestServed = Infinity;
        let bestSeq = Infinity;
        for (let i = 0; i < llmWaiters.length; i++) {
            const w = llmWaiters[i];
            if (w.settled) continue;
            if (fgOnly && !isForegroundTier(w.tier)) continue;
            const turnsWaited = Math.max(0, serveSeq - w.enqueuedAtServeSeq);
            const waitMs = Math.max(0, now - w.enqueuedAt);
            const ageBoost = Math.max(
                Math.floor(turnsWaited / WAITER_AGE_TURNS_PER_TIER),
                Math.floor(waitMs / WAITER_AGE_MS_PER_TIER),
            );
            const effectiveRank = Math.max(0, w.rank - ageBoost);
            const served = w.user ? (lastServedAt.get(w.user) ?? 0) : Infinity;
            if (
                bestIdx < 0
                || effectiveRank < bestRank
                || (effectiveRank === bestRank && served < bestServed)
                || (effectiveRank === bestRank && served === bestServed && w.enqueuedSeq < bestSeq)
            ) {
                bestIdx = i;
                bestRank = effectiveRank;
                bestServed = served;
                bestSeq = w.enqueuedSeq;
            }
        }
        return bestIdx;
    }

    function makeSlotToken(user, tier, isYieldTurn = false) {
        let released = false;
        const token = {
            user,
            tier,
            isYieldTurn,
            release() {
                if (released) return;
                released = true;
                if (llmSlotHolder === token) llmSlotHolder = null;
                const finishedYield = token.isYieldTurn && mustServeFgBeforeExclusive;
                if (finishedYield) {
                    mustServeFgBeforeExclusive = false;
                    // If the exclusive paint pump is waiting to resume after yielding 1 FG turn,
                    // hand off directly to EXCLUSIVE_HOLD so paint makes steady progress too.
                    if (exclusivePumpWaitingForYield && !isClosing()) {
                        door.holding = true;
                    }
                    for (const fn of [...yieldDoneWaiters]) {
                        yieldDoneWaiters.delete(fn);
                        try { fn(); } catch { /* ignore */ }
                    }
                }
                releaseActive();
                if (!door.holding && !isBlocked()) {
                    admitNextWaiter();
                }
                maybeNotifySubscribers();
            },
        };
        return token;
    }

    function admitNextWaiter({ markYieldTurn = false, fgOnly = false } = {}) {
        if (llmSlotHolder || door.holding || door.active > 0 || isBlocked() || isClosing()) return false;
        const idx = pickNextWaiterIndex({ fgOnly });
        if (idx < 0) return false;
        const [next] = llmWaiters.splice(idx, 1);
        const token = makeSlotToken(next.user, next.tier, markYieldTurn && isForegroundTier(next.tier));
        llmSlotHolder = token;
        if (token.isYieldTurn) mustServeFgBeforeExclusive = true;
        if (next.user) lastServedAt.set(next.user, ++serveSeq);
        // Hold active ref synchronously BEFORE async scrub / startGuard / upstream runs.
        acquireActive();
        next.admit(token);
        return true;
    }

    function acquireSlot({ user = '', tier = 'member-fg', signal = null, onQueued = null } = {}) {
        const cleanUser = String(user || '');
        const normTier = Object.hasOwn(TIER_RANK, tier) ? tier : 'member-fg';
        const rank = TIER_RANK[normTier];

        if (signal?.aborted) return Promise.resolve({ status: 'aborted' });

        // Fast path: GPU lane is completely free (including active reread/scrub/kcppPost) and not blocked/holding.
        if (!llmSlotHolder && !door.holding && door.active === 0 && !isBlocked() && !isClosing()) {
            const token = makeSlotToken(cleanUser, normTier, false);
            llmSlotHolder = token;
            if (cleanUser) lastServedAt.set(cleanUser, ++serveSeq);
            acquireActive();
            return Promise.resolve({ status: 'admitted', release: token.release });
        }

        // Enforce per-user queue ceiling BEFORE firing onQueued (so 429 doesn't emit 202 first).
        pruneSettled();
        if (cleanUser) {
            let queuedForUser = 0;
            for (const w of llmWaiters) {
                if (!w.settled && w.user === cleanUser) queuedForUser++;
            }
            if (queuedForUser >= TENANT_LIMITS.fgQueuedPerUser) {
                return Promise.resolve({ status: 'full' });
            }
        }

        try { onQueued?.(); } catch { /* ignore */ }

        return new Promise((resolve) => {
            const entry = {
                user: cleanUser,
                tier: normTier,
                rank,
                enqueuedSeq: ++enqueuedSeq,
                enqueuedAtServeSeq: serveSeq,
                enqueuedAt: Date.now(),
                settled: false,
                admit(token) {
                    if (entry.settled) {
                        token.release();
                        return;
                    }
                    entry.settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    resolve({ status: 'admitted', release: token.release });
                },
                cancel(outcome = 'aborted') {
                    if (entry.settled) return;
                    entry.settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    const i = llmWaiters.indexOf(entry);
                    if (i >= 0) llmWaiters.splice(i, 1);
                    resolve({ status: outcome });
                },
            };
            const onAbort = () => entry.cancel('aborted');
            const timer = setTimeout(() => entry.cancel('timeout'), Math.max(1000, Number(T.holdMax) || 600000));
            timer.unref?.();
            if (signal?.aborted) {
                entry.cancel('aborted');
                return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            llmWaiters.push(entry);
            try { onWaiterQueued?.({ kind: 'llm', tier: normTier }); } catch { /* ignore */ }
        });
    }

    function waitUntilNotHolding({ signal = null, timeoutMs = T.holdMax } = {}) {
        if (!door.holding) return Promise.resolve(true);
        if (signal?.aborted) return Promise.resolve(false);
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ok) => {
                if (settled) return;
                settled = true;
                holdReleaseWaiters.delete(waiter);
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                resolve(ok);
            };
            const waiter = { wake: () => finish(true), abort: () => finish(false) };
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), Math.max(10, Number(timeoutMs) || T.holdMax));
            timer.unref?.();
            signal?.addEventListener('abort', onAbort, { once: true });
            holdReleaseWaiters.add(waiter);
            try { onWaiterQueued?.({ kind: 'hold' }); } catch { /* ignore */ }
            if (!door.holding) finish(true);
        });
    }

    function waitOnSet(set, isDone, { timeoutMs = 0, isCancelled = null } = {}) {
        if (isDone() || isCancelled?.()) return Promise.resolve();
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                set.delete(finish);
                clearTimeout(timeoutTimer);
                clearInterval(cancelTimer);
                resolve();
            };
            set.add(finish);
            let timeoutTimer = null;
            if (timeoutMs > 0) {
                timeoutTimer = setTimeout(finish, Math.max(1, Number(timeoutMs) || T.holdMax));
                timeoutTimer.unref?.();
            }
            let cancelTimer = null;
            if (typeof isCancelled === 'function') {
                const checkMs = Math.max(10, Math.min(100, Number(T.poll) || 100));
                cancelTimer = setInterval(() => {
                    if (isCancelled() || isDone()) finish();
                }, checkMs);
                cancelTimer.unref?.();
            }
            if (isDone() || isCancelled?.()) finish();
        });
    }

    async function waitForIdle({ timeoutMs = T.holdMax, isCancelled = null } = {}) {
        door.holding = true;
        if (isCancelled?.()) throw new Error('Cancelled');
        if (door.active === 0) return;

        await waitOnSet(activeIdleWaiters, () => door.active === 0, {
            timeoutMs: Math.max(1, Number(timeoutMs) || T.holdMax),
            isCancelled,
        });

        if (isCancelled?.()) throw new Error('Cancelled');
        if (door.active > 0) throw new Error('A story turn is still running');
    }

    function releaseExclusive({ yielded = false } = {}) {
        door.holding = false;
        for (const w of [...holdReleaseWaiters]) w.wake();
        const hadFg = hasForegroundWaiters();
        // Synchronously admit the highest-priority fair-RR waiter BEFORE exclusive onFinished()
        // can re-enqueue the next paint chunk (prevents paint-yield race & priority inversion).
        if (yielded && hadFg) {
            admitNextWaiter({ markYieldTurn: true, fgOnly: true });
        } else {
            admitNextWaiter();
        }
        maybeNotifySubscribers();
        return hadFg;
    }

    async function waitForYieldTurnDone({ isCancelled = null } = {}) {
        if (!mustServeFgBeforeExclusive || isClosing()) return;
        exclusivePumpWaitingForYield = true;
        try {
            await waitOnSet(yieldDoneWaiters, () => !mustServeFgBeforeExclusive || isClosing(), { isCancelled });
        } finally {
            exclusivePumpWaitingForYield = false;
        }
    }

    function kick() {
        if (!door.holding && !llmSlotHolder && door.active === 0 && !isBlocked()) {
            admitNextWaiter();
        }
        maybeNotifySubscribers();
    }

    function evictUser(user) {
        const clean = String(user || '');
        if (!clean) return;
        lastServedAt.delete(clean);
        for (const w of [...llmWaiters]) {
            if (!w.settled && w.user === clean) w.cancel('aborted');
        }
    }

    function onIdle(fn) {
        if (typeof fn !== 'function') return () => {};
        idleSubscribers.add(fn);
        return () => { idleSubscribers.delete(fn); };
    }

    function close() {
        mustServeFgBeforeExclusive = false;
        exclusivePumpWaitingForYield = false;
        for (const w of [...llmWaiters]) w.cancel('aborted');
        llmWaiters.length = 0;
        for (const w of [...holdReleaseWaiters]) w.abort();
        holdReleaseWaiters.clear();
        for (const fn of [...yieldDoneWaiters]) {
            yieldDoneWaiters.delete(fn);
            try { fn(); } catch { /* ignore */ }
        }
        door.holding = false;
        notifyActiveIdle();
        idleSubscribers.clear();
    }

    return {
        door,
        acquireSlot,
        acquireActive,
        releaseActive,
        waitUntilNotHolding,
        waitForIdle,
        releaseExclusive,
        waitForYieldTurnDone,
        hasPendingYieldTurn: () => mustServeFgBeforeExclusive,
        hasSlotHolder: () => !!llmSlotHolder,
        hasForegroundWaiters,
        hasAnyWaiters,
        hasOtherTenantWaiter,
        waitingCount: () => {
            pruneSettled();
            return llmWaiters.length;
        },
        notifyIdle: notifyActiveIdle,
        kick,
        onIdle,
        evictUser,
        close,
    };
}

/**
 * @param {object} o
 * @param {number} o.kcppPort         KoboldCpp / OpenAI-compat loopback port (5011)
 * @param {() => string|null} o.adminPassword
 * @param {() => Promise<number|null>} [o.memory]   available memory in GB
 * @param {number} [o.minFreeGB]      needed before exclusive GPU work
 * @param {(msg: string) => void} [o.log]
 * @param {object} [o.timing]         timeouts (ms), shortened in tests
 */
export function createEngine(o) {
    const log = o.log || ((m) => console.info(`[depart-engine] ${m}`));
    const T = { unload: 60000, load: 180000, holdMax: 600000, settle: 1500, poll: 250, scrubAfter: 20000, ...(o.timing || {}) };
    const minFreeGB = o.minFreeGB ?? 10;
    const kvCache = createKvBorrowCache();
    const modelProfiles = o.modelProfiles || createModelProfileStore(o.modelProfilesPath || '');

    let closing = false;
    const isClosing = () => closing;

    const llm = createLlmBackend({
        host: o.kcppHost || '127.0.0.1',
        port: o.kcppPort,
        backend: o.backend || 'koboldcpp',
        configuredModel: o.configuredModel || '',
        protectTries: o.protectTries,
        adminPassword: o.adminPassword,
        apiKey: o.apiKey,
        memory: o.memory || availableMemoryGB,
        maxGenTokens: o.maxGenTokens,
        isClosing,
        log,
        timing: T,
    });

    const queue = [];
    let current = null;
    let running = false;
    let pumpPromise = null;
    let front = null;
    let warmStandby = null;
    let warmReleaseRequested = false;
    let warmSkipReread = false;
    let pendingWarmRelease = false;
    let pendingSkipReread = false;

    function wakeWarmStandby({ release = false, skipReread = false } = {}) {
        if (!warmStandby) return false;
        if (release) warmReleaseRequested = true;
        if (skipReread) warmSkipReread = true;
        warmStandby.wake?.();
        return true;
    }

    const scheduler = createGpuScheduler({
        timing: T,
        isClosing,
        isBlocked: () => !!(front?.isBlocked?.()),
        isExclusiveBusy: () => !!current || queue.length > 0,
        onWaiterQueued: () => { wakeWarmStandby({ release: true }); },
    });

    const telemetry = createKvTelemetry({
        backend: llm.backend,
        validLanes: ENGINE_LANES,
        getLane: () => front?.getLane() || ENGINE_LANES.IDLE,
        isPrivateActive: () => !!front?.hasPrivateContext(),
    });

    const recover = () => llm.recover(isClosing);
    front = createFrontDoor({
        options: o,
        backend: llm,
        scheduler,
        kvCache,
        telemetry,
        modelProfiles,
        log,
        timing: T,
        isClosing,
        recover,
    });
    const { door } = scheduler;

    async function prepareExclusiveRun(task, { isCancelled = null } = {}) {
        front.cancelReread();
        try { await o.onBeforeUnload?.(); } catch { /* non-fatal */ }
        task.onPhase?.('waiting-for-turn');
        await scheduler.waitForIdle({ timeoutMs: T.holdMax, isCancelled });
        if (front.hasPrivateContext() && !await front.retirePrivate()) throw new Error('Private cleanup is still pending');
    }

    async function runExclusiveBatch(firstTask) {
        let unloaded = false;
        let activeTask = firstTask;
        let lastTaskUser = firstTask?.user || '';
        let handoffUnloadedToSwap = false;
        let yieldedToForeground = false;
        let warmReleaser = typeof firstTask?.onReleaseWarm === 'function' ? firstTask.onReleaseWarm : null;
        let shouldHoldWarm = Boolean(firstTask?.keepWarm);
        const dequeueNextPaint = () => {
            while (!isClosing() && queue.length && !queue[0]._swap) {
                const candidate = queue.shift();
                if (candidate.isCancelled?.()) {
                    candidate.onError?.(new Error('Cancelled'));
                    candidate.onFinished?.();
                    continue;
                }
                activeTask?.onFinished?.();
                activeTask = candidate;
                current = activeTask;
                shouldHoldWarm = Boolean(activeTask.keepWarm);
                if (typeof activeTask.onReleaseWarm === 'function') warmReleaser = activeTask.onReleaseWarm;
                return true;
            }
            return false;
        };

        async function canTaskCoReside(task) {
            const coResideNeedGB = (!task?.forceUnload && Number(task?.coResideNeedGB) > 0)
                ? Number(task.coResideNeedGB)
                : 0;
            if (coResideNeedGB <= 0) return false;
            const availGB = await llm.memory();
            return availGB !== null
                && Number.isFinite(availGB)
                && availGB >= Math.max(coResideNeedGB + 4, task.minFreeGB ?? minFreeGB);
        }

        try {
            await prepareExclusiveRun(activeTask, { isCancelled: activeTask.isCancelled });
            const fastSettle = Math.min(T.settle ?? 150, 150);

            while (activeTask) {
                lastTaskUser = activeTask.user || lastTaskUser;
                if (!activeTask.isCancelled?.() && activeTask.forceUnload && warmReleaser) {
                    try { await warmReleaser(); } catch { /* non-fatal */ }
                }
                if (!activeTask.isCancelled?.() && !unloaded && !(await canTaskCoReside(activeTask))) {
                    activeTask.onPhase?.('freeing-memory');
                    front.markCold();
                    await llm.reload('unload_model');
                    unloaded = true;
                    await llm.waitModel(false, T.unload, { settleMs: fastSettle });
                }
                try {
                    if (unloaded) {
                        await llm.waitForFreeMemory(activeTask.minFreeGB ?? minFreeGB, activeTask.memWaitMs ?? 20000, 500);
                    }
                    if (activeTask.isCancelled?.()) throw new Error('Cancelled');
                    await activeTask.work();
                } catch (error) {
                    activeTask.onError?.(error);
                }

                // Yield exclusive batching when a foreground LLM turn is waiting so other accounts aren't starved.
                if (scheduler.hasForegroundWaiters()) {
                    yieldedToForeground = true;
                } else if (dequeueNextPaint()) {
                    continue;
                }
                if (unloaded && !yieldedToForeground && !isClosing() && queue.length && queue[0]._swap) {
                    handoffUnloadedToSwap = true;
                    break;
                }
                // Warm standby: finish this paint job immediately and keep the painter daemon warm until
                // another paint arrives or any non-paint work (LLM turn, voice, model swap, close) needs the GPU.
                if (shouldHoldWarm && !pendingWarmRelease && !yieldedToForeground && !isClosing() && !queue.length && !scheduler.hasAnyWaiters()) {
                    const finishedTask = activeTask;
                    activeTask = null;
                    current = null;
                    finishedTask.onFinished?.();
                    door.warmStandby = true;
                    warmReleaseRequested = false;
                    warmSkipReread = false;
                    await new Promise((resolve) => {
                        warmStandby = { wake: resolve };
                        if (isClosing() || warmReleaseRequested || queue.length || scheduler.hasAnyWaiters()) {
                            resolve();
                        }
                    });
                    warmStandby = null;
                    door.warmStandby = false;

                    if (!isClosing() && !warmReleaseRequested && !scheduler.hasAnyWaiters() && dequeueNextPaint()) {
                        continue;
                    }
                    if (unloaded && !isClosing() && queue.length && queue[0]._swap && !scheduler.hasAnyWaiters()) {
                        handoffUnloadedToSwap = true;
                    } else if (scheduler.hasForegroundWaiters()) {
                        yieldedToForeground = true;
                    }
                    break;
                }
                break;
            }
        } catch (error) {
            activeTask?.onError?.(error);
        } finally {
            const skipReread = warmSkipReread || pendingSkipReread;
            door.warmStandby = false;
            warmStandby = null;
            warmReleaseRequested = false;
            warmSkipReread = false;
            pendingWarmRelease = false;
            pendingSkipReread = false;
            if (warmReleaser) {
                const releaseFn = warmReleaser;
                warmReleaser = null;
                try { await releaseFn(); } catch { /* non-fatal */ }
            }
            if (handoffUnloadedToSwap && queue[0]?._swap) {
                queue[0]._alreadyUnloaded = true;
                activeTask?.onFinished?.();
            } else {
                const currentModel = unloaded ? null : await llm.modelName();
                if (unloaded || (currentModel !== null && !llm.isLoaded(currentModel))) {
                    activeTask?.onPhase?.('loading-narrator');
                    const back = await llm.restoreModel();
                    if (!back) {
                        if (activeTask?.onRestoreFailed) activeTask.onRestoreFailed();
                        else log("The story model didn't come back after painting: restart KoboldCpp");
                    }
                }
                const anyWaiting = scheduler.releaseExclusive({ yielded: yieldedToForeground });
                activeTask?.onFinished?.();
                if (!anyWaiting && !skipReread && unloaded && front.canRereadStory(lastTaskUser)) {
                    front.reread().catch(() => {});
                }
            }
        }
    }

    async function runSwap(task) {
        let unloaded = !!task._alreadyUnloaded;
        let swapped = false;
        try {
            await prepareExclusiveRun(task);

            const name = await llm.modelName();
            if (name !== null && llm.isLoaded(name)) {
                task.onPhase?.('unloading');
                front.markCold();
                await llm.reload('unload_model');
                unloaded = true;
                await llm.waitModel(false, T.unload, { settleMs: Math.min(T.settle ?? 150, 150) });
            }

            await llm.waitForFreeMemory(
                task.minFreeGB ?? minFreeGB,
                task.memWaitMs ?? 25000,
                Math.min(500, Math.max(10, T.poll)),
            );

            task.onPhase?.('loading');
            await llm.reload(task.configName);
            await llm.waitModel(true, task.loadTimeoutMs ?? Math.max(T.load, 300000));
            llm.setRestoreTarget(task.configName);
            llm.clearPropsCache();
            kvCache.reset();
            front.clearAfterSwap();
            swapped = true;
            task.resolve(true);
        } catch (error) {
            if (unloaded && !swapped) {
                task.onPhase?.('restoring');
                await llm.restoreModel().catch(() => false);
            }
            task.reject(error);
        } finally {
            scheduler.releaseExclusive();
        }
    }

    async function pump() {
        if (running) return pumpPromise;
        running = true;
        pumpPromise = (async () => {
            try {
                while (queue.length) {
                    const peek = queue[0];
                    // After paint yield, wait for the guaranteed foreground turn to complete
                    // before letting a re-enqueued paint chunk re-enter EXCLUSIVE_HOLD.
                    if (!peek._swap && scheduler.hasPendingYieldTurn()) {
                        await scheduler.waitForYieldTurnDone({ isCancelled: peek.isCancelled });
                    }
                    if (!queue.length) break;
                    current = queue.shift();
                    if (current._swap) await runSwap(current);
                    else await runExclusiveBatch(current);
                    current = null;
                }
            } finally {
                running = false;
                current = null;
                pendingWarmRelease = false;
                pendingSkipReread = false;
                if (door.holding) scheduler.releaseExclusive();
                else scheduler.kick();
            }
        })();
        return pumpPromise;
    }

    return {
        backend: llm.backend,
        capabilities: llm.capabilities,
        listen: front.listen,
        complete: front.complete,
        abort: front.abort,
        kcppPost: front.kcppPost,
        perf: front.perf,
        onIdle: scheduler.onIdle,
        resolveCapabilities: (args) => modelProfiles.resolveCapabilities(args),
        get door() { return front.getStatus(); },
        get lane() { return front.getLane(); },
        get busy() { return !!current || queue.length > 0; },
        get isWarmExclusive() { return Boolean(warmStandby); },
        releaseWarmExclusive({ skipReread = false } = {}) {
            if (wakeWarmStandby({ release: true, skipReread })) return true;
            if ((current && !current._swap) || queue.some((t) => !t._swap)) {
                pendingWarmRelease = true;
                if (skipReread) pendingSkipReread = true;
                return true;
            }
            return false;
        },
        cancelReread: front.cancelReread,
        hasForegroundWaiters: scheduler.hasForegroundWaiters,
        hasOtherTenantWaiter: scheduler.hasOtherTenantWaiter,
        isStoryWarm: front.isStoryWarm,
        get supportsGrammar() { return front.getSupportsGrammar(); },
        setSupportsGrammar: front.setSupportsGrammar,
        recordKvTelemetry: telemetry.record,
        getKvTelemetry: telemetry.snapshot,
        listServerModels: llm.listServerModels,
        modelName: llm.modelName,
        modelProps: llm.modelProps,
        isLoaded: llm.isLoaded,
        setRestoreTarget: llm.setRestoreTarget,
        enqueueExclusive(task) {
            queue.push(task);
            if (!wakeWarmStandby({ release: false })) pump();
            return task;
        },
        cancelQueued(task) {
            const i = queue.indexOf(task);
            if (i < 0) return false;
            queue.splice(i, 1);
            return true;
        },
        swapModel(configName, { onPhase, minFreeGB: needGB, loadTimeoutMs, memWaitMs } = {}) {
            if (!door.listening || front.hasRecovery()) return Promise.reject(new Error("The front door isn't open"));
            return new Promise((resolve, reject) => {
                queue.push({ _swap: true, configName, onPhase, minFreeGB: needGB, loadTimeoutMs, memWaitMs, resolve, reject });
                if (!wakeWarmStandby({ release: true })) pump();
            });
        },
        forget: front.forget,
        evictUser(user) {
            scheduler.evictUser(user);
            return front.evictUser(user);
        },
        recover,
        async close({ beforeRelease } = {}) {
            if (closing) return;
            closing = true;
            wakeWarmStandby({ release: true });
            await front.close({ beforeRelease });
            if (pumpPromise) {
                let closeTimer = null;
                try {
                    await Promise.race([
                        pumpPromise.catch(() => {}),
                        new Promise((r) => {
                            closeTimer = setTimeout(r, T.load + 5000);
                            closeTimer.unref?.();
                        }),
                    ]);
                } finally {
                    clearTimeout(closeTimer);
                }
            }
            if (door.listening && !front.hasRecovery() && llm.capabilities.canUnload && o.adminPassword?.()) {
                const name = await llm.modelName();
                if (name !== null && !llm.isLoaded(name)) await llm.restoreModel({ allowDuringClose: true }).catch(() => false);
            }
            await front.shutdownServer();
        },
        _internal: { door, notifyIdle: scheduler.notifyIdle },
    };
}
