/**
 * KoboldCpp-specific admin reload/restore lifecycle and free-memory waiter.
 * Purely focused on KoboldCpp admin mode (all backend branching lives in llm-backend.mjs).
 */
import { availableMemoryGB } from '../platform.mjs';

export function createKcppAdmin({
    requestJson,
    modelName,
    isLoaded,
    adminPassword,
    memory = availableMemoryGB,
    isClosing = () => false,
    log,
    timing: T,
}) {
    let restoreTarget = 'initial_model';
    let restorePromise = null;

    async function waitModel(loaded, timeoutMs, { settleMs = T.settle } = {}) {
        const end = Date.now() + timeoutMs;
        await new Promise(r => setTimeout(r, settleMs));
        while (Date.now() < end) {
            const name = await modelName();
            if (name !== null && isLoaded(name) === loaded) return name;
            await new Promise(r => setTimeout(r, T.poll));
        }
        throw new Error(loaded ? "The story model didn't come back in time" : "The story model didn't unload in time");
    }

    async function reload(target) {
        const r = await requestJson('/api/admin/reload_config', { method: 'POST', body: { filename: target }, auth: true });
        if (!r.json?.success) {
            throw new Error(`KoboldCpp refused to ${target === 'unload_model' ? 'unload' : 'reload'} (admin mode on, password right?)`);
        }
    }

    function setRestoreTarget(name) {
        const t = String(name || '');
        restoreTarget = (t === 'initial_model' || /^[A-Za-z0-9][A-Za-z0-9._-]*\.kcpps$/.test(t)) ? t : 'initial_model';
    }

    async function restoreModel({ allowDuringClose = false, isClosing: closingCheck = isClosing } = {}) {
        if (restorePromise) return restorePromise;
        if (!allowDuringClose && closingCheck?.()) return false;
        restorePromise = (async () => {
            for (let attempt = 1; attempt <= 3; attempt++) {
                if (!allowDuringClose && closingCheck?.()) return false;
                try {
                    if (isLoaded(await modelName())) return true;
                    if (!allowDuringClose && closingCheck?.()) return false;
                    await reload(restoreTarget);
                    await waitModel(true, T.load, { settleMs: Math.min(T.settle ?? 150, 150) });
                    return true;
                } catch (error) {
                    log(`Bringing the story model back failed (try ${attempt}): ${error.message}`);
                }
            }
            return false;
        })();
        try { return await restorePromise; } finally { restorePromise = null; }
    }

    async function waitForFreeMemory(needGB, waitMs, pollMs = 500) {
        const memEnd = Date.now() + waitMs;
        let gb = await memory();
        while (gb !== null && gb < needGB && Date.now() < memEnd) {
            await new Promise(r => setTimeout(r, pollMs));
            gb = await memory();
        }
        if (gb !== null && gb < needGB) {
            throw new Error(`Not enough free memory right now (${gb.toFixed(1)} GB; ${needGB} GB needed)`);
        }
    }

    async function recover(closingFn = isClosing) {
        const name = await modelName();
        if (!closingFn?.() && name !== null && !isLoaded(name) && adminPassword?.()) {
            log('KoboldCpp has no story model loaded, loading it again');
            await restoreModel({ isClosing: closingFn });
        }
    }

    return {
        memory,
        waitModel,
        reload,
        setRestoreTarget,
        getRestoreTarget: () => restoreTarget,
        restoreModel,
        waitForFreeMemory,
        recover,
    };
}
