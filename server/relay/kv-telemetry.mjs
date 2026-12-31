/**
 * RAM-only zero-PII KV telemetry ring & aggregate statistics for Depart Relay.
 * Strictly refuses recording while any private Try is active so discarded Tries
 * leave zero trace in /api/relay/health.
 */

const KV_RING_CAPACITY = 64;
export const ALLOWED_TELEMETRY_KINDS = new Set(['story', 'preread', 'helper', 'predict', 'reread', 'scrub', 'voice']);
const ALLOWED_KV_BORROW = new Set(['hit', 'miss', 'skip', 'none']);
const ALLOWED_KV_BORROW_REASON = new Set(['disabled', 'not_idle', 'no_model', 'slot_occupied', 'min_tokens', 'max_size', 'low_mem', 'save_failed']);
export const ALLOWED_GRAMMAR = new Set(['ok', 'fallback', 'none']);

export function intOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function extractUsageNumbers(payload) {
    if (!payload || typeof payload !== 'object') {
        return { promptTokens: null, cachedTokens: null, genTokens: null };
    }
    const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
    const timings = payload.timings && typeof payload.timings === 'object' ? payload.timings : null;
    const details = usage?.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
        ? usage.prompt_tokens_details
        : null;
    const promptTokens = intOrNull(usage?.prompt_tokens ?? timings?.prompt_n);
    const cachedTokens = intOrNull(
        timings?.cache_n
        ?? details?.cached_tokens
        ?? usage?.cached_tokens,
    );
    const genTokens = intOrNull(usage?.completion_tokens ?? timings?.predicted_n);
    return { promptTokens, cachedTokens, genTokens };
}

export function createKvTelemetry({ backend = 'koboldcpp', validLanes = null, getLane = () => 'IDLE', isPrivateActive = () => false } = {}) {
    const laneSet = validLanes ? new Set(Object.values(validLanes)) : null;
    const ring = [];
    const stats = {
        total: 0,
        kvBorrowHits: 0,
        kvBorrowMisses: 0,
        ttftSum: 0,
        ttftCount: 0,
        promptTokensSum: 0,
        cachedTokensSum: 0,
        grammarFallbacks: 0,
    };

    function record(raw = {}, { isTry = false } = {}) {
        if (isTry || isPrivateActive()) return null;
        if (!raw || typeof raw !== 'object') return null;
        const kind = ALLOWED_TELEMETRY_KINDS.has(raw.kind) ? raw.kind : 'story';
        const lane = (laneSet && laneSet.has(raw.lane)) ? raw.lane : getLane();
        const kvBorrow = ALLOWED_KV_BORROW.has(raw.kvBorrow) ? raw.kvBorrow : 'none';
        const kvBorrowReason = kvBorrow === 'skip' && ALLOWED_KV_BORROW_REASON.has(raw.kvBorrowReason) ? raw.kvBorrowReason : null;
        const grammar = ALLOWED_GRAMMAR.has(raw.grammar) ? raw.grammar : 'none';
        const promptTokens = intOrNull(raw.promptTokens);
        const cachedTokens = intOrNull(raw.cachedTokens);
        const genTokens = intOrNull(raw.genTokens);
        const ttftMs = intOrNull(raw.ttftMs);
        const entry = {
            at: Number.isFinite(Number(raw.at)) ? Math.trunc(Number(raw.at)) : Date.now(),
            kind,
            lane,
            backend,
            slot: Number.isInteger(raw.slot) ? raw.slot : null,
            cachePrompt: typeof raw.cachePrompt === 'boolean' ? raw.cachePrompt : null,
            promptChars: intOrNull(raw.promptChars) ?? 0,
            stablePrefixChars: intOrNull(raw.stablePrefixChars),
            promptTokens,
            cachedTokens,
            genTokens,
            kvBorrow,
            kvBorrowReason,
            grammar,
            ttftMs,
            durationMs: intOrNull(raw.durationMs) ?? 0,
            status: intOrNull(raw.status) ?? 0,
        };
        ring.push(entry);
        if (ring.length > KV_RING_CAPACITY) ring.shift();

        stats.total++;
        if (kvBorrow === 'hit') stats.kvBorrowHits++;
        else if (kvBorrow === 'miss') stats.kvBorrowMisses++;
        if (grammar === 'fallback') stats.grammarFallbacks++;
        if (ttftMs !== null) {
            stats.ttftSum += ttftMs;
            stats.ttftCount++;
        }
        if (promptTokens !== null && promptTokens > 0 && cachedTokens !== null) {
            stats.promptTokensSum += promptTokens;
            stats.cachedTokensSum += Math.min(promptTokens, cachedTokens);
        }
        return entry;
    }

    function augmentUsage(entry, usageNums) {
        if (!entry || !usageNums) return;
        const { promptTokens, cachedTokens, genTokens } = usageNums;
        const hadRate = entry.promptTokens !== null && entry.promptTokens > 0 && entry.cachedTokens !== null;
        if (entry.promptTokens === null && promptTokens !== null) entry.promptTokens = promptTokens;
        if (entry.cachedTokens === null && cachedTokens !== null) entry.cachedTokens = cachedTokens;
        if (entry.genTokens === null && genTokens !== null) entry.genTokens = genTokens;
        if (!hadRate && entry.promptTokens !== null && entry.promptTokens > 0 && entry.cachedTokens !== null) {
            stats.promptTokensSum += entry.promptTokens;
            stats.cachedTokensSum += Math.min(entry.promptTokens, entry.cachedTokens);
        }
    }

    function snapshot() {
        return {
            capacity: KV_RING_CAPACITY,
            total: stats.total,
            kvBorrowHits: stats.kvBorrowHits,
            kvBorrowMisses: stats.kvBorrowMisses,
            avgTtftMs: stats.ttftCount > 0 ? Math.round(stats.ttftSum / stats.ttftCount) : null,
            cacheHitRate: stats.promptTokensSum > 0
                ? Math.round((stats.cachedTokensSum / stats.promptTokensSum) * 1000) / 1000
                : null,
            grammarFallbacks: stats.grammarFallbacks,
            recent: ring.slice(),
        };
    }

    function reset() {
        ring.length = 0;
    }

    return { record, augmentUsage, snapshot, reset };
}
