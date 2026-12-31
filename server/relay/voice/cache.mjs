/**
 * Layer 4a: Speculative first-clip look-ahead (`createVoiceAhead`),
 * FIFO RAM replay budget (`createReplayBudget`), reclaimable memory sampler
 * (`createAvailableBytes`), and completed SSE reply extraction (`completedText`).
 *
 * Never log story text, prompts, or audio buffers; zero every buffer on eviction.
 */
import { createHash } from 'node:crypto';
import { freemem } from 'node:os';
import { anySignal, raceAbort } from '../llm-backend.mjs';
import { TENANT_LIMITS } from '../tenant.mjs';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export function completedText(chunks) {
    if (!chunks.length || chunks.reduce((n, b) => n + b.length, 0) > 512 * 1024) return '';
    let text = '';
    let complete = false;
    for (const record of Buffer.concat(chunks).toString('utf8').split(/\r?\n/)) {
        if (!record.startsWith('data:')) continue;
        const data = record.slice(5).trim();
        if (data === '[DONE]') { complete = true; break; }
        let choice;
        try { choice = JSON.parse(data).choices?.[0]; } catch { return ''; }
        if (!choice || choice.index > 0 || choice.reasoning_content || choice.reasoning || choice.delta?.reasoning_content || choice.delta?.reasoning) return '';
        text += choice.text ?? choice.delta?.content ?? '';
        if (text.length > 30000) return '';
        if (choice.finish_reason === 'stop') complete = true;
    }
    if (!complete || /<think|<\|(?:channel|turn|thought)|<tool_call|<thought|<reasoning|\[THINK\]/i.test(text)) return '';
    return text.trim();
}

function fingerprint({ audio, identity, text, seed, transcript, performance, voiceHint }) {
    const h = createHash('sha256').update(audio);
    if (identity) h.update(identity);
    return h.update(JSON.stringify([text, seed, transcript, performance, voiceHint ?? null])).digest('hex');
}

export function createVoiceAhead(worker) {
    const slotsByUser = new Map(); // owner.user -> staged item
    const maxUsers = TENANT_LIMITS.voiceAheadMaxUsers;
    const userOf = (owner) => String(owner?.user || 'default-user');

    function clearPieces(item) {
        for (const pcm of item.pieces.splice(0)) pcm.fill(0);
        item.send = null;
    }

    function drop(item) {
        if (!item) return;
        const u = item.user;
        if (slotsByUser.get(u) === item) slotsByUser.delete(u);
        clearTimeout(item.timer);
        item.signal.removeEventListener('abort', item.cancel);
        item.abort.abort();
        clearPieces(item);
        item.audio?.fill(0);
        item.audio = null;
    }

    function stage(owner, turn, stamp, job, progressive = false) {
        const u = userOf(owner);
        const existing = slotsByUser.get(u);
        const signal = anySignal([owner.lifetime.signal, turn.abort.signal]);
        if (signal.aborted || !worker.idleForPreview?.() || existing?.claimed) return;
        if (existing) drop(existing);
        if (slotsByUser.size >= maxUsers) {
            for (const candidate of slotsByUser.values()) {
                if (!candidate.claimed) {
                    drop(candidate);
                    break;
                }
            }
            if (slotsByUser.size >= maxUsers) return;
        }
        const item = { user: u, owner, turn, stamp, signal, key: fingerprint(job), pieces: [], abort: new AbortController() };
        slotsByUser.set(u, item);
        item.cancel = () => drop(item);
        signal.addEventListener('abort', item.cancel, { once: true });
        item.timer = setTimeout(item.cancel, 45000);
        item.timer.unref?.();
        const piece = progressive ? pcm => {
            if (slotsByUser.get(u) !== item || signal.aborted) return;
            if (item.send) item.send(pcm);
            else if (!item.claimed) item.pieces.push(Buffer.from(pcm));
        } : undefined;
        const taggedJob = {
            ...job,
            _user: job._user || owner?.user || '',
            _tryId: job._tryId || owner?.tryId || '',
            _ctxKey: job._ctxKey || owner?.key || '',
        };
        item.done = worker.render(taggedJob, item.abort.signal, piece).then(audio => {
            clearPieces(item);
            if (slotsByUser.get(u) !== item || signal.aborted) { audio.fill(0); return; }
            item.readyAtTap = turn.id === null;
            item.audio = audio;
        }).catch(item.cancel);
    }

    async function take(owner, turnId, stamp, job, signal, send) {
        const u = userOf(owner);
        const item = slotsByUser.get(u);
        if (!item || !turnId || item.claimed || item.owner !== owner || item.turn.id !== turnId) return null;
        if (item.stamp !== stamp || item.key !== fingerprint(job)) {
            drop(item);
            return null;
        }
        item.claimed = true;
        signal.addEventListener('abort', item.cancel, { once: true });
        try {
            if (send && !item.audio) {
                for (const pcm of item.pieces) send(pcm);
                clearPieces(item);
                item.send = send;
            }
            await item.done;
            signal.throwIfAborted();
            if (slotsByUser.get(u) !== item) return null;
            const audio = item.audio;
            item.audio = null;
            return { audio, readyAtTap: item.readyAtTap };
        } finally {
            signal.removeEventListener('abort', item.cancel);
            drop(item);
        }
    }

    return {
        stage,
        take,
        interrupt(forStory = false) {
            for (const item of [...slotsByUser.values()]) {
                if ((forStory || !item.claimed) && !item.audio) drop(item);
            }
        },
        clear(owner) {
            if (!owner) {
                for (const item of [...slotsByUser.values()]) drop(item);
                return;
            }
            const item = slotsByUser.get(userOf(owner));
            if (item && item.owner === owner) drop(item);
        },
    };
}

