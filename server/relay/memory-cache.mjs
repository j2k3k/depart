// KoboldCpp 1.126+ supports volatile KV slots. Only borrow an empty bank for
// the duration of one story's memory request. There is no per-slot
// delete, so never use clear_state with any unrelated slots occupied.
//
// Model-agnostic by design: any loaded GGUF model is eligible as long as
// KoboldCpp's live `/api/admin/check_state` reports an empty volatile bank
// and enough free memory exists, unless explicitly opted out via
// `DEPART_KV_BORROW=0` or `model-profiles.json` (`kvBorrow: false`).
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveServerModelCapabilities } from './model-profiles.mjs';
import { isEmptyKvSlot, matchesReservedSlot0 } from './try-guard.mjs';

const GiB = 1024 ** 3;
const MAX_CONSECUTIVE_SAVE_FAILURES = 2;
const idle = perf => !!perf?.idle && perf.queue === 0 && Number.isInteger(perf.total_gens);

// Per-server circuit breaker store: if a specific model architecture refuses
// KoboldCpp `save_state` repeatedly, stop retrying until model swap/restart.
export function createKvBorrowCache() {
    const saveFailures = new Map();
    return {
        reset() { saveFailures.clear(); },
        borrow(kcpp, memory, current, guard = null, options = {}) {
            return borrowWithStore(saveFailures, kcpp, memory, current, guard, options);
        },
    };
}

async function borrowWithStore(saveFailures, kcpp, memory, current, guard = null, options = {}) {
    const skip = (reason) => {
        try { options?.onSkip?.(reason); } catch { /* ignore */ }
        return null;
    };
    const kvBorrowAllowed = options?.kvBorrow !== undefined
        ? options.kvBorrow !== false
        : process.env.DEPART_KV_BORROW !== '0';
    if (!kvBorrowAllowed) return skip('disabled');
    const call = async (path, reqOptions) => {
        try {
            const reply = await kcpp(path, { auth: true, timeout: 15000, ...reqOptions });
            if (reply.ok) return reply.json;
        } catch { /* unsupported, busy or unavailable: ordinary pre-read */ }
        return null;
    };
    const state = (op) => call('/api/admin/' + op + '_state', {
        method: 'POST', body: op === 'save' || op === 'load' ? { slot: 0 } : {},
    });
    const perf = () => call('/api/extra/perf');
    const perfReady = (p) => idle(p) && (!guard || !!p.quiet);
    const backoff = Array.isArray(options?.idleBackoffMs) ? options.idleBackoffMs : [25, 50, 100, 150, 200];
    let before = current() ? await perf() : null;
    for (const ms of backoff) {
        if (!before || perfReady(before) || !current()) break;
        await sleep(ms);
        if (!current()) break;
        before = await perf();
    }
    if (!current()) return null;
    if (!perfReady(before)) return skip('not_idle');

    const model = await call('/api/v1/model');
    const modelName = typeof model?.result === 'string' ? model.result.trim() : '';
    if (!modelName || /inactive/i.test(modelName)) return skip('no_model');

    const caps = options?.resolveCapabilities
        ? options.resolveCapabilities({ modelName })
        : resolveServerModelCapabilities({ modelName, profilePath: options?.profilePath });
    if (!caps.kvBorrow) return skip('disabled');

    const modelKey = caps.modelName.toLowerCase();
    if ((saveFailures.get(modelKey) || 0) >= MAX_CONSECUTIVE_SAVE_FAILURES) return skip('save_failed');

    const info = await state('check');
    if (!info?.success || !Array.isArray(info.old_states) || !info.old_states.length
        || !info.old_states.every(isEmptyKvSlot)) return skip('slot_occupied');
    const { new_tokens: tokens, new_state_size: size } = info;
    if (!Number.isSafeInteger(tokens) || tokens < caps.kvMinTokens) return skip('min_tokens');
    if (!Number.isSafeInteger(size) || size <= 0 || size > caps.kvMaxStateGiB * GiB) return skip('max_size');
    let free;
    try { free = await memory(); } catch { return skip('low_mem'); }
    if (!current()) return null;
    if (!Number.isFinite(free) || free < caps.kvReserveGiB + size / GiB) return skip('low_mem');

    const ticket = { tokens, size };
    const ours = async () => {
        const bank = await state('check');
        return !!(bank?.success && matchesReservedSlot0(bank.old_states, ticket, { expectedLength: info.old_states.length }));
    };
    const clear = async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (await ours() && (await state('clear'))?.success) return true;
        }
        return false;
    };
    // The guard must know exactly which slot to erase BEFORE the first
    // possible side effect, including if the save reply is lost.
    let reserved = false;
    if (guard) {
        if (!await guard.reserve(ticket)) return skip('save_failed');
        reserved = true;
        if (!current()) {
            await guard.release().catch(() => false);
            return null;
        }
    }
    let saved = null;
    try {
        saved = await state('save');
    } catch {
        saved = null;
    }
    if (!saved?.success || saved.new_tokens !== tokens || saved.new_state_size !== size) {
        if (saved && saved.success === false) {
            saveFailures.set(modelKey, (saveFailures.get(modelKey) || 0) + 1);
        }
        await clear();
        if (reserved) await guard.release().catch(() => false);
        return skip('save_failed');
    }
    saveFailures.delete(modelKey);
    // Never leave a slot waiting for the phone to ask for its next turn.
    const allowRestore = typeof options?.canRestore === 'function' ? options.canRestore : current;
    return async function finish(completed) {
        let restored = false;
        let cleared;
        try {
            // Non-streaming KoboldCpp replies arrive before its model lock
            // drops. Wait up to <= 2000ms for this generation or abort wind-down.
            const expected = before.total_gens + 1;
            const ready = (p) => idle(p) && (!completed || p.total_gens >= expected);
            let after = allowRestore() ? await perf() : null;
            for (const ms of [25, 50, 100, 150, 200, 250, 250, 300, 300, 350]) {
                if (ready(after) || !allowRestore()) break;
                await sleep(ms);
                if (!allowRestore()) break;
                after = await perf();
            }
            if (ready(after) && await ours() && allowRestore()) {
                const result = await state('load');
                restored = result?.success && result.new_tokens === tokens;
            }
        } finally {
            cleared = await clear();
        }
        return !!(restored && cleared && allowRestore());
    };
}