export function createAvailableBytes(readGB, fallback = freemem, { ttlMs = 5000, now = Date.now } = {}) {
    let cached = null;
    let sampledAt = 0;
    let inflight = false;
    function refresh() {
        if (inflight) return;
        inflight = true;
        sampledAt = now();
        Promise.resolve()
            .then(() => readGB())
            .then(gb => { if (Number.isFinite(gb) && gb >= 0) cached = Math.round(gb * GiB); })
            .catch(() => {})
            .finally(() => { inflight = false; });
    }
    const read = () => {
        if (cached === null || now() - sampledAt >= ttlMs) refresh();
        return cached ?? fallback();
    };
    read.refresh = refresh;
    return read;
}

export function createReplayBudget({ limit = 256 * MiB, free = freemem } = {}) {
    const oldest = new Set();
    let bytes = 0;
    let pressureCheck;
    function remove(item) {
        if (!oldest.delete(item)) return;
        item.table.delete(item.key);
        bytes -= item.audio.length;
        item.audio.fill(0);
        if (!oldest.size) {
            clearInterval(pressureCheck);
            pressureCheck = undefined;
        }
    }
    function trim(incoming = 0) {
        const available = free();
        const cap = available < 256 * MiB ? 0 : available < 512 * MiB ? limit / 4 : limit;
        while (oldest.size && bytes + incoming > cap) remove(oldest.values().next().value);
        return incoming <= cap;
    }
    function open() {
        const table = new Map();
        const pending = new Map();
        function invalidate(matches = () => true) {
            for (const item of table.values()) if (matches(item.meta)) remove(item);
            for (const [key, task] of pending) {
                if (!matches(task.meta)) continue;
                pending.delete(key);
                task.controller.abort();
            }
        }
        async function read(key, meta, signal, render) {
            signal.throwIfAborted();
            trim();
            const hit = table.get(key);
            if (hit) return { wav: hit.audio.toString('base64'), cached: true };
            let task = pending.get(key);
            if (!task) {
                const controller = new AbortController();
                task = { controller, meta, readers: 0 };
                pending.set(key, task);
                task.done = (async () => {
                    let audio;
                    try {
                        const result = await render(controller.signal);
                        audio = result.audio;
                        controller.signal.throwIfAborted();
                        const wav = audio.toString('base64');
                        if (result.keep && trim(audio.length)) {
                            const item = { key, meta, table, audio };
                            table.set(key, item);
                            oldest.add(item);
                            pressureCheck ??= setInterval(trim, 15000).unref();
                            bytes += audio.length;
                            audio = null;
                        }
                        if (result.missingVoice) return { wav, missingVoice: true };
                        return result.prepared ? { wav, prepared: true, readyAtTap: result.readyAtTap } : { wav };
                    } finally {
                        audio?.fill(0);
                        if (pending.get(key) === task) pending.delete(key);
                    }
                })();
            }
            task.readers++;
            try {
                return await raceAbort(task.done, signal);
            } finally {
                if (!--task.readers && pending.get(key) === task) {
                    pending.delete(key);
                    task.controller.abort();
                }
            }
        }
        function contains(predicate) {
            for (const item of table.values()) if (predicate(item.meta)) return true;
            return false;
        }
        return { read, invalidate, contains };
    }
    return { open };
}
